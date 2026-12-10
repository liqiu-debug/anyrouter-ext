/** AnyRouter authentication & API client for extension background worker. */

import { DEFAULT_QUOTA_PER_UNIT, STORAGE_KEYS } from './constants.js';
import {
  getContextCookieStoreId,
  getScopedStorageKey,
  resolveIncognitoContext,
} from './incognito.js';
import {
  cleanBearerToken,
  decodeJwtPayload,
  getLocalDateStr,
  getLocalMonthStr,
  isCookieDomainMatchingBase,
  normalizeCheckinPayload,
  normalizeMetricsPayload,
} from './status.js';

export class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

const RACE_RETRY_DELAYS_MS = [250, 600, 1200];
const refreshInFlightByBase = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getSessionAuth(baseUrl) {
  try {
    const key = await getScopedStorageKey(STORAGE_KEYS.SESSION_AUTH);
    const res = await chrome.storage.session.get(key);
    const auth = res?.[key];
    if (!auth || auth.baseUrl !== baseUrl) {
      return null;
    }
    return auth;
  } catch {
    return null;
  }
}

async function setSessionAuth(auth) {
  try {
    const key = await getScopedStorageKey(STORAGE_KEYS.SESSION_AUTH);
    await chrome.storage.session.set({
      [key]: auth,
    });
  } catch {
    // ignore storage.session failure
  }
}

export async function clearSessionAuth() {
  try {
    const key = await getScopedStorageKey(STORAGE_KEYS.SESSION_AUTH);
    await chrome.storage.session.remove(key);
  } catch {
    // ignore
  }
}

async function getCookieValue(url, name) {
  try {
    const storeId = await getContextCookieStoreId();
    const details = storeId ? { url, name, storeId } : { url, name };
    const cookie = await chrome.cookies.get(details);
    return cookie ? cookie.value : null;
  } catch {
    return null;
  }
}

export async function hasRefreshCookie(baseUrl) {
  const refreshUrl = `${baseUrl}/api/user/auth/refresh`;
  const [refreshVal, sessionFlag] = await Promise.all([
    getCookieValue(refreshUrl, 'new_api_refresh'),
    getCookieValue(`${baseUrl}/`, 'new_api_has_session'),
  ]);
  return {
    hasRefresh: Boolean(refreshVal),
    hasSessionFlag: sessionFlag === '1',
  };
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) {
    return { isJson: false, data: null };
  }
  try {
    return { isJson: true, data: JSON.parse(text) };
  } catch {
    return { isJson: false, data: null };
  }
}

const silentVisitByBase = new Map();
const lastSilentPassAtByBase = new Map();

export function isSilentVisitActive() {
  return silentVisitByBase.size > 0;
}

function passWafSilently(
  baseUrl,
  {
    maxWaitMs = 15000,
    cookieSettleMs = 400,
    fallbackAfterFirstLoadMs = 4500,
    fallbackAfterSecondLoadMs = 500,
  } = {}
) {
  const existing = silentVisitByBase.get(baseUrl);
  if (existing) return existing;

  const task = (async () => {
    const [isIncog, expectedStoreId] = await Promise.all([
      resolveIncognitoContext(),
      getContextCookieStoreId(),
    ]);
    let winId = null;
    let targetTabId = null;
    let resolved = false;
    let acwUpdated = false;
    let completeCount = 0;
    let maxTimer = null;
    let finishTimer = null;
    let resolveWait;

    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });

    const cleanup = () => {
      clearTimeout(maxTimer);
      clearTimeout(finishTimer);
      chrome.cookies.onChanged.removeListener(onCookieChanged);
      chrome.tabs.onUpdated.removeListener(onTabUpdated);
      chrome.windows.onRemoved.removeListener(onWindowRemoved);
    };

    const finish = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolveWait();
    };

    const scheduleFinish = (delayMs) => {
      if (resolved) return;
      clearTimeout(finishTimer);
      finishTimer = setTimeout(finish, delayMs);
    };

    const onCookieChanged = (changeInfo) => {
      if (
        changeInfo?.removed ||
        changeInfo?.cookie?.name !== 'acw_sc__v2' ||
        !changeInfo?.cookie?.value
      ) {
        return;
      }
      if (expectedStoreId && changeInfo?.cookie?.storeId && changeInfo.cookie.storeId !== expectedStoreId) {
        return;
      }
      if (isCookieDomainMatchingBase(changeInfo.cookie.domain, baseUrl)) {
        acwUpdated = true;
        scheduleFinish(cookieSettleMs);
      }
    };

    const onTabUpdated = (id, info) => {
      if (resolved || acwUpdated) return;
      if (targetTabId !== null && id === targetTabId && info?.status === 'complete') {
        completeCount += 1;
        if (completeCount === 1) {
          scheduleFinish(fallbackAfterFirstLoadMs);
        } else {
          scheduleFinish(fallbackAfterSecondLoadMs);
        }
      }
    };

    const onWindowRemoved = (removedId) => {
      if (winId !== null && removedId === winId) {
        finish();
      }
    };

    chrome.cookies.onChanged.addListener(onCookieChanged);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    chrome.windows.onRemoved.addListener(onWindowRemoved);
    maxTimer = setTimeout(finish, maxWaitMs);

    try {
      // 注意：state 为 'minimized' 时不能同时传 focused 参数，否则 Chrome API 会报错
      const createOpts = {
        url: `${baseUrl}/pricing`,
        type: 'popup',
        state: 'minimized',
      };
      if (isIncog) {
        createOpts.incognito = true;
      }
      const win = await chrome.windows.create(createOpts);

      winId = win?.id ?? null;
      const tab = win?.tabs?.[0];
      targetTabId = tab?.id ?? null;

      if (!winId || !targetTabId) {
        finish();
        return;
      }

      if (!resolved && !acwUpdated && tab?.status === 'complete' && completeCount === 0) {
        completeCount = 1;
        scheduleFinish(fallbackAfterFirstLoadMs);
      }

      await waitPromise;
      lastSilentPassAtByBase.set(baseUrl, Date.now());
    } finally {
      cleanup();
      if (winId !== null) {
        await chrome.windows.remove(winId).catch(() => {});
      }
    }
  })().finally(() => {
    silentVisitByBase.delete(baseUrl);
  });

  silentVisitByBase.set(baseUrl, task);
  return task;
}

