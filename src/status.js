/** Pure data-normalization, formatting, status classification, check-in, and URL/cURL helpers. */

import { DEFAULT_BASE_URL, DEFAULT_QUOTA_PER_UNIT } from './constants.js';

export const STATUS_META = {
  healthy: {
    label: '正常',
    available: true,
  },
  degraded: {
    label: '波动',
    available: true,
  },
  poor: {
    label: '偏低',
    available: false,
  },
  down: {
    label: '不可用',
    available: false,
  },
  nodata: {
    label: '无数据',
    available: false,
  },
};

/**
 * Normalize and validate an HTTP(S) base URL down to its origin.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return DEFAULT_BASE_URL;
  }
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('请输入有效的 http 或 https 地址');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅支持 http 或 https 协议地址');
  }
  return parsed.origin;
}

/**
 * Check whether a browser tab URL belongs to `baseUrl` and is not an auth/login page.
 * @param {string} tabUrl
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function isUrlMatchingBase(tabUrl, baseUrl) {
  if (!tabUrl || !baseUrl) return false;
  let parsedTab;
  let normalizedOrigin;
  try {
    parsedTab = new URL(String(tabUrl));
    normalizedOrigin = normalizeBaseUrl(baseUrl);
  } catch {
    return false;
  }
  if (parsedTab.protocol !== 'https:' && parsedTab.protocol !== 'http:') {
    return false;
  }
  if (parsedTab.origin !== normalizedOrigin) {
    return false;
  }
  const path = parsedTab.pathname.toLowerCase();
  if (/^\/(login|sign-in|register|sign-up|oauth|forgot-password|reset)(\/|$)/.test(path)) {
    return false;
  }
  return true;
}

/**
 * Check whether a cookie domain matches or is a parent domain of `baseUrl` hostname.
 * @param {string} cookieDomain
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function isCookieDomainMatchingBase(cookieDomain, baseUrl) {
  const cleanedDomain = String(cookieDomain || '').trim().replace(/^\.+/, '').toLowerCase();
  if (!cleanedDomain || !baseUrl) return false;
  let host;
  try {
    host = new URL(normalizeBaseUrl(baseUrl)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === cleanedDomain || host.endsWith(`.${cleanedDomain}`);
}

/**
 * Strip optional `Bearer ` prefix and surrounding whitespace.
 * @param {string} raw
 * @returns {string}
 */
