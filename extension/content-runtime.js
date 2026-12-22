/**
 * content-runtime.js — 内容脚本运行时：抓取消息路由（handleCapture）+ 进度上报 + 取消标志 + 并发池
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
/**
 * Content Script - 在网页上下文中运行，负责抓取页面内容
 */

// 抓取取消标志：popup 点「取消」→ onMessage 收到 captureAbort → 置 true；
// 各阶段并发池/循环读取它短路，停止调度新任务并抛「已取消」。每次抓取开始重置。
let captureAbortRequested = false; // 模块私有：其它文件经 isCaptureAborted() / throwIfCaptureAborted() 询问

// 监听来自 popup/background 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'capture') {
    handleCapture(request.mode, request.includeImages, request.method)
      .then(data => sendResponse({ success: true, data: data }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // 保持消息通道开启以支持异步响应
  }

  if (request.action === 'captureAbort') {
    // popup 点「取消」：把进行中的抓取标记为中止（content script 模块级状态，供当前循环读取）。
    // 同步响应、不 return true（与 capture 的异步通道区分）。
    captureAbortRequested = true;
    sendResponse({ success: true });
    return;
  }

  if (request.action === 'jumpToAnchor') {
    // F36：面板大纲链接 → 跳到本页对应章节/段落。candidates = 候选链（第一个 = 用户点的那个锚点，
    // 其后按大纲顺序列出该死小节里还能解析的锚点）——逐个尝试、命中即滚，镜像分享页 ANCHOR_SCRIPT 的
    // 「向后找第一个可解析锚点」兜底（面板此前清单外 id 直接不发消息 → 点了毫无反应）。
    // 单锚点旧形态（无 candidates）仍兼容。解析见 resolveLiveAnchor（id 优先、文本容差兜底）。
    // scroll-margin-top 抵 sticky 悬浮头（原生支持偏移，避免 smooth 滚动中再 scrollBy 打架）。
    // 整条链都解析不到（页面已改版/非抓取页）回 ok:false，面板据此无反应（2026-09-15 用户裁定不回落预览）。
    const chain = Array.isArray(request.candidates) && request.candidates.length
      ? request.candidates
      : [{ id: request.id, text: request.text }];
    let el = null;
    for (const c of chain) {
      if (!c) continue;
      el = resolveLiveAnchor(c.id, c.text);
      if (el) break;
    }
    if (!el) { sendResponse({ success: true, ok: false }); return; }
    try {
      el.style.scrollMarginTop = '70px';
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (_) {
      el.scrollIntoView(); // 老浏览器不支持 options 时退化为瞬时跳
    }
    sendResponse({ success: true, ok: true });
    return;
  }

  if (request.action === 'getSelection') {
    const selection = getSelectedContent();
    sendResponse({ success: true, data: selection });
    return true;
  }
});

/**
 * 抓取进度上报：content script 各阶段向 popup/sidepanel 广播增量进度（fire-and-forget）。
 * popup/sidepanel 经 runtime.onMessage 的 captureProgress 分支接到（popup.js 配 handleCaptureProgress）。
 * popup 关闭时 sendMessage 的 promise 会 reject——静默忽略。不回响应、不等待。
 */
function reportCaptureProgress(stage, detail) {
  try {
    const p = chrome.runtime.sendMessage({ action: 'captureProgress', stage, detail });
    if (p && typeof p.then === 'function') p.catch(() => {});
  } catch {}
}

// 已经请求取消则抛出——让抓取以「已取消」结束（丢弃本次结果，popup 显示已取消）。
/** 取消标志的具名只读接口：其它模块只问「是否已取消」，不直接读标志（F51 收口） */
function isCaptureAborted() {
  return captureAbortRequested;
}

function throwIfCaptureAborted() {
  if (captureAbortRequested) throw new Error('已取消');
}

/**
 * 并发池（完整页提速：图片/Stylesheet fetch 是最大网络瓶颈，串行几十上百个 RTT）：
 * 至多 CONCURRENCY 路并发跑 worker，每完成一个回 onProgress(done, total)。
 * done 是「已完成数」而非「当前序号」——并发下依然能精确显示 k/N 进度。
 * abort 短路：不再投入新任务，已在途的继续完成（尽力而为），池返回。
 * worker 内单条失败吞掉（对应原串行里 fetch 失败保留远程的语义），不阻塞整池。
 */
const CAPTURE_CONCURRENCY = 6;
async function runPool(items, worker, onProgress, concurrency = CAPTURE_CONCURRENCY) {
  let i = 0, done = 0;
  const total = items.length;
  if (total === 0) return;
  async function next() {
    while (i < total && !captureAbortRequested) {
      const idx = i++;
      try { await worker(items[idx], idx); } catch {}
      done++;
      if (onProgress) onProgress(done, total);
    }
  }
  const n = Math.max(1, Math.min(concurrency, total));
  await Promise.all(Array.from({ length: n }, () => next()));
}

/**
 * 处理抓取请求
 */
