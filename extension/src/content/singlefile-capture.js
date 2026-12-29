/**
 * content/singlefile-capture.js — 按需注入顶层页面的 SingleFile 完整页抓取脚本
 *
 * 仅在用户点击「完整页面」时由 background.js 经 chrome.scripting.executeScript({ allFrames: false }) 注入。
 * 特性：
 * - 无损瘦身 + 图片不压缩（原画质 base64 内嵌，保留冗余裁剪与重复图 CSS 变量去重）
 * - 跨域资源桥：先走页面直连 fetch（优先命中浏览器缓存），CORS 失败再经 background.js fetchAssetRaw（F44 SSRF 防护、无跨域 Referer、15s 超时、25MB 单资源上限）
 * - 支持实时进度上报与 processor.cancel() 即时中止
 * - 在序列化前直接对 processor.runner.getDocument() 剥 <base>/<meta refresh>/<script> 并注入标题/段落锚点（零 live DOM 副作用、零 50MB 二次 DOMParser）
 * - 经 chrome.tabs.connect Port 按 8MB 分片回传大 HTML（绕过 64MB 单消息 IPC 限制）
 */

import { isSafeAssetUrl } from '../shared/ssrf.js';
import { ensureCharsetMeta, injectHeadingAnchors, injectParagraphAnchors, withDoctype } from './anchor.js';
import { findMainContent } from './extract.js';
import { extractCleanTextForAi } from './capture.js';
import { extractMetadata } from './meta.js';

export const SINGLEFILE_OPTIONS = {
  blockScripts: true,
  blockAudios: true,
  blockVideos: true,
  removeUnusedStyles: true,
  removeUnusedFonts: true,
  removeAlternativeImages: true,
  removeAlternativeFonts: true,
  removeAlternativeMedias: true,
  groupDuplicateImages: true,
  groupDuplicateStylesheets: false, // 禁止依赖 onload/<script> 的样式表去重，确保兼容 script-src 'none'
  compressHTML: true,
  removeFrames: false,
  loadDeferredContent: false,
  insertCanonicalLink: true,
  insertMetaCSP: false,
  insertSingleFileComment: false,
  maxResourceSizeEnabled: true,
  maxResourceSize: 25, // MB
  networkTimeout: 15000,
};

