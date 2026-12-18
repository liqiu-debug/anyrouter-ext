/** Manifest V3 Service Worker: manages config, cache, badge, site-visit linkage, and API requests. */

import {
  AGENTROUTER_WAF_COOLDOWN_MS,
  ALARM_NAME,
  DEFAULT_AGENTROUTER_BASE_URL,
  DEFAULT_CONFIG,
  DEFAULT_MODELS,
  DEFAULT_QUOTA_PER_UNIT,
  HOURS_OPTIONS,
  SITE_IDS,
  STORAGE_KEYS,
} from './constants.js';
import {
  ApiError,
  clearSessionAuth,
  fetchCatalogModels,
  fetchCheckinStatus,
  fetchPerfMetrics,
  hasRefreshCookie,
  inspectAuthStatus,
  isSilentVisitActive,
  performCheckin,
  refreshAccessToken,
} from './api.js';
import {
  fetchAgentRouterModelStatus,
  fetchAgentRouterUserSelf,
  hasAgentRouterSessionCookie,
  inspectAgentRouterAuthStatus,
  isAgentRouterSilentSyncActive,
  isValidAgentRouterRewardDelta,
  notifyAgentRouterUserSynced,
  reloginAgentRouterViaOAuth,
  resolveAgentRouterOAuthProvider,
} from './agentrouter_api.js';
import {
  getContextCookieStoreId,
  getScopedStorageKey,
  resolveIncognitoContext,
  setIncognitoContext,
} from './incognito.js';
import {
  cleanBearerToken,
  formatQuotaUsd,
  getLocalDateStr,
  isCookieDomainMatchingBase,
  isUrlMatchingBase,
  normalizeBaseUrl,
} from './status.js';

let checkinInFlight = null;
let linkageTimer = null;
let linkageInFlight = null;
let linkagePending = false;
let lastLinkageMetricsAt = 0;

let agentRouterCheckinInFlight = null;
let agentRouterModelStatusInFlight = null;
let arLinkageTimer = null;
let arLinkageInFlight = null;
let arLinkagePending = false;
let lastArLinkageModelStatusAt = 0;

const INCOGNITO_ACCOUNT_DEFAULTS = {
  authMode: 'auto',
  manualToken: '',
  agentrouterAuthMode: 'auto',
  agentrouterApiUser: '',
  agentrouterAccessToken: '',
  agentrouterOauthProvider: 'auto',
};

async function getStateStorage() {
  const isIncognito = await resolveIncognitoContext();
  return {
    storage: isIncognito ? chrome.storage.session : chrome.storage.local,
    isIncognito,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw || {}) };
  merged.activeSite =
    merged.activeSite === SITE_IDS.AGENTROUTER ? SITE_IDS.AGENTROUTER : SITE_IDS.ANYROUTER;

  try {
    merged.baseUrl = normalizeBaseUrl(merged.baseUrl);
  } catch {
    merged.baseUrl = DEFAULT_CONFIG.baseUrl;
  }
  const hours = Number(merged.hours);
  merged.hours = HOURS_OPTIONS.includes(hours) ? hours : DEFAULT_CONFIG.hours;

  if (Array.isArray(merged.selectedModels)) {
    const seen = new Set();
    const cleaned = [];
    for (const m of merged.selectedModels) {
      const s = String(m || '').trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        cleaned.push(s);
      }
    }
    merged.selectedModels = cleaned;
  } else {
    merged.selectedModels = [...DEFAULT_MODELS];
  }

  merged.authMode = merged.authMode === 'manual' ? 'manual' : 'auto';
  merged.manualToken = cleanBearerToken(merged.manualToken);
  merged.showExtraModels = Boolean(merged.showExtraModels);
  merged.badgeEnabled = merged.badgeEnabled !== false;

  const mins = Number(merged.autoRefreshMinutes);
  merged.autoRefreshMinutes = [0, 1, 5, 15].includes(mins) ? mins : 0;

  if (!['custom', 'rate_desc', 'rate_asc', 'latency_asc', 'name_asc'].includes(merged.sortBy)) {
    merged.sortBy = 'custom';
  }
  if (!['all', 'available', 'issue'].includes(merged.filterBy)) {
    merged.filterBy = 'all';
  }

  merged.autoCheckinOnVisit = merged.autoCheckinOnVisit !== false;
  merged.checkinNotifyEnabled = merged.checkinNotifyEnabled !== false;

  try {
    merged.agentrouterBaseUrl = normalizeBaseUrl(merged.agentrouterBaseUrl);
  } catch {
    merged.agentrouterBaseUrl = DEFAULT_AGENTROUTER_BASE_URL;
  }
  merged.agentrouterAuthMode = merged.agentrouterAuthMode === 'token' ? 'token' : 'auto';
  merged.agentrouterApiUser = String(merged.agentrouterApiUser || '').trim();
  merged.agentrouterAccessToken = cleanBearerToken(merged.agentrouterAccessToken);
  merged.agentrouterAutoCheckin = merged.agentrouterAutoCheckin !== false;
  const oauthPref = String(merged.agentrouterOauthProvider || 'auto').trim();
  merged.agentrouterOauthProvider = ['auto', 'github', 'linuxdo', 'none'].includes(oauthPref)
    ? oauthPref
    : 'auto';
  if (!['all', 'available', 'issue'].includes(merged.agentrouterFilterBy)) {
    merged.agentrouterFilterBy = 'all';
  }
  if (
    !['default', 'rate_desc', 'rate_asc', 'ttft_asc', 'latency_asc', 'name_asc'].includes(
      merged.agentrouterSortBy
    )
  ) {
    merged.agentrouterSortBy = 'default';
  }
  return merged;
}

async function getConfig() {
  const { storage, isIncognito } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CONFIG);
  if (isIncognito) {
    const sessionRes = await storage.get(key);
    if (sessionRes?.[key]) {
      return sanitizeConfig(sessionRes[key]);
    }
    const localRes = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
    const basePrefs = localRes?.[STORAGE_KEYS.CONFIG] || {};
    const seeded = sanitizeConfig({
      ...basePrefs,
      ...INCOGNITO_ACCOUNT_DEFAULTS,
    });
    await storage.set({ [key]: seeded });
    return seeded;
  }
  const res = await storage.get(key);
  return sanitizeConfig(res?.[key]);
}

async function getCheckinState(baseUrl) {
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CHECKIN_STATE);
  const res = await storage.get(key);
  const state = res?.[key];
  if (!state || (baseUrl && state.baseUrl && state.baseUrl !== baseUrl)) {
    return {
      baseUrl: baseUrl || DEFAULT_CONFIG.baseUrl,
      lastStatus: null,
      quotaPerUnit: null,
      lastSuccessDate: null,
      lastAutoError: null,
      lastAutoErrorDate: null,
      lastAutoRunAt: null,
    };
  }
  return state;
}

async function updateCheckinState(baseUrl, patch) {
  const current = await getCheckinState(baseUrl);
  const next = { ...current, baseUrl, ...patch };
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CHECKIN_STATE);
  await storage.set({ [key]: next });
  return next;
}

async function getAgentRouterState(baseUrl) {
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.AGENTROUTER_STATE);
  const res = await storage.get(key);
  const state = res?.[key];
  if (!state || (baseUrl && state.baseUrl && state.baseUrl !== baseUrl)) {
    return {
      baseUrl: baseUrl || DEFAULT_AGENTROUTER_BASE_URL,
      quotaPerUnit: null,
      user: null,
      lastCheckedAt: null,
      lastSuccessDate: null,
      todayRewardQuota: 0,
      todayBaselineDate: null,
      todayBaselineTotal: null,
      lastReloginAt: null,
      lastReloginAttemptDate: null,
      lastOauthProvider: null,
      lastWafAt: null,
      records: [],
      lastError: null,
      lastErrorDate: null,
      lastAutoRunAt: null,
    };
  }
  return {
    ...state,
    records: Array.isArray(state.records) ? state.records : [],
  };
}

