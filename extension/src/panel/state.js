/**
 * panel/state.js — 侧栏共享状态、DOM 引用、per-tab UI 状态容器与进度状态机
 */

import { LLMClient } from '../llm/index.js';

export const QA_MAX_TURNS = 20;
export const STATUS_BASE_CLASS = 'acc-status';
export const PROG_KINDS = ['capture', 'summary', 'qa'];
const PANEL_UI_MAX_TABS = 20;

export const state = {
  configCache: null,
  currentCapture: null,
  currentSummary: null,
  currentFieldSel: null,
  currentQa: null,
  currentShareUrl: null,
  currentCaptureTabId: null,
  summaryAbortCtrl: null,
  qaAbortCtrl: null,
  qaStreaming: false,
  summaryTimeoutMs: 150000,
  summaryLlmMs: 0,
  pendingPreviewCapture: null,
  panelTabId: null,
  panelUiTabs: new Map(),
  activeLlmProfileMeta: { webSearch: false, wsSupported: false, wsHint: '', providerName: '' },
};

// 跨模块回调钩子（避免模块间循环依赖）
export const hooks = {
  showResult: null,
  hideResult: null,
  syncShareMenuUI: null,
  showCapturedContent: null,
  clearPreviewFrame: null,
  hydratePendingPreview: null,
  renderSummaryFrame: null,
  renderFieldChips: null,
  renderQaTurns: null,
  setFrameCollapsible: null,
  expandFrame: null,
  currentExpandedFrameId: null,
  restoreExpandedFrame: null,
  archiveCaptureToOrigin: null,
  archiveSummaryToOrigin: null,
  archiveQaToOrigin: null,
};

export const dom = {
  doc: null,
  captureStatus: null,
  captureStatusText: null,
  captureHeader: null,
  captureBody: null,
  summaryHeader: null,
  summaryBody: null,
  summaryStatus: null,
  summaryStatusText: null,
  privacyNoticeEl: null,
  privacyPolicyLinkEl: null,
  privacyAckBtnEl: null,
  bottomBar: null,
  resultLink: null,
  shareUrlEl: null,
  copyLink: null,
  shareDropdown: null,
  shareMenuBtn: null,
  shareMenuLabel: null,
  shareMenu: null,
  shareLinkItem: null,
  exportFileItem: null,
  exportFileHint: null,
  openLibraryBtn: null,
  openOptionsBtn: null,
  accountStateEl: null,
  captureFullBtn: null,
  captureMainBtn: null,
  previewFrame: null,
  previewScaler: null,
  previewWrap: null,
  previewInfo: null,
  previewPane: null,
  summaryBtn: null,
  summarySection: null,
  summaryFields: null,
  summaryProgress: null,
  summaryHistory: null,
  summaryCancelBtn: null,
  captureProgress: null,
  captureCancelBtn: null,
  captureHistory: null,
  qaSection: null,
  qaMessages: null,
  qaStatus: null,
  qaStatusText: null,
  qaCancelBtn: null,
  qaInput: null,
  qaSendBtn: null,
  qaWebSearchBtn: null,
  qaNewBtn: null,
  qaInfo: null,
  qaHeader: null,
  qaBody: null,
  PROG_DOM: {},
};

export function resetPanelState() {
  stopAllProgTickers();
  state.configCache = null;
  state.currentCapture = null;
  state.currentSummary = null;
  state.currentFieldSel = null;
  state.currentQa = null;
  state.currentShareUrl = null;
  state.currentCaptureTabId = null;
  state.summaryAbortCtrl = null;
  state.qaAbortCtrl = null;
  state.qaStreaming = false;
  state.summaryTimeoutMs = 150000;
  state.summaryLlmMs = 0;
  state.pendingPreviewCapture = null;
  state.panelTabId = null;
  state.panelUiTabs = new Map();
  state.activeLlmProfileMeta = { webSearch: false, wsSupported: false, wsHint: '', providerName: '' };
}

