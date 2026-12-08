/** Popup UI controller: strictly CSP-compliant (no inline handlers), fast cache-first render + check-in. */

import { DEFAULT_BASE_URL, DEFAULT_MODELS, HOURS_OPTIONS } from '../src/constants.js';
import {
  STATUS_META,
  classifyStatus,
  cleanBearerToken,
  decodeJwtPayload,
  filterAndSortModels,
  formatBucketTime,
  formatLatency,
  formatQuotaUsd,
  formatRate,
  formatRelativeTime,
  formatTps,
  getLocalDateStr,
  getLocalMonthStr,
  normalizeBaseUrl,
  parseCurlCommand,
  parseModelInputList,
} from '../src/status.js';

const state = {
  config: null,
  metrics: null,
  fetchedAt: null,
  catalogModels: [],
  authStatus: null,
  checkinState: null,
  checkinLoading: false,
  checkinSubmitting: false,
  checkinError: null,
  loading: false,
  error: null,
  activeView: 'monitor', // 'monitor' | 'checkin' | 'models' | 'settings'
  monitorQuery: '',
  catalogQuery: '',
  modelsSnapshotBeforeEdit: null,
  toastTimer: null,
};

const el = {};

function $(id) {
  return document.getElementById(id);
}

function sendBgMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({
          ok: false,
          errorCode: 'RUNTIME_ERROR',
          message: chrome.runtime.lastError.message,
        });
        return;
      }
      resolve(response || { ok: false, errorCode: 'EMPTY_RESPONSE', message: '无响应' });
    });
  });
}

function showToast(text) {
  if (!el.toast) return;
  el.toast.textContent = text;
  el.toast.classList.add('is-visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.classList.remove('is-visible');
  }, 2000);
}

function setView(viewName) {
  state.activeView = viewName;
  el.viewMonitor.hidden = viewName !== 'monitor';
  el.viewCheckin.hidden = viewName !== 'checkin';
  el.viewModels.hidden = viewName !== 'models';
  el.viewSettings.hidden = viewName !== 'settings';

  if (viewName === 'checkin') {
    renderCheckinView();
  } else if (viewName === 'models') {
    state.modelsSnapshotBeforeEdit = [...(state.config?.selectedModels || [])];
    renderModelsView();
  } else if (viewName === 'settings') {
    renderSettingsView();
  }
}

async function saveConfigPatch(patch) {
  const res = await sendBgMessage({ type: 'SAVE_CONFIG', config: patch });
  if (res.ok && res.config) {
    state.config = res.config;
    state.authStatus = res.authStatus || state.authStatus;
    if (res.checkinState !== undefined) state.checkinState = res.checkinState;
  }
  return res;
}

function updateHeaderStatus() {
  const count = state.config?.selectedModels?.length || 0;
  el.selectedCountBadge.textContent = String(count);

  const today = getLocalDateStr();
  const status = state.checkinState?.lastStatus;
  const checkedToday = Boolean(
    (status?.todayDate === today && status?.checkedInToday) ||
      state.checkinState?.lastSuccessDate === today
  );
  el.checkinNavDot.classList.toggle('is-done', checkedToday);
  el.checkinNavDot.classList.toggle('is-pending', !checkedToday);

  try {
    const u = new URL(state.config?.baseUrl || DEFAULT_BASE_URL);
    el.siteHostPill.textContent = u.host;
    el.siteHostPill.title = u.origin;
  } catch {
    el.siteHostPill.textContent = 'anyrouter.top';
  }

  el.connDot.classList.remove('is-ok', 'is-loading', 'is-error');
  if (state.loading) {
    el.connDot.classList.add('is-loading');
    el.btnRefresh.classList.add('is-spinning');
    el.lastUpdatedText.textContent = '正在获取最新状态...';
  } else {
    el.btnRefresh.classList.remove('is-spinning');
    if (state.error) {
      el.connDot.classList.add('is-error');
      const prefix = state.fetchedAt ? `上次更新 ${formatRelativeTime(state.fetchedAt)} · ` : '';
      el.lastUpdatedText.textContent = `${prefix}本次刷新失败`;
    } else if (state.fetchedAt) {
      el.connDot.classList.add('is-ok');
      el.lastUpdatedText.textContent = `更新于 ${formatRelativeTime(state.fetchedAt)}`;
    } else {
      el.lastUpdatedText.textContent = '尚未刷新';
    }
  }
}

function renderCheckinStrip() {
  const today = getLocalDateStr();
  const status = state.checkinState?.lastStatus;
  const unit = state.checkinState?.quotaPerUnit || status?.quotaPerUnit;
  const checkedToday = Boolean(
    (status?.todayDate === today && status?.checkedInToday) ||
      state.checkinState?.lastSuccessDate === today
  );

  el.checkinStripDot.classList.toggle('is-done', checkedToday);
  el.checkinStripDot.classList.toggle('is-pending', !checkedToday);

  if (state.checkinSubmitting) {
    el.checkinStripText.textContent = '正在执行今日签到...';
  } else if (checkedToday) {
    const reward = status?.todayQuotaAwarded ? ` (+${formatQuotaUsd(status.todayQuotaAwarded, unit)})` : '';
    const monthDays = status?.checkinCount ? ` · 本月 ${status.checkinCount} 天` : '';
    el.checkinStripText.textContent = `今日已签到${reward}${monthDays}`;
  } else if (state.checkinLoading && !status) {
    el.checkinStripText.textContent = '正在检查今日签到状态...';
  } else if (state.checkinError && !status) {
    el.checkinStripText.textContent = '未获取签到状态';
  } else if (status && status.enabled === false) {
    el.checkinStripText.textContent = '站点未开启每日签到';
  } else {
    el.checkinStripText.textContent = '今日尚未签到';
  }

  if (state.config?.autoCheckinOnVisit) {
    el.checkinAutoTag.hidden = false;
    el.checkinAutoTag.textContent = '访问联动';
  } else {
    el.checkinAutoTag.hidden = true;
  }

  const showQuickBtn = !checkedToday && (!status || status.enabled !== false);
  el.btnQuickCheckin.hidden = !showQuickBtn;
  el.btnQuickCheckin.disabled = state.checkinSubmitting;
  el.btnQuickCheckin.textContent = state.checkinSubmitting ? '签到中...' : '立即签到';
}

