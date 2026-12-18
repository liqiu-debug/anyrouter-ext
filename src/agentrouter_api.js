/** AgentRouter authentication & user profile/check-in API client. */

import { ApiError } from './api.js';
import {
  AGENTROUTER_REWARD_MAX_USD,
  AGENTROUTER_REWARD_MIN_USD,
  DEFAULT_AGENTROUTER_BASE_URL,
  DEFAULT_QUOTA_PER_UNIT,
} from './constants.js';
import { getContextCookieStoreId, resolveIncognitoContext } from './incognito.js';
import {
  cleanBearerToken,
  isCookieDomainMatchingBase,
  normalizeAgentRouterModelStatus,
  normalizeBaseUrl,
} from './status.js';

const silentSyncByBase = new Map();
const silentSyncWaitersByBase = new Map();
const lastSilentSyncAtByBase = new Map();
const oauthReloginByBase = new Map();

export function isAgentRouterSilentSyncActive() {
  return silentSyncByBase.size > 0 || oauthReloginByBase.size > 0;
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
 * Fetch `/api/status` to seed `acw_tc` cookie and read `quota_per_unit` + OAuth client IDs.
 * @param {string} baseUrl
 */
export async function fetchAgentRouterSiteConfig(baseUrl) {
  const origin = baseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  try {
    const res = await fetch(`${origin}/api/status`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    const parsed = await parseJsonSafe(res);
    const d = parsed.data?.data && typeof parsed.data.data === 'object' ? parsed.data.data : {};
    const val = Number(d.quota_per_unit);
    return {
      quotaPerUnit: Number.isFinite(val) && val > 0 ? val : DEFAULT_QUOTA_PER_UNIT,
      githubOauth: Boolean(d.github_oauth),
      githubClientId: String(d.github_client_id || ''),
      linuxdoOauth: Boolean(d.linuxdo_oauth),
      linuxdoClientId: String(d.linuxdo_client_id || ''),
    };
  } catch {
    return {
      quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
      githubOauth: false,
      githubClientId: '',
      linuxdoOauth: false,
      linuxdoClientId: '',
    };
  }
}

/**
 * Fetch `/api/status` to seed `acw_tc` cookie and read `quota_per_unit`.
 * @param {string} baseUrl
 * @returns {Promise<number>}
 */
export async function fetchAgentRouterStatus(baseUrl) {
  const siteCfg = await fetchAgentRouterSiteConfig(baseUrl);
  return siteCfg.quotaPerUnit;
}

/**
 * Resolve which OAuth provider should be used for re-login check-in.
 * @param {object} config
 * @param {object|null} user
 * @returns {'github'|'linuxdo'|null}
 */
export function resolveAgentRouterOAuthProvider(config, user = null) {
  const pref = String(config?.agentrouterOauthProvider || 'auto').trim();
  if (pref === 'github' || pref === 'linuxdo') return pref;
  if (pref === 'none') return null;

  const hasGitHub = Boolean(String(user?.githubId || '').trim());
  const hasLinuxDo = Boolean(String(user?.linuxdoId || '').trim());
  if (hasGitHub && !hasLinuxDo) return 'github';
  if (hasLinuxDo && !hasGitHub) return 'linuxdo';
  if (hasGitHub && hasLinuxDo) return 'github';
  return null;
}

/**
 * Backup & clear local `session` cookie, obtain OAuth state, and complete GitHub/Linux.do
 * OAuth re-login in a popup window so AgentRouter credits the daily login check-in reward.
 * Automatically restores the backed-up `session` cookie if aborted or interaction is needed.
 */
export function reloginAgentRouterViaOAuth(config, { provider, interactive = false } = {}) {
  const baseUrl = normalizeBaseUrl(config?.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL);
  const existing = oauthReloginByBase.get(baseUrl);
  if (existing) return existing;

  const task = (async () => {
    const siteCfg = await fetchAgentRouterSiteConfig(baseUrl);
    if (provider === 'github') {
      if (!siteCfg.githubOauth || !siteCfg.githubClientId) {
        throw new ApiError('OAUTH_UNSUPPORTED', '当前 AgentRouter 站点未启用 GitHub OAuth 登录');
      }
    } else if (provider === 'linuxdo') {
      if (!siteCfg.linuxdoOauth || !siteCfg.linuxdoClientId) {
        throw new ApiError('OAUTH_UNSUPPORTED', '当前 AgentRouter 站点未启用 Linux.do OAuth 登录');
      }
    } else {
      throw new ApiError(
        'OAUTH_PROVIDER_REQUIRED',
        '请先在设置中选择 OAuth 登录方式（GitHub 或 Linux.do）'
      );
    }

    const storeId = await getContextCookieStoreId();
    const isIncognito = await resolveIncognitoContext();
    const cookieQuery = storeId
      ? { url: `${baseUrl}/`, name: 'session', storeId }
      : { url: `${baseUrl}/`, name: 'session' };

    const backupCookie = await chrome.cookies.get(cookieQuery).catch(() => null);

    const restoreBackupCookie = async () => {
      if (!backupCookie?.value) return;
      try {
        const details = {
          url: `${baseUrl}/`,
          name: backupCookie.name || 'session',
          value: backupCookie.value,
          path: backupCookie.path || '/',
          secure: Boolean(backupCookie.secure),
          httpOnly: Boolean(backupCookie.httpOnly),
        };
        if (!backupCookie.hostOnly && backupCookie.domain) {
          details.domain = backupCookie.domain;
        }
        if (backupCookie.sameSite && backupCookie.sameSite !== 'unspecified') {
          details.sameSite = backupCookie.sameSite;
        }
        if (Number.isFinite(backupCookie.expirationDate)) {
          details.expirationDate = backupCookie.expirationDate;
        }
        if (storeId) {
          details.storeId = storeId;
        }
        await chrome.cookies.set(details);
      } catch {
        // ignore cookie restore errors
      }
    };

    await chrome.cookies.remove(cookieQuery).catch(() => {});

    let stateRes;
    try {
      stateRes = await fetch(`${baseUrl}/api/oauth/state`, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    } catch (err) {
      await restoreBackupCookie();
      throw new ApiError(
        'NETWORK_ERROR',
        `请求 AgentRouter OAuth 状态失败：${err?.message || '网络异常'}`
      );
    }

    const parsedState = await parseJsonSafe(stateRes);
    if (!parsedState.isJson) {
      await restoreBackupCookie();
      throw new ApiError(
        'WAF_CHALLENGE',
        '站点返回了安全校验页，请先在浏览器打开 agentrouter.org 完成验证后重试',
        stateRes.status
      );
    }

    const oauthState =
      parsedState.data?.success && typeof parsedState.data?.data === 'string'
        ? parsedState.data.data.trim()
        : '';
    if (!oauthState) {
      await restoreBackupCookie();
      throw new ApiError(
        'OAUTH_STATE_ERROR',
        parsedState.data?.message || `获取 OAuth state 失败 (HTTP ${stateRes.status})`,
        stateRes.status
      );
    }

    const stateCookie = await chrome.cookies.get(cookieQuery).catch(() => null);
    const stateSessionVal = stateCookie?.value || null;

    const authUrl =
      provider === 'github'
        ? `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(
            siteCfg.githubClientId
          )}&state=${encodeURIComponent(oauthState)}&scope=user:email`
        : `https://connect.linux.do/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(
            siteCfg.linuxdoClientId
          )}&state=${encodeURIComponent(oauthState)}`;

    let winId = null;
    let targetTabId = null;
    let resolved = false;
    let reachedCallback = false;
    let returnedToBaseUrl = false;
    let freshSessionSeen = false;
    let loginCompleted = false;
    let userClosedWindow = false;
    let maxTimer = null;
    let surfaceTimer = null;
    let finishTimer = null;
    let resolveWait;

    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });

    const cleanup = () => {
      clearTimeout(maxTimer);
      clearTimeout(surfaceTimer);
      clearTimeout(finishTimer);
      chrome.tabs?.onUpdated?.removeListener?.(onTabUpdated);
      chrome.cookies?.onChanged?.removeListener?.(onCookieChanged);
      chrome.windows?.onRemoved?.removeListener?.(onWindowRemoved);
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

    const isDistinctNewSession = (val) =>
      Boolean(val && val !== stateSessionVal && val !== backupCookie?.value);

    const onCookieChanged = (changeInfo) => {
      if (resolved || changeInfo?.removed) return;
      const cookie = changeInfo?.cookie;
      if (!cookie || cookie.name !== 'session') return;
      if (storeId && cookie.storeId && cookie.storeId !== storeId) return;
      if (!isCookieDomainMatchingBase(cookie.domain, baseUrl)) return;
      if (!isDistinctNewSession(cookie.value)) return;
      freshSessionSeen = true;
      if (reachedCallback || returnedToBaseUrl) {
        loginCompleted = true;
        scheduleFinish(1000);
      }
    };

    const checkTabUrl = async (tabUrl) => {
      if (resolved || !tabUrl) return;
      let u;
      try {
        u = new URL(tabUrl);
      } catch {
        return;
      }
      if (u.origin !== baseUrl) return;

      if (u.pathname.startsWith('/oauth/')) {
        reachedCallback = true;
        return;
      }

      if (!u.pathname.startsWith('/login')) {
        returnedToBaseUrl = true;
        if (freshSessionSeen) {
          loginCompleted = true;
          scheduleFinish(800);
          return;
        }
        const curCookie = await chrome.cookies.get(cookieQuery).catch(() => null);
        if (!resolved && isDistinctNewSession(curCookie?.value)) {
          freshSessionSeen = true;
          loginCompleted = true;
          scheduleFinish(800);
        }
      }
    };

    const onTabUpdated = (id, changeInfo, tab) => {
      if (resolved || targetTabId === null || id !== targetTabId) return;
      const url = changeInfo?.url || tab?.url;
      if (url) {
        checkTabUrl(url);
      }
    };

    const onWindowRemoved = (removedId) => {
      if (winId !== null && removedId === winId) {
        if (!loginCompleted) {
          userClosedWindow = true;
        }
        finish();
      }
    };

    chrome.tabs?.onUpdated?.addListener?.(onTabUpdated);
    chrome.cookies?.onChanged?.addListener?.(onCookieChanged);
    chrome.windows?.onRemoved?.addListener?.(onWindowRemoved);

    const totalWaitMs = interactive ? 90000 : 12000;
    maxTimer = setTimeout(finish, totalWaitMs);
    if (interactive) {
      surfaceTimer = setTimeout(() => {
        if (resolved || reachedCallback || loginCompleted || winId === null) return;
        chrome.windows
          ?.update?.(winId, { state: 'normal', focused: true, width: 520, height: 680 })
          ?.catch?.(() => {});
      }, 3500);
    }

    try {
      // 注意：state 为 'minimized' 时不能同时传 focused 参数，否则 Chrome API 会报错
      const createOpts = {
        url: authUrl,
        type: 'popup',
        state: 'minimized',
      };
      if (isIncognito) {
        createOpts.incognito = true;
      }
      const win = await chrome.windows.create(createOpts);
      winId = win?.id ?? null;
      const tab = win?.tabs?.[0];
      targetTabId = tab?.id ?? null;

      if (!winId || !targetTabId) {
        finish();
      } else {
        if (tab?.url) {
          checkTabUrl(tab.url);
        }
        await waitPromise;
      }
    } finally {
      cleanup();
      if (winId !== null) {
        await chrome.windows.remove(winId).catch(() => {});
      }
    }

    if (!loginCompleted) {
      await restoreBackupCookie();
      if (userClosedWindow) {
        throw new ApiError('OAUTH_CANCELLED', '已取消 OAuth 重登，已恢复原登录会话');
      }
      throw new ApiError(
        'OAUTH_INTERACTION_REQUIRED',
        'OAuth 重登需要页面确认授权，请点击「立即重登签到」完成确认'
      );
    }

    return { ok: true, provider };
  })().finally(() => {
    oauthReloginByBase.delete(baseUrl);
  });

  oauthReloginByBase.set(baseUrl, task);
  return task;
}

/**
 * Validate whether an observed balance delta matches AgentRouter's daily check-in reward (~$25).
 * Filters out tiny API pre-deduction jitter (<$20) and corrupted $0-glitch recoveries (>$30).
 * @param {number} deltaQuota
 * @param {number} quotaPerUnit
 * @returns {boolean}
 */
export function isValidAgentRouterRewardDelta(
  deltaQuota,
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT
) {
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT;
  const usd = Number(deltaQuota) / unit;
  return Number.isFinite(usd) && usd >= AGENTROUTER_REWARD_MIN_USD && usd <= AGENTROUTER_REWARD_MAX_USD;
}

/**
 * Shared authorized GET helper for AgentRouter endpoints (`/api/user/self`, `/api/user/model-status`).
 * Waits for any in-flight OAuth re-login to settle first so temporary cookie removal won't cause false 401s.
 * Automatically opens a minimized `/console` window once only when `New-Api-User` is missing or mismatched;
 * does NOT blindly loop `/console` on Aliyun WAF HTML challenges.
 */
async function agentRouterAuthorizedGetJson(
  config,
  pathWithQuery,
  {
    quotaPerUnit,
    onSyncedApiUser,
    allowSilentUserSync = true,
    needQuotaPerUnit = false,
    fallbackErrorMessage = 'AgentRouter 接口请求失败',
  } = {}
) {
  const rawBaseUrl = config?.agentrouterBaseUrl || DEFAULT_AGENTROUTER_BASE_URL;
  let baseUrl = rawBaseUrl;
  try {
    baseUrl = normalizeBaseUrl(rawBaseUrl);
  } catch {
    baseUrl = rawBaseUrl;
  }

  const activeRelogin = oauthReloginByBase.get(baseUrl);
  if (activeRelogin) {
    await activeRelogin.catch(() => {});
  }

  const { hasSessionCookie, hasAcwTc } = await hasAgentRouterSessionCookie(baseUrl);

  let resolvedUnit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : null;
  if (!hasAcwTc || (needQuotaPerUnit && !resolvedUnit)) {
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

  let allowMissingUserSync = allowSilentUserSync;
  let allowMismatchRetry = allowSilentUserSync;

  if (authMode === 'auto' && !apiUser && allowMissingUserSync) {
    allowMissingUserSync = false;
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
      response = await fetch(`${baseUrl}${pathWithQuery}`, {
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
      throw new ApiError(
        'WAF_CHALLENGE',
        '站点返回了安全校验页，请在浏览器打开验证页或控制台完成验证后重试',
        response.status
      );
    }

    const json = parsed.data || {};
    if (response.status === 401 || !response.ok || json.success === false) {
      const msg = String(json.message || '');
      const isApiUserIssue = /new-api-user|api-user|不匹配|mismatch/i.test(msg);

      if (authMode === 'auto' && allowMismatchRetry && (isApiUserIssue || response.status === 401)) {
        allowMismatchRetry = false;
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
        msg || `${fallbackErrorMessage} (HTTP ${response.status})`,
        response.status
      );
    }

    return {
      json,
      quotaPerUnit: resolvedUnit || DEFAULT_QUOTA_PER_UNIT,
    };
  }
}

/**
 * Query `GET /api/user/self` on AgentRouter.
 * @param {object} config
 * @param {{ quotaPerUnit?: number|null, onSyncedApiUser?: (apiUser: string) => (void|Promise<void>) }} options
 */
export async function fetchAgentRouterUserSelf(config, { quotaPerUnit, onSyncedApiUser } = {}) {
  const { json, quotaPerUnit: resolvedUnit } = await agentRouterAuthorizedGetJson(
    config,
    '/api/user/self',
    {
      quotaPerUnit,
      onSyncedApiUser,
      allowSilentUserSync: true,
      needQuotaPerUnit: true,
      fallbackErrorMessage: '获取 AgentRouter 用户信息失败',
    }
  );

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
    githubId: String(u.github_id || '').trim(),
    linuxdoId: String(u.linux_do_id || '').trim(),
  };
}

/**
 * Query `GET /api/user/model-status` on AgentRouter and normalize the response.
 * @param {object} config
 * @param {{ quotaPerUnit?: number|null, onSyncedApiUser?: (apiUser: string) => (void|Promise<void>), allowSilentUserSync?: boolean }} options
 */
export async function fetchAgentRouterModelStatus(
  config,
  { quotaPerUnit, onSyncedApiUser, allowSilentUserSync = true } = {}
) {
  const { json } = await agentRouterAuthorizedGetJson(config, '/api/user/model-status', {
    quotaPerUnit,
    onSyncedApiUser,
    allowSilentUserSync,
    needQuotaPerUnit: false,
    fallbackErrorMessage: '获取 AgentRouter 模型状态失败',
  });
  return normalizeAgentRouterModelStatus(json);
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
    oauthProvider: config?.agentrouterOauthProvider || 'auto',
    detectedOauthProvider: resolveAgentRouterOAuthProvider(
      { agentrouterOauthProvider: 'auto' },
      arState?.user
    ),
    githubBound: Boolean(String(arState?.user?.githubId || '').trim()),
    linuxdoBound: Boolean(String(arState?.user?.linuxdoId || '').trim()),
  };
}