export function cleanBearerToken(raw) {
  return String(raw || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();
}

/**
 * Classify model availability status from percentage rate (0..100).
 * @param {number|null|undefined} rate
 * @param {boolean} hasData
 * @returns {'healthy'|'degraded'|'poor'|'down'|'nodata'}
 */
export function classifyStatus(rate, hasData = true) {
  if (!hasData || rate === null || rate === undefined || !Number.isFinite(Number(rate))) {
    return 'nodata';
  }
  const n = Number(rate);
  if (n >= 80) return 'healthy';
  if (n >= 40) return 'degraded';
  if (n > 0) return 'poor';
  return 'down';
}

function toSortedSeries(rawSeries, windowStart = null, maxHours = 24) {
  if (!Array.isArray(rawSeries)) return [];
  const dedup = new Map();
  const minTs = Number.isFinite(Number(windowStart)) ? Number(windowStart) - 3600 : null;
  for (const pt of rawSeries) {
    if (!pt || typeof pt !== 'object') continue;
    const ts = Number(pt.ts);
    const rate = Number(pt.success_rate);
    if (!Number.isFinite(ts) || !Number.isFinite(rate)) continue;
    if (minTs !== null && ts < minTs) continue;
    dedup.set(ts, { ts, success_rate: rate });
  }
  const sorted = Array.from(dedup.values()).sort((a, b) => a.ts - b.ts);
  const limit = Number.isFinite(Number(maxHours)) && Number(maxHours) > 0 ? Number(maxHours) : 24;
  return sorted.slice(-limit);
}

function buildNormalizedModel(name, modelItem, fallbackSeries, selected, windowStart = null, maxHours = 24) {
  const itemSeries = toSortedSeries(modelItem?.recent_success_series, windowStart, maxHours);
  const mapSeries = toSortedSeries(fallbackSeries, windowStart, maxHours);
  const series = mapSeries.length > itemSeries.length ? mapSeries : itemSeries;
  const hasData = Boolean(modelItem || series.length > 0);

  const latestPoint = series.length > 0 ? series[series.length - 1] : null;
  const windowRate =
    modelItem && Number.isFinite(Number(modelItem.success_rate))
      ? Number(modelItem.success_rate)
      : null;
  const latestRate = latestPoint ? latestPoint.success_rate : windowRate;
  const avgLatencyMs =
    modelItem && Number.isFinite(Number(modelItem.avg_latency_ms))
      ? Number(modelItem.avg_latency_ms)
      : null;
  const avgTps =
    modelItem && Number.isFinite(Number(modelItem.avg_tps))
      ? Number(modelItem.avg_tps)
      : null;

  const status = classifyStatus(latestRate, hasData);
  return {
    model_name: name,
    selected,
    hasData,
    status,
    latestRate,
    latestTs: latestPoint ? latestPoint.ts : null,
    windowRate,
    avgLatencyMs,
    avgTps,
    series,
  };
}

/**
 * Normalize `/api/perf-metrics/summary` response into deterministic UI data.
 * @param {object} rawJson
 * @param {string[]} selectedModels
 * @param {boolean} showExtraModels
 * @param {number} hours
 */
export function normalizeMetricsPayload(rawJson, selectedModels = [], showExtraModels = false, hours = 24) {
  const data = rawJson?.data && typeof rawJson.data === 'object' ? rawJson.data : {};
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const topSeriesMap =
    data.recent_success_series && typeof data.recent_success_series === 'object'
      ? data.recent_success_series
      : {};
  const windowStart = Number.isFinite(Number(data.window_start)) ? Number(data.window_start) : null;
  const maxHours = Number.isFinite(Number(hours)) && Number(hours) > 0 ? Number(hours) : 24;

  const modelMap = new Map();
  const discoveredModels = [];
  for (const item of rawModels) {
    if (!item || typeof item.model_name !== 'string' || !item.model_name) continue;
    modelMap.set(item.model_name, item);
    discoveredModels.push(item.model_name);
  }
  for (const key of Object.keys(topSeriesMap)) {
    if (key && !modelMap.has(key) && !discoveredModels.includes(key)) {
      discoveredModels.push(key);
    }
  }

  const seenSelected = new Set();
  const models = [];
  for (const rawName of selectedModels) {
    const name = String(rawName || '').trim();
    if (!name || seenSelected.has(name)) continue;
    seenSelected.add(name);
    models.push(
      buildNormalizedModel(name, modelMap.get(name), topSeriesMap[name], true, windowStart, maxHours)
    );
  }

  if (showExtraModels) {
    for (const name of discoveredModels) {
      if (seenSelected.has(name)) continue;
      models.push(
        buildNormalizedModel(name, modelMap.get(name), topSeriesMap[name], false, windowStart, maxHours)
      );
    }
  }

  const counts = {
    total: 0,
    healthy: 0,
    degraded: 0,
    poor: 0,
    down: 0,
    nodata: 0,
    available: 0,
  };
  for (const m of models) {
    if (!m.selected) continue;
    counts.total += 1;
    counts[m.status] += 1;
    if (STATUS_META[m.status]?.available) {
      counts.available += 1;
    }
  }

  const rawSummary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  return {
    summary: {
      avg_latency_ms: Number.isFinite(Number(rawSummary.avg_latency_ms))
        ? Number(rawSummary.avg_latency_ms)
        : null,
      success_rate: Number.isFinite(Number(rawSummary.success_rate))
        ? Number(rawSummary.success_rate)
        : null,
      avg_tps: Number.isFinite(Number(rawSummary.avg_tps))
        ? Number(rawSummary.avg_tps)
        : null,
    },
    hours: maxHours,
    models,
    discoveredModels,
    counts,
  };
}

/**
 * Filter and sort normalized model entries for display.
 * @param {Array} items
 * @param {{ query?: string, filterBy?: string, sortBy?: string }} options
 */
export function filterAndSortModels(items, { query = '', filterBy = 'all', sortBy = 'custom' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const filtered = (Array.isArray(items) ? items : []).filter((item) => {
    if (q && !item.model_name.toLowerCase().includes(q)) {
      return false;
    }
    if (filterBy === 'available') {
      return item.status === 'healthy' || item.status === 'degraded';
    }
    if (filterBy === 'issue') {
      return item.status === 'poor' || item.status === 'down' || item.status === 'nodata';
    }
    return true;
  });

  if (sortBy === 'custom') {
    return filtered;
  }

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sortBy === 'rate_desc') {
      const ra = a.hasData && a.latestRate !== null ? a.latestRate : -1;
      const rb = b.hasData && b.latestRate !== null ? b.latestRate : -1;
      if (rb !== ra) return rb - ra;
      return a.model_name.localeCompare(b.model_name);
    }
    if (sortBy === 'rate_asc') {
      const ra = a.hasData && a.latestRate !== null ? a.latestRate : 999;
      const rb = b.hasData && b.latestRate !== null ? b.latestRate : 999;
      if (ra !== rb) return ra - rb;
      return a.model_name.localeCompare(b.model_name);
    }
    if (sortBy === 'latency_asc') {
      const la =
        a.hasData && a.avgLatencyMs !== null && a.avgLatencyMs > 0
          ? a.avgLatencyMs
          : Number.POSITIVE_INFINITY;
      const lb =
        b.hasData && b.avgLatencyMs !== null && b.avgLatencyMs > 0
          ? b.avgLatencyMs
          : Number.POSITIVE_INFINITY;
      if (la !== lb) return la - lb;
      return a.model_name.localeCompare(b.model_name);
    }
    if (sortBy === 'name_asc') {
      return a.model_name.localeCompare(b.model_name);
    }
    return 0;
  });
  return sorted;
}