function renderSummary() {
  const counts = state.metrics?.counts || {
    healthy: 0,
    degraded: 0,
    poor: 0,
    down: 0,
    nodata: 0,
  };
  const issueCount = counts.poor + counts.down + counts.nodata;

  el.summaryDistribution.textContent = '';
  const specs = [
    { cls: 'is-healthy', text: `正常 ${counts.healthy}` },
    { cls: 'is-degraded', text: `波动 ${counts.degraded}` },
    { cls: 'is-down', text: `异常 ${issueCount}` },
  ];
  for (const s of specs) {
    const span = document.createElement('span');
    span.className = `pill ${s.cls}`;
    span.textContent = s.text;
    el.summaryDistribution.appendChild(span);
  }

  const summary = state.metrics?.summary;
  el.summaryRate.textContent = summary ? formatRate(summary.success_rate) : '--';
  if (summary && (summary.avg_latency_ms || summary.avg_tps)) {
    const lat = formatLatency(summary.avg_latency_ms, Boolean(summary.avg_latency_ms));
    const tps = formatTps(summary.avg_tps);
    el.summaryPerf.textContent = `${lat} · ${tps}`;
  } else {
    el.summaryPerf.textContent = '-- / --';
  }
}

function renderErrorBanner() {
  if (!state.error) {
    el.errorBanner.hidden = true;
    return;
  }
  el.errorBanner.hidden = false;
  const { errorCode, message } = state.error;

  let title = '请求失败';
  if (errorCode === 'NOT_LOGGED_IN') title = '未检测到中转站登录态';
  else if (errorCode === 'WAF_CHALLENGE') title = '需要通过站点安全校验';
  else if (errorCode === 'TOKEN_INVALID' || errorCode === 'MISSING_TOKEN') title = 'Bearer Token 无效或缺失';
  else if (errorCode === 'NETWORK_ERROR') title = '网络连接异常';

  el.errorTitle.textContent = title;
  el.errorDesc.textContent = message || '请稍后重试';
  el.errorActions.textContent = '';

  const baseUrl = state.config?.baseUrl || DEFAULT_BASE_URL;
  if (errorCode === 'NOT_LOGGED_IN') {
    el.errorActions.appendChild(
      makeActionBtn('去登录', 'primary-btn is-sm', () => {
        sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/login` });
      })
    );
    el.errorActions.appendChild(
      makeActionBtn('手动Token', 'ghost-btn', () => setView('settings'))
    );
  } else if (errorCode === 'WAF_CHALLENGE') {
    el.errorDesc.textContent = '打开站点完成验证后，插件将自动刷新模型状态并补签今日签到';
    el.errorActions.appendChild(
      makeActionBtn('打开站点', 'primary-btn is-sm', () => {
        sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/pricing` });
      })
    );
    el.errorActions.appendChild(
      makeActionBtn('重试', 'ghost-btn', () => refreshMetrics())
    );
  } else if (errorCode === 'TOKEN_INVALID' || errorCode === 'MISSING_TOKEN') {
    el.errorActions.appendChild(
      makeActionBtn('去设置', 'primary-btn is-sm', () => setView('settings'))
    );
  } else {
    el.errorActions.appendChild(
      makeActionBtn('重试', 'primary-btn is-sm', () => refreshMetrics())
    );
  }
}