export function bindPanelDom(doc = document) {
  dom.doc = doc;
  const byId = (id) => doc.getElementById(id);
  dom.captureStatus = byId('captureStatus');
  dom.captureStatusText = byId('captureStatusText');
  dom.captureHeader = byId('captureHeader');
  dom.captureBody = byId('captureBody');
  dom.summaryHeader = byId('summaryHeader');
  dom.summaryBody = byId('summaryBody');
  dom.summaryStatus = byId('summaryStatus');
  dom.summaryStatusText = byId('summaryStatusText');
  dom.privacyNoticeEl = byId('privacyNotice');
  dom.privacyPolicyLinkEl = byId('privacyPolicyLink');
  dom.privacyAckBtnEl = byId('privacyAckBtn');
  dom.bottomBar = byId('bottomBar');
  dom.resultLink = byId('resultLink');
  dom.shareUrlEl = byId('shareUrl');
  dom.copyLink = byId('copyLink');
  dom.shareDropdown = byId('shareDropdown');
  dom.shareMenuBtn = byId('shareMenuBtn');
  dom.shareMenuLabel = byId('shareMenuLabel');
  dom.shareMenu = byId('shareMenu');
  dom.shareLinkItem = byId('shareLinkItem');
  dom.exportFileItem = byId('exportFileItem');
  dom.exportFileHint = byId('exportFileHint');
  dom.openLibraryBtn = byId('openLibrary');
  dom.openOptionsBtn = byId('openOptions');
  dom.accountStateEl = byId('accountState');
  dom.captureFullBtn = byId('captureFull');
  dom.captureMainBtn = byId('captureMain');
  dom.previewFrame = byId('previewFrame');
  dom.previewScaler = byId('previewScaler');
  dom.previewWrap = byId('previewWrap');
  dom.previewInfo = byId('previewInfo');
  dom.previewPane = byId('previewPane');
  dom.summaryBtn = byId('summaryBtn');
  dom.summarySection = byId('summarySection');
  dom.summaryFields = byId('summaryFields');
  dom.summaryProgress = byId('summaryProgress');
  dom.summaryHistory = byId('summaryHistory');
  dom.summaryCancelBtn = byId('summaryCancelBtn');
  dom.captureProgress = byId('captureProgress');
  dom.captureCancelBtn = byId('captureCancelBtn');
  dom.captureHistory = byId('captureProgressHistory');
  dom.qaSection = byId('qaSection');
  dom.qaMessages = byId('qaMessages');
  dom.qaStatus = byId('qaStatus');
  dom.qaStatusText = byId('qaStatusText');
  dom.qaCancelBtn = byId('qaCancelBtn');
  dom.qaInput = byId('qaInput');
  dom.qaSendBtn = byId('qaSendBtn');
  dom.qaWebSearchBtn = byId('qaWebSearchBtn');
  dom.qaNewBtn = byId('qaNewBtn');
  dom.qaInfo = byId('qaInfo');
  dom.qaHeader = byId('qaHeader');
  dom.qaBody = byId('qaBody');

  dom.PROG_DOM = {
    capture: { bar: dom.captureStatus, text: dom.captureStatusText, detail: dom.captureProgress, history: dom.captureHistory, cancel: dom.captureCancelBtn },
    summary: { bar: dom.summaryStatus, text: dom.summaryStatusText, detail: dom.summaryProgress, history: dom.summaryHistory, cancel: dom.summaryCancelBtn },
    qa: { bar: dom.qaStatus, text: dom.qaStatusText, detail: null, history: null, cancel: dom.qaCancelBtn },
  };
}

export function effectiveServerUrl() {
  const cfg = state.configCache || {};
  return String(cfg.serverUrl || '').trim().replace(/\/+$/, '');
}

export function privacyPolicyUrl() {
  const base = effectiveServerUrl();
  return base ? base + '/privacy' : '';
}

export function syncPrivacyPolicyLink() {
  if (!dom.privacyPolicyLinkEl) return;
  const href = privacyPolicyUrl();
  if (href) {
    dom.privacyPolicyLinkEl.href = href;
    dom.privacyPolicyLinkEl.hidden = false;
  } else {
    dom.privacyPolicyLinkEl.href = '#';
    dom.privacyPolicyLinkEl.hidden = true;
  }
}

export async function initPrivacyNotice() {
  const notice = dom.privacyNoticeEl;
  if (!notice) return;
  syncPrivacyPolicyLink();

  let acked = false;
  try {
    const stored = await chrome.storage.local.get('privacyNoticeAck');
    acked = stored && stored.privacyNoticeAck === true;
  } catch { /* fallback */ }
  if (acked) { notice.hidden = true; return; }

  notice.hidden = false;
  const btn = dom.privacyAckBtnEl;
  if (btn) {
    btn.addEventListener('click', async () => {
      notice.hidden = true;
      try { await chrome.storage.local.set({ privacyNoticeAck: true }); } catch { /* ignore */ }
    });
  }
}