/**
 * Format success rate percentage.
 * @param {number|null|undefined} rate
 * @returns {string}
 */
export function formatRate(rate) {
  if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) {
    return '--';
  }
  const n = Number(rate);
  if (Number.isInteger(n)) {
    return `${n}%`;
  }
  return `${n.toFixed(1)}%`;
}

/**
 * Format latency milliseconds into `ms` or `s`.
 * @param {number|null|undefined} ms
 * @param {boolean} hasData
 * @returns {string}
 */
export function formatLatency(ms, hasData = true) {
  if (!hasData || ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) <= 0) {
    return '--';
  }
  const val = Number(ms);
  if (val < 1000) {
    return `${Math.round(val)}ms`;
  }
  return `${(val / 1000).toFixed(1)}s`;
}

/**
 * Format tokens-per-second value.
 * @param {number|null|undefined} tps
 * @returns {string}
 */
export function formatTps(tps) {
  if (tps === null || tps === undefined || !Number.isFinite(Number(tps)) || Number(tps) <= 0) {
    return '--';
  }
  return `${Number(tps).toFixed(1)} t/s`;
}

/**
 * Format Unix timestamp (seconds) into concise local time string.
 * @param {number|null|undefined} tsSeconds
 * @param {number} nowMs
 * @returns {string}
 */