function makeActionBtn(label, className, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function createSparkbars(item, hours) {
  const wrap = document.createElement('div');
  wrap.className = 'spark-wrap';

  const series = Array.isArray(item.series) ? item.series.slice(-hours) : [];
  if (series.length === 0) {
    const cap = document.createElement('div');
    cap.className = 'spark-caption';
    cap.textContent = `近 ${hours}h 无可用时段采样记录`;
    wrap.appendChild(cap);
    return wrap;
  }

  const barsRow = document.createElement('div');
  barsRow.className = 'spark-bars';

  const total = series.length;
  const lastPt = series[total - 1];
  const lastRate = Number(lastPt.success_rate);
  const latestBarStatus = classifyStatus(lastRate);

  const cap = document.createElement('div');
  cap.className = 'spark-caption';
  const defaultLeft = total === 1
    ? `近 ${hours}h · 1 个时段`
    : `最早 ${formatBucketTime(series[0].ts)} · 共 ${total} 时段`;
  const defaultRight = `最新 ${formatBucketTime(lastPt.ts)} · ${formatRate(lastRate)}`;
  const defaultLeftClass = 'spark-caption-muted';
  const defaultRightClass = `spark-caption-latest is-${latestBarStatus}`;

  const leftSpan = document.createElement('span');
  leftSpan.className = defaultLeftClass;
  leftSpan.textContent = defaultLeft;
  const rightSpan = document.createElement('span');
  rightSpan.className = defaultRightClass;
  rightSpan.textContent = defaultRight;
  cap.appendChild(leftSpan);
  cap.appendChild(rightSpan);

  series.forEach((pt, idx) => {
    const rate = Number(pt.success_rate);
    const bar = document.createElement('div');
    const barStatus = classifyStatus(rate);
    const isLatest = idx === total - 1;
    bar.className = `spark-bar is-${barStatus}${isLatest ? ' is-latest' : ''}`;
    const heightPx = rate <= 0 ? 3 : Math.max(4, Math.round((Math.min(100, rate) / 100) * 22));
    bar.style.height = `${heightPx}px`;

    const opacity = total === 1 ? 1 : 0.25 + 0.75 * Math.pow(idx / (total - 1), 1.35);
    bar.style.setProperty('--bar-opacity', opacity.toFixed(2));

    bar.addEventListener('mouseenter', () => {
      leftSpan.textContent = `${formatBucketTime(pt.ts)} · 成功率 ${formatRate(rate)}`;
      leftSpan.className = 'spark-caption-hover';
      const statusLabel = STATUS_META[barStatus]?.label || '';
      rightSpan.textContent = isLatest ? `最新 · ${statusLabel}` : statusLabel;
      rightSpan.className = `spark-caption-latest is-${barStatus}`;
    });
    barsRow.appendChild(bar);
  });

  barsRow.addEventListener('mouseleave', () => {
    leftSpan.textContent = defaultLeft;
    leftSpan.className = defaultLeftClass;
    rightSpan.textContent = defaultRight;
    rightSpan.className = defaultRightClass;
  });

  wrap.appendChild(barsRow);
  wrap.appendChild(cap);
  return wrap;
}

function createModelCard(item, hours) {
  const card = document.createElement('article');
  card.className = `model-card${item.selected ? '' : ' is-extra'}`;

  const head = document.createElement('div');
  head.className = 'model-card-head';

  const idWrap = document.createElement('div');
  idWrap.className = 'model-id-wrap';

  const dot = document.createElement('span');
  dot.className = `status-dot is-${item.status}`;
  idWrap.appendChild(dot);

  const nameBtn = document.createElement('button');
  nameBtn.type = 'button';
  nameBtn.className = 'model-name-btn';
  nameBtn.textContent = item.model_name;
  nameBtn.title = `点击复制模型 ID：${item.model_name}`;
  nameBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(item.model_name);
      showToast(`已复制 ${item.model_name}`);
    } catch {
      showToast('复制失败');
    }
  });
  idWrap.appendChild(nameBtn);

  if (!item.selected) {
    const extraTag = document.createElement('span');
    extraTag.className = 'extra-tag';
    extraTag.textContent = '站内活跃';
    idWrap.appendChild(extraTag);
  }

  const right = document.createElement('div');
  right.className = 'model-head-right';

  const badge = document.createElement('span');
  badge.className = `status-badge is-${item.status}`;
  badge.textContent = STATUS_META[item.status]?.label || '未知';
  right.appendChild(badge);

  if (item.selected) {
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'card-remove-btn';
    rmBtn.title = '从监控列表中移除';
    rmBtn.textContent = '×';
    rmBtn.addEventListener('click', async () => {
      const next = (state.config.selectedModels || []).filter((m) => m !== item.model_name);
      await saveConfigPatch({ selectedModels: next });
      if (state.metrics) {
        state.metrics.models = state.metrics.models.filter((m) => m.model_name !== item.model_name);
      }
      await refreshMetrics();
    });
    right.appendChild(rmBtn);
  }

  head.appendChild(idWrap);
  head.appendChild(right);
  card.appendChild(head);

  const metricsRow = document.createElement('div');
  metricsRow.className = 'metrics-row';

  const latestLabel = item.latestTs ? `最新 (${formatBucketTime(item.latestTs)})` : '最新成功率';
  const cells = [
    {
      label: latestLabel,
      value: item.hasData ? formatRate(item.latestRate) : '--',
      valClass: item.hasData ? `is-${item.status}` : '',
    },
    {
      label: `${hours}h 均值`,
      value: item.hasData ? formatRate(item.windowRate) : '--',
      valClass: '',
    },
    {
      label: '平均延迟',
      value: formatLatency(item.avgLatencyMs, item.hasData),
      valClass: '',
    },
    {
      label: '输出速率',
      value: formatTps(item.avgTps),
      valClass: '',
    },
  ];

  for (const c of cells) {
    const cell = document.createElement('div');
    cell.className = 'metric-cell';
    const lbl = document.createElement('span');
    lbl.className = 'metric-label';
    lbl.textContent = c.label;
    const val = document.createElement('span');
    val.className = `metric-val ${c.valClass}`.trim();
    val.textContent = c.value;
    cell.appendChild(lbl);
    cell.appendChild(val);
    metricsRow.appendChild(cell);
  }

  card.appendChild(metricsRow);
  card.appendChild(createSparkbars(item, hours));
  return card;
}

function renderMonitorView() {
  updateHeaderStatus();
  renderCheckinStrip();

  const hours = state.config?.hours || 24;
  for (const btn of el.hoursSegmented.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('is-active', Number(btn.dataset.hours) === hours);
  }

  const filterBy = state.config?.filterBy || 'all';
  for (const btn of el.filterPills.querySelectorAll('.chip-btn')) {
    btn.classList.toggle('is-active', btn.dataset.filter === filterBy);
  }
  el.sortSelect.value = state.config?.sortBy || 'custom';

  renderSummary();
  renderErrorBanner();

  el.modelList.textContent = '';

  if (state.loading && !state.metrics) {
    for (let i = 0; i < 4; i += 1) {
      const sk = document.createElement('div');
      sk.className = 'skeleton-card';
      el.modelList.appendChild(sk);
    }
    return;
  }

  if ((state.config?.selectedModels || []).length === 0 && !state.config?.showExtraModels) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    const msg = document.createElement('div');
    msg.textContent = '尚未选择任何要监控的模型';
    empty.appendChild(msg);
    empty.appendChild(
      makeActionBtn('去选择模型', 'primary-btn is-sm', () => setView('models'))
    );
    el.modelList.appendChild(empty);
    return;
  }

  const items = filterAndSortModels(state.metrics?.models || [], {
    query: state.monitorQuery,
    filterBy,
    sortBy: state.config?.sortBy || 'custom',
  });

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    const msg = document.createElement('div');
    msg.textContent = state.metrics
      ? '当前筛选条件下没有匹配的模型'
      : '暂无监控数据，请检查登录状态或点击刷新';
    empty.appendChild(msg);
    if (state.monitorQuery || filterBy !== 'all') {
      empty.appendChild(
        makeActionBtn('重置筛选', 'ghost-btn', async () => {
          state.monitorQuery = '';
          el.monitorSearch.value = '';
          await saveConfigPatch({ filterBy: 'all' });
          renderMonitorView();
        })
      );
    }
    el.modelList.appendChild(empty);
    return;
  }

  const activeHours = state.metrics?.hours || hours;
  const frag = document.createDocumentFragment();
  for (const item of items) {
    frag.appendChild(createModelCard(item, activeHours));
  }
  el.modelList.appendChild(frag);
}

