/** Manifest V3 Service Worker: manages config, cache, badge, site-visit linkage, and API requests. */

import {
  ALARM_NAME,
  DEFAULT_AGENTROUTER_BASE_URL,
  DEFAULT_CONFIG,
  DEFAULT_MODELS,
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
  fetchAgentRouterUserSelf,
  hasAgentRouterSessionCookie,
  inspectAgentRouterAuthStatus,
  isAgentRouterSilentSyncActive,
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
let arLinkageTimer = null;
let arLinkageInFlight = null;
let arLinkagePending = false;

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
      lastOauthProvider: null,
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

function computeBadgeSpec(config, normalizedMetrics, isIncognito) {
  const baseTitle = isIncognito ? 'AnyRouter 模型状态（无痕）' : 'AnyRouter 模型状态';
  if (!config.badgeEnabled || !normalizedMetrics?.counts) {
    return { text: '', color: null, title: baseTitle, isIncognito };
  }

  const { available, total, healthy } = normalizedMetrics.counts;
  if (total === 0) {
    return { text: '', color: null, title: `${baseTitle}：尚未选择监控模型`, isIncognito };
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
      const [config, cache] = await Promise.all([getConfig(), getCache()]);
      await clearGlobalActionBadge();
      currentBadgeSpec = computeBadgeSpec(
        config,
        cache.metrics && cache.baseUrl === config.baseUrl ? cache.metrics : null,
        isIncognito
      );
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
    await updateActionBadge(config, metrics);
    const authStatus = await inspectAuthStatus(config);
    return { ok: true, data: metrics, fetchedAt, authStatus };
  } catch (err) {
    if (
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
    const hasTodayBaseline =
      prevState.todayBaselineDate === today &&
      prevState.todayBaselineTotal !== null &&
      Number.isFinite(Number(prevState.todayBaselineTotal));
    const effectiveBaseline = hasTodayBaseline ? Number(prevState.todayBaselineTotal) : prevTotal;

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
    const nextBaselineTotal = hasTodayBaseline ? Number(prevState.todayBaselineTotal) : beforeTotal;
    const baselineRef = Number.isFinite(effectiveBaseline) ? effectiveBaseline : beforeTotal;
    const crossDayDelta =
      prevTotal !== null && !wasCheckedToday ? Math.max(0, beforeTotal - prevTotal) : 0;
    const detectedIncrease = Math.max(0, beforeTotal - baselineRef, crossDayDelta);

    const recordMap = new Map();
    for (const r of prevState.records || []) {
      if (r && typeof r.checkin_date === 'string') {
        recordMap.set(r.checkin_date, r);
      }
    }

    // 检测到当日真实余额增加（例如用户在官网手动退出重登），自动补记今日已签到
    if (detectedIncrease > 0) {
      const todayRewardQuota = wasCheckedToday
        ? Math.max(Number(prevState.todayRewardQuota) || 0, detectedIncrease)
        : detectedIncrease;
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
        quotaAwarded: todayRewardQuota,
        agentrouterState: nextState,
        agentrouterAuthStatus,
        config: effectiveConfig,
      };
    }

    const skipSameDayAutoInteraction =
      isAuto &&
      effectiveMode === 'auto' &&
      prevState.lastErrorDate === today &&
      prevState.lastError?.startsWith('OAUTH_INTERACTION_REQUIRED:');

    const persistSyncOnly = async ({ preserveError = false } = {}) => {
      const patch = {
        user: firstUser,
        quotaPerUnit: firstUser.quotaPerUnit,
        lastCheckedAt: Date.now(),
        todayBaselineDate: today,
        todayBaselineTotal: nextBaselineTotal,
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
      skipSameDayAutoInteraction
    ) {
      return persistSyncOnly({ preserveError: skipSameDayAutoInteraction });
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
    });

    await reloginAgentRouterViaOAuth(effectiveConfig, {
      provider,
      interactive: !isAuto && interactive,
    });

    await sleep(400);
    let finalUser = firstUser;
    try {
      finalUser = await fetchAgentRouterUserSelf(effectiveConfig, {
        quotaPerUnit: firstUser.quotaPerUnit,
        onSyncedApiUser: syncUserHandler,
      });
    } catch {
      finalUser = firstUser;
    }

    if (finalUser.id && !effectiveConfig.agentrouterApiUser) {
      const saved = await saveConfig({ agentrouterApiUser: finalUser.id });
      effectiveConfig = saved.next;
    }

    const afterTotal = (Number(finalUser.quota) || 0) + (Number(finalUser.usedQuota) || 0);
    const reloginDelta = Math.max(0, afterTotal - beforeTotal, afterTotal - baselineRef, crossDayDelta);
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
      lastOauthProvider: provider,
      records,
      lastError: null,
      lastErrorDate: null,
      lastAutoRunAt: isAuto ? Date.now() : prevState.lastAutoRunAt,
    });

    if (isAuto && !wasCheckedToday) {
      const providerLabel = provider === 'github' ? 'GitHub' : 'Linux.do';
      const rewardText =
        todayRewardQuota > 0
          ? `，到账 ${formatQuotaUsd(todayRewardQuota, finalUser.quotaPerUnit)}`
          : `，已完成 ${providerLabel} 重登`;
      sendCheckinNotification(
        effectiveConfig,
        'AgentRouter 自动重登签到完成',
        `今日已完成重登签到${rewardText}`
      );
    }

    const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(effectiveConfig, nextState);
    return {
      ok: true,
      checkedInToday: true,
      alreadyCheckedIn: false,
      reloggedIn: true,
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

/**
 * 在开启 AgentRouter 自动签到且今日尚未签到时尝试触发重登签到，
 * 供站点联动与后台定时巡检共用。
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
      autoCheckedIn: Boolean(res?.reloggedIn || res?.detectedReward),
      alreadyCheckedIn: Boolean(res?.alreadyCheckedIn),
      quotaAwarded: Number(res?.quotaAwarded) || 0,
      agentrouterState: arState,
      config: latestConfig,
    };
  } catch (err) {
    const errCode = err instanceof ApiError ? err.code : 'UNKNOWN_ERROR';
    const errMsg = err?.message || '自动签到失败';
    if (errCode !== 'WAF_CHALLENGE') {
      arState = await updateAgentRouterState(latestConfig.agentrouterBaseUrl, {
        lastError: `${errCode}:${errMsg}`,
        lastErrorDate: today,
        lastAutoRunAt: Date.now(),
      });
    }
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

    const latestConfig = arRes.config || config;
    const arState = arRes.agentrouterState;
    const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(latestConfig, arState);
    broadcastDataUpdated({
      agentrouterState: arState,
      agentrouterAuthStatus,
      config: latestConfig,
    });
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
  const cache = await getCache();
  await updateActionBadge(
    config,
    cache.metrics && cache.baseUrl === config.baseUrl ? cache.metrics : null
  );
});

chrome.runtime.onStartup.addListener(async () => {
  await clearGlobalActionBadge({ force: true });
  const config = await getConfig();
  await syncAutoRefreshAlarm(config);
  const cache = await getCache();
  await updateActionBadge(
    config,
    cache.metrics && cache.baseUrl === config.baseUrl ? cache.metrics : null
  );
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name === ALARM_NAME) {
    const config = await getConfig();
    const metricsRes = await runFetchMetrics(config);
    const [anyRes, arRes] = await Promise.all([
      maybeAutoCheckinAnyRouter(config),
      maybeAutoCheckinAgentRouter(config, { fromAlarm: true }),
    ]);

    if (anyRes.triggered || anyRes.stateUpdated || arRes.triggered) {
      const payload = {};
      if (metricsRes?.ok) {
        payload.metrics = metricsRes.data;
        payload.fetchedAt = metricsRes.fetchedAt;
      }
      if (anyRes.triggered || anyRes.stateUpdated) {
        payload.checkinState = anyRes.checkinState;
        payload.authStatus = await inspectAuthStatus(config);
      }
      if (arRes.triggered) {
        payload.agentrouterState = arRes.agentrouterState;
        payload.config = arRes.config;
        payload.agentrouterAuthStatus = await inspectAgentRouterAuthStatus(
          arRes.config || config,
          arRes.agentrouterState
        );
      }
      broadcastDataUpdated(payload);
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
    scheduleAgentRouterLinkage();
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
      const [cache, checkinState, authStatus, agentrouterState, isIncognito] = await Promise.all([
        getCache(),
        getCheckinState(config.baseUrl),
        inspectAuthStatus(config),
        getAgentRouterState(config.agentrouterBaseUrl),
        resolveIncognitoContext(),
      ]);
      const agentrouterAuthStatus = await inspectAgentRouterAuthStatus(config, agentrouterState);
      const validMetricsCache =
        cache.metrics && cache.baseUrl === config.baseUrl ? cache : null;
      await updateActionBadge(config, validMetricsCache?.metrics || null);
      sendResponse({
        ok: true,
        isIncognito,
        config,
        cache: {
          metrics: validMetricsCache?.metrics || null,
          fetchedAt: validMetricsCache?.fetchedAt || null,
          catalogModels: cache.catalogModels || [],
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
      const cache = await getCache();
      if (!next.badgeEnabled) {
        await updateActionBadge(next, null);
      } else if (cache.metrics && cache.baseUrl === next.baseUrl) {
        await updateActionBadge(next, cache.metrics);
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
        if (isAuto && errCode !== 'WAF_CHALLENGE') {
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
          if (!isAgentRouterSilentSyncActive()) {
            const arState = await getAgentRouterState(latestConfig.agentrouterBaseUrl);
            const today = getLocalDateStr();
            if (
              latestConfig.agentrouterAutoCheckin &&
              (arState.lastSuccessDate !== today ||
                (arState.lastErrorDate === today && arState.lastError?.startsWith('MISSING_API_USER:')))
            ) {
              scheduleAgentRouterLinkage();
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