export function formatBucketTime(tsSeconds, nowMs = Date.now()) {
  if (!tsSeconds || !Number.isFinite(Number(tsSeconds))) return '--';
  const d = new Date(Number(tsSeconds) * 1000);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

/**
 * Format elapsed relative time from a millisecond timestamp.
 * @param {number|null|undefined} tsMs
 * @param {number} nowMs
 * @returns {string}
 */
export function formatRelativeTime(tsMs, nowMs = Date.now()) {
  if (!tsMs || !Number.isFinite(Number(tsMs))) return '尚未刷新';
  const diffSec = Math.max(0, Math.floor((nowMs - Number(tsMs)) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const d = new Date(Number(tsMs));
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

/**
 * Format local date as `YYYY-MM-DD`.
 * @param {Date|number} dateOrMs
 * @returns {string}
 */
export function getLocalDateStr(dateOrMs = new Date()) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Format local month as `YYYY-MM`.
 * @param {Date|number} dateOrMs
 * @returns {string}
 */
export function getLocalMonthStr(dateOrMs = new Date()) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

/**
 * Format raw quota amount into USD currency string.
 * @param {number|null|undefined} quota
 * @param {number} quotaPerUnit
 * @returns {string}
 */
export function formatQuotaUsd(quota, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  if (quota === null || quota === undefined || !Number.isFinite(Number(quota))) {
    return '--';
  }
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT;
  const usd = Number(quota) / unit;
  if (usd === 0) return '$0';
  if (Number.isInteger(usd)) return `$${usd}`;
  if (Math.abs(usd) >= 0.01) return `$${usd.toFixed(2).replace(/\.?0+$/, '')}`;
  return `$${usd.toFixed(4).replace(/\.?0+$/, '')}`;
}

/**
 * Normalize `/api/user/checkin?month=YYYY-MM` response.
 * @param {object} rawJson
 * @param {number} quotaPerUnit
 * @param {string} todayDate
 */
export function normalizeCheckinPayload(
  rawJson,
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
  todayDate = getLocalDateStr()
) {
  const data = rawJson?.data && typeof rawJson.data === 'object' ? rawJson.data : {};
  const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
  const records = Array.isArray(stats.records)
    ? stats.records
        .filter((r) => r && typeof r.checkin_date === 'string')
        .map((r) => ({
          checkin_date: r.checkin_date,
          quota_awarded: Number(r.quota_awarded) || 0,
        }))
    : [];

  const todayRecord = records.find((r) => r.checkin_date === todayDate) || null;
  const checkedInToday = Boolean(stats.checked_in_today === true || todayRecord);

  return {
    enabled: data.enabled !== false,
    checkedInToday,
    todayDate,
    checkinCount: Number(stats.checkin_count) || 0,
    totalCheckins: Number(stats.total_checkins) || 0,
    totalQuota: Number(stats.total_quota) || 0,
    todayQuotaAwarded: todayRecord ? todayRecord.quota_awarded : 0,
    minQuota: Number(data.min_quota) || 0,
    maxQuota: Number(data.max_quota) || 0,
    records,
    quotaPerUnit: Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT,
  };
}

/**
 * Decode JWT payload section safely for UI expiry diagnostics only.
 * @param {string} token
 * @returns {{ exp?: number, iat?: number, sub?: string, sid?: string } | null}
 */
export function decodeJwtPayload(token) {
  const cleaned = cleanBearerToken(token);
  if (!cleaned) return null;
  const parts = cleaned.split('.');
  if (parts.length !== 3) return null;
  try {
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4;
    if (pad) base64 += '='.repeat(4 - pad);
    const bin = atob(base64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const jsonStr = new TextDecoder().decode(bytes);
    const payload = JSON.parse(jsonStr);
    if (!payload || typeof payload !== 'object') return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Parse a user-entered string of model IDs separated by commas, spaces, or newlines.
 * @param {string} text
 * @returns {string[]}
 */
export function parseModelInputList(text) {
  const tokens = String(text || '')
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const t of tokens) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * Extract baseUrl, hours, recent_model list, and Bearer token from a pasted cURL command.
 * @param {string} curlText
 * @returns {{ baseUrl: string|null, hours: number|null, models: string[], token: string|null }}
 */
export function parseCurlCommand(curlText) {
  const raw = String(curlText || '').replace(/\\\r?\n/g, ' ');
  let baseUrl = null;
  let hours = null;
  const models = [];
  const seenModels = new Set();

  const urlMatch = raw.match(/https?:\/\/[^\s'"`\\]+/i);
  if (urlMatch) {
    try {
      const parsed = new URL(urlMatch[0]);
      baseUrl = parsed.origin;
      const h = Number(parsed.searchParams.get('hours'));
      if (Number.isFinite(h) && h > 0) {
        hours = h;
      }
      for (const m of parsed.searchParams.getAll('recent_model')) {
        const trimmed = m.trim();
        if (trimmed && !seenModels.has(trimmed)) {
          seenModels.add(trimmed);
          models.push(trimmed);
        }
      }
    } catch {
      // ignore malformed URL
    }
  }

  let token = null;
  const authMatch = raw.match(
    /authorization\s*:\s*Bearer\s+([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+|[^\s'"`]+)/i
  );
  if (authMatch && authMatch[1]) {
    token = cleanBearerToken(authMatch[1]);
  }

  return { baseUrl, hours, models, token };
}

export const AR_TIER_META = {
  ok: { label: '可用' },
  warn: { label: '轻微异常' },
  degraded: { label: '明显异常' },
  severe: { label: '严重异常' },
  bad: { label: '完全不可用' },
  none: { label: '无调用' },
};

export const AR_STATUS_META = {
  operational: { label: '正常', badgeStatus: 'healthy', available: true },
  degraded: { label: '降级', badgeStatus: 'degraded', available: true },
  down: { label: '不可用', badgeStatus: 'down', available: false },
  no_traffic: { label: '无流量', badgeStatus: 'nodata', available: false },
};

const AR_TIER_TO_STATUS = {
  ok: 'operational',
  warn: 'degraded',
  degraded: 'degraded',
  severe: 'down',
  bad: 'down',
  none: 'no_traffic',
};

/**
 * Format AgentRouter success rate percentage with up to 2 decimal places.
 * @param {number|null|undefined} rate
 * @returns {string}
 */
export function formatArRate(rate) {
  if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) {
    return '--';
  }
  const n = Number(rate);
  if (Number.isInteger(n)) {
    return `${n}%`;
  }
  return `${Number(n.toFixed(2))}%`;
}

/**
 * Format heartbeat bucket duration in seconds into concise Chinese interval text.
 * @param {number|null|undefined} bucketSeconds
 * @returns {string}
 */
export function formatBucketDuration(bucketSeconds) {
  const sec = Math.round(Number(bucketSeconds));
  if (!Number.isFinite(sec) || sec <= 0) {
    return '--';
  }
  if (sec >= 3600 && sec % 3600 === 0) {
    return `${sec / 3600}小时`;
  }
  if (sec >= 60 && sec % 60 === 0) {
    return `${sec / 60}分钟`;
  }
  return `${sec}秒`;
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function toFiniteNumberOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function toPositiveNumberOrNull(raw) {
  const n = toFiniteNumberOrNull(raw);
  return n !== null && n > 0 ? n : null;
}

/**
 * Normalize `/api/user/model-status` response into deterministic AgentRouter UI data.
 * @param {object} rawJson
 */
export function normalizeAgentRouterModelStatus(rawJson) {
  const data = rawJson?.data && typeof rawJson.data === 'object' ? rawJson.data : {};
  const bucketSeconds = toPositiveNumberOrNull(data.bucket_seconds) || 1200;
  const windowHours = toPositiveNumberOrNull(data.window_hours) || 24;
  const generatedAt = parseTimestampMs(data.generated_at);

  const rawBanner = data.banner && typeof data.banner === 'object' ? data.banner : null;
  const bannerText = typeof rawBanner?.text === 'string' ? rawBanner.text.trim() : '';
  const banner = bannerText
    ? {
        level: ['ok', 'warn', 'bad'].includes(rawBanner.level) ? rawBanner.level : 'ok',
        text: bannerText,
      }
    : null;

  const rawModels = Array.isArray(data.models) ? data.models : [];
  const models = [];
  const counts = {
    total: 0,
    operational: 0,
    degraded: 0,
    down: 0,
    no_traffic: 0,
    available: 0,
    healthy: 0,
  };

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || item.model_name || '').trim();
    if (!name) continue;

    const heartbeat = Array.isArray(item.heartbeat)
      ? item.heartbeat.map((t) =>
          Object.prototype.hasOwnProperty.call(AR_TIER_META, t) ? t : 'none'
        )
      : [];
    const heartbeatStart = toPositiveNumberOrNull(item.heartbeat_start);
    const lastHeartbeatTier = heartbeat.length > 0 ? heartbeat[heartbeat.length - 1] : 'none';
    const currentTier = Object.prototype.hasOwnProperty.call(AR_TIER_META, item.current_tier)
      ? item.current_tier
      : lastHeartbeatTier;
    const status = Object.prototype.hasOwnProperty.call(AR_STATUS_META, item.status)
      ? item.status
      : AR_TIER_TO_STATUS[currentTier] || 'no_traffic';
    const apis = Array.isArray(item.apis)
      ? item.apis.map((a) => String(a || '').trim()).filter(Boolean)
      : [];
    const successRate24h = toFiniteNumberOrNull(item.success_rate_24h);
    const ttftP90Ms24h = toPositiveNumberOrNull(item.ttft_p90_ms_24h);
    const avgLatencyMs = toPositiveNumberOrNull(item.avg_latency_ms);
    const hasData = Boolean(
      status !== 'no_traffic' ||
        successRate24h !== null ||
        heartbeat.some((t) => t !== 'none')
    );

    models.push({
      name,
      status,
      currentTier,
      apis,
      successRate24h,
      ttftP90Ms24h,
      avgLatencyMs,
      heartbeatStart,
      heartbeat,
      hasData,
    });

    counts.total += 1;
    counts[status] += 1;
    if (AR_STATUS_META[status]?.available) {
      counts.available += 1;
    }
  }
  counts.healthy = counts.operational;

  const rawTiles = data.tiles && typeof data.tiles === 'object' ? data.tiles : {};
  const tiles = {
    successRate24h: toFiniteNumberOrNull(rawTiles.success_rate_24h),
    modelsUp: toFiniteNumberOrNull(rawTiles.models_up) ?? counts.available,
    modelsTotal: toFiniteNumberOrNull(rawTiles.models_total) ?? counts.total,
  };

  return {
    bucketSeconds,
    windowHours,
    generatedAt,
    banner,
    tiles,
    models,
    counts,
  };
}

/**
 * Filter and sort normalized AgentRouter model status entries for display.
 * @param {Array} items
 * @param {{ query?: string, filterBy?: string, sortBy?: string }} options
 */
export function filterAndSortAgentRouterModels(
  items,
  { query = '', filterBy = 'all', sortBy = 'default' } = {}
) {
  const q = String(query || '').trim().toLowerCase();
  const filtered = (Array.isArray(items) ? items : []).filter((item) => {
    if (q) {
      const nameMatch = item.name.toLowerCase().includes(q);
      const apiMatch =
        Array.isArray(item.apis) && item.apis.some((api) => api.toLowerCase().includes(q));
      if (!nameMatch && !apiMatch) return false;
    }
    if (filterBy === 'available') {
      return item.status === 'operational' || item.status === 'degraded';
    }
    if (filterBy === 'issue') {
      return item.status === 'down' || item.status === 'no_traffic';
    }
    return true;
  });

  if (sortBy === 'default') {
    return filtered;
  }

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sortBy === 'rate_desc') {
      const ra = a.successRate24h !== null ? a.successRate24h : -1;
      const rb = b.successRate24h !== null ? b.successRate24h : -1;
      if (rb !== ra) return rb - ra;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'rate_asc') {
      const ra = a.successRate24h !== null ? a.successRate24h : 999;
      const rb = b.successRate24h !== null ? b.successRate24h : 999;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'ttft_asc') {
      const ta =
        a.ttftP90Ms24h !== null && a.ttftP90Ms24h > 0
          ? a.ttftP90Ms24h
          : Number.POSITIVE_INFINITY;
      const tb =
        b.ttftP90Ms24h !== null && b.ttftP90Ms24h > 0
          ? b.ttftP90Ms24h
          : Number.POSITIVE_INFINITY;
      if (ta !== tb) return ta - tb;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'latency_asc') {
      const la =
        a.avgLatencyMs !== null && a.avgLatencyMs > 0
          ? a.avgLatencyMs
          : Number.POSITIVE_INFINITY;
      const lb =
        b.avgLatencyMs !== null && b.avgLatencyMs > 0
          ? b.avgLatencyMs
          : Number.POSITIVE_INFINITY;
      if (la !== lb) return la - lb;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'name_asc') {
      return a.name.localeCompare(b.name);
    }
    return 0;
  });
  return sorted;
}
