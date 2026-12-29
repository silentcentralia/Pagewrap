/**
 * panel/sidepanel.js — 侧栏入口与 per-tab LRU 会话缓存同步
 */

import {
  state, dom, hooks, resetPanelState, dropPanelUiState, panelUiOf,
  stashPanelUi, stopAllProgTickers, applyPanelUiState, showCaptureStatus,
} from './state.js';
import { mountPanelShell } from './shell.js';
import { closeShareMenu } from './share.js';

const CACHE_MAX_TABS = 10;
const CACHE_MAX_BYTES = 80 * 1024 * 1024; // 80 MB 字节预算（适配高保真 SingleFile 整页）
const CLOSED_TAB_IDS_MAX = 500;

let lastTabId = null;
let myWindowId = null;
let tabCache = new Map();
let closedTabIds = new Set();

function entryBytes(e) {
  const capLen = e.capture ? (e.capture.html || '').length + (e.capture.text || '').length : 0;
  let qaLen = 0;
  if (e.qa && Array.isArray(e.qa.conversations)) {
    for (const conv of e.qa.conversations) {
      if (!conv || !Array.isArray(conv.turns)) continue;
      for (const t of conv.turns) {
        if (!t) continue;
        qaLen += (t.q ? t.q.length : 0) + (t.a ? t.a.length : 0);
      }
    }
  }
  return capLen
    + (e.summary ? JSON.stringify(e.summary).length : 0)
    + qaLen
    + (e.fieldSel ? JSON.stringify(e.fieldSel).length : 0)
    + (e.accordion ? e.accordion.length : 0);
}

function emptyTabEntry(url = null) {
  return { url, capture: null, summary: null, qa: null, fieldSel: null, accordion: null, _bytes: 0 };
}

function storeTabEntry(tabId, entry) {
  if (closedTabIds.has(tabId)) return;
  entry._bytes = entryBytes(entry);
  if (tabCache.has(tabId)) tabCache.delete(tabId);
  tabCache.set(tabId, entry);
  let total = 0;
  for (const e of tabCache.values()) total += e._bytes;
  while (tabCache.size > CACHE_MAX_TABS || (total > CACHE_MAX_BYTES && tabCache.size > 1)) {
    const oldestKey = tabCache.keys().next().value;
    total -= tabCache.get(oldestKey)._bytes;
    tabCache.delete(oldestKey);
    dropPanelUiState(oldestKey);
  }
}

function cacheTab(tabId, url) {
  const entry = emptyTabEntry(url);
  entry.capture = state.currentCapture;
  entry.summary = state.currentSummary;
  entry.qa = state.currentQa || null;
  entry.fieldSel = state.currentFieldSel || null;
  entry.accordion = hooks.currentExpandedFrameId ? hooks.currentExpandedFrameId() : null;
  storeTabEntry(tabId, entry);
}

export function archiveCaptureToOrigin(tabId, capture) {
  if (closedTabIds.has(tabId)) return false;
  const entry = tabCache.get(tabId) || emptyTabEntry(capture ? capture.url || null : null);
  entry.capture = capture;
  entry.url = (capture && capture.url) || entry.url;
  entry.summary = null;
  entry.qa = null;
  entry.accordion = 'captureHeader';
  storeTabEntry(tabId, entry);
  return true;
}

export function archiveSummaryToOrigin(capture, summary) {
  for (const [tabId, e] of tabCache) {
    if (e.capture === capture) {
      e.summary = summary;
      storeTabEntry(tabId, e);
      return true;
    }
  }
  return false;
}

export function archiveQaToOrigin(capture, qa) {
  for (const [tabId, e] of tabCache) {
    if (e.capture === capture) {
      e.qa = qa;
      storeTabEntry(tabId, e);
      return true;
    }
  }
  return false;
}

export function tabCacheEntry(tabId) {
  return tabCache.get(tabId) || null;
}

export function tabCacheSize() {
  return tabCache.size;
}

