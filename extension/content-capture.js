/**
 * content-capture.js — 三条抓取管线：完整页面 / 主内容（Readability 或自研）/ 选中内容 + 后处理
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
async function captureFullPage(includeImages, opts = null) {
  reportCaptureProgress('serialize', {});
  // 浏览器实际显示（currentSrc）的图 URL，按 document.images 文档序传给 embedImages——
  // 供其内嵌"当前视口选中的 srcset 图"，保证长宽比与 width/height 框一致（防拉伸）
  const liveSrcs = Array.from(document.images).map(img => img.currentSrc);
  const rawHtml = document.documentElement.outerHTML;
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  stripNoScripts(doc); // 前置移除 <noscript>：其内容经序列化→重解析从文本变真元素，会让克隆 img 序比 live document.images 多（BBC 分析像素即此）→ embedImages 索引对齐整页错位 + DOMPurify 拆壳成裸坏图
  // 再移除克隆里「live 无对应 src+alt」的 img——head 里 <noscript><img> 内容在 DOMParser 重解析时被
  // foster-parent 到 body 直下（不在任何 <noscript> 里，stripNoScripts 顾不到），是克隆比 live
  // document.images 多的那部分（实测 BBC 分析像素）。按「src+alt 键在 live document.images 中不存在」
  // 精确剔除，让克隆 img 集合与 live 逐位相等 → embedImages 的 liveSrcs（currentSrc 选中的 srcset 图）
  // 索引对齐恢复、内嵌分辨率与长宽比不降级。lazy 图 src 为空时靠 alt 键 + live 同名 img 保持不误删。
  const liveImgKeys = new Set();
  for (const img of Array.from(document.images)) {
    liveImgKeys.add((img.getAttribute('src') || '') + '\u0000' + (img.getAttribute('alt') || ''));
  }
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    if (!liveImgKeys.has((img.getAttribute('src') || '') + '\u0000' + (img.getAttribute('alt') || ''))) img.remove();
  }
  bakeInlineSvgSizes(doc, document); // 从 live 读内联 svg 实测尺寸烘进快照（防 h-[Npx] 类规则剥后 logo 撑爆）
  freezeRootFontSize(doc, document); // 把 live 计算后的 html/body 根字号烘进快照（防组件作用域 62.5% 规则剥后整页字过小）
  const baseUrl = document.baseURI;
  const budget = createBudget(rawHtml);
  throwIfCaptureAborted(); // serialize/克隆这段同步可能耗时，期间取消 → 在此立即中止，不浪费后续 Fetch
  const fetchCtx = createAssetFetchContext();
  const trustedAssets = includeImages ? createTrustedAssetRegistry() : null;
  try {
    await inlineStylesheets(doc, baseUrl, budget, fetchCtx); // 内部经 runPool 报 styles k/total
    throwIfCaptureAborted();
    if (includeImages) {
      await embedImages(doc, baseUrl, budget, liveSrcs, trustedAssets, fetchCtx); // 内部经 runPool 报 images k/N
      await embedInlineBackgrounds(doc, baseUrl, budget, trustedAssets, fetchCtx); // inline style url()（background-image 卡片缩略图等）同内嵌
    }
  } finally {
    if (fetchCtx && fetchCtx.assetCache) fetchCtx.assetCache.clear();
  }
  throwIfCaptureAborted();
  applyLayoutFixes(doc);
  reportCaptureProgress('postprocess', {});
  if (opts && opts.returnDoc) {
    return {
      doc,
      trustedAssets,
      title: document.title,
      url: window.location.href
    };
  }
  return {
    html: doc.documentElement.outerHTML,
    title: document.title,
    url: window.location.href
  };
}

/**
 * 抓取主要内容 - 使用简单的阅读模式提取
 */
async function captureMainContent(includeImages, opts = null) {
  // 尝试使用智能提取
  const article = extractArticleContent();

  if (!article) {
    // 如果智能提取失败，回退到完整页面
    return captureFullPage(includeImages, opts);
  }

  let html = buildArticleHtml(article);

  if (includeImages) {
    html = await processImages(html);
  }

  return {
    html: html,
    title: article.title || document.title,
    url: window.location.href,
    // 复用刚算好的正文克隆取摘要文本——否则 handleCapture 会再跑一遍 extractArticleContent
    //（克隆 + 结构去噪 + 评分去噪全量重做），等于抓取主内容时白做一次
    textContent: extractPlainText(article.el)
  };
}

/**
 * 以 Mozilla Readability 为主内容提取（默认算法）。在 DOM 克隆上运行，零 live 副作用：
 * 先 flattenImmersive 把沉浸式翻译的 shadow 并入 light DOM（让译文对 Readability 可见），
 * 再 DOMParser 成文档交给 Readability.parse()。返回阅读模式文章 HTML + 清洗后 textContent
 * （供摘要）；不可读或库缺失时返回 null，由 handleCapture 回落自研算法 → 完整页。
 */
