/**
 * panel/shell.js — 侧栏装配：手风琴 FLIP 动画、事件接线、分享下拉菜单、存储同步与初始化
 */

import {
  state, dom, hooks, bindPanelDom, loadConfig, effectiveServerUrl,
  syncPrivacyPolicyLink, initPrivacyNotice, refreshPanelLlmUi,
  showCaptureStatus, panelUiOf, effectiveQaWebSearch, syncQaWebSearchBtn,
  tabAbort, panelSlotTabId,
} from './state.js';
import { sortTable } from '../shared/render.js';
import {
  capturePage, abortCaptureForCurrentTab, handleCaptureProgress,
  fitPreview, jumpLiveTabToAnchor, collectAnchorCandidates,
} from './capture.js';
import {
  toggleShareMenu, closeShareMenu, isShareMenuOpen,
  shareGenerateLink, exportCapturedFile, copyToClipboard, renderAccountState,
} from './share.js';
import { generateSummary } from './summary.js';
import { askQa, startNewConversation, switchConversation } from './qa.js';

const ACC_ANIM_MS = 260;
const ACC_ANIM_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

let accordionFrames = [];
let accordionAnimBusy = false;
let accordionAnimCleanups = [];

function findFrame(header) {
  return accordionFrames.find((f) => f.header === header) || null;
}

function accordionAnimationsEnabled(win = window) {
  if (typeof Element === 'undefined' || typeof Element.prototype.animate !== 'function') return false;
  try { return !win.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return true; }
}

function snapshotSections() {
  return accordionFrames.map((f) => ({
    frame: f,
    height: f.section.getBoundingClientRect().height,
    expanded: f.body.classList.contains('expanded'),
  }));
}

function flushAccordionAnimations() {
  for (const item of accordionAnimCleanups.slice()) {
    if (item.anim) item.anim.cancel();
    item.done();
  }
  accordionAnimCleanups = [];
}

function runAccordionAnimation(snap) {
  const jobs = [];
  for (const s of snap) {
    const now = s.frame.body.classList.contains('expanded');
    if (now === s.expanded) continue;
    const to = s.frame.section.getBoundingClientRect().height;
    if (!to || Math.abs(s.height - to) < 1) continue;
    jobs.push({ frame: s.frame, from: s.height, to, collapsing: !now });
  }
  for (const j of jobs) {
    const section = j.frame.section;
    if (j.collapsing) j.frame.body.classList.add('expanded');
    section.style.flex = '0 0 auto';
    section.style.minHeight = '0';
    section.style.clipPath = 'inset(0)';
    const anim = section.animate([{ height: j.from + 'px' }, { height: j.to + 'px' }], {
      duration: ACC_ANIM_MS,
      easing: ACC_ANIM_EASE,
    });
    const entry = { anim, settled: false, done: null };
    entry.done = () => {
      if (entry.settled) return;
      entry.settled = true;
      const i = accordionAnimCleanups.indexOf(entry);
      if (i >= 0) accordionAnimCleanups.splice(i, 1);
      if (j.collapsing) j.frame.body.classList.remove('expanded');
      section.style.flex = '';
      section.style.minHeight = '';
      section.style.clipPath = '';
      section.style.height = '';
    };
    anim.onfinish = entry.done;
    anim.oncancel = entry.done;
    accordionAnimCleanups.push(entry);
  }
}

function syncFrameInteractivity(frame) {
  const clickable = frame.collapsible && !frame.body.classList.contains('expanded');
  const attrs = clickable
    ? [['role', 'button'], ['tabindex', '0'], ['aria-expanded', 'false']]
    : [['role', null], ['tabindex', null], ['aria-expanded', null]];
  for (const [k, v] of attrs) {
    if (v === null) frame.header.removeAttribute(k);
    else frame.header.setAttribute(k, v);
  }
}

function setAccordionState(header, body, expanded) {
  if (expanded) {
    const self = findFrame(header);
    for (const f of accordionFrames) {
      if (f !== self && f.body.classList.contains('expanded')) {
        setAccordionState(f.header, f.body, false);
      }
    }
  }
  header.classList.toggle('collapsed', !expanded);
  body.classList.toggle('expanded', expanded);
  if (expanded && header === dom.captureHeader) {
    hooks.hydratePendingPreview?.();
  }
  for (const f of accordionFrames) syncFrameInteractivity(f);
}

