/**
 * content/index.js — 轻量常驻内容脚本入口（document_idle）
 *
 * 仅承担：
 * - ping 探测（供 background.js 按需补注已打开标签页）
 * - 主要内容抓取（Readability / 自研提取）
 * - 面板大纲锚点跳转 live DOM（jumpToAnchor）
 *
 * 完整页面抓取所需的 SingleFile 引擎绝不常驻在此，改由点击「完整页面」时按需注入。
 */

import { handleMainCapture } from './capture.js';
import { resolveLiveAnchor } from './anchor.js';

if (!globalThis.__pwContentLoaded) {
  globalThis.__pwContentLoaded = true;

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
      if (!request || typeof request !== 'object') return;

      if (request.action === 'ping') {
        sendResponse({ success: true });
        return;
      }

      if (request.action === 'capture') {
        if (request.mode !== 'main') {
          sendResponse({ success: false, error: 'Unsupported capture mode: ' + request.mode });
          return;
        }
        handleMainCapture(request.method)
          .then((data) => sendResponse({ success: true, data }))
          .catch((error) => sendResponse({ success: false, error: (error && error.message) || String(error) }));
        return true;
      }

      if (request.action === 'jumpToAnchor') {
        const chain = Array.isArray(request.candidates) && request.candidates.length
          ? request.candidates
          : [{ id: request.id, text: request.text }];
        const blockCache = new Map();
        let el = null;
        for (const c of chain) {
          if (!c) continue;
          el = resolveLiveAnchor(c.id, c.text, blockCache);
          if (el) break;
        }
        if (!el) {
          sendResponse({ success: true, ok: false });
          return;
        }
        try {
          el.style.scrollMarginTop = '70px';
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {
          el.scrollIntoView();
        }
        sendResponse({ success: true, ok: true });
        return;
      }
    });
  }
}