async function handleCapture(mode, includeImages, method) {
  captureAbortRequested = false; // 每次抓取重置取消标志（上轮取消不影响本轮）
  reportCaptureProgress('begin', { mode });
  let data;
  switch (mode) {
    case 'full':
      data = await captureFullPage(includeImages, { returnDoc: true });
      break;

    case 'main':
      // 提取算法由设置决定（popup 传 method，默认 readability）：
      // Readability 为默认；选 custom 或 Readability 不可读(返回 null)时回落自研 → 完整页。
      if (method && method !== 'readability') {
        data = await captureMainContent(includeImages, { returnDoc: true });
      } else {
        data = (await captureMainContentReadability(includeImages)) || (await captureMainContent(includeImages, { returnDoc: true }));
      }
      break;

    case 'selection':
      data = await captureSelection(includeImages);
      break;

    default:
      throw new Error('Unknown capture mode: ' + mode);
  }
  // 摘要用的正文纯文本：Readability/自研路径自带清洗后文本（正文已去噪，summarize 输入更好）；
  // 完整页路径沿用 extractPlainText。selection 的文本由 captureSelection 一次性取得——
  // 不在此重读 window.getSelection()（抓取耗时数秒，期间用户可能改动/清空选区，会取到另一份文本）。
  data.text = data.textContent || (mode === 'selection' ? '' : extractPlainText());
  if (typeof data.textContent === 'string') delete data.textContent; // 临时字段，不随分享上传
  throwIfCaptureAborted();
  // 源头全消毒：DOMPurify 在写库/上传前剥掉脚本、on* 事件属性、javascript: URL、iframe/form/button
  // 等代码执行面（WHOLE_DOCUMENT 保留内联 CSS / 结构）。三种模式统一生效。
  // 完整页路径直接传内存 Document（不先序列化），sanitizeCapturedDocument 返回消毒后的 cdoc，
  // 紧随的 charset 与锚点注入直接在该 cdoc 上完成，末尾只做唯一一次 outerHTML 序列化。
  reportCaptureProgress('sanitize', {});
  const rawDoc = data.doc || null;
  const trustedAssets = data.trustedAssets || null;
  if ('doc' in data) delete data.doc; // 临时字段：Document 不可 structured-clone，必须剥离
  if ('trustedAssets' in data) delete data.trustedAssets;
  const sanitized = rawDoc
    ? sanitizeCapturedDocument(rawDoc, trustedAssets)
    : sanitizeCapturedDocument(data.html);
  // 消毒后补 UTF-8 charset：DOMPurify 默认剥 <meta>（在 captureFullPage 里加会被它抹掉），
  // 必须放在消毒之后——防无 charset HTTP 头/单独打开快照时中文按默认编码乱码（实测标题变 mojibake）。
  if (sanitized && sanitized.nodeType === 9) {
    try {
      ensureCharsetMeta(sanitized);
      // 锚点收集范围（F36 迭代三）：完整页快照的标题/段落清单只收主内容（findMainContent 在
      // 消毒克隆上跑，参数化 doc 后与 live 通用）——导航/侧栏标题混进锚点清单会让模型把大纲
      // 链到页面装饰上（实测 BBC：点大纲全跳到页首侧栏）。定位失败/范围太空（无标题且 <3 个
      // 段落块）回 body（行为同旧版）。main/selection 模式的克隆本身就是主内容，直接全 body。
      let root = sanitized.body;
      if (mode === 'full') {
        try {
          const mc = findMainContent(sanitized);
          if (mc && mc !== sanitized.body &&
              (mc.querySelector("h1, h2, h3, h4, h5, h6") || mc.querySelectorAll("p, li, blockquote, pre, dd").length >= 3)) {
            root = mc;
          }
        } catch (_) { /* 主内容定位失败不阻断 */ }
      }
      data.headings = injectHeadingAnchors(sanitized, root);       // 标题锚点注入 + heading 清单（F36）
      data.paragraphs = injectParagraphAnchors(sanitized, root);   // 段落锚点注入 + 段落清单（F36 迭代三）
    } catch (e) { /* charset/锚点补全失败不阻断（仅乱码风险，非功能性故障） */ }
    data.html = sanitized.documentElement ? sanitized.documentElement.outerHTML : '';
  } else if (typeof sanitized === 'string') {
    data.html = sanitized;
  }
  // 补回 doctype：outerHTML 序列化会丢掉文档类型声明，浏览器按 quirks mode 渲染快照——
  // quirks 下 height:100% 相对视口解析，正是本文件一堆「剥脚本后高度爆炸」修复要对抗的同一类风险；
  // 且与线上（有 doctype）渲染语义不一致。放 try/catch 之外：解析失败时也要补（仅字符串前置，零成本）。
  data.html = withDoctype(data.html);
  // 所有模式统一附加页面元数据（标题/作者/发布时间/站点等）
  data.meta = extractMetadata();
  reportCaptureProgress('done', { bytes: (data.html && data.html.length) || 0 });
  return data;
}

/**
 * 剥可执行脚本与 meta refresh（防分享页跳回源站）——在 DOMParser 克隆上操作，
 * 不影响 live 页面；数据脚本（ld+json 等）保留。
 */