function setAccordion(header, body, expanded, opts = {}) {
  if (opts.animate === false || accordionAnimBusy || !accordionAnimationsEnabled()) {
    if (opts.animate === false) flushAccordionAnimations();
    setAccordionState(header, body, expanded);
    return;
  }
  accordionAnimBusy = true;
  flushAccordionAnimations();
  const snap = snapshotSections();
  setAccordionState(header, body, expanded);
  accordionAnimBusy = false;
  runAccordionAnimation(snap);
}

export function setFrameCollapsible(header, collapsible, opts = {}) {
  const frame = findFrame(header);
  if (!frame) return;
  frame.collapsible = !!collapsible;
  if (frame.section) frame.section.classList.toggle('has-content', !!collapsible);
  syncFrameInteractivity(frame);
  if (!frame.collapsible && frame.body.classList.contains('expanded')) {
    setAccordion(header, frame.body, false, opts);
  }
}

export function expandFrame(header, opts = {}) {
  const frame = findFrame(header);
  if (!frame || !frame.collapsible) return;
  if (frame.body.classList.contains('expanded')) {
    if (header === dom.captureHeader) hooks.hydratePendingPreview?.();
    return;
  }
  setAccordion(header, frame.body, true, opts);
}

export function currentExpandedFrameId() {
  const f = accordionFrames.find((x) => x.body.classList.contains('expanded'));
  return f ? f.header.id : null;
}

export function restoreExpandedFrame(id, opts = {}) {
  const doc = dom.doc || document;
  const header = id ? doc.getElementById(id) : null;
  const frame = header ? findFrame(header) : null;
  if (!frame || !frame.collapsible) {
    for (const f of accordionFrames) {
      if (f.body.classList.contains('expanded')) setAccordion(f.header, f.body, false, opts);
    }
    return;
  }
  setAccordion(frame.header, frame.body, true, opts);
}

function wireFrame(doc, sectionId, headerId, bodyId) {
  const section = doc.getElementById(sectionId);
  const header = doc.getElementById(headerId);
  const body = doc.getElementById(bodyId);
  if (!section || !header || !body) return;
  const frame = { section, header, body, collapsible: false };
  accordionFrames.push(frame);
  const toggle = () => {
    if (frame.body.classList.contains('expanded')) return;
    if (!frame.collapsible) return;
    setAccordion(header, body, true);
  };
  section.addEventListener('click', (ev) => {
    if (ev.target && typeof ev.target.closest === 'function' && ev.target.closest('.acc-status, .acc-cancel')) return;
    if (header === ev.target || header.contains(ev.target)) toggle();
  });
  header.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    toggle();
  });
  syncFrameInteractivity(frame);
}

hooks.setFrameCollapsible = setFrameCollapsible;
hooks.expandFrame = expandFrame;
hooks.currentExpandedFrameId = currentExpandedFrameId;
hooks.restoreExpandedFrame = restoreExpandedFrame;

