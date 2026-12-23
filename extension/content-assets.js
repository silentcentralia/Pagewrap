/**
 * content-assets.js — 资源内嵌：CSS/字体/图片转 data URL（预算与并发控制，自包含分享页）
 *
 * 由 content.js（1686 行单文件）按域拆出（F51 模块拆分，2026-09-22）。加载顺序见 extension/modules.json
 * （manifest.content_scripts.js 必须与它逐字一致，守卫测试盯着）。
 *
 * 内容脚本运行在 isolated world 的同一全局词法环境里，跨文件约定（见 test/module-boundary.test.mjs）：
 *   - 跨文件共享的行为一律 function（runPool / reportCaptureProgress / throwIfCaptureAborted / isCaptureAborted
 *     与各抓取、抽取、渲染函数）；
 *   - 取消标志本身是 content-runtime.js 的模块私有变量，其它文件只经 isCaptureAborted() /
 *     throwIfCaptureAborted() 询问，不直接读标志（把隐式全局依赖收成具名接口）；
 *   - 顶层 const 只在本文件内用；重名在浏览器会让整个文件 SyntaxError 不执行。
 */
const MAX_EMBED_BUDGET = 48 * 1024 * 1024; // 成品 HTML 预算（< 50MB 上传上限）
const MAX_JSON_EMBED_BUDGET = Math.floor(3.5 * 1024 * 1024); // main/selection 走 5MB JSON 上传上限，内嵌图预算严格有界（C-02）
const MAX_ASSET_BYTES = 25 * 1024 * 1024;  // 单张资源上限（源字节），更大跳过保留远程

/** 创建单次抓取共享的资源拉取上下文：并发信号量（≤CAPTURE_CONCURRENCY）+ URL 在途/结果去重缓存（C-02/C-04） */
function createAssetFetchContext() {
  return {
    limiter: typeof createConcurrencyLimiter === 'function'
      ? createConcurrencyLimiter()
      : (fn) => fn(),
    assetCache: new Map(),
  };
}

async function processImages(html, fetchCtx = null) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const images = doc.querySelectorAll('img');

  // 限制处理的图片数量，避免过大
  const maxImages = 20;
  const imagesToProcess = Array.from(images).slice(0, maxImages);
  const budget = createBudget(html, MAX_JSON_EMBED_BUDGET);
  const ownedCtx = !fetchCtx;
  const ctx = fetchCtx || createAssetFetchContext();
  const baseUrl = (typeof document !== 'undefined' && document.baseURI)
    || (typeof window !== 'undefined' && window.location && window.location.href)
    || 'https://example.com/';

  try {
    await runPool(imagesToProcess, async (img) => {
      if (isCaptureAborted() || budget.exhausted()) return;
      const src = img.getAttribute('src');
      if (!src || !/^https?:/i.test(src)) return;
      let abs;
      try { abs = new URL(src, baseUrl).href; } catch { return; }
      const dataUrl = await fetchAssetToDataUrl(abs, { budget, cache: ctx.assetCache, limiter: ctx.limiter });
      if (!dataUrl || isCaptureAborted()) return;
      const added = dataUrl.length - src.length;
      if (added > 0 && added > budget.left) return;
      budget.spend(added);
      img.setAttribute('src', dataUrl);
    });
  } finally {
    if (ownedCtx && ctx.assetCache) ctx.assetCache.clear();
  }

  return doc.documentElement.outerHTML;
}

// 仅允许安全位图 raster 图片的 base64 data URL 走消毒暂存通道（严禁 image/svg+xml、text/html 等可执行载体）
const TRUSTED_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i;

/** 校验 data URL 是否为严格合法的非 SVG 位图 base64（供消毒期暂存边界检查，跨文件共享） */
function isTrustedRasterDataUrl(url) {
  return typeof url === 'string' && TRUSTED_RASTER_DATA_URL_RE.test(url);
}

/** 创建单次抓取的可信新内嵌资源登记表（仅登记本次新抓取的合规位图，绝不登记页面原有 data: URL） */
function createTrustedAssetRegistry() {
  return { imgEls: new Map(), styleUrls: new Map() };
}