async function retryAfterSilentWafPass(baseUrl, reqStartAt) {
  if ((lastSilentPassAtByBase.get(baseUrl) || 0) >= reqStartAt) {
    return;
  }
  await passWafSilently(baseUrl);
}

async function doRefreshSequence(baseUrl) {
  const { hasRefresh } = await hasRefreshCookie(baseUrl);
  if (!hasRefresh) {
    await clearSessionAuth();
    throw new ApiError(
      'NOT_LOGGED_IN',
      '未检测到中转站登录态，请先在浏览器打开并登录中转站后重试',
      401
    );
  }

  let cached = await getSessionAuth(baseUrl);
  let expectedSid = cached?.sessionSid || null;
  let allowSessionMismatchRetry = true;
  let allowSilentVisitRetry = true;
  let raceAttempt = 0;

  while (true) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
    };
    if (expectedSid) {
      headers['X-Auth-Session'] = expectedSid;
    }

    const reqStartAt = Date.now();
    let response;
    try {
      response = await fetch(`${baseUrl}/api/user/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers,
      });
    } catch (err) {
      throw new ApiError('NETWORK_ERROR', `无法连接到中转站：${err?.message || '网络异常'}`);
    }

    const parsed = await parseJsonSafe(response);
    if (!parsed.isJson) {
      if (allowSilentVisitRetry) {
        allowSilentVisitRetry = false;
        await retryAfterSilentWafPass(baseUrl, reqStartAt);
        continue;
      }
      throw new ApiError(
        'WAF_CHALLENGE',
        '站点返回了安全校验页，请先在浏览器打开中转站完成验证后重试',
        response.status
      );
    }

    const body = parsed.data || {};
    const errCode = typeof body.code === 'string' ? body.code : '';
    const bundle = body.data;

    if (response.ok && body.success === true && bundle?.access_token) {
      const auth = {
        baseUrl,
        accessToken: bundle.access_token,
        accessExpiresAt: Number(bundle.access_expires_at) || 0,
        sessionSid: bundle.session?.sid || expectedSid || null,
        username: bundle.user?.username || bundle.user?.display_name || null,
        updatedAt: Date.now(),
      };
      await setSessionAuth(auth);
      return auth.accessToken;
    }

    if (response.status === 409 && errCode === 'AUTH_REFRESH_RACE') {
      const delay = RACE_RETRY_DELAYS_MS[raceAttempt];
      if (delay !== undefined) {
        raceAttempt += 1;
        await sleep(delay);
        continue;
      }
      await clearSessionAuth();
      throw new ApiError('AUTH_RACE', '登录态刷新冲突，请稍后重试', 409);
    }

    if (response.status === 409 && errCode === 'AUTH_SESSION_MISMATCH' && allowSessionMismatchRetry) {
      allowSessionMismatchRetry = false;
      expectedSid = null;
      await clearSessionAuth();
      continue;
    }

    if (response.status === 401) {
      await clearSessionAuth();
      throw new ApiError(
        'NOT_LOGGED_IN',
        '中转站登录态已过期或未登录，请打开站点重新登录后重试',
        401
      );
    }

    throw new ApiError(
      'API_ERROR',
      body.message || `刷新登录态失败 (HTTP ${response.status})`,
      response.status
    );
  }
}

export async function refreshAccessToken(baseUrl, { force = false } = {}) {
  const { hasRefresh } = await hasRefreshCookie(baseUrl);
  if (!hasRefresh) {
    await clearSessionAuth();
    throw new ApiError(
      'NOT_LOGGED_IN',
      '未检测到中转站登录态，请先在浏览器打开并登录中转站后重试',
      401
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!force) {
    const cached = await getSessionAuth(baseUrl);
    if (cached?.accessToken && cached.accessExpiresAt > nowSec + 60) {
      return cached.accessToken;
    }
  }

  let inFlight = refreshInFlightByBase.get(baseUrl);
  if (!inFlight) {
    inFlight = doRefreshSequence(baseUrl).finally(() => {
      refreshInFlightByBase.delete(baseUrl);
    });
    refreshInFlightByBase.set(baseUrl, inFlight);
  }
  return inFlight;
}

async function resolveAccessToken(config, { forceRefresh = false } = {}) {
  if (config.authMode === 'manual') {
    const token = cleanBearerToken(config.manualToken);
    if (!token) {
      throw new ApiError('MISSING_TOKEN', '当前为手动 Token 模式，请先在设置中填写 Bearer Token');
    }
    return token;
  }
  return refreshAccessToken(config.baseUrl, { force: forceRefresh });
}

async function authorizedRequestJson(
  config,
  pathWithQuery,
  { method = 'GET', allowSuccessFalse = false } = {}
) {
  let token = await resolveAccessToken(config, { forceRefresh: false });
  let allowSilentVisitRetry = true;
  let allowAuthRetry = true;

  while (true) {
    const reqStartAt = Date.now();
    let response;
    try {
      response = await fetch(`${config.baseUrl}${pathWithQuery}`, {
        method,
        credentials: 'include',
        cache: 'no-store',
        headers: {
          Accept: 'application/json, text/plain, */*',
          Authorization: `Bearer ${token}`,
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
      });
    } catch (err) {
      throw new ApiError('NETWORK_ERROR', `请求失败：${err?.message || '请检查网络连接'}`);
    }

    const parsed = await parseJsonSafe(response);
    if (!parsed.isJson) {
      if (allowSilentVisitRetry) {
        allowSilentVisitRetry = false;
        await retryAfterSilentWafPass(config.baseUrl, reqStartAt);
        continue;
      }
      throw new ApiError(
        'WAF_CHALLENGE',
        '站点返回了安全校验页，请先在浏览器打开中转站完成验证后重试',
        response.status
      );
    }

    const json = parsed.data || {};
    if (response.status === 401) {
      if (config.authMode === 'auto' && allowAuthRetry) {
        allowAuthRetry = false;
        await clearSessionAuth();
        token = await refreshAccessToken(config.baseUrl, { force: true });
        continue;
      }
      if (config.authMode === 'manual') {
        throw new ApiError(
          'TOKEN_INVALID',
          '手动填写的 Bearer Token 已过期或无效，请在设置中更新或切换为自动模式',
          401
        );
      }
      throw new ApiError('NOT_LOGGED_IN', '登录态验证失败，请重新登录中转站后重试', 401);
    }

    if (!response.ok) {
      throw new ApiError(
        'API_ERROR',
        json.message || `接口请求失败 (HTTP ${response.status})`,
        response.status
      );
    }

    if (json.success === false && !allowSuccessFalse) {
      throw new ApiError(
        'API_ERROR',
        json.message || '接口返回失败',
        response.status
      );
    }

    return json;
  }
}

function authorizedGetJson(config, pathWithQuery) {
  return authorizedRequestJson(config, pathWithQuery, { method: 'GET' });
}

/**
 * Fetch and normalize `/api/perf-metrics/summary`.
 * Omit `recent_model` query params so the server honors the requested `hours` window accurately.
 * @param {object} config
 */
export async function fetchPerfMetrics(config) {
  const hours = Number(config.hours) || 24;
  const params = new URLSearchParams();
  params.set('hours', String(hours));
  const rawJson = await authorizedGetJson(config, `/api/perf-metrics/summary?${params.toString()}`);
  return normalizeMetricsPayload(
    rawJson,
    config.selectedModels || [],
    Boolean(config.showExtraModels),
    hours
  );
}

/**
 * Fetch available model catalog from `/api/pricing`.
 * @param {object} config
 */
export async function fetchCatalogModels(config) {
  const json = await authorizedGetJson(config, '/api/pricing');
  const rawItems = Array.isArray(json.data) ? json.data : [];
  const vendorsById = new Map();
  if (Array.isArray(json.vendors)) {
    for (const v of json.vendors) {
      if (v && v.id !== undefined) {
        vendorsById.set(v.id, v.name || v.key || '');
      }
    }
  }

  const orderMap = new Map();
  if (Array.isArray(json.model_order)) {
    json.model_order.forEach((name, idx) => orderMap.set(name, idx));
  }

  const dedup = new Map();
  for (const item of rawItems) {
    if (!item || typeof item.model_name !== 'string' || !item.model_name) continue;
    if (!dedup.has(item.model_name)) {
      dedup.set(item.model_name, {
        model_name: item.model_name,
        vendor: vendorsById.get(item.vendor_id) || item.owner_by || '',
      });
    }
  }

  const list = Array.from(dedup.values());
  list.sort((a, b) => {
    const oa = orderMap.has(a.model_name) ? orderMap.get(a.model_name) : Number.MAX_SAFE_INTEGER;
    const ob = orderMap.has(b.model_name) ? orderMap.get(b.model_name) : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return a.model_name.localeCompare(b.model_name);
  });

  return list;
}

/**
 * Query `/api/status` for `quota_per_unit` conversion factor, falling back safely to 500000.
 * @param {object} config
 * @returns {Promise<number>}
 */
async function fetchQuotaPerUnit(config) {
  try {
    const res = await fetch(`${config.baseUrl}/api/status`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    const parsed = await parseJsonSafe(res);
    const val = Number(parsed.data?.data?.quota_per_unit);
    if (Number.isFinite(val) && val > 0) {
      return val;
    }
  } catch {
    // fallback below
  }
  return DEFAULT_QUOTA_PER_UNIT;
}

/**
 * Fetch monthly check-in status from `/api/user/checkin?month=YYYY-MM`.
 * @param {object} config
 * @param {{ quotaPerUnit?: number }} options
 */
export async function fetchCheckinStatus(config, { quotaPerUnit } = {}) {
  const now = new Date();
  const targetMonth = getLocalMonthStr(now);
  const todayDate = getLocalDateStr(now);
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : await fetchQuotaPerUnit(config);
  const rawJson = await authorizedGetJson(
    config,
    `/api/user/checkin?month=${encodeURIComponent(targetMonth)}`
  );
  return normalizeCheckinPayload(rawJson, unit, todayDate);
}

/**
 * Perform daily check-in via `POST /api/user/checkin`.
 * @param {object} config
 */
export async function performCheckin(config) {
  const json = await authorizedRequestJson(config, '/api/user/checkin', {
    method: 'POST',
    allowSuccessFalse: true,
  });

  if (json.success === true) {
    return {
      alreadyCheckedIn: false,
      quotaAwarded: Number(json.data?.quota_awarded) || 0,
    };
  }

  const msg = String(json.message || '签到失败');
  if (/turnstile|captcha|人机|验证/i.test(msg)) {
    throw new ApiError('TURNSTILE_REQUIRED', '站点开启了人机验证，请打开中转站个人页手动签到');
  }
  if (/already|已签到|重复/i.test(msg)) {
    return {
      alreadyCheckedIn: true,
      quotaAwarded: 0,
    };
  }

  throw new ApiError('API_ERROR', msg);
}

/**
 * Collect authentication status diagnostics for UI display.
 * @param {object} config
 */
export async function inspectAuthStatus(config) {
  const { hasRefresh, hasSessionFlag } = await hasRefreshCookie(config.baseUrl);
  const sessionAuth = await getSessionAuth(config.baseUrl);

  let tokenExpiresAt = null;
  if (config.authMode === 'manual') {
    const payload = decodeJwtPayload(config.manualToken);
    tokenExpiresAt = payload?.exp ? Number(payload.exp) : null;
  } else if (sessionAuth?.accessExpiresAt) {
    tokenExpiresAt = Number(sessionAuth.accessExpiresAt);
  }

  return {
    hasRefreshCookie: hasRefresh,
    hasSessionFlag,
    tokenExpiresAt,
    username: sessionAuth?.username || null,
  };
}
