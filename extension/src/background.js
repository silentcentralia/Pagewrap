/**
 * Background Script (Service Worker / Firefox Module Background)
 *
 * 职责：
 * - 侧栏开关（Chrome sidePanel / Firefox sidebar_action）
 * - 按需脚本注入（prepareSingleFile / ensureContentScript）——日常浏览零 SingleFile 驻留开销
 * - 跨域资源代抓桥（fetchAssetRaw：严格 F44 SSRF 防护、无跨域 Referer、15s 超时、25MB 单资源上限）
 * - 上传分享兜底接口（uploadContent，复用 src/shared/upload.js）
 */

import { isSafeAssetUrl } from './shared/ssrf.js';
import { uploadShareToServer } from './shared/upload.js';

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const FETCH_ASSET_TIMEOUT_MS = 15000;

export const NOTIFICATION_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAhklEQVR42u3YwRGAIAwF0d+OFwuhXEuwC6vRDnAGCIRkD7nvO0Gi+7nenUcAAAAAAAAAgEiAo5zVcQv4C7eCaHb4aIhWxo9AaHV8L0Ie4nsQ+QBW8a2IXADr+BYEAAAAAACYB+Al9gDgN+oBsP1CE2KlDLHUhzirhDlscRsFAAAAAAAAMgI+QlQmt3WJsUsAAAAASUVORK5CYII=';

function ensureSidePanelBehavior() {
  if (typeof chrome !== 'undefined' && chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

// Firefox 侧栏：点击工具栏图标打开 sidebarAction
if (typeof browser !== 'undefined' && browser.sidebarAction) {
  const actionApi = browser.action || browser.browserAction;
  if (actionApi && actionApi.onClicked) {
    actionApi.onClicked.addListener(() => {
      browser.sidebarAction.open();
    });
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * 为 SingleFile 跨域代抓二进制资源：
 * - 严格 F44 SSRF 校验（仅公网 https）
 * - 不携带跨站 Referer（避免暴露用户浏览路径）
 * - redirect: 'error' 阻断公网 → 内网跳转
 * - credentials: 'omit' 不发用户 Cookie
 * - 15s AbortController 超时 + 25MB 单资源上限
 */
export async function fetchAssetRaw(url) {
  if (!isSafeAssetUrl(url)) {
    return { ok: false, status: 403 };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_ASSET_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return { ok: false, status: resp.status || 0 };
    }
    const len = resp.headers && resp.headers.get ? Number(resp.headers.get('content-length') || 0) : 0;
    if (len > MAX_ASSET_BYTES) {
      return { ok: false, status: 413 };
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > MAX_ASSET_BYTES) {
      return { ok: false, status: 413 };
    }
    const contentType = ((resp.headers && resp.headers.get && resp.headers.get('content-type')) || 'application/octet-stream').trim()
      || 'application/octet-stream';
    return {
      ok: true,
      status: resp.status || 200,
      contentType,
      url: resp.url || url,
      base64: arrayBufferToBase64(buf),
    };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 确保轻量 content.js 已就绪（处理安装扩展前已打开的老标签页）。
 */
export async function ensureContentScript(tabId) {
  if (tabId == null) throw new Error('缺少标签页 ID');
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { action: 'ping' });
    if (pong && pong.success) return { injected: false };
  } catch {
    // 尚未注入，继续按需注入
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    throw new Error('当前浏览器不支持按需脚本注入，请刷新目标页面后重试');
  }
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['content.js'],
  });
  return { injected: true };
}

/**
 * 按需为完整页面抓取注入 SingleFile 组件：
 * 1. 先向全部子帧注入 singlefile-frames.js（内置顶层跳过与重复注入幂等守卫）
 * 2. 再向顶层帧注入 singlefile-capture.js（内置幂等守卫）
 */
export async function prepareSingleFile(tabId) {
  if (tabId == null) throw new Error('缺少标签页 ID');
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    throw new Error('当前浏览器不支持 scripting.executeScript，无法启用完整页面抓取');
  }
  // 子帧注入失败（例如部分受限沙箱帧）不阻断顶层页面抓取
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['singlefile-frames.js'],
    });
  } catch (e) {
    console.warn('[web-share] singlefile-frames injection warning:', e && e.message ? e.message : e);
  }
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['singlefile-capture.js'],
  });
  return { ready: true };
}