// ---- SSRF 防护（与 background.js 同源规则）：内容脚本直连资源/样式表前同样拒绝非公网 https 地址 ----
const CONTENT_BLOCKED_IPV4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.0\./,
  /^192\.0\.2\./,
  /^192\.88\.99\./,
  /^192\.168\./,
  /^198\.1[89]\./,
  /^198\.51\.100\./,
  /^203\.0\.113\./,
  /^(22[4-9]|23\d)\./,
  /^2[45]\d\./,
];
const CONTENT_BLOCKED_HOST_SUFFIXES = [
  '.local', '.localhost', '.internal', '.home.arpa', '.lan', '.corp', '.intranet', '.localdomain',
  '.nip.io', '.sslip.io', '.xip.io', '.localtest.me', '.lvh.me', '.vcap.me',
];
const CONTENT_BLOCKED_EXACT_HOSTS = new Set(['localhost', 'nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me']);

function isBlockedAssetIpv6(host) {
  const inner = host.slice(1, -1);
  if (inner.startsWith('::') || inner.startsWith('64:ff9b:') || inner.startsWith('2002:') || inner.startsWith('100:')) return true;
  const groups = inner.split(':');
  const first = parseInt(groups[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && (groups[1] === 'db8' || groups[1] === '0' || groups[1] === '0000' || groups[1] === '')) return true;
  return false;
}

function isSafeAssetUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (host.startsWith('[')) return !isBlockedAssetIpv6(host);
  if (CONTENT_BLOCKED_EXACT_HOSTS.has(host) || CONTENT_BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  if (CONTENT_BLOCKED_IPV4.some((re) => re.test(host))) return false;
  if (!host.includes('.')) return false;
  return true;
}

// 子资源抓取超时（ms）：挂起/很慢的资源（CDN 连不上、冷却限速）最多拖这个时长就放弃，
// 不再无限拖住整份样式表/整次抓取（实测某 CSS 一堆 url() 串行拉挂 30s）。var 供测试压低覆盖。
var ASSET_FETCH_TIMEOUT_MS = 8000;

/**
 * 带超时与抓取取消联动的 fetch：AbortController + setTimeout + captureAbortSignal 组合
 * （不用 AbortSignal.any 以兼容 Firefox），超时或取消即 abort，finally 清理定时器与事件监听。
 */
function fetchWithTimeout(url, opts, ms) {
  const capSignal = typeof getCaptureAbortSignal === 'function' ? getCaptureAbortSignal() : null;
  if (capSignal && capSignal.aborted) {
    const err = new Error('Capture aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  const ctrl = new AbortController();
  let onCapAbort = null;
  if (capSignal) {
    onCapAbort = () => ctrl.abort();
    capSignal.addEventListener('abort', onCapAbort, { once: true });
  }
  const t = setTimeout(() => ctrl.abort(), ms);
  const merged = opts ? { ...opts, signal: ctrl.signal } : { signal: ctrl.signal };
  return fetch(url, merged).finally(() => {
    clearTimeout(t);
    if (capSignal && onCapAbort) {
      capSignal.removeEventListener('abort', onCapAbort);
    }
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

/**
 * 抓取资源转 data URL（分享级自包含，C-02/C-04 加固）：
 * 1) 支持抓取级去重缓存（opts.cache: Map<absUrl, Promise<string|null>>）与共享并发限流（opts.limiter）；
 * 2) 智能重试短路：非 2xx 仅在 401/403 尝试备选 referrer 策略；400/404/410/5xx 立即返回 null；
 *    TypeError（CORS / redirect:'error'）跳过剩余 referrer 重试直走 background 兜底；
 * 3) content-length / blob.size 超 MAX_ASSET_BYTES 或 * 1.34 > opts.budget.left 时在读 body / base64 前即放弃；
 * 4) 每次尝试及 background 兜底前均检查 isCaptureAborted()，并在 finally 清理 Promise.race 定时器。
 */
async function _fetchAssetToDataUrlUncached(url, opts) {
  if (isCaptureAborted()) return null;
  // SSRF 防护：内容脚本直连前即拦截非 https / 本机 / 内网 / 保留网段地址，且禁止重定向
  if (!isSafeAssetUrl(url)) return null;
  const budget = opts && opts.budget ? opts.budget : null;
  if (budget && budget.exhausted()) return null;
  const runWithLimit = opts && typeof opts.limiter === 'function' ? opts.limiter : (fn) => fn();

  return runWithLimit(async () => {
    if (isCaptureAborted()) return null;
    if (budget && budget.exhausted()) return null;
    const pageReferer = document.baseURI;
    const attempts = [
      { credentials: "omit", redirect: "error" },
      { credentials: "omit", referrerPolicy: "unsafe-url", referrer: pageReferer, redirect: "error" },
      { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" },
    ];
    let shouldTryBackground = false;
    for (const fetchOpts of attempts) {
      if (isCaptureAborted()) return null;
      try {
        const resp = await fetchWithTimeout(url, fetchOpts, ASSET_FETCH_TIMEOUT_MS);
        if (!resp.ok) {
          if (resp.status === 401 || resp.status === 403) {
            shouldTryBackground = true;
            continue;
          }
          // 400 / 404 / 410 / 5xx 等确定性失败：不再重放 3 套 referrer，也不骚扰 background.js
          return null;
        }
        const len = resp.headers && resp.headers.get ? Number(resp.headers.get("content-length") || 0) : 0;
        if (len > MAX_ASSET_BYTES) return null;
        if (len > 0 && budget && len * 1.34 > budget.left) return null;
        const blob = await resp.blob();
        if (isCaptureAborted()) return null;
        if (blob.size > MAX_ASSET_BYTES) return null;
        if (blob.size > 0 && budget && blob.size * 1.34 > budget.left) return null;
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl) return dataUrl;
      } catch (err) {
        // 超时（AbortError）或取消：直接放弃，不重试、不走 background
        if (isCaptureAborted() || (err && err.name === 'AbortError')) return null;
        // TypeError（CORS 拦截 / redirect:'error' 阻断）：跳过剩余 referrer 重试，直走 background 兜底
        if (err instanceof TypeError || (err && err.name === 'TypeError')) {
          shouldTryBackground = true;
          break;
        }
        shouldTryBackground = true;
      }
    }
    if (!shouldTryBackground || isCaptureAborted()) return null;
    // CORS/热链保护（img 可加载但 fetch 拿不到）：background 带 host_permissions 跨域 + 页面 referer
    let bgTimer = null;
    let onBgAbort = null;
    const capSignal = typeof getCaptureAbortSignal === 'function' ? getCaptureAbortSignal() : null;
    try {
      const resp = await Promise.race([
        chrome.runtime.sendMessage({ action: "fetchAsset", url, referer: pageReferer }),
        new Promise((resolve) => {
          bgTimer = setTimeout(() => resolve(null), ASSET_FETCH_TIMEOUT_MS);
          if (capSignal) {
            if (capSignal.aborted) {
              resolve(null);
            } else {
              onBgAbort = () => resolve(null);
              capSignal.addEventListener('abort', onBgAbort, { once: true });
            }
          }
        }),
      ]);
      if (isCaptureAborted()) return null;
      if (resp && resp.success && resp.dataUrl) return resp.dataUrl;
    } catch { /* background 不可用则保留远程 */ }
    finally {
      if (bgTimer !== null) clearTimeout(bgTimer);
      if (capSignal && onBgAbort) capSignal.removeEventListener('abort', onBgAbort);
    }
    return null;
  });
}

function fetchAssetToDataUrl(url, opts = null) {
  const cache = opts && opts.cache ? opts.cache : null;
  if (cache && cache.has(url)) return cache.get(url);
  const task = _fetchAssetToDataUrlUncached(url, opts);
  if (cache) cache.set(url, task);
  return task;
}

/**
 * 内嵌预算：以「成品 HTML 字节」记账（base64 膨胀计入），默认预算 48MB（main/selection 传 MAX_JSON_EMBED_BUDGET）。
 * 初始 = 当前序列化字节；spend 累加每个内嵌 data URL 相对原引用的净增。
 */
function createBudget(initialHtml, maxBytes = MAX_EMBED_BUDGET) {
  const initial = new TextEncoder().encode(initialHtml || '').byteLength;
  return {
    left: Math.max(0, maxBytes - initial),
    exhausted() { return this.left <= 0; },
    spend(addedBytes) { this.left -= addedBytes; }
  };
}

const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
// 一份 CSS 内 url() 子资源的并发度：相对/去重后拉取，避免一份样式表串行拉几十上百个 url() 拖 30s
const CSS_URL_CONCURRENCY = 4;

/**
 * 重写 CSS 中的 url(...)（含 @font-face src、@import url()）为 data URL。
 * data:/#/blob:/about:/空引用 保留；fetch 失败保留原样；预算耗尽后保留原样。
 * C-02/C-04：共享抓取级并发信号量与 URL 去重缓存，并在拼接阶段按每次实际插入原子校验并扣减预算。
 */
async function rewriteCssUrls(css, base, budget, onEmbedded = null, fetchCtx = null) {
  // 1) 解析出每个 url(...) 的位置与引用（保持原文顺序）
  const items = [];
  let m;
  CSS_URL_RE.lastIndex = 0;
  while ((m = CSS_URL_RE.exec(css)) !== null) {
    items.push({ ref: m[2].trim(), start: m.index, end: m.index + m[0].length });
  }
  if (!items.length) return css;
  // 2) 收集需要拉取的唯一绝对 URL，并记录每个 item 对应的结果槽
  const uniqueUrls = [];
  const slotByAbs = new Map();
  const slotFor = new Array(items.length).fill(-1);
  for (let i = 0; i < items.length; i++) {
    const ref = items[i].ref;
    if (ref === '' || /^(data:|#|blob:|about:)/.test(ref)) continue;
    let abs;
    try { abs = new URL(ref, base).href; } catch { continue; }
    let slot = slotByAbs.get(abs);
    if (slot === undefined) { slot = uniqueUrls.length; uniqueUrls.push(abs); slotByAbs.set(abs, slot); }
    slotFor[i] = slot;
  }
  // 3) 并发拉取每个唯一 URL（共享抓取级 limiter + assetCache 去重）
  const results = new Array(uniqueUrls.length).fill(null);
  const ownedCtx = !fetchCtx;
  const ctx = fetchCtx || createAssetFetchContext();
  try {
    if (!isCaptureAborted() && !budget.exhausted()) {
      await runPool(uniqueUrls.map((u, i) => ({ u, i })), async (item) => {
        if (isCaptureAborted() || budget.exhausted()) return;
        const dataUrl = await fetchAssetToDataUrl(item.u, { budget, cache: ctx.assetCache, limiter: ctx.limiter });
        if (dataUrl) results[item.i] = dataUrl;
      }, undefined, CSS_URL_CONCURRENCY);
    }
  } finally {
    if (ownedCtx && ctx.assetCache) ctx.assetCache.clear();
  }
  // 4) 按原文顺序拼接：每次实际内嵌前原子准入校验预算，超预算保留原样（即使命中去重缓存亦逐次扣减）
  let out = '';
  let last = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const dataUrl = slotFor[i] >= 0 ? results[slotFor[i]] : null;
    out += css.slice(last, it.start);
    if (dataUrl) {
      const added = dataUrl.length - it.ref.length;
      if (added > 0 && added > budget.left) {
        out += css.slice(it.start, it.end);
      } else {
        budget.spend(added);
        if (onEmbedded) onEmbedded(dataUrl);
        out += `url("${dataUrl}")`;
      }
    } else {
      out += css.slice(it.start, it.end);
    }
    last = it.end;
  }
  out += css.slice(last);
  return out;
}

/**
 * 内联全部 <link rel=stylesheet> 与 <style>：
 * 外部 CSS 按 href 解析相对路径，内联 <style> 按页面 base 解析；
 * 重写后 <link> 替换为 <style>。用 runPool 并发拉取多份 CSS，共享抓取级并发信号量，
 * 并对外部 CSS 的 content-length / css.length 严格记账扣减 budget。
 */
async function inlineStylesheets(doc, baseUrl, budget, fetchCtx = null) {
  const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
  const inlineStyles = Array.from(doc.querySelectorAll('style')); // 快照：仅原有内联 <style>，避免 link 生成的新 <style> 用错 base 二次重写
  const ownedCtx = !fetchCtx;
  const ctx = fetchCtx || createAssetFetchContext();
  // 任务闭包化：link 与 style 各自处理；link 的网络下载占 limiter 槽位，下载完成后立即释放再进 rewriteCssUrls（防死锁）。
  const tasks = links.map(link => async () => {
    if (isCaptureAborted() || budget.exhausted()) return;
    const href = link.getAttribute("href");
    if (!href) return;
    let abs;
    try { abs = new URL(href, baseUrl).href; } catch { return; }
    if (!isSafeAssetUrl(abs)) return;
    const css = await ctx.limiter(async () => {
      if (isCaptureAborted() || budget.exhausted()) return null;
      const resp = await fetchWithTimeout(abs, { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" }, ASSET_FETCH_TIMEOUT_MS).catch(() => null);
      if (!resp || !resp.ok) return null;
      const len = resp.headers && resp.headers.get ? Number(resp.headers.get("content-length") || 0) : 0;
      if (len > 0 && len > budget.left) return null;
      const text = await resp.text();
      if (isCaptureAborted()) return null;
      return text;
    });
    if (css === null || isCaptureAborted()) return;
    if (css.length > budget.left) return;
    budget.spend(css.length);
    const rewritten = await rewriteCssUrls(css, abs, budget, null, ctx);
    if (isCaptureAborted()) return;
    const style = doc.createElement("style");
    style.textContent = rewritten;
    link.replaceWith(style);
  }).concat(
    inlineStyles.map(style => async () => {
      if (isCaptureAborted() || budget.exhausted()) return;
      style.textContent = await rewriteCssUrls(style.textContent, baseUrl, budget, null, ctx);
    })
  );
  const total = tasks.length;
  try {
    await runPool(tasks, task => task(), (done) => reportCaptureProgress('styles', { done, total }));
  } finally {
    if (ownedCtx && ctx.assetCache) ctx.assetCache.clear();
  }
}

const MAX_EMBED_IMAGES = 100; // 每页最多尝试处理的 <img>

/**
 * 解析 srcset 为 [{url, num}]：num 为描述符数值（w 像素宽 / x 倍率），无描述符记 0。
 * 过滤空项与已 data: 的条目——后续按 num 取最高分辨率。
 */
function parseSrcset(srcset) {
  return srcset.split(",").map(part => {
    const t = part.trim().split(/\s+/);
    const url = t[0];
    const desc = t[1] || "";
    let num = 0;
    if (/w$/.test(desc)) num = parseInt(desc, 10) || 0;
    else if (/x$/.test(desc)) num = parseFloat(desc) || 0;
    return { url, num };
  }).filter(e => e.url && !/^data:/i.test(e.url));
}

/**
 * 内嵌页面图片为 data URL（全页自包含）：
 * 1) <img> 选择顺序：懒加载源（data-src/data-original/data-lazy-src）→ liveSrcs[idx]（浏览器实际显示的 currentSrc，
 *    即 srcset 按当前视口选中的那张）→ src → srcset 最高分辨率兜底。用 currentSrc 而非盲取最高分辨率，
 *    保证内嵌图的长宽比与页面为它设置的 width/height 框一致——否则横向高分辨率图被拉进方框会上下拉长；
 * 2) data: 已内嵌跳过；fetch 失败保留原 URL；预算耗尽停止，内嵌前原子检查并扣减预算（含缓存命中）；
 * 3) 内嵌成功后清 data-* 属性与 loading，并把 data URL 写入 src（srcset 场景同）；
 * 4) <picture> 的 <source> 直接移除——内层 <img> 已按浏览器实际选中的图内嵌，保留 source 会让分享页
 *    按媒体查询重选远程图（非自包含、且可能换成长宽比不同的图）。
 */
async function embedImages(doc, baseUrl, budget, liveSrcs = [], trustedAssets = null, fetchCtx = null) {
  const imgs = Array.from(doc.querySelectorAll("img")).slice(0, MAX_EMBED_IMAGES);
  const total = imgs.length;
  // 对齐守卫：live document.images 与克隆 img 集合只有「无 <noscript> 额外图」时才逐位相等（BBC 页
  // body/head 里的两个分析像素 <noscript><img>，序列化→DOMParser 重解析复原成元素——head 里的还按
  // HTML 解析规则 foster-parent 到 body 直下——让克隆多出 1~2 张）。数量不等时按 liveSrcs 索引取
  // currentSrc 会整页图集体串位（hero 拿到文章缩略图、像素拿到 hero 图的灾难）。此时弃用 liveSrcs、
  // 退化按自身属性内嵌（lazySrc → src → srcset 最高分辨率）——宁可 srcset 图分辨率略低，绝不串图。
  const aligned = liveSrcs.length === imgs.length;
  const ownedCtx = !fetchCtx;
  const ctx = fetchCtx || createAssetFetchContext();
  // 用 runPool 并发内嵌（共享抓取级 limiter + assetCache）。
  // done 为已完成计数，并发下 reportCaptureProgress 仍精确报 images k/N。
  try {
    await runPool(imgs, async (img, idx) => {
      if (isCaptureAborted() || budget.exhausted()) return;
      const liveSrc = aligned && liveSrcs[idx] && /^https?:/i.test(liveSrcs[idx]) ? liveSrcs[idx] : null;
      const lazySrc = img.getAttribute("data-src") || img.getAttribute("data-original") || img.getAttribute("data-lazy-src");
      const srcsetAttr = img.getAttribute("srcset") || (lazySrc ? img.getAttribute("data-srcset") : null);
      let chosen = lazySrc || liveSrc || img.getAttribute("src");
      if (!chosen && srcsetAttr) {
        const entries = parseSrcset(srcsetAttr);
        if (entries.length) {
          chosen = entries.reduce((a, b) => (b.num > a.num ? b : a)).url;
        }
      }
      if (!chosen || /^data:/i.test(chosen)) return;
      let abs;
      try { abs = new URL(chosen, baseUrl).href; } catch { return; }
      const dataUrl = await fetchAssetToDataUrl(abs, { budget, cache: ctx.assetCache, limiter: ctx.limiter });
      if (!dataUrl || isCaptureAborted()) return;
      const added = dataUrl.length - chosen.length;
      if (added > 0 && added > budget.left) return;
      budget.spend(added);
      img.removeAttribute("srcset");
      img.removeAttribute("data-srcset");
      img.removeAttribute("data-src");
      img.removeAttribute("data-original");
      img.removeAttribute("data-lazy-src");
      img.removeAttribute("loading");
      img.setAttribute("src", dataUrl);
      if (trustedAssets && trustedAssets.imgEls && isTrustedRasterDataUrl(dataUrl)) {
        trustedAssets.imgEls.set(img, dataUrl);
      }
    }, (done) => reportCaptureProgress('images', { done, total }));
  } finally {
    if (ownedCtx && ctx.assetCache) ctx.assetCache.clear();
  }
  for (const source of Array.from(doc.querySelectorAll("picture source"))) source.remove();
}

/**
 * 自包含补全：把 inline style 里的 url()（background-image / background 等 CSS 背景的常见画法）
 * 内嵌为 data URL。
 *
 * 背景：embedImages 只内嵌 <img>，rewriteCssUrls 只重写 <style>/<link> 里的 CSS；而 inline
 * `style="background-image:url(...)"`（卡片缩略图、hero CSS 背景的常见画法）从不内嵌——实测 BBC
 * 相关文章轨 5 张缩略图全部保留远程 ichef.bbci.co.uk 请求，自包含承诺被破坏。inline url() 与样式表/
 * 外链 url() 同一语法，直接复用 rewriteCssUrls（并发拉取 + 去重 + 保序 + 预算记账；data:/# 跳过），
 * 把改写后的 CSS 写回元素 style 属性。
 */
async function embedInlineBackgrounds(doc, baseUrl, budget, trustedAssets = null, fetchCtx = null) {
  // 用 [style] + JS 过滤而非 [style*="url("]：部分解析器对属性值字符串里的 url( 有函数 token 歧义。
  const els = Array.from(doc.querySelectorAll("[style]"))
    .filter(el => /url\(/.test(el.getAttribute("style") || ""));
  const ownedCtx = !fetchCtx;
  const ctx = fetchCtx || createAssetFetchContext();
  try {
    await runPool(els, async (el) => {
      if (isCaptureAborted() || budget.exhausted()) return;
      const st = el.getAttribute("style") || "";
      const embeddedUrls = trustedAssets && trustedAssets.styleUrls ? new Set() : null;
      const rewritten = await rewriteCssUrls(st, baseUrl, budget, embeddedUrls ? (dataUrl) => {
        if (isTrustedRasterDataUrl(dataUrl)) embeddedUrls.add(dataUrl);
      } : null, ctx);
      if (rewritten !== st) {
        el.setAttribute("style", rewritten);
        if (embeddedUrls && embeddedUrls.size) trustedAssets.styleUrls.set(el, embeddedUrls);
      }
    }, undefined, CSS_URL_CONCURRENCY);
  } finally {
    if (ownedCtx && ctx.assetCache) ctx.assetCache.clear();
  }
}

/**
 * 获取选中的内容
 */
