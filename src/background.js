/** Manifest V3 Service Worker: manages config, cache, badge, site-visit linkage, and API requests. */

import {
  ALARM_NAME,
  DEFAULT_CONFIG,
  DEFAULT_MODELS,
  HOURS_OPTIONS,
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

function sanitizeConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw || {}) };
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
  return merged;
}

async function getConfig() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  return sanitizeConfig(res?.[STORAGE_KEYS.CONFIG]);
}

async function getCheckinState(baseUrl) {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CHECKIN_STATE);
  const state = res?.[STORAGE_KEYS.CHECKIN_STATE];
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
  await chrome.storage.local.set({ [STORAGE_KEYS.CHECKIN_STATE]: next });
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
  await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: next });
  if (prev.baseUrl !== next.baseUrl || (prev.authMode !== next.authMode && next.authMode === 'manual')) {
    await clearSessionAuth();
  }
  await syncAutoRefreshAlarm(next);
  const checkinState = await getCheckinState(next.baseUrl);
  return { next, checkinState };
}

async function getCache() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CACHE);
  return (
    res?.[STORAGE_KEYS.CACHE] || {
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
  await chrome.storage.local.set({ [STORAGE_KEYS.CACHE]: next });
  return next;
}

async function updateActionBadge(config, normalizedMetrics) {
  try {
    if (!config.badgeEnabled || !normalizedMetrics?.counts) {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: 'AnyRouter 模型状态' });
      return;
    }

    const { available, total, healthy } = normalizedMetrics.counts;
    if (total === 0) {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: 'AnyRouter 模型状态：尚未选择监控模型' });
      return;
    }

    const badgeText = total <= 9 ? `${available}/${total}` : `${available}`;
    let color = '#10b981';
    if (available === 0) {
      color = '#ef4444';
    } else if (healthy === 0 || available < Math.ceil(total * 0.4)) {
      color = '#f59e0b';
    }

    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text: badgeText });
    await chrome.action.setTitle({
      title: `AnyRouter 模型状态：可用 ${available} / ${total} 个（正常 ${healthy} 个）`,
    });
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

async function executeCheckinFlow(config, { isAuto = false } = {}) {
  if (checkinInFlight) {
    return checkinInFlight;
  }

  checkinInFlight = (async () => {
    const today = getLocalDateStr();
    const prevState = await getCheckinState(config.baseUrl);

    if (isAuto) {
      const preStatus = await fetchCheckinStatus(config, {
        quotaPerUnit: prevState.quotaPerUnit,
      });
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
      sendCheckinNotification(config, 'AnyRouter 联动自动签到成功', `今日已完成自动签到${rewardText}`);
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

    let checkinState = await getCheckinState(config.baseUrl);
    const today = getLocalDateStr(nowMs);
    const checkedToday =
      checkinState.lastSuccessDate === today ||
      (checkinState.lastStatus?.todayDate === today && Boolean(checkinState.lastStatus?.checkedInToday));

    if (config.autoCheckinOnVisit && !checkedToday) {
      try {
        const res = await executeCheckinFlow(config, { isAuto: true });
        if (res?.checkinState) {
          checkinState = res.checkinState;
        }
      } catch (err) {
        const errCode = err instanceof ApiError ? err.code : 'UNKNOWN_ERROR';
        if (errCode !== 'WAF_CHALLENGE') {
          const errMsg = err?.message || '自动补签失败';
          checkinState = await updateCheckinState(config.baseUrl, {
            lastAutoError: `${errCode}:${errMsg}`,
            lastAutoErrorDate: today,
            lastAutoRunAt: Date.now(),
          });
        }
      }
    } else if (!checkinState.lastStatus || checkinState.lastStatus.todayDate !== today) {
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

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const config = sanitizeConfig(existing?.[STORAGE_KEYS.CONFIG]);
  await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: config });
  await syncAutoRefreshAlarm(config);
});

chrome.runtime.onStartup.addListener(async () => {
  const config = await getConfig();
  await syncAutoRefreshAlarm(config);
  const cache = await getCache();
  if (cache.metrics && cache.baseUrl === config.baseUrl) {
    await updateActionBadge(config, cache.metrics);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name === ALARM_NAME) {
    const config = await getConfig();
    await runFetchMetrics(config);
  }
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (isSilentVisitActive()) return;
  if (changeInfo?.status !== 'complete' || !tab?.url) return;
  const config = await getConfig();
  if (isUrlMatchingBase(tab.url, config.baseUrl)) {
    scheduleSiteLinkage();
  }
});

chrome.cookies.onChanged.addListener(async (changeInfo) => {
  if (isSilentVisitActive()) return;
  if (changeInfo?.removed || changeInfo?.cookie?.name !== 'acw_sc__v2') return;
  const config = await getConfig();
  if (isCookieDomainMatchingBase(changeInfo.cookie.domain, config.baseUrl)) {
    scheduleSiteLinkage();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    const type = message?.type;

    if (type === 'GET_INITIAL_STATE') {
      const config = await getConfig();
      const [cache, checkinState, authStatus] = await Promise.all([
        getCache(),
        getCheckinState(config.baseUrl),
        inspectAuthStatus(config),
      ]);
      const validMetricsCache =
        cache.metrics && cache.baseUrl === config.baseUrl ? cache : null;
      sendResponse({
        ok: true,
        config,
        cache: {
          metrics: validMetricsCache?.metrics || null,
          fetchedAt: validMetricsCache?.fetchedAt || null,
          catalogModels: cache.catalogModels || [],
        },
        checkinState,
        authStatus,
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
        const { checkinState } = await runFetchCheckinStatus(config);
        const authStatus = await inspectAuthStatus(config);
        sendResponse({ ok: true, checkinState, authStatus });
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
      const { next, checkinState } = await saveConfig(message?.config || {});
      const cache = await getCache();
      if (!next.badgeEnabled) {
        await updateActionBadge(next, null);
      } else if (cache.metrics && cache.baseUrl === next.baseUrl) {
        await updateActionBadge(next, cache.metrics);
      }
      const authStatus = await inspectAuthStatus(next);
      sendResponse({ ok: true, config: next, checkinState, authStatus });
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