export const MAX_LOCAL_CAPTURE_BYTES = 100 * 1024 * 1024; // 100 MB 本地抓取安全上限
export const PORT_CHUNK_CHARS = 8 * 1024 * 1024; // 8 MB 字符分片

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function emptyErrorResponse(url, status = 0) {
  return {
    ok: false,
    status,
    url: String(url || ''),
    headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function utf8Length(str) {
  try {
    return new TextEncoder().encode(str).length;
  } catch {
    return str.length;
  }
}

/**
 * 为 SingleFile 提供的自定义 fetch：
 * 1. data:/blob: 直接 fetch；
 * 2. http:/https: 优先尝试页面内直连 fetch（命中浏览器缓存、同源/CORS 资源零 IPC）；
 * 3. 直连失败（如跨域热链/无 CORS 头）→ 经 F44 SSRF 校验后交由 background.js fetchAssetRaw 代抓。
 */
export function createSingleFileFetch(getAbortSignal) {
  return async function singleFileFetch(url, fetchOptions) {
    const signal = typeof getAbortSignal === 'function' ? getAbortSignal() : null;
    if (signal && signal.aborted) {
      throw new Error('已取消');
    }
    const rawUrl = String(url || '');
    if (!rawUrl) return emptyErrorResponse(rawUrl, 400);

    // data: / blob: 资源直接在页面上下文读取
    if (/^(?:data:|blob:)/i.test(rawUrl)) {
      try {
        const res = await fetch(rawUrl, signal ? { signal } : undefined);
        return {
          ok: res.ok,
          status: res.status,
          url: res.url || rawUrl,
          headers: res.headers,
          arrayBuffer: () => res.arrayBuffer(),
        };
      } catch {
        return emptyErrorResponse(rawUrl, 0);
      }
    }

    // 1. 优先页面直连（仅同源允许带凭据，跨域强制 omit + redirect:'error'；遵循浏览器缓存）
    let sameOrigin = false;
    try {
      sameOrigin = new URL(rawUrl, window.location.href).origin === window.location.origin;
    } catch { /* ignore */ }

    const timeoutCtrl = new AbortController();
    const onOuterAbort = () => timeoutCtrl.abort();
    if (signal) {
      if (signal.aborted) timeoutCtrl.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => timeoutCtrl.abort(), SINGLEFILE_OPTIONS.networkTimeout);

    try {
      const res = await fetch(rawUrl, {
        cache: (fetchOptions && fetchOptions.cache) || 'force-cache',
        credentials: sameOrigin ? 'same-origin' : 'omit',
        redirect: sameOrigin ? 'follow' : 'error',
        headers: (fetchOptions && fetchOptions.headers) || undefined,
        signal: timeoutCtrl.signal,
      });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        return {
          ok: true,
          status: res.status,
          url: res.url || rawUrl,
          headers: res.headers,
          arrayBuffer: async () => buf,
        };
      }
    } catch {
      if (signal && signal.aborted) throw new Error('已取消');
      // CORS 拦截或网络失败 → 尝试 background 跨域代抓
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }

    if (signal && signal.aborted) throw new Error('已取消');

    // 2. 跨域回退 background fetchAssetRaw（严格 F44 SSRF 校验，无跨域 Referer）
    if (!isSafeAssetUrl(rawUrl)) {
      return emptyErrorResponse(rawUrl, 403);
    }

    try {
      const resp = await chrome.runtime.sendMessage({ action: 'fetchAssetRaw', url: rawUrl });
      if (signal && signal.aborted) throw new Error('已取消');
      if (!resp || !resp.ok || typeof resp.base64 !== 'string') {
        return emptyErrorResponse(rawUrl, (resp && resp.status) || 0);
      }
      const buf = base64ToArrayBuffer(resp.base64);
      const headers = new Headers();
      if (resp.contentType) headers.set('content-type', resp.contentType);
      return {
        ok: true,
        status: resp.status || 200,
        url: resp.url || rawUrl,
        headers,
        arrayBuffer: async () => buf,
      };
    } catch (e) {
      if (signal && signal.aborted) throw new Error('已取消');
      return emptyErrorResponse(rawUrl, 0);
    }
  };
}

/**
 * 清理序列化前 clonedDoc：移除 <base>、<meta http-equiv="refresh"> 与任何残留 <script>，补齐 UTF-8 charset，
 * 并定位主内容区域注入标题与段落锚点（供 AI 大纲点击跳转正文）。
 */
export function prepareClonedDocument(doc) {
  if (!doc) return { headings: [], paragraphs: [] };
  for (const el of Array.from(doc.querySelectorAll('base, meta[http-equiv="refresh" i], script'))) {
    el.remove();
  }
  ensureCharsetMeta(doc);

  let root = doc.body;
  try {
    const mc = findMainContent(doc);
    if (
      mc &&
      mc !== doc.body &&
      (mc.querySelector('h1, h2, h3, h4, h5, h6') || mc.querySelectorAll('p, li, blockquote, pre, dd').length >= 3)
    ) {
      root = mc;
    }
  } catch { /* fallback to body */ }

  const headings = injectHeadingAnchors(doc, root);
  const paragraphs = injectParagraphAnchors(doc, root);
  return { headings, paragraphs };
}

/**
 * 清理 getPageData() 末尾因无效 HTML 嵌套可能追加的 fixInvalidNesting <script>，
 * 保持与云端 script-src 'none' 及离线 file:// 零脚本行为 100% 一致。
 */
export function stripResidualScripts(html) {
  return String(html || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

let activeAbortController = null;
let activeProcessor = null;

function abortActiveCapture() {
  if (activeAbortController && !activeAbortController.signal.aborted) {
    try { activeAbortController.abort(); } catch { /* ignore */ }
  }
  if (activeProcessor && typeof activeProcessor.cancel === 'function') {
    try { activeProcessor.cancel(); } catch { /* ignore */ }
  }
}

let singleFileLib = null;
function loadSingleFileLib() {
  if (!singleFileLib) {
    singleFileLib = require('single-file-core/single-file.js');
    singleFileLib.init({
      fetch: createSingleFileFetch(() => (activeAbortController ? activeAbortController.signal : null)),
    });
  }
  return singleFileLib;
}

async function executeSingleFileCapture(port) {
  abortActiveCapture();
  const abortCtrl = new AbortController();
  activeAbortController = abortCtrl;
  activeProcessor = null;

  const post = (msg) => {
    try { port.postMessage(msg); } catch { /* port 已断开 */ }
  };

  let framesSessionId = null;
  let lib = null;

  try {
    post({ type: 'progress', stage: 'init' });
    lib = loadSingleFileLib();
    const { SingleFile, processors, helper } = lib;

    const options = helper.normalizeOptions({
      ...SINGLEFILE_OPTIONS,
      doc: document,
      win: window,
    });

    helper.initDoc(document);

    if (!options.removeFrames && processors && processors.frameTree && globalThis.frames) {
      post({ type: 'progress', stage: 'frames' });
      try {
        options.frames = await processors.frameTree.getAsync(options);
        framesSessionId = options.frames && options.frames.sessionId;
      } catch {
        options.frames = null;
      }
    }

    if (abortCtrl.signal.aborted) throw new Error('已取消');

    let totalResources = 0;
    let loadedResources = 0;
    let lastProgressAt = 0;

    options.onprogress = (event) => {
      if (!event || abortCtrl.signal.aborted) return;
      if (event.type === event.RESOURCES_INITIALIZED) {
        totalResources = (event.detail && event.detail.max) || 0;
        loadedResources = 0;
        lastProgressAt = Date.now();
        post({ type: 'progress', stage: 'resources', done: 0, total: totalResources });
      } else if (event.type === event.RESOURCE_LOADED) {
        loadedResources++;
        const now = Date.now();
        if (loadedResources >= totalResources || now - lastProgressAt >= 120) {
          lastProgressAt = now;
          post({ type: 'progress', stage: 'resources', done: loadedResources, total: totalResources });
        }
      }
    };

    const processor = new SingleFile(options);
    activeProcessor = processor;
    await processor.run();

    if (abortCtrl.signal.aborted || processor.cancelled) {
      throw new Error('已取消');
    }

    post({ type: 'progress', stage: 'postprocess' });
    const clonedDoc = processor.runner && typeof processor.runner.getDocument === 'function'
      ? processor.runner.getDocument()
      : null;
    const { headings, paragraphs } = prepareClonedDocument(clonedDoc);

    const pageData = await processor.getPageData();
    if (abortCtrl.signal.aborted || processor.cancelled) {
      throw new Error('已取消');
    }

    const html = withDoctype(stripResidualScripts((pageData && pageData.content) || ''));
    const bytes = utf8Length(html);
    if (bytes > MAX_LOCAL_CAPTURE_BYTES) {
      const mb = (bytes / (1024 * 1024)).toFixed(1);
      throw new Error(`完整页面抓取体积达 ${mb} MB，超过 100 MB 安全上限，建议改用「主要内容」模式`);
    }

    const text = extractCleanTextForAi(document);
    const meta = extractMetadata(document, window.location);
    const title = document.title || (pageData && pageData.title) || window.location.hostname || '';
    const url = window.location.href;

    // 经 Port 按 8MB 分片发送（绕过 Chrome 64MB 单消息限制）
    post({
      type: 'meta',
      title,
      url,
      text,
      meta,
      headings,
      paragraphs,
      totalLength: html.length,
      bytes,
    });
    for (let offset = 0, idx = 0; offset < html.length; offset += PORT_CHUNK_CHARS, idx++) {
      if (abortCtrl.signal.aborted) throw new Error('已取消');
      post({
        type: 'chunk',
        index: idx,
        data: html.slice(offset, offset + PORT_CHUNK_CHARS),
      });
    }
    post({ type: 'done', bytes });
  } catch (err) {
    const msg = abortCtrl.signal.aborted ? '已取消' : ((err && err.message) || String(err));
    post({ type: 'error', error: msg });
  } finally {
    if (framesSessionId && lib && lib.processors && lib.processors.frameTree) {
      try { lib.processors.frameTree.cleanup(framesSessionId); } catch { /* ignore */ }
    }
    if (activeAbortController === abortCtrl) activeAbortController = null;
    activeProcessor = null;
  }
}

if (typeof window !== 'undefined' && window === window.top && !globalThis.__pwSingleFileCaptureLoaded) {
  globalThis.__pwSingleFileCaptureLoaded = true;

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    if (chrome.runtime.onConnect && typeof chrome.runtime.onConnect.addListener === 'function') {
      chrome.runtime.onConnect.addListener((port) => {
        if (!port || port.name !== 'pwSingleFileCapture') return;
        port.onMessage.addListener((msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.action === 'start') {
            executeSingleFileCapture(port);
          } else if (msg.action === 'abort') {
            abortActiveCapture();
          }
        });
        if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
          port.onDisconnect.addListener(() => {
            abortActiveCapture();
          });
        }
      });
    }

    if (chrome.runtime.onMessage && typeof chrome.runtime.onMessage.addListener === 'function') {
      chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
        if (request && request.action === 'captureAbort') {
          abortActiveCapture();
          sendResponse({ success: true });
          return;
        }
      });
    }
  }
}
