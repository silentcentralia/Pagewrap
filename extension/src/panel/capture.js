/**
 * panel/capture.js — 双模式抓取（完整页面：按需 SingleFile 分片流；主要内容：轻量内容脚本）、缩略预览与 live 锚点跳转
 */

import {
  state, dom, hooks, loadConfig, isTabBusy, setTabBusy, showCaptureStatus,
  setShareResult, applyCaptureSelection, setCaptureTabId, panelShows,
  panelUiOf, captureProg, fmtMs, fmtBytes, applyBusyDom, setCancelBusy,
} from './state.js';
import { esc } from '../shared/render.js';

const CAPTURE_MODE_LABEL = { full: '完整页面', main: '主要内容' };
const MAX_PREVIEW_HTML_CHARS = 15 * 1024 * 1024; // 15MB 以上整页跳过缩略 iframe 渲染，避免侧栏卡顿

export function captureErrorText(e) {
  const m = (e && (e.message || e)) || '';
  if (/已取消/.test(m)) return '抓取已取消';
  if (/Failed to fetch|fetch failed|Load failed|NetworkError|net::ERR|network|Receiving end does not exist|Cannot access/i.test(m)) {
    return '抓取失败：无法与页面通信（特殊页面或页面已关闭/跳转）';
  }
  return '抓取失败: ' + m;
}

export function startCaptureProgress(mode, tabId = state.panelTabId) {
  captureProg.begin(tabId);
  captureProg.append('开始抓取 · ' + (CAPTURE_MODE_LABEL[mode] || mode), tabId);
  captureProg.show(mode === 'full' ? '正在按需加载完整页抓取组件…' : '正在提取主要内容…', tabId);
}

export function handleCaptureProgress(stage, detail = {}, tabId = state.panelTabId) {
  switch (stage) {
    case 'init':
      captureProg.show('正在初始化页面快照…', tabId);
      captureProg.append('初始化 SingleFile 抓取', tabId);
      break;
    case 'frames':
      captureProg.show('正在采集子框架…', tabId);
      captureProg.append('采集页面 iframe 子框架', tabId);
      break;
    case 'resources':
      if (detail.total > 0) {
        captureProg.show(`打包页面资源 ${detail.done}/${detail.total}`, tabId);
        captureProg.append(`打包页面资源 ${detail.done}/${detail.total}`, tabId);
      } else {
        captureProg.show('正在打包页面资源…', tabId);
      }
      break;
    case 'postprocess':
      captureProg.show('注入锚点与生成单 HTML…', tabId);
      captureProg.append('注入锚点与生成单 HTML…', tabId);
      break;
    case 'done':
      captureProg.append('抓取完成', tabId);
      break;
  }
}