async function captureMainContentReadability(includeImages) {
  if (typeof Readability === 'undefined') return null;
  const cloneEl = flattenImmersive(document.documentElement);
  const doc = new DOMParser().parseFromString(cloneEl.outerHTML, 'text/html');
  let article;
  try {
    article = new Readability(doc, { keepClasses: false, charThreshold: 100 }).parse();
  } catch (e) {
    return null;
  }
  if (!article || !article.content) return null;
  let html = buildArticleHtml({ title: article.title || document.title, content: article.content });
  html = postProcessArticleHtml(html);
  if (includeImages) html = await processImages(html);
  return {
    html: html,
    title: article.title || document.title,
    url: window.location.href,
    textContent: article.textContent || ''
  };
}

/**
 * 「剥脚本后布局依赖 JS」的统一修正链（整页 / 阅读模式共用，顺序敏感，勿拆）：
 * 剥可执行脚本 → deFillImages（Next.js fill 图 height:100% 拉长）→ linearizeSliders（JS 轮播撑出
 * 大片空白）→ recontainAbsoluteMedia（绝对定位 fill 媒体逃逸到视口）→ neutralizeHeightChains
 * （百分比高度链循环解析成巨值）→ overlayPlaceholderMedia（% 占位盒 + 随流媒体双高）。
 * 只作用克隆 DOM，零 live 副作用；各步幂等。
 */
function applyLayoutFixes(doc) {
  stripExecutableScripts(doc);
  deFillImages(doc);
  linearizeSliders(doc);
  recontainAbsoluteMedia(doc);
  neutralizeHeightChains(doc);
  overlayPlaceholderMedia(doc);
}

/**
 * 把阅读模式文章 HTML 重解析成 doc，复用整页/主内容共用的布局修正链
 *（applyLayoutFixes：剥可执行脚本 + 五连布局修正）。
 */
function postProcessArticleHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  stripNoScripts(doc);
  applyLayoutFixes(doc);
  return doc.documentElement.outerHTML;
}

/** 生成单次消毒使用的不可预测随机占位 nonce，防恶意页面预埋固定属性错位回填 */
function generateSanitizeNonce() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(8);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {}
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

/**
 * 文档级源头安全消毒：直接接收内存 Document 或 HTML 字符串，返回消毒后的独立 Document（cdoc），
 * 消除 captureFullPage -> sanitize -> handleCapture 之间多轮全页 outerHTML 序列化与 DOMParser 重解析。
 *
 * 性能与安全边界：
 * 1) 预清洁 iframe（仅保留 https: 源，一律剥 srcdoc）；
 * 2) 暂存 HTML 命名空间 <style>（防 DOMPurify 截断大 Tailwind 样式表，跳过 svg/math 并中和 </style）；
 * 3) 仅暂存本次抓取经 embedImages / embedInlineBackgrounds 新拉取、且通过 isTrustedRasterDataUrl
 *    严格位图校验（绝不含 image/svg+xml）的 base64 data URL，避免 DOMPurify 扫描几十 MB 位图；
 *    页面原有的任何 data: URL（无论位图或 svg/html）绝不进入暂存，完整接受 DOMPurify 净化；
 * 4) DOMPurify.sanitize(doc.documentElement, { WHOLE_DOCUMENT: true, RETURN_DOM: true, ... }) 直接在 DOM
 *    树上完成净化，返回消毒后节点并挂入独立 Document（绝不触碰 live document），再把暂存回填到 cdoc。
 */
