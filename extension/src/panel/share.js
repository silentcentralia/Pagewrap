/**
 * panel/share.js — 分享下拉菜单、在线生成链接（50MB 上限 + 直连上传）与本地离线导出（HTML / Markdown）
 *
 * 规则：
 * - 分享与导出均**仅嵌入 AI 总结**（遵循设置页 embedSummary 开关，默认开启），绝不嵌入网页问答；
 * - 生成链接：完整页面用 Declarative Shadow DOM 悬浮抽屉，主要内容用清爽阅读页；超过 50MB 拦截并引导本地导出；
 * - 导出文件：100% 本地完成（无需服务器/登录/downloads 权限），完整页面导出 .html，主要内容导出 .md。
 */

import {
  state, dom, hooks, loadConfig, effectiveServerUrl, captureOwnerTabId,
  isTabBusy, setTabBusy, showCaptureStatus, setShareResult, panelUiOf,
} from './state.js';
import { buildFullPageShareHtml, buildMainShareHtml } from '../shared/share-html.js';
import { buildMarkdownExport, sanitizeDownloadFilename } from '../shared/markdown-export.js';
import { uploadShareToServer, MAX_ONLINE_SHARE_BYTES, utf8ByteLength } from '../shared/upload.js';
import { hasSummaryContent } from '../shared/render.js';

export function isShareMenuOpen() {
  return !!(dom.shareMenu && !dom.shareMenu.hidden);
}

export function openShareMenu() {
  if (!dom.shareMenu || !dom.shareMenuBtn) return;
  syncShareMenuUI();
  dom.shareMenu.hidden = false;
  dom.shareMenuBtn.setAttribute('aria-expanded', 'true');
}

export function closeShareMenu() {
  if (!dom.shareMenu || !dom.shareMenuBtn) return;
  dom.shareMenu.hidden = true;
  dom.shareMenuBtn.setAttribute('aria-expanded', 'false');
}

export function toggleShareMenu() {
  if (isShareMenuOpen()) closeShareMenu();
  else openShareMenu();
}

export function syncShareMenuUI() {
  if (dom.exportFileHint) {
    const mode = state.currentCapture && state.currentCapture.mode;
    if (mode === 'full') dom.exportFileHint.textContent = '离线保存单个 HTML 文件';
    else if (mode === 'main') dom.exportFileHint.textContent = '离线保存 Markdown 文件';
    else dom.exportFileHint.textContent = '离线保存 (HTML / Markdown)';
  }
  const loggedIn = !!(state.configCache && state.configCache.authToken);
  if (dom.shareMenuBtn) {
    dom.shareMenuBtn.classList.toggle('primary', loggedIn || !!state.currentCapture);
  }
}

function buildShareHtmlForCapture(capture, summary, embedSummary) {
  const opts = {
    meta: capture.meta,
    summaryJson: summary,
    title: capture.title,
    url: capture.url,
    embedSummary,
  };
  if (capture.mode === 'full') {
    return buildFullPageShareHtml(capture.html, opts);
  }
  return buildMainShareHtml(capture.html, opts);
}

/**
 * 分享 → 生成链接：直连上传至自建 Worker（绕过 64MB background IPC 限制），上限 50MB。
 */
export async function shareGenerateLink() {
  closeShareMenu();
  if (!state.currentCapture) {
    showCaptureStatus('请先抓取内容', 'error');
    return null;
  }
  const capture = state.currentCapture;
  const summary = state.currentSummary;
  const ownerTabId = captureOwnerTabId(capture);
  if (isTabBusy('upload', ownerTabId)) return null;

  const config = await loadConfig();
  const serverUrl = effectiveServerUrl();
  if (!serverUrl) {
    showCaptureStatus('请先在设置页填写分享服务地址', 'error', ownerTabId);
    chrome.runtime.openOptionsPage();
    return null;
  }

  const embedSummary = config.embedSummary !== false;
  const wrappedHtml = buildShareHtmlForCapture(capture, summary, embedSummary);
  const bytes = utf8ByteLength(wrappedHtml);
  if (bytes > MAX_ONLINE_SHARE_BYTES) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    showCaptureStatus(`页面体积 ${mb} MB，超过在线分享 50 MB 上限，请改用「分享 → 导出文件」保存到本地`, 'error', ownerTabId);
    return null;
  }

  setTabBusy('upload', ownerTabId, true);
  try {
    const uploadData = {
      title: capture.title,
      url: capture.url,
      meta: capture.meta,
      summaryJson: embedSummary && hasSummaryContent(summary) ? summary : null,
      html: wrappedHtml,
    };
    const result = await uploadShareToServer(uploadData, serverUrl, config.authToken || null);
    if (!result || !result.shareUrl) {
      showCaptureStatus('上传失败：服务端未返回分享链接', 'error', ownerTabId);
      return null;
    }
    setShareResult(ownerTabId, result.shareUrl);
    return result;
  } catch (error) {
    const msg = (error && error.message) || '上传失败';
    const expired = (error && error.status === 401) || /401|未登录|会话已过期/.test(msg);
    if (expired) {
      await handleAuthExpired(ownerTabId);
      return null;
    }
    showCaptureStatus(msg, 'error', ownerTabId);
    return null;
  } finally {
    setTabBusy('upload', ownerTabId, false);
  }
}