export function abortCaptureForCurrentTab() {
  const ownerTabId = state.panelTabId;
  const ui = panelUiOf(ownerTabId);
  const tabId = ui.captureTabId;
  if (tabId == null) return;
  setCancelBusy('capture', true, ownerTabId);
  if (ui.capturePort) {
    try { ui.capturePort.postMessage({ action: 'abort' }); } catch { /* ignore */ }
  }
  try {
    const p = chrome.tabs.sendMessage(tabId, { action: 'captureAbort' });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

/**
 * 通过按需注入 SingleFile + 分片 Port 抓取完整页面。
 */
async function runFullSingleFileCapture(tabId, ownerTabId) {
  const prep = await chrome.runtime.sendMessage({ action: 'prepareSingleFile', tabId });
  if (!prep || !prep.success) {
    throw new Error((prep && prep.error) || '无法加载完整页面抓取组件（当前页面可能不允许注入脚本）');
  }

  captureProg.show('正在抓取完整页面…', ownerTabId);
  captureProg.append('已按需注入 SingleFile 组件', ownerTabId);

  return new Promise((resolve, reject) => {
    let settled = false;
    let metaPayload = null;
    const chunks = [];
    let port;

    const cleanup = () => {
      const ui = panelUiOf(ownerTabId);
      if (ui.capturePort === port) ui.capturePort = null;
      if (port) {
        try { port.disconnect(); } catch { /* ignore */ }
      }
    };

    const finishOk = (data) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(data);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err || '抓取失败')));
    };

    try {
      port = chrome.tabs.connect(tabId, { name: 'pwSingleFileCapture' });
    } catch (e) {
      finishErr(e);
      return;
    }

    panelUiOf(ownerTabId).capturePort = port;

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') {
        handleCaptureProgress(msg.stage, msg, ownerTabId);
      } else if (msg.type === 'meta') {
        metaPayload = msg;
      } else if (msg.type === 'chunk') {
        chunks.push(String(msg.data || ''));
      } else if (msg.type === 'done') {
        const html = chunks.join('');
        finishOk({
          html,
          title: (metaPayload && metaPayload.title) || '',
          url: (metaPayload && metaPayload.url) || '',
          text: (metaPayload && metaPayload.text) || '',
          meta: (metaPayload && metaPayload.meta) || {},
          headings: (metaPayload && metaPayload.headings) || [],
          paragraphs: (metaPayload && metaPayload.paragraphs) || [],
        });
      } else if (msg.type === 'error') {
        finishErr(new Error(msg.error || '完整页面抓取失败'));
      }
    });

    if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
      port.onDisconnect.addListener(() => {
        if (!settled) {
          finishErr(new Error('与页面的连接已断开（页面可能已关闭或跳转）'));
        }
      });
    }

    try {
      port.postMessage({ action: 'start' });
    } catch (e) {
      finishErr(e);
    }
  });
}

/**
 * 抓取主要内容（通过轻量常驻 content.js；若页面早于扩展安装打开则按需补注）。
 */
async function runMainContentCapture(tabId, config) {
  try {
    await chrome.runtime.sendMessage({ action: 'ensureContentScript', tabId });
  } catch {
    // 兼容单测未 mock ensureContentScript 的情况，直接尝试 sendMessage
  }
  const response = await chrome.tabs.sendMessage(tabId, {
    action: 'capture',
    mode: 'main',
    method: config.extractionMethod || 'readability',
  });
  if (!response || !response.success) {
    throw new Error((response && response.error) || '抓取失败');
  }
  return response.data;
}

/**
 * 统一抓取入口（仅支持 full / main 两种模式）
 */
export async function capturePage(mode, opts = {}) {
  if (mode !== 'full' && mode !== 'main') return null;
  const config = state.configCache || await loadConfig();
  const ownerTabId = state.panelTabId;
  if (isTabBusy('capture', ownerTabId)) return null;

  setTabBusy('capture', ownerTabId, true);
  showCaptureStatus('正在抓取页面...', 'loading', ownerTabId);
  setShareResult(ownerTabId, null);
  applyCaptureSelection(mode, ownerTabId);
  startCaptureProgress(mode, ownerTabId);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      const msg = '抓取失败：无法获取当前标签页';
      captureProg.append(msg, ownerTabId);
      captureProg.finalize({ failed: true }, ownerTabId);
      showCaptureStatus(msg, 'error', ownerTabId);
      return null;
    }
    setCaptureTabId(ownerTabId, tab.id);

    const data = mode === 'full'
      ? await runFullSingleFileCapture(tab.id, ownerTabId)
      : await runMainContentCapture(tab.id, config);

    data.ownerTabId = ownerTabId;
    data.mode = mode;
    setCaptureTabId(ownerTabId, null);

    const doneText = '抓取完成 · 用时 ' + fmtMs(captureProg.elapsed(ownerTabId));
    captureProg.append(doneText, ownerTabId);
    captureProg.finalize({}, ownerTabId);
    showCaptureStatus(doneText, 'success', ownerTabId);

    if (!panelShows(ownerTabId)) {
      hooks.archiveCaptureToOrigin?.(ownerTabId, data, doneText);
      return data;
    }

    state.currentCapture = data;
    showCapturedContent({ autoExpand: opts.autoExpand !== false });
    return data;
  } catch (error) {
    console.error('Capture error:', error);
    const msg = captureErrorText(error);
    captureProg.append(msg, ownerTabId);
    captureProg.finalize({ failed: true }, ownerTabId);
    showCaptureStatus(msg, 'error', ownerTabId);
    setCaptureTabId(ownerTabId, null);
    return null;
  } finally {
    setTabBusy('capture', ownerTabId, false);
  }
}