function sanitizeCapturedDocument(input, trustedAssets = null) {
  if (!input) return null;
  const isDoc = typeof input === 'object' && input.nodeType === 9;
  if (typeof DOMPurify === 'undefined') {
    if (isDoc) return input;
    if (typeof input === 'string' && typeof DOMParser !== 'undefined') {
      return new DOMParser().parseFromString(input, 'text/html');
    }
    return input;
  }
  const purifyBaseOpts = {
    WHOLE_DOCUMENT: true,
    // iframe 默认是 DOMPurify 的剥除对象，显式加回来保留（预清洁已把不合格的剥掉）
    ADD_TAGS: ['iframe'],
    ADD_ATTR: ['allow', 'allowfullscreen', 'loading', 'referrerpolicy', 'width', 'height', 'title', 'scrolling', 'frameborder']
  };
  try {
    let doc = null;
    if (isDoc) {
      doc = input;
    } else if (typeof DOMParser !== 'undefined') {
      doc = new DOMParser().parseFromString(String(input), 'text/html');
    } else {
      return DOMPurify.sanitize(String(input), purifyBaseOpts);
    }

    // 预清洁 iframe：先按「任意 https」策略在 DOM 上收口（DOMPurify 的 uponSanitizeElement hook
    // 里 node.remove() 在官方 re-serialize 时不生效，故在喂给 DOMPurify 前先剥掉不合格 iframe）。
    // 保留：src 存在且解析为 https: 的 iframe（含协议相对 //host 在 https 页 = https）；
    // 剥：无 src / about:blank / http: / data: / javascript:。srcdoc 一律剥（可内联脚本的 XSS 载体）。
    const iframes = doc.querySelectorAll('iframe');
    for (const f of Array.from(iframes)) {
      f.removeAttribute('srcdoc');
      const src = f.getAttribute('src');
      let keep = false;
      try { keep = !!src && new URL(src, 'https://x/').protocol === 'https:'; } catch {}
      if (!keep) f.parentNode && f.parentNode.removeChild(f);
    }

    const nonce = generateSanitizeNonce();
    const styleAttr = 'data-ws-s-' + nonce;
    const imgAttr = 'data-ws-i-' + nonce;
    const bgAttr = 'data-ws-b-' + nonce;

    // 保护 HTML 命名空间 <style> 的 CSS 文本（避免 DOMPurify 在超大 Tailwind 样式表上整段截断）：
    // 跳过 <svg>/<math> 异命名空间里的 <style>（其内部实体解码可能携带 </style>），
    // 且回填前中和 </style 闭合序列，杜绝重新序列化时的标签逃逸（mXSS）。
    const styleCache = [];
    for (const s of Array.from(doc.querySelectorAll('style'))) {
      if (typeof s.closest === 'function' && s.closest('svg, math')) continue;
      const idx = styleCache.length;
      styleCache.push((s.textContent || '').replace(/<\/style/gi, '<\\/style'));
      s.setAttribute(styleAttr, String(idx));
      s.textContent = '';
    }

    // 仅对本次抓取新内嵌、严格通过位图 MIME 校验（不含 SVG）的 data URL 做消毒期暂存；
    // 页面原有 data: URL 绝不进入 trustedAssets，仍完整经由 DOMPurify 审查。
    const imgCache = [];
    const bgCache = [];
    if (isDoc && trustedAssets) {
      if (trustedAssets.imgEls && typeof trustedAssets.imgEls.forEach === 'function') {
        trustedAssets.imgEls.forEach((dataUrl, img) => {
          if (!img || img.ownerDocument !== doc) return;
          if (!isTrustedRasterDataUrl(dataUrl)) return;
          if (img.getAttribute('src') !== dataUrl) return;
          const idx = imgCache.length;
          imgCache.push(dataUrl);
          img.setAttribute(imgAttr, String(idx));
          img.removeAttribute('src');
        });
      }
      if (trustedAssets.styleUrls && typeof trustedAssets.styleUrls.forEach === 'function') {
        trustedAssets.styleUrls.forEach((urlSet, el) => {
          if (!el || el.ownerDocument !== doc || !urlSet) return;
          let st = el.getAttribute('style') || '';
          if (!st) return;
          let changed = false;
          for (const dataUrl of urlSet) {
            if (!isTrustedRasterDataUrl(dataUrl)) continue;
            const needle = `url("${dataUrl}")`;
            if (!st.includes(needle)) continue;
            const idx = bgCache.length;
            bgCache.push(dataUrl);
            st = st.split(needle).join(`url("#ws-bg-${nonce}-${idx}")`);
            changed = true;
          }
          if (changed) {
            el.setAttribute('style', st);
            el.setAttribute(bgAttr, '1');
          }
        });
      }
    }

    const cleaned = DOMPurify.sanitize(doc.documentElement, {
      ...purifyBaseOpts,
      RETURN_DOM: true
    });

    // 归一化为独立 Document（绝不触碰 live document）
    let cdoc = null;
    if (cleaned && cleaned.nodeType === 9 && cleaned !== document) {
      cdoc = cleaned;
    } else if (cleaned && cleaned.nodeType === 1) {
      const owner = cleaned.ownerDocument;
      if (owner && owner !== document && cleaned.tagName === 'HTML') {
        if (owner.documentElement !== cleaned) {
          owner.replaceChild(cleaned, owner.documentElement);
        }
        cdoc = owner;
      } else {
        cdoc = document.implementation.createHTMLDocument('');
        const adopted = cdoc.adoptNode(cleaned);
        if (adopted.tagName === 'HTML') cdoc.replaceChild(adopted, cdoc.documentElement);
        else cdoc.body.appendChild(adopted);
      }
    } else if (typeof cleaned === 'string' && typeof DOMParser !== 'undefined') {
      cdoc = new DOMParser().parseFromString(cleaned, 'text/html');
    }
    if (!cdoc || !cdoc.documentElement) {
      throw new Error('DOMPurify returned invalid document');
    }

    // 把占位的空 <style> 填回安全的 CSS 原文并清除临时占位属性
    if (styleCache.length) {
      for (const s of Array.from(cdoc.querySelectorAll(`style[${styleAttr}]`))) {
        const i = Number(s.getAttribute(styleAttr));
        s.removeAttribute(styleAttr);
        if (typeof s.closest === 'function' && s.closest('svg, math')) continue;
        if (styleCache[i] != null) s.textContent = styleCache[i];
      }
    }
    // 填回暂存的新内嵌位图 <img src>（仅限 HTML 命名空间 img，并清除临时属性）
    if (imgCache.length) {
      for (const img of Array.from(cdoc.querySelectorAll(`img[${imgAttr}]`))) {
        const i = Number(img.getAttribute(imgAttr));
        img.removeAttribute(imgAttr);
        if (img.namespaceURI === 'http://www.w3.org/1999/xhtml' && imgCache[i] != null) {
          img.setAttribute('src', imgCache[i]);
        }
      }
    }
    // 填回暂存的新内嵌位图 inline style background url() 并清除临时属性
    if (bgCache.length) {
      const bgPlaceholderRe = new RegExp(`url\\(\\s*(['"]?)#ws-bg-${nonce}-(\\d+)\\1\\s*\\)`, 'g');
      for (const el of Array.from(cdoc.querySelectorAll(`[${bgAttr}]`))) {
        el.removeAttribute(bgAttr);
        const st = el.getAttribute('style');
        if (!st) continue;
        const restored = st.replace(bgPlaceholderRe, (m, _q, idxStr) => {
          const u = bgCache[Number(idxStr)];
          return u != null ? `url("${u}")` : m;
        });
        if (restored !== st) el.setAttribute('style', restored);
      }
    }

    return cdoc;
  } catch (e) {
    // fail-closed：安全消毒异常时不得放行未消毒原始 HTML
    console.warn('[web-share] DOMPurify sanitize failed:', e);
    throw new Error('页面安全消毒失败，已中止抓取');
  }
}