function resetPanelForNewTab() {
  state.currentCapture = null;
  state.currentSummary = null;
  state.currentQa = null;
  state.currentFieldSel = null;

  const doc = dom.doc || document;
  const setDisplay = (id, v) => { const el = doc.getElementById(id); if (el) el.style.display = v; };
  setDisplay('previewPane', 'none');
  hooks.clearPreviewFrame?.();
  setDisplay('fieldQuick', 'none');

  if (dom.summaryFields) dom.summaryFields.innerHTML = '';
  const fieldChips = doc.getElementById('fieldChips');
  if (fieldChips) fieldChips.innerHTML = '';
  if (dom.qaMessages) dom.qaMessages.innerHTML = '';
  if (dom.qaInfo) dom.qaInfo.textContent = '';

  if (hooks.setFrameCollapsible) {
    for (const id of ['captureHeader', 'summaryHeader', 'qaHeader']) {
      const el = doc.getElementById(id);
      if (el) hooks.setFrameCollapsible(el, false, { animate: false });
    }
  }

  hooks.hideResult?.();
  hooks.syncShareMenuUI?.();
  if (!panelUiOf(state.panelTabId).badges.capture) {
    showCaptureStatus('页面已切换，请重新抓取当前页面');
  }
}

export function activatePanelTab(tabId) {
  const prev = lastTabId;
  lastTabId = tabId;
  if (prev !== null && prev === tabId) return;

  closeShareMenu();

  if (prev !== null) {
    stashPanelUi(prev);
    if (state.currentCapture) cacheTab(prev, state.currentCapture.url || null);
  }
  stopAllProgTickers();
  state.panelTabId = tabId;

  const entry = tabCache.get(tabId);
  if (entry && entry.capture) {
    state.currentCapture = entry.capture;
    state.currentSummary = entry.summary;
    state.currentQa = entry.qa || null;
    state.currentFieldSel = entry.fieldSel || null;
    const deferPreview = entry.accordion !== 'captureHeader';
    hooks.showCapturedContent?.({ autoExpand: false, deferPreview });
    hooks.restoreExpandedFrame?.(entry.accordion, { animate: false });
    if (!panelUiOf(tabId).badges.capture) {
      showCaptureStatus('已恢复此页上次的抓取与摘要', 'success', tabId);
    }
  } else {
    resetPanelForNewTab();
  }
  applyPanelUiState(tabId);
}

async function initTabSync() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      lastTabId = tab.id;
      state.panelTabId = tab.id;
      if (tab.windowId != null) myWindowId = tab.windowId;
    }
    if (myWindowId == null && chrome.windows && typeof chrome.windows.getCurrent === 'function') {
      const win = await chrome.windows.getCurrent();
      if (win && win.id != null) myWindowId = win.id;
    }
  } catch { /* fallback */ }

  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener((info) => {
      if (!info) return;
      if (myWindowId != null && info.windowId != null && info.windowId !== myWindowId) return;
      activatePanelTab(info.tabId);
    });
  }

  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      closedTabIds.add(tabId);
      while (closedTabIds.size > CLOSED_TAB_IDS_MAX) {
        closedTabIds.delete(closedTabIds.values().next().value);
      }
      tabCache.delete(tabId);
      dropPanelUiState(tabId);
      if (lastTabId === tabId) lastTabId = null;
    });
  }
}

hooks.archiveCaptureToOrigin = archiveCaptureToOrigin;
hooks.archiveSummaryToOrigin = archiveSummaryToOrigin;
hooks.archiveQaToOrigin = archiveQaToOrigin;

export async function initSidepanel(doc = document, win = window) {
  resetPanelState();
  lastTabId = null;
  myWindowId = null;
  tabCache = new Map();
  closedTabIds = new Set();

  const { bootShell } = mountPanelShell(doc, win);
  await initTabSync();
  return { bootShell };
}

if (typeof document !== 'undefined' && !globalThis.__PW_DISABLE_AUTO_INIT) {
  initSidepanel(document, window);
}