async function updateAgentRouterState(baseUrl, patch) {
  const current = await getAgentRouterState(baseUrl);
  const next = { ...current, baseUrl, ...patch };
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.AGENTROUTER_STATE);
  await storage.set({ [key]: next });
  return next;
}

async function syncAutoRefreshAlarm(config) {
  try {
    await chrome.alarms.clear(ALARM_NAME);
    if (config.autoRefreshMinutes > 0) {
      await chrome.alarms.create(ALARM_NAME, {
        periodInMinutes: config.autoRefreshMinutes,
      });
    }
  } catch {
    // ignore
  }
}

async function saveConfig(partial) {
  const prev = await getConfig();
  const next = sanitizeConfig({ ...prev, ...(partial || {}) });
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CONFIG);
  await storage.set({ [key]: next });
  if (prev.baseUrl !== next.baseUrl || (prev.authMode !== next.authMode && next.authMode === 'manual')) {
    await clearSessionAuth();
  }
  await syncAutoRefreshAlarm(next);
  const [checkinState, agentrouterState] = await Promise.all([
    getCheckinState(next.baseUrl),
    getAgentRouterState(next.agentrouterBaseUrl),
  ]);
  return { next, checkinState, agentrouterState };
}

async function getCache() {
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CACHE);
  const res = await storage.get(key);
  return (
    res?.[key] || {
      metrics: null,
      fetchedAt: null,
      baseUrl: null,
      catalogModels: [],
    }
  );
}

async function updateCache(patch) {
  const current = await getCache();
  const next = { ...current, ...patch };
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.CACHE);
  await storage.set({ [key]: next });
  return next;
}

async function getAgentRouterCache() {
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.AGENTROUTER_CACHE);
  const res = await storage.get(key);
  return (
    res?.[key] || {
      modelStatus: null,
      fetchedAt: null,
      baseUrl: null,
    }
  );
}

async function updateAgentRouterCache(patch) {
  const current = await getAgentRouterCache();
  const next = { ...current, ...patch };
  const { storage } = await getStateStorage();
  const key = await getScopedStorageKey(STORAGE_KEYS.AGENTROUTER_CACHE);
  await storage.set({ [key]: next });
  return next;
}

async function getActiveSiteBadgeData(config) {
  if (config?.activeSite === SITE_IDS.AGENTROUTER) {
    const arCache = await getAgentRouterCache();
    return arCache.modelStatus && arCache.baseUrl === config.agentrouterBaseUrl
      ? arCache.modelStatus
      : null;
  }
  const cache = await getCache();
  return cache.metrics && cache.baseUrl === config.baseUrl ? cache.metrics : null;
}

let globalBadgeCleared = false;
let currentBadgeSpec = null;

/**
 * 清空 Chromium 全局/默认角标与标题，避免全局 Action 状态从普通窗口泄漏到无痕窗口。
 */
async function clearGlobalActionBadge({ force = false } = {}) {
  if (!force && globalBadgeCleared) return;
  globalBadgeCleared = true;
  try {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: 'AnyRouter 模型状态' });
  } catch {
    // ignore
  }
}

function computeBadgeSpec(config, normalizedStatus, isIncognito) {
  const isAr = config?.activeSite === SITE_IDS.AGENTROUTER;
  const siteName = isAr ? 'AgentRouter 模型状态' : 'AnyRouter 模型状态';
  const baseTitle = isIncognito ? `${siteName}（无痕）` : siteName;
  if (!config.badgeEnabled || !normalizedStatus?.counts) {
    return { text: '', color: null, title: baseTitle, isIncognito };
  }

  const { available, total, healthy } = normalizedStatus.counts;
  if (total === 0) {
    const emptyReason = isAr ? '暂无模型状态数据' : '尚未选择监控模型';
    return { text: '', color: null, title: `${baseTitle}：${emptyReason}`, isIncognito };
  }

  const badgeText = total <= 9 ? `${available}/${total}` : `${available}`;
  let color = '#10b981';
  if (available === 0) {
    color = '#ef4444';
  } else if (healthy === 0 || available < Math.ceil(total * 0.4)) {
    color = '#f59e0b';
  }

  return {
    text: badgeText,
    color,
    title: `${baseTitle}：可用 ${available} / ${total} 个（正常 ${healthy} 个）`,
    isIncognito,
  };
}

async function applyBadgeSpecToTabId(tabId, spec) {
  if (typeof tabId !== 'number' || !spec) return;
  try {
    if (spec.text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: spec.color });
      await chrome.action.setBadgeText({ tabId, text: spec.text });
      await chrome.action.setTitle({ tabId, title: spec.title });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
      await chrome.action.setTitle({ tabId, title: spec.title });
    }
  } catch {
    // ignore closed/transient tab errors
  }
}

async function updateActionBadge(config, normalizedMetrics) {
  try {
    const isIncognito = await resolveIncognitoContext();
    await clearGlobalActionBadge();
    currentBadgeSpec = computeBadgeSpec(config, normalizedMetrics, isIncognito);
    const tabs = await chrome.tabs.query({});
    const matching = (Array.isArray(tabs) ? tabs : []).filter(
      (t) =>
        typeof t?.id === 'number' &&
        (typeof t.incognito !== 'boolean' || t.incognito === isIncognito)
    );
    await Promise.all(matching.map((t) => applyBadgeSpecToTabId(t.id, currentBadgeSpec)));
  } catch {
    // ignore
  }
}

async function syncActionBadgeForTab(tabId, tab = null) {
  if (typeof tabId !== 'number') return;
  try {
    const isIncognito = await resolveIncognitoContext();
    if (tab && typeof tab.incognito === 'boolean' && tab.incognito !== isIncognito) {
      return;
    }
    if (!currentBadgeSpec) {
      const config = await getConfig();
      const badgeData = await getActiveSiteBadgeData(config);
      await clearGlobalActionBadge();
      currentBadgeSpec = computeBadgeSpec(config, badgeData, isIncognito);
    }
    await applyBadgeSpecToTabId(tabId, currentBadgeSpec);
  } catch {
    // ignore
  }
}