/**
 * 源头安全消毒（字符串接口，供 main/selection 模式及单测直接调用）：
 * 写库/上传前对抓取的 HTML 做全量净化（防属性型 XSS）。
 * WHOLE_DOCUMENT 保留 <html>/<head>/<style> 与内联 CSS（自包含抓取的关键），只剥代码执行面：
 * <script>、on* 事件属性、javascript: URL、<form>/<input>/<button>/<object>/<embed> 等。
 * iframe：默认 DOMPurify 全剥——用户裁定（2026-08-23）为还原视频嵌入，**放行任意 https iframe**
 * （对 F31「源头全消毒·全剥」的受控回退，接受重新打开 iframe 载体面）；仍强制剥 srcdoc（可内联
 * 脚本的 XSS 载体）、非 https: 源、无 src 的 iframe（http:/data:javascript: 源照删）。
 */
function sanitizeCapturedHtml(html) {
  if (!html || typeof DOMPurify === 'undefined') return html;
  const res = sanitizeCapturedDocument(html);
  if (typeof res === 'string') return res;
  return res && res.documentElement ? res.documentElement.outerHTML : '';
}

/**
 * 抓取选中内容
 */
async function captureSelection(includeImages) {
  const selection = window.getSelection();

  if (!selection || selection.rangeCount === 0 || selection.toString().trim() === '') {
    throw new Error('请先选中要分享的内容');
  }

  const range = selection.getRangeAt(0);
  const container = range.cloneContents();

  // 创建临时容器提取HTML
  const div = document.createElement('div');
  div.appendChild(container);

  let html = buildSelectionHtml(div.innerHTML, document.title);

  if (includeImages) {
    html = await processImages(html);
  }

  return {
    html: html,
    title: document.title + ' (片段)',
    url: window.location.href,
    // 选区文本与 html 同源同刻（cloneContents 的文本投影）——返回给 handleCapture 当摘要输入，
    // 避免它在抓取结束后重读 window.getSelection()（那时选区可能已被改动/清空）
    textContent: selection.toString()
  };
}

/**
 * 沉浸式翻译 wrap 展开：把 open shadow root 的子节点并入 light DOM，使译文随
 * 序列化 HTML 保留。cloneNode(true) 不会复制 shadow root，因此这里先 clone，
 * 再按序把原节点各 wrap 的 shadow 内容写入 clone 对应 wrap——对 live DOM 零副作用。
 */