export function mountPanelShell(doc = document, win = window) {
  accordionFrames = [];
  accordionAnimBusy = false;
  accordionAnimCleanups = [];
  bindPanelDom(doc);

  // 手风琴
  wireFrame(doc, 'captureSection', 'captureHeader', 'captureBody');
  wireFrame(doc, 'summarySection', 'summaryHeader', 'summaryBody');
  wireFrame(doc, 'qaSection', 'qaHeader', 'qaBody');

  // 抓取事件
  if (dom.captureFullBtn) dom.captureFullBtn.addEventListener('click', () => capturePage('full'));
  if (dom.captureMainBtn) dom.captureMainBtn.addEventListener('click', () => capturePage('main'));
  if (dom.captureCancelBtn) dom.captureCancelBtn.addEventListener('click', abortCaptureForCurrentTab);

  // 分享下拉菜单
  if (dom.shareMenuBtn) {
    dom.shareMenuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toggleShareMenu();
    });
  }
  if (dom.shareLinkItem) dom.shareLinkItem.addEventListener('click', () => shareGenerateLink());
  if (dom.exportFileItem) dom.exportFileItem.addEventListener('click', () => exportCapturedFile());

  doc.addEventListener('click', (ev) => {
    if (!isShareMenuOpen()) return;
    if (dom.shareDropdown && dom.shareDropdown.contains(ev.target)) return;
    closeShareMenu();
  });
  doc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && isShareMenuOpen()) {
      closeShareMenu();
      if (dom.shareMenuBtn && typeof dom.shareMenuBtn.focus === 'function') dom.shareMenuBtn.focus();
    }
  });

  // 设置 / 我的剪辑
  if (dom.openOptionsBtn) {
    dom.openOptionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
  }
  if (dom.openLibraryBtn) {
    dom.openLibraryBtn.addEventListener('click', () => {
      const base = effectiveServerUrl();
      if (!base) {
        showCaptureStatus('请先在设置页填写分享服务地址', 'error');
        chrome.runtime.openOptionsPage();
        return;
      }
      chrome.tabs.create({ url: base + '/app' });
    });
  }

  // 结果链接操作
  if (dom.shareUrlEl) {
    dom.shareUrlEl.addEventListener('click', (e) => {
      e.preventDefault();
      if (dom.shareUrlEl.href) chrome.tabs.create({ url: dom.shareUrlEl.href });
    });
  }
  if (dom.copyLink) {
    dom.copyLink.addEventListener('click', async () => {
      const url = dom.shareUrlEl && dom.shareUrlEl.href;
      if (!url) return;
      if (await copyToClipboard(url)) {
        dom.copyLink.textContent = '已复制链接';
      }
    });
  }

  // 摘要事件
  if (dom.summaryBtn) dom.summaryBtn.addEventListener('click', generateSummary);
  if (dom.summaryCancelBtn) {
    dom.summaryCancelBtn.addEventListener('click', () => {
      const ctrl = tabAbort('summary');
      if (ctrl) ctrl.abort();
    });
  }
  if (dom.summaryFields) {
    dom.summaryFields.addEventListener('click', async (ev) => {
      const th = ev.target && ev.target.closest ? ev.target.closest('th[data-i]') : null;
      if (th) { sortTable(th); return; }
      const a = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null;
      if (!a) return;
      ev.preventDefault();
      const id = decodeURIComponent((a.getAttribute('href') || '').slice(1));
      await jumpLiveTabToAnchor(id, collectAnchorCandidates(a));
    });
  }

  // 网页问答事件（纯本地对话，无上传复选框）
  if (dom.qaSendBtn) dom.qaSendBtn.addEventListener('click', askQa);
  if (dom.qaWebSearchBtn) {
    dom.qaWebSearchBtn.addEventListener('click', () => {
      panelUiOf(state.panelTabId).qaWebSearch = !effectiveQaWebSearch(state.panelTabId);
      syncQaWebSearchBtn(state.panelTabId);
    });
  }
  if (dom.qaCancelBtn) {
    dom.qaCancelBtn.addEventListener('click', () => {
      const ctrl = tabAbort('qa');
      if (ctrl) ctrl.abort();
    });
  }
  if (dom.qaNewBtn) dom.qaNewBtn.addEventListener('click', startNewConversation);
  if (dom.qaInput) {
    dom.qaInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        askQa();
      }
    });
  }
  if (dom.qaMessages) {
    dom.qaMessages.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== 'function') return;
      const convEl = target.closest('.qa-conversation');
      if (!convEl) return;
      switchConversation(Number(convEl.dataset.qaConv));
    });
  }

  // 配置变更监听
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area !== 'local') return;
      if (changes.serverUrl || changes.embedSummary || changes.extractionMethod || changes.authToken) {
        try {
          state.configCache = null;
          state.configCache = await loadConfig();
          renderAccountState();
          syncPrivacyPolicyLink();
        } catch (error) {
          console.error('Refresh config on change error:', error);
        }
      }
      if (changes.llm) {
        await refreshPanelLlmUi();
      }
    });
  }

  // 进度广播兜底监听
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((request, sender) => {
      if (request && request.action === 'captureProgress') {
        const senderTabId = sender && sender.tab && sender.tab.id != null ? panelSlotTabId(sender.tab.id) : state.panelTabId;
        handleCaptureProgress(request.stage, request.detail || {}, senderTabId);
      }
    });
  }

  // 预览随宽度自适应
  let lastAvailW = null;
  const refit = () => {
    const w = dom.previewWrap ? dom.previewWrap.clientWidth : null;
    if (w != null && w !== lastAvailW && dom.previewFrame && dom.previewFrame.srcdoc) {
      lastAvailW = w;
      fitPreview();
    }
  };
  if (typeof ResizeObserver !== 'undefined' && dom.previewWrap) {
    try { new ResizeObserver(refit).observe(dom.previewWrap); } catch {
      if (win && win.addEventListener) win.addEventListener('resize', refit);
    }
  } else if (win && win.addEventListener) {
    win.addEventListener('resize', refit);
  }

  async function bootShell() {
    state.configCache = await loadConfig();
    renderAccountState();
    await initPrivacyNotice();
    await refreshPanelLlmUi();
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', bootShell, { once: true });
  } else {
    bootShell();
  }

  return { bootShell };
}