function renderCheckinView() {
  updateHeaderStatus();
  renderCheckinStrip();

  const today = getLocalDateStr();
  const status = state.checkinState?.lastStatus;
  const unit = state.checkinState?.quotaPerUnit || status?.quotaPerUnit;
  const checkedToday = Boolean(
    (status?.todayDate === today && status?.checkedInToday) ||
      state.checkinState?.lastSuccessDate === today
  );

  el.checkinHeroDate.textContent = today;
  el.checkinHeroBadge.className = 'status-badge';
  if (state.checkinLoading && !status) {
    el.checkinHeroBadge.classList.add('is-nodata');
    el.checkinHeroBadge.textContent = '查询中';
  } else if (status && status.enabled === false) {
    el.checkinHeroBadge.classList.add('is-nodata');
    el.checkinHeroBadge.textContent = '站点未开启';
  } else if (checkedToday) {
    el.checkinHeroBadge.classList.add('is-healthy');
    el.checkinHeroBadge.textContent = '今日已签到';
  } else {
    el.checkinHeroBadge.classList.add('is-degraded');
    el.checkinHeroBadge.textContent = '今日待签到';
  }

  if (checkedToday && status?.todayQuotaAwarded > 0) {
    el.checkinHeroReward.textContent = `今日奖励：+${formatQuotaUsd(status.todayQuotaAwarded, unit)}`;
  } else if (status?.minQuota > 0) {
    const range =
      status.minQuota === status.maxQuota
        ? formatQuotaUsd(status.minQuota, unit)
        : `${formatQuotaUsd(status.minQuota, unit)} ~ ${formatQuotaUsd(status.maxQuota, unit)}`;
    el.checkinHeroReward.textContent = `每日奖励额度：${range}`;
  } else {
    el.checkinHeroReward.textContent = checkedToday ? '今日已完成签到' : '点击右侧按钮即可每日签到';
  }

  el.btnDoCheckin.disabled =
    state.checkinSubmitting || checkedToday || Boolean(status && status.enabled === false);
  if (state.checkinSubmitting) {
    el.btnDoCheckin.textContent = '签到中...';
  } else if (checkedToday) {
    el.btnDoCheckin.textContent = '今日已签';
  } else {
    el.btnDoCheckin.textContent = '立即签到';
  }

  el.checkinStatMonth.textContent = status ? `${status.checkinCount} 天` : '--';
  el.checkinStatTotal.textContent = status ? `${status.totalCheckins} 天` : '--';
  el.checkinStatQuota.textContent = status ? formatQuotaUsd(status.totalQuota, unit) : '--';

  // Site-visit linkage settings
  el.chkAutoCheckinVisit.checked = state.config?.autoCheckinOnVisit !== false;
  el.chkCheckinNotify.checked = state.config?.checkinNotifyEnabled !== false;

  el.checkinLinkageInfo.textContent = '';
  const linkageLines = [];
  if (state.config?.autoCheckinOnVisit !== false) {
    linkageLines.push('已开启联动：打开或通过站点安全校验后，自动刷新模型状态并补签今日签到');
  } else {
    linkageLines.push('已关闭访问自动签到（仍会自动同步刷新模型状态）');
  }

  if (state.checkinState?.lastAutoRunAt) {
    const lastText = formatRelativeTime(state.checkinState.lastAutoRunAt);
    if (state.checkinState.lastAutoError && state.checkinState.lastAutoErrorDate === today) {
      const msg = state.checkinState.lastAutoError.split(':').slice(1).join(':');
      linkageLines.push(`上次联动执行（${lastText}）：未完成 - ${msg}`);
    } else {
      linkageLines.push(`上次联动自动检查/执行：${lastText}`);
    }
  }
  if (state.checkinError) {
    linkageLines.push(`接口提示：${state.checkinError}`);
  }

  for (const line of linkageLines) {
    const div = document.createElement('div');
    div.textContent = line;
    el.checkinLinkageInfo.appendChild(div);
  }

  // Monthly calendar
  const now = new Date();
  const year = now.getFullYear();
  const monthIdx = now.getMonth();
  const monthStr = getLocalMonthStr(now);
  el.checkinCalendarTitle.textContent = `${monthStr} 签到日历`;

  const recordMap = new Map();
  for (const r of status?.records || []) {
    recordMap.set(r.checkin_date, r.quota_awarded);
  }

  const firstDayWeekday = new Date(year, monthIdx, 1).getDay();
  const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();

  el.checkinCalendarGrid.textContent = '';
  for (let i = 0; i < firstDayWeekday; i += 1) {
    const empty = document.createElement('div');
    empty.className = 'cal-day is-empty';
    el.checkinCalendarGrid.appendChild(empty);
  }

  for (let day = 1; day <= daysInMonth; day += 1) {
    const dateStr = `${monthStr}-${String(day).padStart(2, '0')}`;
    const cell = document.createElement('div');
    cell.className = 'cal-day';
    cell.textContent = String(day);
    if (dateStr === today) {
      cell.classList.add('is-today');
    }
    if (recordMap.has(dateStr)) {
      cell.classList.add('is-checked');
      const reward = formatQuotaUsd(recordMap.get(dateStr), unit);
      cell.title = `${dateStr} 已签到 (${reward})`;
    } else {
      cell.title = dateStr;
    }
    el.checkinCalendarGrid.appendChild(cell);
  }
}

function getAllCandidateModels() {
  const map = new Map();

  for (const c of state.catalogModels || []) {
    if (!c?.model_name) continue;
    map.set(c.model_name, {
      model_name: c.model_name,
      vendor: c.vendor || '',
      source: '站点目录',
    });
  }

  for (const name of state.metrics?.discoveredModels || []) {
    if (!map.has(name)) {
      map.set(name, { model_name: name, vendor: '', source: '近期流量' });
    }
  }

  for (const name of DEFAULT_MODELS) {
    if (!map.has(name)) {
      map.set(name, { model_name: name, vendor: '', source: '预设' });
    }
  }

  for (const name of state.config?.selectedModels || []) {
    if (!map.has(name)) {
      map.set(name, { model_name: name, vendor: '', source: '自定义' });
    }
  }

  const cachedByName = new Map();
  for (const m of state.metrics?.models || []) {
    cachedByName.set(m.model_name, m);
  }

  return Array.from(map.values()).map((entry) => {
    const cached = cachedByName.get(entry.model_name);
    return {
      ...entry,
      status: cached ? cached.status : null,
      latestRate: cached && cached.hasData ? cached.latestRate : null,
    };
  });
}