export function clearPreviewFrame() {
  state.pendingPreviewCapture = null;
  if (!dom.previewFrame) return;
  dom.previewFrame.onload = null;
  dom.previewFrame.removeAttribute('srcdoc');
}

export function injectPreviewBase(html, pageUrl) {
  if (!html || !pageUrl) return html;
  const headChunk = html.slice(0, 65536);
  const headClose = /<\/head\s*>/i.exec(headChunk);
  const headPart = headClose ? headChunk.slice(0, headClose.index) : headChunk;
  if (/<base\b[^>]*\bhref\s*=/i.test(headPart)) return html;
  const headOpen = /<head(?:\s[^>]*)?>/i.exec(headPart);
  if (!headOpen) return html;
  const insertAt = headOpen.index + headOpen[0].length;
  return html.slice(0, insertAt) + `<base href="${esc(pageUrl)}">` + html.slice(insertAt);
}

export function renderPreviewFrame(c) {
  state.pendingPreviewCapture = null;
  if (!dom.previewPane || !dom.previewFrame || !dom.previewInfo) return;
  dom.previewPane.style.display = 'block';
  const rawHtml = (c && c.html) || '';
  if (!rawHtml) {
    dom.previewFrame.onload = null;
    dom.previewFrame.removeAttribute('srcdoc');
    dom.previewInfo.textContent = '（无 HTML 内容）';
    return;
  }
  if (rawHtml.length > MAX_PREVIEW_HTML_CHARS) {
    dom.previewFrame.onload = null;
    dom.previewFrame.removeAttribute('srcdoc');
    if (dom.previewWrap) dom.previewWrap.style.height = '0px';
    dom.previewInfo.textContent = `体积 ${fmtBytes(rawHtml.length)}，已跳过缩略预览以节省内存`;
    return;
  }
  const html = injectPreviewBase(rawHtml, c.url) || '';
  dom.previewInfo.textContent = '渲染中…';
  dom.previewFrame.onload = fitPreview;
  dom.previewFrame.srcdoc = html;
}

export function hydratePendingPreview() {
  if (!state.pendingPreviewCapture || state.pendingPreviewCapture !== state.currentCapture) {
    state.pendingPreviewCapture = null;
    return false;
  }
  renderPreviewFrame(state.pendingPreviewCapture);
  return true;
}

export function showCapturedContent(opts = {}) {
  if (!state.currentCapture) return;
  const c = state.currentCapture;
  if (c.mode) applyCaptureSelection(c.mode);

  if (opts.deferPreview) {
    clearPreviewFrame();
    state.pendingPreviewCapture = c;
    if (dom.previewPane) dom.previewPane.style.display = 'block';
    if (dom.previewInfo) dom.previewInfo.textContent = c.html ? '' : '（无 HTML 内容）';
  } else {
    renderPreviewFrame(c);
  }

  applyBusyDom(state.panelTabId);
  state.currentShareUrl = null;
  if (dom.resultLink) dom.resultLink.classList.remove('show');
  if (dom.bottomBar) dom.bottomBar.style.display = 'none';

  hooks.renderSummaryFrame?.();
  hooks.renderFieldChips?.();

  if (state.currentQa && state.currentQa.sceneCapture === c) {
    hooks.renderQaTurns?.();
  } else {
    state.currentQa = null;
    hooks.renderQaTurns?.();
  }

  hooks.syncShareMenuUI?.();
  hooks.setFrameCollapsible?.(dom.captureHeader, true);
  if (opts.autoExpand !== false) hooks.expandFrame?.(dom.captureHeader);
}