function sendCheckinNotification(config, title, message) {
  if (!config.checkinNotifyEnabled || !chrome.notifications) return;
  try {
    chrome.notifications.create(`anyrouter_checkin_${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
    });
  } catch {
    // ignore notification errors
  }
}

function broadcastDataUpdated(payload) {
  try {
    chrome.runtime
      .sendMessage({
        type: 'DATA_UPDATED',
        ...payload,
      })
      .catch(() => {});
  } catch {
    // popup not open; ignore
  }
}

async function runFetchMetrics(config) {
  try {
    const metrics = await fetchPerfMetrics(config);
    const fetchedAt = Date.now();
    await updateCache({
      metrics,
      fetchedAt,
      baseUrl: config.baseUrl,
    });
    if (config.activeSite === SITE_IDS.ANYROUTER) {
      await updateActionBadge(config, metrics);
    }
    const authStatus = await inspectAuthStatus(config);
    return { ok: true, data: metrics, fetchedAt, authStatus };
  } catch (err) {
    if (
      config.activeSite === SITE_IDS.ANYROUTER &&
      err instanceof ApiError &&
      (err.code === 'NOT_LOGGED_IN' ||
        err.code === 'MISSING_TOKEN' ||
        err.code === 'TOKEN_INVALID')
    ) {
      await updateActionBadge(config, null);
    }
    const authStatus = await inspectAuthStatus(config);
    if (err instanceof ApiError) {
      return {
        ok: false,
        errorCode: err.code,
        message: err.message,
        authStatus,
      };
    }
    return {
      ok: false,
      errorCode: 'UNKNOWN_ERROR',
      message: err?.message || '未知错误',
      authStatus,
    };
  }
}

async function runFetchCheckinStatus(config) {
  const prevState = await getCheckinState(config.baseUrl);
  const status = await fetchCheckinStatus(config, {
    quotaPerUnit: prevState.quotaPerUnit,
  });
  const today = getLocalDateStr();
  const patch = {
    lastStatus: status,
    quotaPerUnit: status.quotaPerUnit,
  };
  if (status.checkedInToday) {
    patch.lastSuccessDate = today;
    patch.lastAutoError = null;
  }
  const nextState = await updateCheckinState(config.baseUrl, patch);
  return { checkinState: nextState };
}

async function executeCheckinFlow(config, { isAuto = false, skipPreCheck = false } = {}) {
  if (checkinInFlight) {
    return checkinInFlight;
  }

  checkinInFlight = (async () => {
    const today = getLocalDateStr();
    const prevState = await getCheckinState(config.baseUrl);

    if (isAuto && !skipPreCheck) {
      const preStatus = await fetchCheckinStatus(config, {
        quotaPerUnit: prevState.quotaPerUnit,
      });
      if (preStatus.enabled === false) {
        const syncedState = await updateCheckinState(config.baseUrl, {
          lastStatus: preStatus,
          quotaPerUnit: preStatus.quotaPerUnit,
          lastAutoError: null,
          lastAutoRunAt: Date.now(),
        });
        return {
          ok: true,
          alreadyCheckedIn: false,
          disabled: true,
          quotaAwarded: 0,
          checkinState: syncedState,
        };
      }
      if (preStatus.checkedInToday) {
        const syncedState = await updateCheckinState(config.baseUrl, {
          lastStatus: preStatus,
          quotaPerUnit: preStatus.quotaPerUnit,
          lastSuccessDate: today,
          lastAutoError: null,
          lastAutoRunAt: Date.now(),
        });
        return {
          ok: true,
          alreadyCheckedIn: true,
          quotaAwarded: preStatus.todayQuotaAwarded,
          checkinState: syncedState,
        };
      }
    }

    const result = await performCheckin(config);
    const updatedStatus = await fetchCheckinStatus(config, {
      quotaPerUnit: prevState.quotaPerUnit,
    });
    const awarded = result.quotaAwarded || updatedStatus.todayQuotaAwarded || 0;
    const nextState = await updateCheckinState(config.baseUrl, {
      lastStatus: updatedStatus,
      quotaPerUnit: updatedStatus.quotaPerUnit,
      lastSuccessDate: today,
      lastAutoError: null,
      lastAutoRunAt: isAuto ? Date.now() : prevState.lastAutoRunAt,
    });

    if (isAuto && !result.alreadyCheckedIn) {
      const rewardText =
        awarded > 0 ? `，获得奖励 ${formatQuotaUsd(awarded, updatedStatus.quotaPerUnit)}` : '';
      sendCheckinNotification(config, 'AnyRouter 自动签到成功', `今日已完成自动签到${rewardText}`);
    }

    return {
      ok: true,
      alreadyCheckedIn: result.alreadyCheckedIn,
      quotaAwarded: awarded,
      checkinState: nextState,
    };
  })().finally(() => {
    checkinInFlight = null;
  });

  return checkinInFlight;
}

/**
 * 在开启自动签到且今日尚未签到时尝试为 AnyRouter 执行自动签到，
 * 供弹窗打开/刷新、站点访问联动与后台定时巡检共用，并跳过同日 Turnstile 重复报错。
 */
async function maybeAutoCheckinAnyRouter(config, { preFetchedStatus = null } = {}) {
  let checkinState = await getCheckinState(config.baseUrl);
  if (!config.autoCheckinOnVisit) {
    return { triggered: false, skippedReason: 'DISABLED_BY_USER', checkinState };
  }

  if (!preFetchedStatus) {
    if (config.authMode === 'auto') {
      const { hasRefresh } = await hasRefreshCookie(config.baseUrl);
      if (!hasRefresh) {
        return { triggered: false, skippedReason: 'NO_AUTH', checkinState };
      }
    } else if (!config.manualToken) {
      return { triggered: false, skippedReason: 'NO_AUTH', checkinState };
    }
  }

  const today = getLocalDateStr();
  const statusObj = preFetchedStatus || checkinState.lastStatus;

  if (statusObj?.todayDate === today && statusObj?.enabled === false) {
    return { triggered: false, skippedReason: 'SITE_DISABLED', checkinState };
  }

  const checkedToday =
    checkinState.lastSuccessDate === today ||
    (statusObj?.todayDate === today && Boolean(statusObj?.checkedInToday));
  if (checkedToday) {
    return { triggered: false, alreadyCheckedIn: true, checkinState };
  }

  if (
    checkinState.lastAutoErrorDate === today &&
    checkinState.lastAutoError?.startsWith('TURNSTILE_REQUIRED:')
  ) {
    return { triggered: false, skippedReason: 'TURNSTILE_REQUIRED', checkinState };
  }

  try {
    const res = await executeCheckinFlow(config, {
      isAuto: true,
      skipPreCheck: Boolean(preFetchedStatus),
    });
    const nextState = res?.checkinState || checkinState;
    if (res?.disabled) {
      return {
        triggered: false,
        stateUpdated: true,
        skippedReason: 'SITE_DISABLED',
        checkinState: nextState,
      };
    }
    if (res?.alreadyCheckedIn) {
      return {
        triggered: false,
        stateUpdated: true,
        alreadyCheckedIn: true,
        quotaAwarded: res?.quotaAwarded || 0,
        checkinState: nextState,
      };
    }
    return {
      triggered: true,
      autoCheckedIn: true,
      quotaAwarded: res?.quotaAwarded || 0,
      checkinState: nextState,
    };
  } catch (err) {
    const errCode = err instanceof ApiError ? err.code : 'UNKNOWN_ERROR';
    const errMsg = err?.message || '自动签到失败';
    if (errCode !== 'WAF_CHALLENGE') {
      checkinState = await updateCheckinState(config.baseUrl, {
        lastAutoError: `${errCode}:${errMsg}`,
        lastAutoErrorDate: today,
        lastAutoRunAt: Date.now(),
      });
    }
    return {
      triggered: true,
      autoCheckedIn: false,
      errorCode: errCode,
      error: errMsg,
      checkinState,
    };
  }
}

async function runSiteLinkage() {
  if (linkageInFlight) {
    linkagePending = true;
    return linkageInFlight;
  }

  linkageInFlight = (async () => {
    const config = await getConfig();
    if (config.authMode === 'auto') {
      const { hasRefresh } = await hasRefreshCookie(config.baseUrl);
      if (!hasRefresh) {
        return;
      }
    } else if (!config.manualToken) {
      return;
    }

    const nowMs = Date.now();
    let metricsResult = null;
    if (nowMs - lastLinkageMetricsAt >= 10_000) {
      metricsResult = await runFetchMetrics(config);
      if (metricsResult?.ok) {
        lastLinkageMetricsAt = Date.now();
      }
    }

    const today = getLocalDateStr(nowMs);
    const autoRes = await maybeAutoCheckinAnyRouter(config);
    let checkinState = autoRes.checkinState;

    if (!autoRes.autoCheckedIn && (!checkinState.lastStatus || checkinState.lastStatus.todayDate !== today)) {
      try {
        const synced = await runFetchCheckinStatus(config);
        checkinState = synced.checkinState;
      } catch {
        // ignore passive sync errors
      }
    }

    const authStatus = metricsResult?.authStatus || (await inspectAuthStatus(config));
    const payload = {
      checkinState,
      authStatus,
    };
    if (metricsResult?.ok) {
      payload.metrics = metricsResult.data;
      payload.fetchedAt = metricsResult.fetchedAt;
    }
    broadcastDataUpdated(payload);
  })().finally(() => {
    linkageInFlight = null;
    if (linkagePending) {
      linkagePending = false;
      scheduleSiteLinkage();
    }
  });

  return linkageInFlight;
}

function scheduleSiteLinkage() {
  clearTimeout(linkageTimer);
  linkageTimer = setTimeout(() => {
    linkageTimer = null;
    runSiteLinkage();
  }, 1200);
}

function computeVerifiedRewardDelta({
  currentTotal,
  prevTotal = null,
  baselineTotal = null,
  wasCheckedToday = false,
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
}) {
  const cur = Number(currentTotal);
  if (!Number.isFinite(cur) || cur <= 0) return 0;

  const candidates = [];
  if (baselineTotal !== null && Number.isFinite(Number(baselineTotal)) && Number(baselineTotal) > 0) {
    const diff = cur - Number(baselineTotal);
    if (diff > 0) candidates.push(diff);
  }
  if (!wasCheckedToday && prevTotal !== null && Number.isFinite(Number(prevTotal)) && Number(prevTotal) > 0) {
    const diff = cur - Number(prevTotal);
    if (diff > 0) candidates.push(diff);
  }

  const valid = candidates.filter((d) => isValidAgentRouterRewardDelta(d, quotaPerUnit));
  return valid.length > 0 ? Math.max(...valid) : 0;
}

async function executeAgentRouterCheckin(
  config,
  { isAuto = false, mode = 'auto', interactive = false } = {}
) {
  if (agentRouterCheckinInFlight) {
    return agentRouterCheckinInFlight;
  }

  agentRouterCheckinInFlight = (async () => {
    const baseUrl = config.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL;
    const prevState = await getAgentRouterState(baseUrl);
    const today = getLocalDateStr();
    const effectiveMode = mode === 'checkin' ? 'checkin' : mode === 'sync' ? 'sync' : 'auto';
    const wasCheckedToday = prevState.lastSuccessDate === today;

    const prevTotal = prevState.user
      ? (Number(prevState.user.quota) || 0) + (Number(prevState.user.usedQuota) || 0)
      : null;
    const hasValidTodayBaseline =
      prevState.todayBaselineDate === today &&
      prevState.todayBaselineTotal !== null &&
      Number.isFinite(Number(prevState.todayBaselineTotal)) &&
      Number(prevState.todayBaselineTotal) > 0;
    const effectiveBaseline = hasValidTodayBaseline
      ? Number(prevState.todayBaselineTotal)
      : prevTotal !== null && prevTotal > 0
      ? prevTotal
      : null;

    let effectiveConfig = config;
    const syncUserHandler = async (syncedId) => {
      if (syncedId && effectiveConfig.agentrouterApiUser !== syncedId) {
        const saved = await saveConfig({ agentrouterApiUser: syncedId });
        effectiveConfig = saved.next;
      }
    };

    const firstUser = await fetchAgentRouterUserSelf(effectiveConfig, {
      quotaPerUnit: prevState.quotaPerUnit,
      onSyncedApiUser: syncUserHandler,
    });

    if (firstUser.id && !effectiveConfig.agentrouterApiUser) {
      const saved = await saveConfig({ agentrouterApiUser: firstUser.id });
      effectiveConfig = saved.next;
    }

    const beforeTotal = (Number(firstUser.quota) || 0) + (Number(firstUser.usedQuota) || 0);
    const nextBaselineTotal = hasValidTodayBaseline
      ? Number(prevState.todayBaselineTotal)
      : beforeTotal > 0
      ? beforeTotal
      : null;
    const verifiedIncrease = computeVerifiedRewardDelta({
      currentTotal: beforeTotal,
      prevTotal,
      baselineTotal: effectiveBaseline,
      wasCheckedToday,
      quotaPerUnit: firstUser.quotaPerUnit,
    });

    const recordMap = new Map();
    for (const r of prevState.records || []) {
      if (r && typeof r.checkin_date === 'string') {
        recordMap.set(r.checkin_date, r);
      }
    }

    // 仅当当日余额增长符合每日签到奖励区间（$20~$30，典型 $25）时才认定为已入账签到
    if (verifiedIncrease > 0) {
      const todayRewardQuota = wasCheckedToday
        ? Math.max(Number(prevState.todayRewardQuota) || 0, verifiedIncrease)
        : verifiedIncrease;
      const existingTodayRec = recordMap.get(today) || {};
      recordMap.set(today, {
        ...existingTodayRec,
        checkin_date: today,
        quota_awarded: todayRewardQuota,
        quota: firstUser.quota,
        used_quota: firstUser.usedQuota,
        triggered_at: Date.now(),
      });
      const records = Array.from(recordMap.values())
        .sort((a, b) => a.checkin_date.localeCompare(b.checkin_date))
        .slice(-90);
      const nextState = await updateAgentRouterState(baseUrl, {
        user: firstUser,
        quotaPerUnit: firstUser.quotaPerUnit,
        lastCheckedAt: Date.now(),
        lastSuccessDate: today,
        todayBaselineDate: today,
        todayBaselineTotal: nextBaselineTotal,
        todayRewardQuota,
        records,
        lastError: null,
        lastErrorDate: null,
        lastWafAt: null,
        lastAutoRunAt: isAuto ? Date.now() : prevState.lastAutoRunAt,
      });
      if (isAuto && !wasCheckedToday) {
        sendCheckinNotification(
          effectiveConfig,
          'AgentRouter 自动签到完成',
          `检测到今日额度到账 +${formatQuotaUsd(todayRewardQuota, firstUser.quotaPerUnit)}`
        );
      }
      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, nextState);
      return {
        ok: true,
        checkedInToday: true,
        alreadyCheckedIn: wasCheckedToday,
        detectedReward: true,
        rewardVerified: true,
        quotaAwarded: todayRewardQuota,
        agentrouterState: nextState,
        agentrouterAuthStatus,
        config: effectiveConfig,
      };
    }

    const wafCooling = Boolean(
      prevState.lastWafAt && Date.now() - Number(prevState.lastWafAt) < AGENTROUTER_WAF_COOLDOWN_MS
    );
    const attemptedReloginToday = prevState.lastReloginAttemptDate === today;
    const skippedInteractionToday =
      prevState.lastErrorDate === today &&
      prevState.lastError?.startsWith('OAUTH_INTERACTION_REQUIRED:');
    const skipAutoRelogin =
      isAuto &&
      effectiveMode === 'auto' &&
      (wafCooling || attemptedReloginToday || skippedInteractionToday);

    const persistSyncOnly = async ({ preserveError = false } = {}) => {
      const patch = {
        user: firstUser,
        quotaPerUnit: firstUser.quotaPerUnit,
        lastCheckedAt: Date.now(),
        todayBaselineDate: today,
        todayBaselineTotal: nextBaselineTotal,
        lastWafAt: null,
      };
      if (!preserveError) {
        patch.lastError = null;
        patch.lastErrorDate = null;
      }
      const nextState = await updateAgentRouterState(baseUrl, patch);
      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, nextState);
      return {
        ok: true,
        checkedInToday: wasCheckedToday,
        alreadyCheckedIn: wasCheckedToday,
        syncedOnly: true,
        quotaAwarded: wasCheckedToday ? Number(prevState.todayRewardQuota) || 0 : 0,
        agentrouterState: nextState,
        agentrouterAuthStatus,
        config: effectiveConfig,
      };
    };

    if (
      effectiveMode === 'sync' ||
      (effectiveMode === 'auto' && (wasCheckedToday || !effectiveConfig.agentrouterAutoCheckin)) ||
      skipAutoRelogin
    ) {
      return persistSyncOnly({ preserveError: isAuto && skippedInteractionToday });
    }

    if (effectiveConfig.agentrouterAuthMode === 'token') {
      await persistSyncOnly();
      if (effectiveMode === 'checkin') {
        throw new ApiError(
          'OAUTH_REQUIRES_COOKIE',
          'Access Token 模式不支持自动退出重登，请切换为自动 Cookie 模式或在官网重新登录'
        );
      }
      return persistSyncOnly();
    }

    const provider = resolveAgentRouterOAuthProvider(effectiveConfig, firstUser);
    if (!provider) {
      await persistSyncOnly();
      if (effectiveMode === 'checkin') {
        throw new ApiError(
          'OAUTH_PROVIDER_REQUIRED',
          '未识别到 GitHub / Linux.do 绑定，请在设置中选择 OAuth 登录方式或手动在官网退出重登'
        );
      }
      return persistSyncOnly();
    }

    // 先保存当前用户基线与绑定信息，即使 OAuth 中断也能看到账号诊断
    await updateAgentRouterState(baseUrl, {
      user: firstUser,
      quotaPerUnit: firstUser.quotaPerUnit,
      lastCheckedAt: Date.now(),
      todayBaselineDate: today,
      todayBaselineTotal: nextBaselineTotal,
      lastWafAt: null,
    });

    try {
      await reloginAgentRouterViaOAuth(effectiveConfig, {
        provider,
        interactive: !isAuto && interactive,
      });
    } catch (oauthErr) {
      const oauthCode = oauthErr instanceof ApiError ? oauthErr.code : 'UNKNOWN_ERROR';
      if (oauthCode === 'OAUTH_INTERACTION_REQUIRED' || oauthCode === 'OAUTH_CANCELLED') {
        await updateAgentRouterState(baseUrl, {
          lastReloginAttemptDate: today,
          lastWafAt: null,
        });
      }
      throw oauthErr;
    }

    await sleep(800);
    let finalUser;
    try {
      finalUser = await fetchAgentRouterUserSelf(effectiveConfig, {
        quotaPerUnit: firstUser.quotaPerUnit,
        onSyncedApiUser: syncUserHandler,
      });
    } catch (postErr) {
      const postCode = postErr instanceof ApiError ? postErr.code : 'UNKNOWN_ERROR';
      await updateAgentRouterState(baseUrl, {
        lastReloginAt: Date.now(),
        lastReloginAttemptDate: today,
        lastOauthProvider: provider,
        ...(postCode === 'WAF_CHALLENGE' ? { lastWafAt: Date.now() } : {}),
      });
      throw postErr;
    }

    if (finalUser.id && !effectiveConfig.agentrouterApiUser) {
      const saved = await saveConfig({ agentrouterApiUser: finalUser.id });
      effectiveConfig = saved.next;
    }

    const afterTotal = (Number(finalUser.quota) || 0) + (Number(finalUser.usedQuota) || 0);
    const reloginDelta = computeVerifiedRewardDelta({
      currentTotal: afterTotal,
      prevTotal: beforeTotal > 0 ? beforeTotal : prevTotal,
      baselineTotal: nextBaselineTotal,
      wasCheckedToday,
      quotaPerUnit: finalUser.quotaPerUnit,
    });
    const rewardVerified = reloginDelta > 0;

    if (!rewardVerified) {
      const updatedBaseline = afterTotal > 0 ? afterTotal : nextBaselineTotal;
      const nextState = await updateAgentRouterState(baseUrl, {
        user: finalUser,
        quotaPerUnit: finalUser.quotaPerUnit,
        lastCheckedAt: Date.now(),
        todayBaselineDate: today,
        todayBaselineTotal: updatedBaseline,
        lastReloginAt: Date.now(),
        lastReloginAttemptDate: today,
        lastOauthProvider: provider,
        lastError: null,
        lastErrorDate: null,
        lastWafAt: null,
        lastAutoRunAt: isAuto ? Date.now() : prevState.lastAutoRunAt,
      });
      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, nextState);
      return {
        ok: true,
        checkedInToday: wasCheckedToday,
        alreadyCheckedIn: wasCheckedToday,
        reloggedIn: true,
        rewardVerified: false,
        provider,
        quotaAwarded: 0,
        message: '已完成 OAuth 重登，但余额未增加 $25（可能今日已领过或站点尚未入账，请在控制台核对）',
        agentrouterState: nextState,
        agentrouterAuthStatus,
        config: effectiveConfig,
      };
    }

    const todayRewardQuota = wasCheckedToday
      ? Math.max(Number(prevState.todayRewardQuota) || 0, reloginDelta)
      : reloginDelta;

    recordMap.set(today, {
      checkin_date: today,
      quota_awarded: todayRewardQuota,
      quota: finalUser.quota,
      used_quota: finalUser.usedQuota,
      triggered_at: Date.now(),
      relogin: true,
      provider,
    });
    const records = Array.from(recordMap.values())
      .sort((a, b) => a.checkin_date.localeCompare(b.checkin_date))
      .slice(-90);

    const nextState = await updateAgentRouterState(baseUrl, {
      user: finalUser,
      quotaPerUnit: finalUser.quotaPerUnit,
      lastCheckedAt: Date.now(),
      lastSuccessDate: today,
      todayBaselineDate: today,
      todayBaselineTotal: nextBaselineTotal,
      todayRewardQuota,
      lastReloginAt: Date.now(),
      lastReloginAttemptDate: today,
      lastOauthProvider: provider,
      records,
      lastError: null,
      lastErrorDate: null,
      lastWafAt: null,
      lastAutoRunAt: isAuto ? Date.now() : prevState.lastAutoRunAt,
    });

    if (isAuto && !wasCheckedToday) {
      sendCheckinNotification(
        effectiveConfig,
        'AgentRouter 自动重登签到完成',
        `今日已完成重登签到，到账 ${formatQuotaUsd(todayRewardQuota, finalUser.quotaPerUnit)}`
      );
    }

    const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, nextState);
    return {
      ok: true,
      checkedInToday: true,
      alreadyCheckedIn: false,
      reloggedIn: true,
      rewardVerified: true,
      provider,
      quotaAwarded: todayRewardQuota,
      agentrouterState: nextState,
      agentrouterAuthStatus,
      config: effectiveConfig,
    };
  })().finally(() => {
    agentRouterCheckinInFlight = null;
  });

  return agentRouterCheckinInFlight;
}

async function runFetchAgentRouterModelStatus(config, { allowSilentUserSync = true } = {}) {
  if (agentRouterModelStatusInFlight) {
    return agentRouterModelStatusInFlight;
  }

  agentRouterModelStatusInFlight = (async () => {
    let effectiveConfig = config;
    const baseUrl = effectiveConfig.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL;
    let arState = await getAgentRouterState(baseUrl);

    const syncUserHandler = async (syncedId) => {
      if (syncedId && effectiveConfig.agentrouterApiUser !== syncedId) {
        const saved = await saveConfig({ agentrouterApiUser: syncedId });
        effectiveConfig = saved.next;
      }
    };

    try {
      const modelStatus = await fetchAgentRouterModelStatus(effectiveConfig, {
        quotaPerUnit: arState.quotaPerUnit,
        onSyncedApiUser: syncUserHandler,
        allowSilentUserSync,
      });
      const fetchedAt = Date.now();
      await updateAgentRouterCache({
        modelStatus,
        fetchedAt,
        baseUrl: effectiveConfig.agentrouterBaseUrl,
      });

      const statePatch = {};
      if (arState.lastWafAt) {
        statePatch.lastWafAt = null;
      }
      if (
        arState.lastError?.startsWith('WAF_CHALLENGE:') ||
        arState.lastError?.startsWith('MISSING_API_USER:')
      ) {
        statePatch.lastError = null;
        statePatch.lastErrorDate = null;
      }
      if (Object.keys(statePatch).length > 0) {
        arState = await updateAgentRouterState(effectiveConfig.agentrouterBaseUrl, statePatch);
      }

      if (effectiveConfig.activeSite === SITE_IDS.AGENTROUTER) {
        await updateActionBadge(effectiveConfig, modelStatus);
      }

      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, arState);
      return {
        ok: true,
        data: modelStatus,
        fetchedAt,
        agentrouterState: arState,
        agentrouterAuthStatus,
        config: effectiveConfig,
      };
    } catch (err) {
      const errCode = err instanceof ApiError ? err.code : 'UNKNOWN_ERROR';
      const errMsg = err?.message || '获取 AgentRouter 模型状态失败';
      const today = getLocalDateStr();

      if (errCode === 'WAF_CHALLENGE') {
        arState = await updateAgentRouterState(effectiveConfig.agentrouterBaseUrl, {
          lastWafAt: Date.now(),
          lastError: `${errCode}:${errMsg}`,
          lastErrorDate: today,
        });
      } else if (
        effectiveConfig.activeSite === SITE_IDS.AGENTROUTER &&
        (errCode === 'NOT_LOGGED_IN' ||
          errCode === 'MISSING_TOKEN' ||
          errCode === 'TOKEN_INVALID')
      ) {
        await updateActionBadge(effectiveConfig, null);
      }

      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, arState);
      return {
        ok: false,
        errorCode: errCode,
        message: errMsg,
        agentrouterState: arState,
        agentrouterAuthStatus,
      };
    }
  })().finally(() => {
    agentRouterModelStatusInFlight = null;
  });

  return agentRouterModelStatusInFlight;
}

/**
 * 在开启 AgentRouter 自动签到且今日尚未签到时尝试触发重登签到，
 * 并在 WAF 冷却或同日已尝试重登后自动退避。
 */
async function maybeAutoCheckinAgentRouter(config, { fromAlarm = false } = {}) {
  let latestConfig = config;
  let arState = await getAgentRouterState(latestConfig.agentrouterBaseUrl);

  if (!latestConfig.agentrouterAutoCheckin) {
    return {
      triggered: false,
      skippedReason: 'DISABLED_BY_USER',
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  if (latestConfig.agentrouterAuthMode === 'token') {
    if (!latestConfig.agentrouterAccessToken) {
      return {
        triggered: false,
        skippedReason: 'NO_AUTH',
        agentrouterState: arState,
        config: latestConfig,
      };
    }
  } else {
    const { hasSessionCookie } = await hasAgentRouterSessionCookie(latestConfig.agentrouterBaseUrl);
    if (!hasSessionCookie) {
      return {
        triggered: false,
        skippedReason: 'NO_AUTH',
        agentrouterState: arState,
        config: latestConfig,
      };
    }
  }

  const today = getLocalDateStr();
  if (arState.lastSuccessDate === today) {
    return {
      triggered: false,
      alreadyCheckedIn: true,
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  if (arState.lastReloginAttemptDate === today) {
    return {
      triggered: false,
      skippedReason: 'ALREADY_ATTEMPTED_TODAY',
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  if (arState.lastWafAt && Date.now() - Number(arState.lastWafAt) < AGENTROUTER_WAF_COOLDOWN_MS) {
    return {
      triggered: false,
      skippedReason: 'WAF_COOLDOWN',
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  if (
    arState.lastErrorDate === today &&
    arState.lastError?.startsWith('OAUTH_INTERACTION_REQUIRED:')
  ) {
    return {
      triggered: false,
      skippedReason: 'OAUTH_INTERACTION_REQUIRED',
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  if (
    fromAlarm &&
    arState.lastErrorDate === today &&
    arState.lastError?.startsWith('MISSING_API_USER:')
  ) {
    return {
      triggered: false,
      skippedReason: 'MISSING_API_USER',
      agentrouterState: arState,
      config: latestConfig,
    };
  }

  try {
    const res = await executeAgentRouterCheckin(latestConfig, {
      isAuto: true,
      mode: 'auto',
      interactive: false,
    });
    if (res?.agentrouterState) arState = res.agentrouterState;
    if (res?.config) latestConfig = res.config;
    return {
      triggered: Boolean(res?.reloggedIn || res?.detectedReward),
      autoCheckedIn: Boolean(res?.rewardVerified),
      alreadyCheckedIn: Boolean(res?.alreadyCheckedIn),
      quotaAwarded: Number(res?.quotaAwarded) || 0,
      agentrouterState: arState,
      config: latestConfig,
    };
  } catch (err) {
    const errCode = err instanceof ApiError ? err.code : 'UNKNOWN_ERROR';
    const errMsg = err?.message || '自动签到失败';
    arState = await updateAgentRouterState(latestConfig.agentrouterBaseUrl, {
      lastError: `${errCode}:${errMsg}`,
      lastErrorDate: today,
      lastAutoRunAt: Date.now(),
      ...(errCode === 'WAF_CHALLENGE' ? { lastWafAt: Date.now() } : {}),
    });
    return {
      triggered: true,
      autoCheckedIn: false,
      errorCode: errCode,
      error: errMsg,
      agentrouterState: arState,
      config: latestConfig,
    };
  }
}

async function runAgentRouterLinkage() {
  if (arLinkageInFlight) {
    arLinkagePending = true;
    return arLinkageInFlight;
  }

  arLinkageInFlight = (async () => {
    const config = await getConfig();
    const arRes = await maybeAutoCheckinAgentRouter(config);
    if (arRes.skippedReason === 'NO_AUTH') {
      return;
    }

    let latestConfig = arRes.config || config;
    let arState = arRes.agentrouterState;
    let agentrouterAuthStatus = await inspectAgentRouterAuthStatus(latestConfig, arState);

    let modelRes = null;
    const nowMs = Date.now();
    if (arRes.errorCode !== 'WAF_CHALLENGE' && nowMs - lastArLinkageModelStatusAt >= 10_000) {
      modelRes = await runFetchAgentRouterModelStatus(latestConfig, {
        allowSilentUserSync: true,
      });
      if (modelRes?.ok) {
        lastArLinkageModelStatusAt = Date.now();
        if (modelRes.config) latestConfig = modelRes.config;
        if (modelRes.agentrouterState) arState = modelRes.agentrouterState;
        if (modelRes.agentrouterAuthStatus) {
          agentrouterAuthStatus = modelRes.agentrouterAuthStatus;
        }
      }
    }

    const payload = {
      agentrouterState: arState,
      agentrouterAuthStatus,
      config: latestConfig,
    };
    if (modelRes?.ok) {
      payload.agentrouterModelStatus = modelRes.data;
      payload.agentrouterModelFetchedAt = modelRes.fetchedAt;
    }
    broadcastDataUpdated(payload);
  })().finally(() => {
    arLinkageInFlight = null;
    if (arLinkagePending) {
      arLinkagePending = false;
      scheduleAgentRouterLinkage();
    }
  });

  return arLinkageInFlight;
}

function scheduleAgentRouterLinkage() {
  clearTimeout(arLinkageTimer);
  arLinkageTimer = setTimeout(() => {
    arLinkageTimer = null;
    runAgentRouterLinkage();
  }, 1200);
}

chrome.runtime.onInstalled.addListener(async () => {
  await clearGlobalActionBadge({ force: true });
  if (await resolveIncognitoContext()) return;
  const existing = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const config = sanitizeConfig(existing?.[STORAGE_KEYS.CONFIG]);
  await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: config });
  await syncAutoRefreshAlarm(config);
  const badgeData = await getActiveSiteBadgeData(config);
  await updateActionBadge(config, badgeData);
});

chrome.runtime.onStartup.addListener(async () => {
  await clearGlobalActionBadge({ force: true });
  const config = await getConfig();
  await syncAutoRefreshAlarm(config);
  const badgeData = await getActiveSiteBadgeData(config);
  await updateActionBadge(config, badgeData);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name === ALARM_NAME) {
    const config = await getConfig();
    const metricsRes = await runFetchMetrics(config);
    const anyRes = await maybeAutoCheckinAnyRouter(config);

    if (anyRes.triggered || anyRes.stateUpdated) {
      const payload = {};
      if (metricsRes?.ok) {
        payload.metrics = metricsRes.data;
        payload.fetchedAt = metricsRes.fetchedAt;
      }
      payload.checkinState = anyRes.checkinState;
      payload.authStatus = await inspectAuthStatus(config);
      broadcastDataUpdated(payload);
    }

    const arState = await getAgentRouterState(config.agentrouterBaseUrl);
    const wafCooling = Boolean(
      arState.lastWafAt && Date.now() - Number(arState.lastWafAt) < AGENTROUTER_WAF_COOLDOWN_MS
    );
    if (!wafCooling) {
      let hasHeadlessArCreds = false;
      if (config.agentrouterAuthMode === 'token') {
        hasHeadlessArCreds = Boolean(config.agentrouterAccessToken);
      } else if (config.agentrouterApiUser) {
        const { hasSessionCookie } = await hasAgentRouterSessionCookie(config.agentrouterBaseUrl);
        hasHeadlessArCreds = hasSessionCookie;
      }

      if (hasHeadlessArCreds) {
        const modelRes = await runFetchAgentRouterModelStatus(config, {
          allowSilentUserSync: false,
        });
        if (modelRes?.ok) {
          broadcastDataUpdated({
            agentrouterModelStatus: modelRes.data,
            agentrouterModelFetchedAt: modelRes.fetchedAt,
            agentrouterState: modelRes.agentrouterState,
            agentrouterAuthStatus: modelRes.agentrouterAuthStatus,
            config: modelRes.config,
          });
        }
      }
    }
  }
});

chrome.tabs.onCreated?.addListener((tab) => {
  if (typeof tab?.id === 'number') {
    return syncActionBadgeForTab(tab.id, tab);
  }
});

chrome.tabs.onActivated?.addListener((activeInfo) => {
  if (typeof activeInfo?.tabId === 'number') {
    return syncActionBadgeForTab(activeInfo.tabId);
  }
});

chrome.tabs.onReplaced?.addListener((addedTabId) => {
  if (typeof addedTabId === 'number') {
    return syncActionBadgeForTab(addedTabId);
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const isIncognito = await resolveIncognitoContext();
  if (tab && typeof tab.incognito === 'boolean' && tab.incognito !== isIncognito) {
    return;
  }
  if (
    changeInfo?.status === 'loading' ||
    changeInfo?.status === 'complete' ||
    typeof changeInfo?.url === 'string'
  ) {
    await syncActionBadgeForTab(tabId, tab);
  }
  if (isSilentVisitActive() || isAgentRouterSilentSyncActive()) return;
  if (changeInfo?.status !== 'complete' || !tab?.url) return;
  const config = await getConfig();
  if (isUrlMatchingBase(tab.url, config.baseUrl)) {
    scheduleSiteLinkage();
  }
  if (isUrlMatchingBase(tab.url, config.agentrouterBaseUrl)) {
    try {
      const path = new URL(tab.url).pathname;
      if (!path.startsWith('/login') && !path.startsWith('/oauth/')) {
        scheduleAgentRouterLinkage();
      }
    } catch {
      // ignore invalid URL
    }
  }
});

chrome.cookies.onChanged.addListener(async (changeInfo) => {
  if (isSilentVisitActive() || isAgentRouterSilentSyncActive()) return;
  if (changeInfo?.removed || changeInfo?.cookie?.name !== 'acw_sc__v2') return;
  const expectedStoreId = await getContextCookieStoreId();
  if (expectedStoreId && changeInfo?.cookie?.storeId && changeInfo.cookie.storeId !== expectedStoreId) {
    return;
  }
  const config = await getConfig();
  if (isCookieDomainMatchingBase(changeInfo.cookie.domain, config.baseUrl)) {
    scheduleSiteLinkage();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (typeof message?.__incognito === 'boolean') {
      setIncognitoContext(message.__incognito);
    } else if (typeof _sender?.tab?.incognito === 'boolean') {
      setIncognitoContext(_sender.tab.incognito);
    }

    const type = message?.type;

    if (type === 'GET_INITIAL_STATE') {
      const config = await getConfig();
      const [
        cache,
        agentrouterCache,
        checkinState,
        authStatus,
        agentrouterState,
        isIncognito,
      ] = await Promise.all([
        getCache(),
        getAgentRouterCache(),
        getCheckinState(config.baseUrl),
        inspectAuthStatus(config),
        getAgentRouterState(config.agentrouterBaseUrl),
        resolveIncognitoContext(),
      ]);
      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(config, agentrouterState);
      const validMetricsCache =
        cache.metrics && cache.baseUrl === config.baseUrl ? cache : null;
      const validArCache =
        agentrouterCache.modelStatus &&
        agentrouterCache.baseUrl === config.agentrouterBaseUrl
          ? agentrouterCache
          : null;
      const badgeData =
        config.activeSite === SITE_IDS.AGENTROUTER
          ? validArCache?.modelStatus || null
          : validMetricsCache?.metrics || null;
      await updateActionBadge(config, badgeData);
      sendResponse({
        ok: true,
        isIncognito,
        config,
        cache: {
          metrics: validMetricsCache?.metrics || null,
          fetchedAt: validMetricsCache?.fetchedAt || null,
          catalogModels: cache.catalogModels || [],
        },
        agentrouterCache: {
          modelStatus: validArCache?.modelStatus || null,
          fetchedAt: validArCache?.fetchedAt || null,
        },
        checkinState,
        authStatus,
        agentrouterState,
        agentrouterAuthStatus,
      });
      return;
    }

    if (type === 'FETCH_METRICS') {
      const config = await getConfig();
      const result = await runFetchMetrics(config);
      sendResponse(result);
      return;
    }

    if (type === 'FETCH_CATALOG') {
      const config = await getConfig();
      try {
        const catalogModels = await fetchCatalogModels(config);
        await updateCache({ catalogModels });
        const authStatus = await inspectAuthStatus(config);
        sendResponse({ ok: true, catalogModels, authStatus });
      } catch (err) {
        const authStatus = await inspectAuthStatus(config);
        sendResponse({
          ok: false,
          errorCode: err instanceof ApiError ? err.code : 'API_ERROR',
          message: err?.message || '获取站点模型列表失败',
          authStatus,
        });
      }
      return;
    }

    if (type === 'FETCH_CHECKIN_STATUS') {
      const config = await getConfig();
      try {
        const fetched = await runFetchCheckinStatus(config);
        let finalState = fetched.checkinState;
        let autoCheckedIn = false;
        let quotaAwarded = 0;
        let autoCheckinError = null;

        if (message?.autoCheckin !== false) {
          const autoRes = await maybeAutoCheckinAnyRouter(config, {
            preFetchedStatus: finalState?.lastStatus || null,
          });
          if (autoRes?.checkinState) {
            finalState = autoRes.checkinState;
          }
          autoCheckedIn = Boolean(autoRes?.autoCheckedIn);
          quotaAwarded = Number(autoRes?.quotaAwarded) || 0;
          if (autoRes?.error) {
            autoCheckinError = autoRes.error;
          }
        }

        const authStatus = await inspectAuthStatus(config);
        sendResponse({
          ok: true,
          checkinState: finalState,
          authStatus,
          autoCheckedIn,
          quotaAwarded,
          autoCheckinError,
        });
      } catch (err) {
        const authStatus = await inspectAuthStatus(config);
        sendResponse({
          ok: false,
          errorCode: err instanceof ApiError ? err.code : 'API_ERROR',
          message: err?.message || '获取签到状态失败',
          authStatus,
        });
      }
      return;
    }

    if (type === 'DO_CHECKIN') {
      const config = await getConfig();
      try {
        const res = await executeCheckinFlow(config, { isAuto: false });
        const authStatus = await inspectAuthStatus(config);
        sendResponse({ ...res, authStatus });
      } catch (err) {
        const authStatus = await inspectAuthStatus(config);
        sendResponse({
          ok: false,
          errorCode: err instanceof ApiError ? err.code : 'API_ERROR',
          message: err?.message || '签到失败',
          authStatus,
        });
      }
      return;
    }

    if (type === 'SAVE_CONFIG') {
      const { next, checkinState, agentrouterState } = await saveConfig(message?.config || {});
      if (!next.badgeEnabled) {
        await updateActionBadge(next, null);
      } else {
        const badgeData = await getActiveSiteBadgeData(next);
        await updateActionBadge(next, badgeData);
      }
      const [authStatus, agentrouterAuthStatus] = await Promise.all([
        inspectAuthStatus(next),
        inspectAgentRouterAuthStatus(next, agentrouterState),
      ]);
      sendResponse({
        ok: true,
        config: next,
        checkinState,
        authStatus,
        agentrouterState,
        agentrouterAuthStatus,
      });
      return;
    }

    if (type === 'FETCH_AGENTROUTER_MODEL_STATUS') {
      const config = await getConfig();
      const result = await runFetchAgentRouterModelStatus(config);
      sendResponse(result);
      return;
    }

    if (type === 'AGENTROUTER_CHECKIN') {
      const config = await getConfig();
      const isAuto = Boolean(message?.isAuto);
      const mode = message?.mode || (isAuto ? 'auto' : 'sync');
      const interactive = Boolean(message?.interactive);
      try {
        const res = await executeAgentRouterCheckin(config, {
          isAuto,
          mode,
          interactive,
        });
        sendResponse(res);
      } catch (err) {
        const errCode = err instanceof ApiError ? err.code : 'API_ERROR';
        const errMsg = err?.message || 'AgentRouter 获取用户信息或签到失败';
        const today = getLocalDateStr();
        let arState;
        if (errCode === 'WAF_CHALLENGE') {
          arState = await updateAgentRouterState(config.agentrouterBaseUrl, {
            lastWafAt: Date.now(),
            lastError: `${errCode}:${errMsg}`,
            lastErrorDate: today,
            ...(isAuto ? { lastAutoRunAt: Date.now() } : {}),
          });
        } else if (isAuto) {
          arState = await updateAgentRouterState(config.agentrouterBaseUrl, {
            lastError: `${errCode}:${errMsg}`,
            lastErrorDate: today,
            lastAutoRunAt: Date.now(),
          });
        } else {
          arState = await getAgentRouterState(config.agentrouterBaseUrl);
        }
        const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(config, arState);
        sendResponse({
          ok: false,
          errorCode: errCode,
          message: errMsg,
          agentrouterState: arState,
          agentrouterAuthStatus,
        });
      }
      return;
    }

    if (type === 'AGENTROUTER_SYNC_USER') {
      const apiUser = String(message?.apiUser || '').trim();
      if (/^\d+$/.test(apiUser) && Number(apiUser) > 0) {
        const config = await getConfig();
        const origin = typeof message?.origin === 'string' ? message.origin : '';
        if (!origin || origin === config.agentrouterBaseUrl) {
          let latestConfig = config;
          if (config.agentrouterApiUser !== apiUser) {
            const saved = await saveConfig({ agentrouterApiUser: apiUser });
            latestConfig = saved.next;
          }
          notifyAgentRouterUserSynced(origin || latestConfig.agentrouterBaseUrl, apiUser);

          const up =
            message?.userProfile && typeof message.userProfile === 'object'
              ? message.userProfile
              : null;
          if (up && !isAgentRouterSilentSyncActive()) {
            const today = getLocalDateStr();
            const prevState = await getAgentRouterState(latestConfig.agentrouterBaseUrl);
            const wasCheckedToday = prevState.lastSuccessDate === today;
            const unit = Number(prevState.quotaPerUnit) > 0 ? Number(prevState.quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT;
            const pageUser = {
              id: apiUser,
              username: String(up.username || prevState.user?.username || ''),
              displayName: String(up.displayName || prevState.user?.displayName || apiUser),
              group: String(up.group || prevState.user?.group || ''),
              quota: Number(up.quota) || 0,
              usedQuota: Number(up.usedQuota) || 0,
              requestCount: Number(up.requestCount) || 0,
              quotaPerUnit: unit,
              githubId: String(up.githubId || '').trim(),
              linuxdoId: String(up.linuxdoId || '').trim(),
            };
            const pageTotal = pageUser.quota + pageUser.usedQuota;

            if (pageTotal > 0) {
              const prevTotal = prevState.user
                ? (Number(prevState.user.quota) || 0) + (Number(prevState.user.usedQuota) || 0)
                : null;
              const hasValidTodayBaseline =
                prevState.todayBaselineDate === today &&
                prevState.todayBaselineTotal !== null &&
                Number.isFinite(Number(prevState.todayBaselineTotal)) &&
                Number(prevState.todayBaselineTotal) > 0;
              const effectiveBaseline = hasValidTodayBaseline
                ? Number(prevState.todayBaselineTotal)
                : prevTotal !== null && prevTotal > 0
                ? prevTotal
                : null;
              const nextBaselineTotal = hasValidTodayBaseline
                ? Number(prevState.todayBaselineTotal)
                : pageTotal;

              const verifiedDelta = computeVerifiedRewardDelta({
                currentTotal: pageTotal,
                prevTotal,
                baselineTotal: effectiveBaseline,
                wasCheckedToday,
                quotaPerUnit: unit,
              });

              const patch = {
                user: pageUser,
                quotaPerUnit: unit,
                lastCheckedAt: Date.now(),
                todayBaselineDate: today,
                todayBaselineTotal: nextBaselineTotal,
                lastWafAt: null,
              };
              if (
                prevState.lastError?.startsWith('WAF_CHALLENGE:') ||
                prevState.lastError?.startsWith('MISSING_API_USER:')
              ) {
                patch.lastError = null;
                patch.lastErrorDate = null;
              }
              if (verifiedDelta > 0) {
                const todayRewardQuota = wasCheckedToday
                  ? Math.max(Number(prevState.todayRewardQuota) || 0, verifiedDelta)
                  : verifiedDelta;
                const recordMap = new Map();
                for (const r of prevState.records || []) {
                  if (r && typeof r.checkin_date === 'string') {
                    recordMap.set(r.checkin_date, r);
                  }
                }
                const existingRec = recordMap.get(today) || {};
                recordMap.set(today, {
                  ...existingRec,
                  checkin_date: today,
                  quota_awarded: todayRewardQuota,
                  quota: pageUser.quota,
                  used_quota: pageUser.usedQuota,
                  triggered_at: Date.now(),
                });
                patch.lastSuccessDate = today;
                patch.todayRewardQuota = todayRewardQuota;
                patch.records = Array.from(recordMap.values())
                  .sort((a, b) => a.checkin_date.localeCompare(b.checkin_date))
                  .slice(-90);
                patch.lastError = null;
                patch.lastErrorDate = null;
              }

              const nextArState = await updateAgentRouterState(
                latestConfig.agentrouterBaseUrl,
                patch
              );
              const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(
                latestConfig,
                nextArState
              );
              broadcastDataUpdated({
                agentrouterState: nextArState,
                agentrouterAuthStatus,
                config: latestConfig,
              });
            }
          }
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (type === 'REFRESH_AUTH') {
      const config = await getConfig();
      try {
        await clearSessionAuth();
        await refreshAccessToken(config.baseUrl, { force: true });
        const authStatus = await inspectAuthStatus(config);
        sendResponse({ ok: true, authStatus });
      } catch (err) {
        const authStatus = await inspectAuthStatus(config);
        sendResponse({
          ok: false,
          errorCode: err instanceof ApiError ? err.code : 'AUTH_ERROR',
          message: err?.message || '刷新登录态失败',
          authStatus,
        });
      }
      return;
    }

    if (type === 'OPEN_URL') {
      const url = message?.url;
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        await chrome.tabs.create({ url });
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, errorCode: 'UNKNOWN_MESSAGE', message: '未知指令' });
  })().catch((err) => {
    sendResponse({
      ok: false,
      errorCode: 'INTERNAL_ERROR',
      message: err?.message || '后台处理异常',
    });
  });

  return true;
});