function newProgressState() {
  return { startMs: 0, liveText: '', running: false, history: [], timerId: null, cancelVisible: false, cancelDisabled: false, cancelText: '取消' };
}

function newPanelUiState() {
  return {
    captureMode: null,
    qaDraft: '',
    shareUrl: null,
    captureTabId: null,
    capturePort: null,
    badges: { capture: null, summary: null, qa: null },
    progs: { capture: newProgressState(), summary: newProgressState(), qa: newProgressState() },
    detailsVisible: { capture: false, summary: false, qa: false },
    busy: {},
    aborts: {},
    summaryLlmMs: 0,
    summaryPendingCapture: null,
    qaWebSearch: null,
    qaStream: null,
  };
}

export function panelUiKey(tabId) {
  return tabId == null ? 0 : tabId;
}

export function panelUiOf(tabId) {
  const key = panelUiKey(tabId);
  let st = state.panelUiTabs.get(key);
  if (!st) {
    st = newPanelUiState();
    state.panelUiTabs.set(key, st);
    while (state.panelUiTabs.size > PANEL_UI_MAX_TABS) {
      const oldest = state.panelUiTabs.keys().next().value;
      if (oldest === key) break;
      state.panelUiTabs.delete(oldest);
    }
  }
  return st;
}

export function cancelQaStreamTimers(ui) {
  const ref = ui && ui.qaStream;
  if (!ref) return;
  if (ref.timerId != null) { clearTimeout(ref.timerId); ref.timerId = null; }
  if (ref.rafId != null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ref.rafId);
    ref.rafId = null;
  }
}

export function stopProgTickersFor(tabId) {
  const ui = state.panelUiTabs.get(panelUiKey(tabId));
  if (!ui) return;
  for (const kind of PROG_KINDS) {
    const st = ui.progs[kind];
    if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
  }
  cancelQaStreamTimers(ui);
}

export function stopAllProgTickers() {
  for (const ui of state.panelUiTabs.values()) {
    for (const kind of PROG_KINDS) {
      const st = ui.progs[kind];
      if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
    }
    cancelQaStreamTimers(ui);
  }
}

export function dropPanelUiState(tabId) {
  stopProgTickersFor(tabId);
  const ui = state.panelUiTabs.get(panelUiKey(tabId));
  if (ui) {
    ui.qaStream = null;
    if (ui.capturePort) {
      try { ui.capturePort.disconnect(); } catch { /* ignore */ }
      ui.capturePort = null;
    }
  }
  state.panelUiTabs.delete(panelUiKey(tabId));
}

export function panelUiStateCount() {
  return state.panelUiTabs.size;
}

export function panelSlotTabId(tabId) {
  return state.panelTabId == null ? null : tabId;
}

export function panelShows(tabId) {
  return tabId === state.panelTabId;
}

export function captureOwnerTabId(capture) {
  if (capture && capture.ownerTabId != null) return panelSlotTabId(capture.ownerTabId);
  return state.panelTabId;
}

export function effectiveQaWebSearch(tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  return typeof ui.qaWebSearch === 'boolean' ? ui.qaWebSearch : !!state.activeLlmProfileMeta.webSearch;
}

export function syncQaWebSearchBtn(tabId = state.panelTabId) {
  if (!dom.qaWebSearchBtn || !panelShows(tabId)) return;
  const on = effectiveQaWebSearch(tabId);
  dom.qaWebSearchBtn.classList.toggle('on', on);
  dom.qaWebSearchBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  const suffix = state.activeLlmProfileMeta.wsHint ? `（${state.activeLlmProfileMeta.wsHint}）` : '';
  dom.qaWebSearchBtn.title = (on ? '已开启问答联网搜索' : '开启问答联网搜索') + suffix;
}

export async function refreshPanelLlmUi() {
  try {
    const llm = await LLMClient.loadConfig();
    const profiles = llm.profiles || [];
    const ws = LLMClient.webSearchPayloadFor(llm);
    const active = profiles.find((p) => p.id === llm.activeProfileId) || profiles[0];
    state.activeLlmProfileMeta = {
      webSearch: !!llm.webSearch,
      wsSupported: !!ws.supported,
      wsHint: ws.hint || '',
      providerName: (active && active.name) || '',
    };
    syncQaWebSearchBtn(state.panelTabId);
  } catch { /* ignore */ }
}

