/** AgentRouter authentication & user profile/check-in API client. */

import { ApiError } from './api.js';
import { DEFAULT_AGENTROUTER_BASE_URL, DEFAULT_QUOTA_PER_UNIT } from './constants.js';
import { getContextCookieStoreId, resolveIncognitoContext } from './incognito.js';
import { cleanBearerToken, normalizeBaseUrl } from './status.js';

const silentSyncByBase = new Map();
const silentSyncWaitersByBase = new Map();
const lastSilentSyncAtByBase = new Map();

export function isAgentRouterSilentSyncActive() {
  return silentSyncByBase.size > 0;
}

export function notifyAgentRouterUserSynced(origin, apiUser) {
  if (!origin || !apiUser) return;
  let normalized;
  try {
    normalized = normalizeBaseUrl(origin);
  } catch {
    normalized = origin;
  }
  const waiters = silentSyncWaitersByBase.get(normalized);
  if (!waiters || waiters.size === 0) return;
  for (const cb of [...waiters]) {
    cb(String(apiUser).trim());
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

function syncAgentRouterUserSilently(
  baseUrl,
  { maxWaitMs = 15000, syncSettleMs = 250, fallbackAfterLoadMs = 2500 } = {}
) {
  const existing = silentSyncByBase.get(baseUrl);
  if (existing) return existing;

  const task = (async () => {
    let winId = null;
    let targetTabId = null;
    let resolved = false;
    let syncedApiUser = null;
    let maxTimer = null;
    let finishTimer = null;
    let resolveWait;

    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });

    const waiters = silentSyncWaitersByBase.get(baseUrl) || new Set();
    silentSyncWaitersByBase.set(baseUrl, waiters);

    const onSynced = (apiUser) => {
      if (resolved || !apiUser) return;
      syncedApiUser = apiUser;
      scheduleFinish(syncSettleMs);
    };

    const cleanup = () => {
      clearTimeout(maxTimer);
      clearTimeout(finishTimer);
      waiters.delete(onSynced);
      if (waiters.size === 0) {
        silentSyncWaitersByBase.delete(baseUrl);
      }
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

    const onTabUpdated = (id, info) => {
      if (resolved || syncedApiUser) return;
      if (targetTabId !== null && id === targetTabId && info?.status === 'complete') {
        scheduleFinish(fallbackAfterLoadMs);
      }
    };

    const onWindowRemoved = (removedId) => {
      if (winId !== null && removedId === winId) {
        finish();
      }
    };

    waiters.add(onSynced);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    chrome.windows.onRemoved.addListener(onWindowRemoved);
    maxTimer = setTimeout(finish, maxWaitMs);

    try {
      // 注意：state 为 'minimized' 时不能同时传 focused 参数，否则 Chrome API 会报错
      const createOpts = {
        url: `${baseUrl}/console`,
        type: 'popup',
        state: 'minimized',
      };
      if (await resolveIncognitoContext()) {
        createOpts.incognito = true;
      }
      const win = await chrome.windows.create(createOpts);

      winId = win?.id ?? null;
      const tab = win?.tabs?.[0];
      targetTabId = tab?.id ?? null;

      if (!winId || !targetTabId) {
        finish();
        return { apiUser: syncedApiUser };
      }

      if (!resolved && !syncedApiUser && tab?.status === 'complete') {
        scheduleFinish(fallbackAfterLoadMs);
      }

      await waitPromise;
      lastSilentSyncAtByBase.set(baseUrl, Date.now());
      return { apiUser: syncedApiUser };
    } finally {
      cleanup();
      if (winId !== null) {
        await chrome.windows.remove(winId).catch(() => {});
      }
    }
  })().finally(() => {
    silentSyncByBase.delete(baseUrl);
  });

  silentSyncByBase.set(baseUrl, task);
  return task;
}

/**
 * Check AgentRouter browser session and WAF (`acw_tc`) cookies.
 * @param {string} baseUrl
 */
export async function hasAgentRouterSessionCookie(baseUrl) {
  const origin = baseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  const [sessionVal, acwTcVal] = await Promise.all([
    getCookieValue(`${origin}/`, 'session'),
    getCookieValue(`${origin}/`, 'acw_tc'),
  ]);
  return {
    hasSessionCookie: Boolean(sessionVal),
    hasAcwTc: Boolean(acwTcVal),
  };
}

/**
 * Fetch `/api/status` to seed `acw_tc` cookie and read `quota_per_unit`.
 * @param {string} baseUrl
 * @returns {Promise<number>}
 */
export async function fetchAgentRouterStatus(baseUrl) {
  const origin = baseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  try {
    const res = await fetch(`${origin}/api/status`, {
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
 * Query `GET /api/user/self` on AgentRouter, which also triggers automatic daily check-in.
 * Automatically opens a minimized `/console` window once when `New-Api-User` or WAF state needs sync.
 * @param {object} config
 * @param {{ quotaPerUnit?: number|null, onSyncedApiUser?: (apiUser: string) => (void|Promise<void>) }} options
 */
export async function fetchAgentRouterUserSelf(config, { quotaPerUnit, onSyncedApiUser } = {}) {
  const baseUrl = config?.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  const { hasSessionCookie, hasAcwTc } = await hasAgentRouterSessionCookie(baseUrl);

  let resolvedUnit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : null;
  if (!hasAcwTc || !resolvedUnit) {
    resolvedUnit = await fetchAgentRouterStatus(baseUrl);
  }

  const authMode = config?.agentrouterAuthMode === 'token' ? 'token' : 'auto';
  let apiUser = String(config?.agentrouterApiUser || '').trim();
  const token = authMode === 'token' ? cleanBearerToken(config?.agentrouterAccessToken) : '';

  if (authMode === 'token' && !token) {
    throw new ApiError(
      'MISSING_TOKEN',
      '当前为手动 Access Token 模式，请先在设置中填写 AgentRouter Access Token'
    );
  }
  if (authMode === 'auto' && !hasSessionCookie) {
    throw new ApiError(
      'NOT_LOGGED_IN',
      '未检测到 AgentRouter 登录态，请先在浏览器打开并登录 agentrouter.org',
      401
    );
  }

  let allowSilentSyncRetry = true;

  if (authMode === 'auto' && !apiUser && allowSilentSyncRetry) {
    allowSilentSyncRetry = false;
    const syncRes = await syncAgentRouterUserSilently(baseUrl);
    if (syncRes?.apiUser) {
      apiUser = syncRes.apiUser;
      await onSyncedApiUser?.(apiUser);
    }
  }

  while (true) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Cache-Control': 'no-cache, no-store',
      Pragma: 'no-cache',
    };
    if (authMode === 'token') {
      headers.Authorization = `Bearer ${token}`;
      if (apiUser) {
        headers['New-Api-User'] = apiUser;
      }
    } else if (apiUser) {
      headers['New-Api-User'] = apiUser;
    }

    let response;
    try {
      response = await fetch(`${baseUrl}/api/user/self`, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers,
      });
    } catch (err) {
      throw new ApiError('NETWORK_ERROR', `无法连接到 AgentRouter：${err?.message || '网络异常'}`);
    }

    const parsed = await parseJsonSafe(response);
    if (!parsed.isJson) {
      if (allowSilentSyncRetry) {
        allowSilentSyncRetry = false;
        const syncRes = await syncAgentRouterUserSilently(baseUrl);
        if (syncRes?.apiUser && syncRes.apiUser !== apiUser) {
          apiUser = syncRes.apiUser;
          await onSyncedApiUser?.(apiUser);
        }
        continue;
      }
      throw new ApiError(
        'WAF_CHALLENGE',
        '站点返回了安全校验页，请先在浏览器打开 agentrouter.org 完成验证后重试',
        response.status
      );
    }

    const json = parsed.data || {};
    if (response.status === 401 || !response.ok || json.success === false) {
      const msg = String(json.message || '');
      const isApiUserIssue = /new-api-user|api-user|不匹配|mismatch/i.test(msg);

      if (authMode === 'auto' && allowSilentSyncRetry && (isApiUserIssue || response.status === 401)) {
        allowSilentSyncRetry = false;
        const syncRes = await syncAgentRouterUserSilently(baseUrl);
        if (syncRes?.apiUser && syncRes.apiUser !== apiUser) {
          apiUser = syncRes.apiUser;
          await onSyncedApiUser?.(apiUser);
          continue;
        }
      }

      if (isApiUserIssue || (authMode === 'auto' && !apiUser)) {
        throw new ApiError(
          'MISSING_API_USER',
          '缺少 New-Api-User 用户 ID，请打开一次 agentrouter.org 自动同步，或在设置中手动填写',
          response.status
        );
      }
      if (response.status === 401) {
        if (authMode === 'token') {
          throw new ApiError(
            'TOKEN_INVALID',
            '手动填写的 AgentRouter Access Token 已过期或无效，请在设置中更新',
            401
          );
        }
        throw new ApiError(
          'NOT_LOGGED_IN',
          'AgentRouter 登录态已过期或无效，请重新打开 agentrouter.org 登录后重试',
          401
        );
      }
      throw new ApiError(
        'API_ERROR',
        msg || `获取 AgentRouter 用户信息失败 (HTTP ${response.status})`,
        response.status
      );
    }

    const u = json.data && typeof json.data === 'object' ? json.data : {};
    const id = u.id !== undefined && u.id !== null ? String(u.id).trim() : '';
    return {
      id,
      username: String(u.username || ''),
      displayName: String(u.display_name || u.username || ''),
      group: String(u.group || ''),
      quota: Number(u.quota) || 0,
      usedQuota: Number(u.used_quota) || 0,
      requestCount: Number(u.request_count) || 0,
      quotaPerUnit: resolvedUnit,
    };
  }
}

/**
 * Collect AgentRouter authentication diagnostics for UI display.
 * @param {object} config
 * @param {object|null} arState
 */
export async function inspectAgentRouterAuthStatus(config, arState = null) {
  const baseUrl = config?.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  const { hasSessionCookie, hasAcwTc } = await hasAgentRouterSessionCookie(baseUrl);
  const apiUser = String(config?.agentrouterApiUser || '').trim();
  const hasAccessToken = Boolean(cleanBearerToken(config?.agentrouterAccessToken));

  return {
    authMode: config?.agentrouterAuthMode === 'token' ? 'token' : 'auto',
    hasSessionCookie,
    hasAcwTc,
    hasApiUser: Boolean(apiUser),
    apiUser: apiUser || null,
    hasAccessToken,
    username: arState?.user?.displayName || arState?.user?.username || null,
  };
}