/**
 * 触发浏览器本地文件下载（Blob + <a download>，零 downloads 权限）。
 */
export function triggerLocalDownload(content, filename, mimeType, doc = dom.doc || document) {
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  a.style.display = 'none';
  doc.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    }, 1000);
  }
  return { filename, mimeType, size: blob.size };
}

/**
 * 分享 → 导出文件（100% 本地离线，无需服务器/登录）：
 * - 完整页面 → 单 HTML 文件（开启 embedSummary 且有总结时带 DSD 悬浮抽屉，否则纯净原样 HTML）
 * - 主要内容 → 单 Markdown 文件（YAML frontmatter + 可选 AI 总结 + GFM 正文）
 */
export async function exportCapturedFile() {
  closeShareMenu();
  if (!state.currentCapture) {
    showCaptureStatus('请先抓取内容', 'error');
    return null;
  }
  const capture = state.currentCapture;
  const summary = state.currentSummary;
  const ownerTabId = captureOwnerTabId(capture);
  const config = await loadConfig();
  const embedSummary = config.embedSummary !== false;

  try {
    if (capture.mode === 'full') {
      const html = buildFullPageShareHtml(capture.html, {
        meta: capture.meta,
        summaryJson: summary,
        title: capture.title,
        url: capture.url,
        embedSummary,
      });
      const filename = sanitizeDownloadFilename(capture.title, 'html');
      const res = triggerLocalDownload(html, filename, 'text/html;charset=utf-8');
      showCaptureStatus('已导出 HTML 文件', 'success', ownerTabId);
      return { ...res, format: 'html', content: html };
    }

    const markdown = buildMarkdownExport({
      html: capture.html,
      title: capture.title,
      url: capture.url,
      meta: capture.meta,
      summaryJson: summary,
      embedSummary,
    });
    const filename = sanitizeDownloadFilename(capture.title, 'md');
    const res = triggerLocalDownload(markdown, filename, 'text/markdown;charset=utf-8');
    showCaptureStatus('已导出 Markdown 文件', 'success', ownerTabId);
    return { ...res, format: 'markdown', content: markdown };
  } catch (error) {
    showCaptureStatus('导出失败: ' + ((error && error.message) || error), 'error', ownerTabId);
    return null;
  }
}

export function showResult(url) {
  state.currentShareUrl = url;
  panelUiOf(state.panelTabId).shareUrl = url;
  if (dom.shareUrlEl) dom.shareUrlEl.href = url;
  if (dom.resultLink) dom.resultLink.classList.add('show');
  if (dom.copyLink) dom.copyLink.textContent = '复制链接';
}

export function hideResult() {
  state.currentShareUrl = null;
  panelUiOf(state.panelTabId).shareUrl = null;
  if (dom.resultLink) dom.resultLink.classList.remove('show');
  if (dom.copyLink) dom.copyLink.textContent = '复制链接';
  if (dom.shareMenuLabel) dom.shareMenuLabel.textContent = '分享';
}

export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function renderAccountState() {
  const loggedIn = !!(state.configCache && state.configCache.authToken);
  if (dom.accountStateEl) dom.accountStateEl.textContent = loggedIn ? '已登录' : '未登录';
  if (dom.openLibraryBtn) dom.openLibraryBtn.classList.toggle('primary', loggedIn);
  syncShareMenuUI();
}

export async function handleAuthExpired(tabId = state.panelTabId) {
  const hadToken = !!(state.configCache && state.configCache.authToken);
  await chrome.storage.local.remove(['authToken', 'authUsername']);
  if (state.configCache) {
    delete state.configCache.authToken;
    delete state.configCache.authUsername;
  }
  renderAccountState();
  showCaptureStatus(hadToken ? '登录已过期，请到设置页重新登录' : '请先在设置页登录后再生成链接', 'error', tabId);
  chrome.runtime.openOptionsPage();
}

// 注册跨模块钩子
hooks.showResult = showResult;
hooks.hideResult = hideResult;
hooks.syncShareMenuUI = syncShareMenuUI;