export async function uploadToServer(data, serverUrl, token) {
  return uploadShareToServer(data, serverUrl, token);
}

export async function copyToClipboard(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return false;
  } catch (error) {
    console.error('Clipboard error:', error);
    return false;
  }
}

export function showNotification(title, message) {
  if (typeof chrome === 'undefined' || !chrome.notifications) return;
  chrome.notifications.create({
    type: 'basic',
    iconUrl: NOTIFICATION_ICON,
    title,
    message,
  }, () => {
    if (chrome.runtime && chrome.runtime.lastError) {
      console.warn('[web-share] notification failed:', chrome.runtime.lastError.message);
    }
  });
}

export async function getConfig() {
  const cfg = await chrome.storage.local.get(['serverUrl', 'authToken', 'embedSummary']);
  return {
    ...cfg,
    embedSummary: cfg.embedSummary !== false,
    serverUrl: (cfg.serverUrl || '').trim().replace(/\/+$/, ''),
  };
}

export function registerBackgroundListeners() {
  if (typeof chrome === 'undefined' || !chrome.runtime) return;

  if (chrome.runtime.onInstalled && chrome.runtime.onInstalled.addListener) {
    chrome.runtime.onInstalled.addListener((details) => {
      ensureSidePanelBehavior();

      if (details && details.reason === 'install') {
        chrome.storage.local.set({
          embedSummary: true,
        });
      }

      if (chrome.contextMenus && chrome.contextMenus.removeAll) {
        chrome.contextMenus.removeAll(() => {
          chrome.contextMenus.create({
            id: 'sharePage',
            title: '分享此页面',
            contexts: ['page'],
          });
        });
      }
    });
  }

  if (chrome.runtime.onStartup && chrome.runtime.onStartup.addListener) {
    chrome.runtime.onStartup.addListener(() => {
      ensureSidePanelBehavior();
    });
  }

  if (chrome.contextMenus && chrome.contextMenus.onClicked && chrome.contextMenus.onClicked.addListener) {
    chrome.contextMenus.onClicked.addListener(() => {
      showNotification('网页分享助手', '请点击工具栏扩展图标打开侧栏进行抓取、分享或离线导出');
    });
  }

  if (chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) {
        sendResponse({ success: false, error: 'Forbidden sender' });
        return;
      }
      if (!request || typeof request !== 'object') return;

      if (request.action === 'prepareSingleFile') {
        if (sender.tab) {
          sendResponse({ success: false, error: 'Forbidden sender' });
          return;
        }
        prepareSingleFile(request.tabId)
          .then((data) => sendResponse({ success: true, data }))
          .catch((error) => sendResponse({ success: false, error: (error && error.message) || String(error) }));
        return true;
      }

      if (request.action === 'ensureContentScript') {
        if (sender.tab) {
          sendResponse({ success: false, error: 'Forbidden sender' });
          return;
        }
        ensureContentScript(request.tabId)
          .then((data) => sendResponse({ success: true, data }))
          .catch((error) => sendResponse({ success: false, error: (error && error.message) || String(error) }));
        return true;
      }

      if (request.action === 'fetchAssetRaw') {
        fetchAssetRaw(request.url)
          .then((result) => sendResponse(result))
          .catch(() => sendResponse({ ok: false, status: 0 }));
        return true;
      }

      if (request.action === 'uploadContent') {
        if (sender.tab) {
          sendResponse({ success: false, error: 'Forbidden sender' });
          return;
        }
        uploadToServer(request.data, request.serverUrl, request.token)
          .then((result) => sendResponse({ success: true, data: result }))
          .catch((error) => {
            const expired = /401|未登录|会话已过期/.test(error.message || '');
            sendResponse({ success: false, authExpired: expired, error: error.message });
          });
        return true;
      }

      if (request.action === 'copyToClipboard') {
        if (sender.tab) {
          sendResponse({ success: false, error: 'Forbidden sender' });
          return;
        }
        copyToClipboard(request.text)
          .then(() => sendResponse({ success: true }))
          .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
      }
    });
  }
}

export { isSafeAssetUrl };

// 在真实扩展后台运行环境自动注册；测试可通过 globalThis.__PW_DISABLE_AUTO_REGISTER 手动控制
if (!globalThis.__PW_DISABLE_AUTO_REGISTER) {
  registerBackgroundListeners();
}