function renderModelsView() {
  const selected = state.config?.selectedModels || [];
  const selectedSet = new Set(selected);
  el.modelsPickedCount.textContent = String(selected.length);
  el.selectedCountBadge.textContent = String(selected.length);
  el.chkShowExtra.checked = Boolean(state.config?.showExtraModels);

  el.selectedOrderList.textContent = '';
  if (selected.length === 0) {
    const emptyHint = document.createElement('div');
    emptyHint.className = 'hint-text';
    emptyHint.textContent = '暂无已选模型，请在下方勾选或手动添加。';
    el.selectedOrderList.appendChild(emptyHint);
  } else {
    selected.forEach((name, idx) => {
      const row = document.createElement('div');
      row.className = 'order-row';

      const label = document.createElement('span');
      label.className = 'order-row-name';
      label.textContent = `${idx + 1}. ${name}`;

      const btns = document.createElement('div');
      btns.className = 'order-row-btns';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'tiny-icon-btn';
      upBtn.textContent = '↑';
      upBtn.disabled = idx === 0;
      upBtn.title = '上移';
      upBtn.addEventListener('click', async () => {
        const arr = [...state.config.selectedModels];
        [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
        await saveConfigPatch({ selectedModels: arr });
        renderModelsView();
      });

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'tiny-icon-btn';
      downBtn.textContent = '↓';
      downBtn.disabled = idx === selected.length - 1;
      downBtn.title = '下移';
      downBtn.addEventListener('click', async () => {
        const arr = [...state.config.selectedModels];
        [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
        await saveConfigPatch({ selectedModels: arr });
        renderModelsView();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'tiny-icon-btn';
      delBtn.textContent = '×';
      delBtn.title = '移除';
      delBtn.addEventListener('click', async () => {
        const arr = state.config.selectedModels.filter((m) => m !== name);
        await saveConfigPatch({ selectedModels: arr });
        renderModelsView();
      });

      btns.appendChild(upBtn);
      btns.appendChild(downBtn);
      btns.appendChild(delBtn);
      row.appendChild(label);
      row.appendChild(btns);
      el.selectedOrderList.appendChild(row);
    });
  }

  const q = state.catalogQuery.trim().toLowerCase();
  const candidates = getAllCandidateModels().filter((item) => {
    if (!q) return true;
    return (
      item.model_name.toLowerCase().includes(q) ||
      item.vendor.toLowerCase().includes(q)
    );
  });

  el.catalogList.textContent = '';
  if (candidates.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint-text';
    empty.textContent = '没有匹配的候选模型，可直接上方输入模型名添加。';
    el.catalogList.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of candidates) {
    const row = document.createElement('label');
    row.className = 'catalog-row';

    const left = document.createElement('div');
    left.className = 'catalog-left';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = selectedSet.has(item.model_name);
    chk.addEventListener('change', async () => {
      const current = [...(state.config.selectedModels || [])];
      if (chk.checked && !current.includes(item.model_name)) {
        current.push(item.model_name);
      } else if (!chk.checked) {
        const idx = current.indexOf(item.model_name);
        if (idx >= 0) current.splice(idx, 1);
      }
      await saveConfigPatch({ selectedModels: current });
      renderModelsView();
    });

    left.appendChild(chk);

    if (item.status) {
      const dot = document.createElement('span');
      dot.className = `status-dot is-${item.status}`;
      left.appendChild(dot);
    }

    const nameSpan = document.createElement('span');
    nameSpan.className = 'catalog-name';
    nameSpan.textContent = item.model_name;
    left.appendChild(nameSpan);

    const meta = document.createElement('span');
    meta.className = 'catalog-meta';
    if (item.latestRate !== null) {
      meta.textContent = formatRate(item.latestRate);
    } else {
      meta.textContent = item.vendor || item.source;
    }

    row.appendChild(left);
    row.appendChild(meta);
    frag.appendChild(row);
  }
  el.catalogList.appendChild(frag);
}

function updateAuthDiagUI() {
  const mode = el.radioAuthManual.checked ? 'manual' : 'auto';
  el.autoAuthPanel.hidden = mode !== 'auto';
  el.manualTokenPanel.hidden = mode !== 'manual';

  el.authDiagLines.textContent = '';
  const diag = state.authStatus || {};
  const lines = [];
  if (diag.hasRefreshCookie) {
    lines.push('浏览器 Cookie：已登录（检测到有效会话 Cookie）');
  } else if (diag.hasSessionFlag) {
    lines.push('浏览器 Cookie：检测到会话标记，请点击「立即刷新登录态」验证');
  } else {
    lines.push('浏览器 Cookie：未检测到登录会话，请先打开中转站登录');
  }

  if (diag.username) {
    lines.push(`当前账号：${diag.username}`);
  }
  if (diag.tokenExpiresAt) {
    const remainMin = Math.round((diag.tokenExpiresAt - Date.now() / 1000) / 60);
    lines.push(
      remainMin > 0
        ? `Access Token：有效（约 ${remainMin} 分钟后自动续期）`
        : 'Access Token：已到期，下次请求将自动续期'
    );
  }

  for (const line of lines) {
    const div = document.createElement('div');
    div.textContent = line;
    el.authDiagLines.appendChild(div);
  }

  const manualPayload = decodeJwtPayload(el.inputManualToken.value);
  if (el.inputManualToken.value.trim()) {
    if (manualPayload?.exp) {
      const expDate = new Date(manualPayload.exp * 1000);
      const valid = manualPayload.exp > Date.now() / 1000;
      el.manualTokenHint.textContent = valid
        ? `JWT 有效期至：${expDate.toLocaleString()}`
        : `该 JWT 已于 ${expDate.toLocaleString()} 过期`;
    } else {
      el.manualTokenHint.textContent = '已输入自定义 Token';
    }
  } else {
    el.manualTokenHint.textContent = '可直接在下方 cURL 导入框粘贴命令自动提取 Token';
  }
}

function renderSettingsView() {
  el.inputBaseUrl.value = state.config?.baseUrl || DEFAULT_BASE_URL;
  const isManual = state.config?.authMode === 'manual';
  el.radioAuthAuto.checked = !isManual;
  el.radioAuthManual.checked = isManual;
  el.inputManualToken.value = state.config?.manualToken || '';
  el.chkBadgeEnabled.checked = state.config?.badgeEnabled !== false;
  el.selectAutoRefresh.value = String(state.config?.autoRefreshMinutes || 0);
  updateAuthDiagUI();
}

async function ensureHostPermission(origin) {
  if (!chrome.permissions) return true;
  const pattern = `${origin}/*`;
  const has = await chrome.permissions.contains({ origins: [pattern] });
  if (has) return true;
  return chrome.permissions.request({ origins: [pattern] });
}

async function refreshMetrics() {
  state.loading = true;
  state.error = null;
  renderMonitorView();

  const res = await sendBgMessage({ type: 'FETCH_METRICS' });
  state.loading = false;
  state.authStatus = res.authStatus || state.authStatus;

  if (res.ok) {
    state.metrics = res.data;
    state.fetchedAt = res.fetchedAt;
    state.error = null;
  } else {
    state.error = {
      errorCode: res.errorCode,
      message: res.message,
    };
  }
  renderMonitorView();
}

async function refreshCheckinStatus() {
  state.checkinLoading = true;
  state.checkinError = null;
  if (state.activeView === 'checkin') {
    renderCheckinView();
  } else {
    renderCheckinStrip();
  }

  const res = await sendBgMessage({ type: 'FETCH_CHECKIN_STATUS' });
  state.checkinLoading = false;
  state.authStatus = res.authStatus || state.authStatus;

  if (res.ok) {
    state.checkinState = res.checkinState;
    state.checkinError = null;
  } else {
    state.checkinError = res.message || '获取签到状态失败';
  }

  if (state.activeView === 'checkin') {
    renderCheckinView();
  } else {
    updateHeaderStatus();
    renderCheckinStrip();
  }
}

async function handleDoCheckin() {
  if (state.checkinSubmitting) return;
  state.checkinSubmitting = true;
  state.checkinError = null;
  if (state.activeView === 'checkin') {
    renderCheckinView();
  } else {
    renderCheckinStrip();
  }

  const res = await sendBgMessage({ type: 'DO_CHECKIN' });
  state.checkinSubmitting = false;
  state.authStatus = res.authStatus || state.authStatus;

  if (res.ok) {
    state.checkinState = res.checkinState;
    const unit = state.checkinState?.quotaPerUnit;
    if (res.alreadyCheckedIn) {
      showToast('今日已签到过');
    } else {
      const reward = res.quotaAwarded > 0 ? `，获得 ${formatQuotaUsd(res.quotaAwarded, unit)}` : '';
      showToast(`签到成功${reward}`);
    }
  } else {
    state.checkinError = res.message || '签到失败';
    showToast(state.checkinError);
    if (res.errorCode === 'TURNSTILE_REQUIRED') {
      const baseUrl = state.config?.baseUrl || DEFAULT_BASE_URL;
      sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/profile` });
    }
  }

  if (state.activeView === 'checkin') {
    renderCheckinView();
  } else {
    updateHeaderStatus();
    renderCheckinStrip();
  }
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function bindEvents() {
  el.btnRefresh.addEventListener('click', () => {
    refreshMetrics();
    refreshCheckinStatus();
  });
  el.btnOpenCheckin.addEventListener('click', () => {
    setView('checkin');
    refreshCheckinStatus();
  });
  el.btnOpenModels.addEventListener('click', () => setView('models'));
  el.btnOpenSettings.addEventListener('click', () => setView('settings'));
  el.btnOpenSite.addEventListener('click', () => {
    const baseUrl = state.config?.baseUrl || DEFAULT_BASE_URL;
    sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/pricing` });
  });

  // Home check-in strip
  el.checkinStripOpen.addEventListener('click', () => {
    setView('checkin');
    refreshCheckinStatus();
  });
  el.checkinStripOpen.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      setView('checkin');
      refreshCheckinStatus();
    }
  });
  el.btnCheckinDetail.addEventListener('click', () => {
    setView('checkin');
    refreshCheckinStatus();
  });
  el.btnQuickCheckin.addEventListener('click', handleDoCheckin);

  // Check-in subview
  el.btnCheckinBack.addEventListener('click', () => {
    setView('monitor');
    renderMonitorView();
  });
  el.btnRefreshCheckin.addEventListener('click', refreshCheckinStatus);
  el.btnDoCheckin.addEventListener('click', handleDoCheckin);
  el.btnOpenProfileCheckin.addEventListener('click', () => {
    const baseUrl = state.config?.baseUrl || DEFAULT_BASE_URL;
    sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/profile` });
  });

  const saveLinkageSettings = async (changedKey) => {
    const autoCheckinOnVisit = el.chkAutoCheckinVisit.checked;
    const checkinNotifyEnabled = el.chkCheckinNotify.checked;
    await saveConfigPatch({
      autoCheckinOnVisit,
      checkinNotifyEnabled,
    });
    renderCheckinView();
    if (changedKey === 'notify') {
      showToast(checkinNotifyEnabled ? '已开启签到桌面通知' : '已关闭签到桌面通知');
    } else {
      showToast(autoCheckinOnVisit ? '已开启站点访问自动补签' : '已关闭访问自动补签');
    }
  };

  el.chkAutoCheckinVisit.addEventListener('change', () => saveLinkageSettings('visit'));
  el.chkCheckinNotify.addEventListener('change', () => saveLinkageSettings('notify'));

  // Monitor controls
  el.hoursSegmented.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.seg-btn');
    if (!btn) return;
    const hours = Number(btn.dataset.hours);
    if (!HOURS_OPTIONS.includes(hours) || hours === state.config?.hours) return;
    await saveConfigPatch({ hours });
    await refreshMetrics();
  });

  el.monitorSearch.addEventListener('input', () => {
    state.monitorQuery = el.monitorSearch.value;
    renderMonitorView();
  });

  el.filterPills.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.chip-btn');
    if (!btn) return;
    await saveConfigPatch({ filterBy: btn.dataset.filter });
    renderMonitorView();
  });

  el.sortSelect.addEventListener('change', async () => {
    await saveConfigPatch({ sortBy: el.sortSelect.value });
    renderMonitorView();
  });

  // Model Picker events
  el.btnModelsBack.addEventListener('click', async () => {
    const before = state.modelsSnapshotBeforeEdit || [];
    const after = state.config?.selectedModels || [];
    setView('monitor');
    if (!arraysEqual(before, after)) {
      await refreshMetrics();
    } else {
      renderMonitorView();
    }
  });

  el.btnSyncCatalog.addEventListener('click', async () => {
    el.btnSyncCatalog.disabled = true;
    el.btnSyncCatalog.textContent = '同步中...';
    const res = await sendBgMessage({ type: 'FETCH_CATALOG' });
    el.btnSyncCatalog.disabled = false;
    el.btnSyncCatalog.textContent = '同步站点模型';
    if (res.ok) {
      state.catalogModels = res.catalogModels || [];
      showToast(`已同步 ${state.catalogModels.length} 个站点模型`);
      renderModelsView();
    } else {
      showToast(res.message || '同步失败，请确认登录态');
    }
  });

  const handleAddCustom = async () => {
    const added = parseModelInputList(el.customModelInput.value);
    if (added.length === 0) return;
    const next = [...(state.config.selectedModels || [])];
    let newCount = 0;
    for (const m of added) {
      if (!next.includes(m)) {
        next.push(m);
        newCount += 1;
      }
    }
    el.customModelInput.value = '';
    await saveConfigPatch({ selectedModels: next });
    renderModelsView();
    showToast(newCount > 0 ? `已添加 ${newCount} 个模型` : '模型已在监控列表中');
  };

  el.btnAddCustomModel.addEventListener('click', handleAddCustom);
  el.customModelInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      handleAddCustom();
    }
  });

  el.catalogSearch.addEventListener('input', () => {
    state.catalogQuery = el.catalogSearch.value;
    renderModelsView();
  });

  el.btnSelectAvailable.addEventListener('click', async () => {
    const availSet = new Set(
      (state.metrics?.models || [])
        .filter((m) => m.status === 'healthy' || m.status === 'degraded')
        .map((m) => m.model_name)
    );
    if (availSet.size === 0) {
      showToast('当前缓存中暂无可用模型，请先刷新数据');
      return;
    }
    const next = (state.config.selectedModels || []).filter((m) => availSet.has(m));
    await saveConfigPatch({ selectedModels: next });
    renderModelsView();
    showToast(`已保留 ${next.length} 个可用模型`);
  });

  el.btnResetDefault.addEventListener('click', async () => {
    await saveConfigPatch({ selectedModels: [...DEFAULT_MODELS] });
    renderModelsView();
    showToast('已恢复默认 19 个模型');
  });

  el.btnClearModels.addEventListener('click', async () => {
    await saveConfigPatch({ selectedModels: [] });
    renderModelsView();
    showToast('已清空已选模型');
  });

  el.btnSelectFiltered.addEventListener('click', async () => {
    const q = state.catalogQuery.trim().toLowerCase();
    const matched = getAllCandidateModels()
      .filter((item) => !q || item.model_name.toLowerCase().includes(q) || item.vendor.toLowerCase().includes(q))
      .map((item) => item.model_name);
    const next = [...(state.config.selectedModels || [])];
    for (const m of matched) {
      if (!next.includes(m)) next.push(m);
    }
    await saveConfigPatch({ selectedModels: next });
    renderModelsView();
    showToast(`已全选当前筛选 ${matched.length} 项`);
  });

  el.chkShowExtra.addEventListener('change', async () => {
    await saveConfigPatch({ showExtraModels: el.chkShowExtra.checked });
    state.modelsSnapshotBeforeEdit = ['__force_refresh__'];
  });

  // Settings events
  el.btnSettingsBack.addEventListener('click', () => setView('monitor'));
  el.radioAuthAuto.addEventListener('change', updateAuthDiagUI);
  el.radioAuthManual.addEventListener('change', updateAuthDiagUI);
  el.inputManualToken.addEventListener('input', updateAuthDiagUI);

  el.btnToggleToken.addEventListener('click', () => {
    const isHidden = el.inputManualToken.type === 'password';
    el.inputManualToken.type = isHidden ? 'text' : 'password';
    el.btnToggleToken.textContent = isHidden ? '隐藏' : '显示';
  });

  el.btnRefreshAuth.addEventListener('click', async () => {
    el.btnRefreshAuth.disabled = true;
    const res = await sendBgMessage({ type: 'REFRESH_AUTH' });
    el.btnRefreshAuth.disabled = false;
    state.authStatus = res.authStatus || state.authStatus;
    updateAuthDiagUI();
    showToast(res.ok ? '登录态刷新成功' : res.message || '刷新失败');
  });

  el.btnOpenLogin.addEventListener('click', () => {
    const baseUrl = state.config?.baseUrl || DEFAULT_BASE_URL;
    sendBgMessage({ type: 'OPEN_URL', url: `${baseUrl}/login` });
  });

  el.btnSaveSettings.addEventListener('click', async () => {
    let normalizedUrl;
    try {
      normalizedUrl = normalizeBaseUrl(el.inputBaseUrl.value);
    } catch (err) {
      showToast(err.message);
      return;
    }

    if (normalizedUrl !== DEFAULT_BASE_URL) {
      const granted = await ensureHostPermission(normalizedUrl);
      if (!granted) {
        showToast('未获得访问该域名的权限，无法保存');
        return;
      }
    }

    const authMode = el.radioAuthManual.checked ? 'manual' : 'auto';
    const manualToken = cleanBearerToken(el.inputManualToken.value);
    if (authMode === 'manual' && !manualToken) {
      showToast('请先填写 Bearer Token 或切换为自动模式');
      return;
    }

    await saveConfigPatch({
      baseUrl: normalizedUrl,
      authMode,
      manualToken,
      badgeEnabled: el.chkBadgeEnabled.checked,
      autoRefreshMinutes: Number(el.selectAutoRefresh.value) || 0,
    });
    showToast('设置已保存');
    setView('monitor');
    await Promise.all([refreshMetrics(), refreshCheckinStatus()]);
  });

  el.inputCurl.addEventListener('input', () => {
    const text = el.inputCurl.value.trim();
    if (!text) {
      el.curlPreview.textContent = '';
      return;
    }
    const parsed = parseCurlCommand(text);
    const parts = [];
    if (parsed.baseUrl) parts.push(`站点: ${parsed.baseUrl}`);
    if (parsed.hours && HOURS_OPTIONS.includes(parsed.hours)) parts.push(`窗口: ${parsed.hours}h`);
    parts.push(`模型: ${parsed.models.length} 个`);
    parts.push(`Token: ${parsed.token ? '已识别' : '未识别'}`);
    el.curlPreview.textContent = `解析结果 → ${parts.join(' · ')}`;
  });

  const applyCurlImport = async (includeToken) => {
    const parsed = parseCurlCommand(el.inputCurl.value);
    if (!parsed.baseUrl && parsed.models.length === 0 && !parsed.token) {
      showToast('未能从输入中解析出有效接口信息');
      return;
    }

    const patch = {};
    if (parsed.baseUrl) {
      const granted =
        parsed.baseUrl === DEFAULT_BASE_URL || (await ensureHostPermission(parsed.baseUrl));
      if (!granted) {
        showToast('未获得目标域名权限');
        return;
      }
      patch.baseUrl = parsed.baseUrl;
    }
    if (parsed.hours && HOURS_OPTIONS.includes(parsed.hours)) {
      patch.hours = parsed.hours;
    }
    if (parsed.models.length > 0) {
      patch.selectedModels = parsed.models;
    }
    if (includeToken && parsed.token) {
      patch.authMode = 'manual';
      patch.manualToken = parsed.token;
    }

    await saveConfigPatch(patch);
    showToast(`已导入 ${parsed.models.length} 个模型${includeToken && parsed.token ? '及 Token' : ''}`);
    setView('monitor');
    await Promise.all([refreshMetrics(), refreshCheckinStatus()]);
  };

  el.btnImportCurlModels.addEventListener('click', () => applyCurlImport(false));
  el.btnImportCurlAll.addEventListener('click', () => applyCurlImport(true));
}

function cacheDomElements() {
  const ids = [
    'conn-dot',
    'last-updated-text',
    'btn-refresh',
    'btn-open-checkin',
    'checkin-nav-dot',
    'btn-open-models',
    'selected-count-badge',
    'btn-open-settings',
    'btn-open-site',
    'view-monitor',
    'view-checkin',
    'view-models',
    'view-settings',
    'hours-segmented',
    'site-host-pill',
    'checkin-strip-open',
    'checkin-strip-dot',
    'checkin-strip-text',
    'checkin-auto-tag',
    'btn-quick-checkin',
    'btn-checkin-detail',
    'summary-distribution',
    'summary-rate',
    'summary-perf',
    'monitor-search',
    'filter-pills',
    'sort-select',
    'error-banner',
    'error-title',
    'error-desc',
    'error-actions',
    'model-list',
    'btn-checkin-back',
    'btn-refresh-checkin',
    'checkin-hero-badge',
    'checkin-hero-date',
    'checkin-hero-reward',
    'btn-do-checkin',
    'checkin-stat-month',
    'checkin-stat-total',
    'checkin-stat-quota',
    'chk-auto-checkin-visit',
    'chk-checkin-notify',
    'checkin-linkage-info',
    'checkin-calendar-title',
    'btn-open-profile-checkin',
    'checkin-calendar-grid',
    'btn-models-back',
    'models-picked-count',
    'btn-sync-catalog',
    'custom-model-input',
    'btn-add-custom-model',
    'btn-select-available',
    'btn-reset-default',
    'btn-clear-models',
    'selected-order-list',
    'btn-select-filtered',
    'catalog-search',
    'catalog-list',
    'chk-show-extra',
    'btn-settings-back',
    'btn-save-settings',
    'input-base-url',
    'radio-auth-auto',
    'radio-auth-manual',
    'auto-auth-panel',
    'auth-diag-lines',
    'btn-refresh-auth',
    'btn-open-login',
    'manual-token-panel',
    'input-manual-token',
    'btn-toggle-token',
    'manual-token-hint',
    'chk-badge-enabled',
    'select-auto-refresh',
    'input-curl',
    'curl-preview',
    'btn-import-curl-models',
    'btn-import-curl-all',
    'toast',
  ];
  for (const id of ids) {
    const camel = id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    el[camel] = $(id);
  }
}

async function init() {
  cacheDomElements();
  bindEvents();

  const initial = await sendBgMessage({ type: 'GET_INITIAL_STATE' });
  if (initial.ok) {
    state.config = initial.config;
    state.metrics = initial.cache?.metrics || null;
    state.fetchedAt = initial.cache?.fetchedAt || null;
    state.catalogModels = initial.cache?.catalogModels || [];
    state.checkinState = initial.checkinState || null;
    state.authStatus = initial.authStatus || null;
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'DATA_UPDATED') return;
    if (message.metrics) {
      state.metrics = message.metrics;
      state.fetchedAt = message.fetchedAt || Date.now();
      state.error = null;
    }
    if (message.checkinState) {
      state.checkinState = message.checkinState;
      state.checkinError = null;
    }
    if (message.authStatus) {
      state.authStatus = message.authStatus;
    }
    if (state.activeView === 'checkin') {
      renderCheckinView();
    } else {
      renderMonitorView();
      if (state.activeView === 'settings') {
        updateAuthDiagUI();
      }
    }
  });

  renderMonitorView();
  await Promise.all([refreshMetrics(), refreshCheckinStatus()]);
}

document.addEventListener('DOMContentLoaded', init);