export function renderBadgeDom(kind, tabId) {
  const d = dom.PROG_DOM[kind];
  if (!d || !d.bar || !d.text) return;
  const b = panelUiOf(tabId).badges[kind];
  if (!b) {
    d.bar.style.display = 'none';
    d.bar.className = STATUS_BASE_CLASS;
    d.bar.title = '';
    d.text.textContent = '';
    return;
  }
  d.bar.style.display = '';
  d.bar.className = STATUS_BASE_CLASS + (b.type ? ' ' + b.type : '');
  d.bar.title = b.title || '';
  d.text.textContent = b.text;
}

function renderProgCancelDom(kind, tabId) {
  const d = dom.PROG_DOM[kind];
  if (!d || !d.cancel) return;
  const st = panelUiOf(tabId).progs[kind];
  d.cancel.style.display = st.cancelVisible ? '' : 'none';
  d.cancel.disabled = st.cancelDisabled;
  d.cancel.textContent = st.cancelText;
}

function renderProgHistory(kind, tabId) {
  const d = dom.PROG_DOM[kind];
  if (!d || !d.history || !dom.doc) return;
  const ui = panelUiOf(tabId);
  if (!ui.detailsVisible[kind]) return;
  const frag = dom.doc.createDocumentFragment();
  for (const line of ui.progs[kind].history) {
    const div = dom.doc.createElement('div');
    div.textContent = line;
    frag.appendChild(div);
  }
  d.history.textContent = '';
  d.history.appendChild(frag);
  d.history.scrollTop = d.history.scrollHeight;
}

function writeProgTick(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (!panelShows(tabId)) return;
  const d = dom.PROG_DOM[kind];
  if (d && d.text) {
    d.text.textContent = st.liveText + ' · 已等待 ' + ((Date.now() - st.startMs) / 1000).toFixed(1) + 's';
  }
}

function startProgTicker(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (!panelShows(tabId) || st.timerId != null) return;
  st.timerId = setInterval(() => writeProgTick(kind, tabId), 100);
}

function stopProgTicker(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
}

export function renderProgDom(kind, tabId) {
  const d = dom.PROG_DOM[kind];
  if (!d) return;
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  renderProgCancelDom(kind, tabId);
  if (d.detail) d.detail.style.display = ui.detailsVisible[kind] ? 'block' : 'none';
  if (ui.detailsVisible[kind]) renderProgHistory(kind, tabId);
  if (st.running && d.text) { d.text.textContent = st.liveText; startProgTicker(kind, tabId); }
}

export function setStatusBar(kind, message, type = '', tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  ui.badges[kind] = { text: message, type: type || '', title: ui.badges[kind] ? ui.badges[kind].title : '' };
  if (panelShows(tabId)) renderBadgeDom(kind, tabId);
}

export function setStatusTitle(kind, title, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  if (!ui.badges[kind]) return;
  ui.badges[kind].title = title || '';
  if (panelShows(tabId) && dom.PROG_DOM[kind] && dom.PROG_DOM[kind].bar) {
    dom.PROG_DOM[kind].bar.title = title || '';
  }
}

export function clearStatusBar(kind, tabId = state.panelTabId) {
  panelUiOf(tabId).badges[kind] = null;
  if (panelShows(tabId)) renderBadgeDom(kind, tabId);
}

export function showCaptureStatus(message, type = '', tabId = state.panelTabId) {
  setStatusBar('capture', message, type, tabId);
}

export function showSummaryStatus(message, type = '', tabId = state.panelTabId) {
  setStatusBar('summary', message, type, tabId);
}

export function showQaStatus(message, type = '', tabId = state.panelTabId) {
  setStatusBar('qa', message, type, tabId);
}

export function progBegin(kind, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.startMs = Date.now();
  st.liveText = '';
  st.running = false;
  st.history = [];
  st.cancelVisible = true;
  st.cancelDisabled = false;
  st.cancelText = '取消';
  ui.detailsVisible[kind] = false;
  if (panelShows(tabId)) {
    renderProgCancelDom(kind, tabId);
    const d = dom.PROG_DOM[kind];
    if (d && d.detail) d.detail.style.display = 'none';
  }
}