export function fitPreview() {
  try {
    const doc = dom.previewFrame.contentDocument;
    if (!doc || !doc.documentElement) { dom.previewInfo.textContent = '预览不可用'; return; }
    const availW = Math.max(dom.previewWrap.clientWidth, 1);

    if (doc.head && typeof doc.createElement === 'function' && !doc.getElementById('wsPreviewNeutralize')) {
      const st = doc.createElement('style');
      st.id = 'wsPreviewNeutralize';
      st.textContent = 'html,body{min-height:0!important;height:auto!important}';
      doc.head.appendChild(st);
    }

    if (state.currentCapture && state.currentCapture.mode === 'main' && typeof doc.createElement === 'function' && !doc.getElementById('wsPreviewFullWidth')) {
      const sty = doc.createElement('style');
      sty.id = 'wsPreviewFullWidth';
      sty.textContent =
        'div,section,article,main,p,ul,ol,li,blockquote,figure,h1,h2,h3,h4,h5{' +
        'max-width:none!important;margin-left:0!important;margin-right:0!important}' +
        'img,video,svg,canvas,iframe{display:block;margin-left:auto!important;margin-right:auto!important}';
      doc.head.appendChild(sty);
    }

    dom.previewFrame.style.height = '0px';
    dom.previewFrame.style.width = '1280px';
    let bodyW = 1280;
    if (doc.body && typeof doc.body.getBoundingClientRect === 'function') {
      const r = doc.body.getBoundingClientRect();
      if (r && r.width > 0) bodyW = r.width;
    }
    dom.previewFrame.style.width = bodyW + 'px';
    const pageW = Math.max(doc.documentElement.scrollWidth, 1);
    const pageH = Math.max(doc.documentElement.scrollHeight, 1);
    const scale = availW / pageW;
    const sw = Math.round(pageW * scale);
    const sh = Math.round(pageH * scale);
    dom.previewScaler.style.width = sw + 'px';
    dom.previewScaler.style.height = sh + 'px';
    dom.previewFrame.style.width = pageW + 'px';
    dom.previewFrame.style.height = pageH + 'px';
    dom.previewFrame.style.transform = 'scale(' + scale + ')';
    dom.previewWrap.style.height = sh + 'px';
    dom.previewInfo.textContent = '缩放 ' + Math.round(scale * 100) + '% · ' + pageW + '×' + pageH + 'px';
  } catch {
    if (dom.previewInfo) dom.previewInfo.textContent = '预览渲染失败';
  }
}

export async function jumpLiveTabToAnchor(id, candidates) {
  try {
    if (!state.currentCapture) return false;
    const list = (state.currentCapture.headings || []).concat(state.currentCapture.paragraphs || []);
    const hd = list.find((x) => x.id === id);
    const chain = (Array.isArray(candidates) && candidates.length) ? candidates : (hd ? [{ id: hd.id, text: hd.text }] : []);
    if (!chain.length) return false;
    let tabId = state.currentCaptureTabId;
    if (tabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab && tab.id;
    }
    if (tabId == null) return false;
    const resp = await chrome.tabs.sendMessage(tabId, {
      action: 'jumpToAnchor',
      id,
      text: hd ? hd.text : undefined,
      candidates: chain,
    });
    return !!(resp && resp.ok);
  } catch {
    return false;
  }
}

export function collectAnchorCandidates(startAnchor, limit = 12) {
  const out = [];
  if (!dom.summaryFields) return out;
  const list = (state.currentCapture && (state.currentCapture.headings || []).concat(state.currentCapture.paragraphs || [])) || [];
  const seen = new Set();
  let started = false;
  for (const a of dom.summaryFields.querySelectorAll('a[href^="#"]')) {
    if (!started) {
      if (a !== startAnchor) continue;
      started = true;
    }
    let id;
    try { id = decodeURIComponent((a.getAttribute('href') || '').slice(1)); } catch { continue; }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const hd = list.find((x) => x.id === id);
    out.push(hd ? { id, text: hd.text } : { id });
    if (out.length >= limit) break;
  }
  return out;
}

hooks.showCapturedContent = showCapturedContent;
hooks.clearPreviewFrame = clearPreviewFrame;
hooks.hydratePendingPreview = hydratePendingPreview;