export function progShow(kind, text, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.liveText = text;
  st.running = true;
  st.cancelVisible = true;
  ui.badges[kind] = { text, type: 'loading', title: ui.badges[kind] ? ui.badges[kind].title : '' };
  if (!panelShows(tabId)) return;
  renderBadgeDom(kind, tabId);
  renderProgCancelDom(kind, tabId);
  if (dom.PROG_DOM[kind] && dom.PROG_DOM[kind].text) dom.PROG_DOM[kind].text.textContent = st.liveText;
  startProgTicker(kind, tabId);
}

export function progAppend(kind, text, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  const line = '[' + new Date().toLocaleTimeString() + '] ' + text;
  ui.progs[kind].history.push(line);
  if (!panelShows(tabId) || !ui.detailsVisible[kind]) return;
  const d = dom.PROG_DOM[kind];
  if (!d || !d.history || !dom.doc) return;
  const div = dom.doc.createElement('div');
  div.textContent = line;
  d.history.appendChild(div);
  d.history.scrollTop = d.history.scrollHeight;
}

export function progFinalize(kind, opts = {}, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.running = false;
  stopProgTicker(kind, tabId);
  st.cancelVisible = false;
  ui.detailsVisible[kind] = !!opts.failed;
  if (panelShows(tabId)) renderProgDom(kind, tabId);
}

export function progElapsed(kind, tabId = state.panelTabId) {
  const st = panelUiOf(tabId).progs[kind];
  return st.startMs ? Date.now() - st.startMs : 0;
}

export function setCancelBusy(kind, busy, tabId = state.panelTabId) {
  const st = panelUiOf(tabId).progs[kind];
  st.cancelDisabled = !!busy;
  st.cancelText = busy ? '取消中…' : '取消';
  if (panelShows(tabId)) renderProgCancelDom(kind, tabId);
}

export function setTabBusy(kind, tabId, busy) {
  const ui = panelUiOf(tabId);
  if (busy) ui.busy[kind] = true;
  else delete ui.busy[kind];
  if (panelShows(tabId)) applyBusyDom(tabId);
}

export function isTabBusy(kind, tabId = state.panelTabId) {
  return !!panelUiOf(tabId).busy[kind];
}

export function applyBusyDom(tabId) {
  const ui = panelUiOf(tabId);
  if (dom.summaryBtn) dom.summaryBtn.disabled = !!ui.busy.summary || !!ui.busy.capture;
  state.qaStreaming = !!ui.busy.qa;
  if (dom.qaInput) dom.qaInput.disabled = !!ui.busy.qa;
  if (dom.qaSendBtn) dom.qaSendBtn.disabled = !!ui.busy.qa || !!ui.busy.capture;
  if (dom.shareMenuBtn) dom.shareMenuBtn.disabled = !!ui.busy.upload;
  if (dom.shareMenuLabel) dom.shareMenuLabel.textContent = ui.busy.upload ? '上传中…' : '分享';
  if (dom.shareLinkItem) dom.shareLinkItem.disabled = !!ui.busy.upload;
  if (hooks.syncShareMenuUI) hooks.syncShareMenuUI();
}

export function setTabAbort(kind, tabId, ctrl) {
  const ui = panelUiOf(tabId);
  if (ctrl) ui.aborts[kind] = ctrl;
  else delete ui.aborts[kind];
  if (!panelShows(tabId)) return;
  if (kind === 'summary') state.summaryAbortCtrl = ctrl || null;
  else state.qaAbortCtrl = ctrl || null;
}

export function tabAbort(kind, tabId = state.panelTabId) {
  return panelUiOf(tabId).aborts[kind] || null;
}

export function setSummaryLlmMs(tabId, ms) {
  panelUiOf(tabId).summaryLlmMs = ms || 0;
  if (panelShows(tabId)) state.summaryLlmMs = ms || 0;
}

export function getSummaryLlmMs(tabId = state.panelTabId) {
  return panelUiOf(tabId).summaryLlmMs || 0;
}

export function setQaDraft(tabId, text) {
  const v = text || '';
  panelUiOf(tabId).qaDraft = v;
  if (panelShows(tabId) && dom.qaInput) dom.qaInput.value = v;
}

export function setShareResult(tabId, url) {
  panelUiOf(tabId).shareUrl = url || null;
  if (!panelShows(tabId)) return;
  if (url) hooks.showResult?.(url);
  else hooks.hideResult?.();
}

export function setCaptureTabId(tabId, captureTabId) {
  panelUiOf(tabId).captureTabId = captureTabId == null ? null : captureTabId;
  if (panelShows(tabId)) state.currentCaptureTabId = panelUiOf(tabId).captureTabId;
}

export function applyCaptureSelection(mode, tabId = state.panelTabId) {
  panelUiOf(tabId).captureMode = mode || null;
  if (!panelShows(tabId)) return;
  const map = { full: dom.captureFullBtn, main: dom.captureMainBtn };
  for (const [m, btn] of Object.entries(map)) {
    if (btn) btn.classList.toggle('selected', m === panelUiOf(tabId).captureMode);
  }
}

export function currentSelectedCaptureMode() {
  for (const [mode, btn] of [['full', dom.captureFullBtn], ['main', dom.captureMainBtn]]) {
    if (btn && btn.classList.contains('selected')) return mode;
  }
  return null;
}

export function stashPanelUi(tabId) {
  const ui = panelUiOf(tabId);
  ui.qaDraft = dom.qaInput ? (dom.qaInput.value || '') : '';
  ui.captureMode = currentSelectedCaptureMode();
}

export function applyPanelUiState(tabId) {
  const ui = panelUiOf(tabId);
  state.currentCaptureTabId = ui.captureTabId;
  state.summaryAbortCtrl = ui.aborts.summary || null;
  state.qaAbortCtrl = ui.aborts.qa || null;
  state.summaryLlmMs = ui.summaryLlmMs;
  applyCaptureSelection(ui.captureMode, tabId);
  if (dom.qaInput) dom.qaInput.value = ui.qaDraft || '';
  if (ui.shareUrl) hooks.showResult?.(ui.shareUrl);
  else hooks.hideResult?.();
  applyBusyDom(tabId);
  syncQaWebSearchBtn(tabId);
  for (const kind of PROG_KINDS) {
    renderBadgeDom(kind, tabId);
    renderProgDom(kind, tabId);
  }
}

function makeProgFacade(kind) {
  return {
    begin(tabId = state.panelTabId) { progBegin(kind, tabId); },
    show(text, tabId = state.panelTabId) { progShow(kind, text, tabId); },
    append(text, tabId = state.panelTabId) { progAppend(kind, text, tabId); },
    finalize(opts = {}, tabId = state.panelTabId) { progFinalize(kind, opts, tabId); },
    elapsed(tabId = state.panelTabId) { return progElapsed(kind, tabId); },
  };
}

export const captureProg = makeProgFacade('capture');
export const summaryProg = makeProgFacade('summary');
export const qaProg = makeProgFacade('qa');

export async function loadConfig() {
  if (state.configCache) return state.configCache;
  try {
    const result = await chrome.storage.local.get(['serverUrl', 'embedSummary', 'extractionMethod', 'authToken']);
    state.configCache = result || {};
    return state.configCache;
  } catch (error) {
    console.error('Load config error:', error);
    return {};
  }
}

export function fmtBytes(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB';
}

export function fmtMs(ms) {
  return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms) + 'ms';
}

export function modeText(m) {
  return ({ json_schema: '结构化', json_object: 'JSON', plain: '纯文本' })[m] || m;
}

export function llmErrorText(e, labels) {
  if (e && e.canceled) return '已取消';
  if (e?.name === 'AbortError' || /请求超时/.test(e.message)) return labels.timeout;
  if (/Failed to fetch|fetch failed|Load failed|NetworkError|net::ERR|network/i.test(e.message)) {
    return '网络/连接失败：无法连接 LLM 端点（检查网络、CORS，或 apiBase 填错）';
  }
  const m = /LLM HTTP (\d{3})/.exec(e.message);
  if (m) {
    const code = +m[1];
    if (code === 429) return 'LLM 限流（HTTP 429）：端点请求过于频繁或额度用尽，稍后重试或检查账户额度';
    if (code >= 500) return `LLM 服务端错误（HTTP ${code}）：端点内部出错，可稍后重试`;
    return `LLM 拒绝请求（HTTP ${code}）：检查 API Key / Base URL / 模型名是否正确`;
  }
  return labels.fallback + ': ' + (e?.message || e);
}
