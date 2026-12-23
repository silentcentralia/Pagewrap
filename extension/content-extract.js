/**
 * content-extract.js — 正文抽取与评分：沉浸式翻译扁平化 + 主内容定位 + 噪声块清理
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
function flattenImmersive(node) {
  const clone = node.cloneNode(true);
  const origWraps = Array.from(node.querySelectorAll('immersive-translate-wrap'));
  const cloneWraps = Array.from(clone.querySelectorAll('immersive-translate-wrap'));
  origWraps.forEach((w, i) => {
    const cw = cloneWraps[i];
    if (w.shadowRoot && cw) {
      // ShadowRoot 本身不可 cloneNode（Spec 规定 NotSupportedError），逐子节点 clone 并移入 light DOM
      cw.innerHTML = '';
      Array.from(w.shadowRoot.childNodes).forEach((c) => cw.appendChild(c.cloneNode(true)));
    }
  });
  return clone;
}

/**
 * 提取页面纯文本（供 AI 摘要）——复用传入的主内容元素或 extractArticleContent 选中的主内容元素，
 * 过短（≤50 字）时回退 fallbackRoot / body，并在克隆上剔除噪音标签（绝不修改 live DOM）。
 */
function extractPlainText(articleEl, fallbackRoot = null) {
  const article = articleEl ? { el: articleEl } : extractArticleContent();
  let root = fallbackRoot || document.body || document.documentElement;
  // 直接复用主内容选中的元素，避免二次 querySelector（首个 article 可能是卡片）与主内容不一致。
  // 阈值取 50：结构去噪后短正文可能被压到 200 字符以下，若仍回退 body 会把整页导航/页脚注入摘要
  if (article?.el && article.el.textContent.trim().length > 50) root = article.el;
  if (!root) return '';
  const clone = root.cloneNode(true);
  clone.querySelectorAll('script,style,noscript,svg,canvas,iframe,form').forEach(n => n.remove());
  // F29 起取消 500KB 截断：摘要由扩展直连 LLM，文本长度交给模型上下文能力决定
  //（超长页面单次调用可能报错/截断——用户接受此取舍，见 DECISIONS 2026-08-15）。
  return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
}

/**
 * 提取文章主要内容 - defuddle（Obsidian Web Clipper 的 Readability 系提取器）逻辑移植：
 * 入口容器优先级评分 + 内容分（文本/段落/逗号/链接密度）+ 深度优先 >50 词 + 列表页保留父容器 + 去噪。
 */
// 逗号（ASCII + 全角）——散文特征，导航/样板文本少有
const COMMA_RE = /[,，]/g;
// class/id 内容特征词（defuddle contentIndicators 精简）
const CONTENT_INDICATOR_RE = /article|content|entry|image|img|main|post|story|table|pre|figure/;
const CONTENT_CLASS_RE = /content|article|post/i;
const CONTENT_DATE_RE = /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s+\d{4})\b/i;
const CONTENT_AUTHOR_RE = /\b(?:by|written by|author:)\s+[A-Za-z\s]+\b/i;
// 导航/非内容特征词（defuddle navigationIndicators / nonContentPatterns 精简）
const NAV_HINT_LIST = ['advertisement','banner','cookie','comments','copyright','footer','header','homepage','login','menu','more articles','most read','nav','navigation','newsletter','popular','privacy','recommended','register','related','responses','share','sidebar','sign in','sign up','signup','social','sponsored','subscribe','terms','trending','widget'];
const NAV_HINT_RE = new RegExp(`\\b(${NAV_HINT_LIST.map(s => s.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');
const NAV_HINT_CLASS_RE = /advert|ad-|ads|banner|cookie|copyright|footer|header|homepage|menu|nav|newsletter|popular|privacy|recommended|related|rights|share|sidebar|social|sponsored|subscribe|terms|trending|widget|breadcrumb|pagination/i;
// 编辑器/布局壳噪声词（isLikelyContent 免疫否定守卫）：class/id 同时命中内容特征词与这些词时，
// 视为页面构建器残留而非正文（如 "article-layout-mode-menu" 既有 "article" 又有 "layout"）。
// 只作免疫条件的否定，不参与评分；避免把带 "article"/"content" 子串的编辑器画板当成内容保护起来。
const EDITOR_NOISE_CLASS_RE = /(?:layout|editor|palette|toolbar|builder|insert)/i;
// 作者社交资料链接模式（作者介绍/社交组件识别）
const SOCIAL_PROFILE_RE = /\b(?:linkedin\.com\/in|twitter\.com\/\w|x\.com\/\w|facebook\.com\/\w|instagram\.com\/\w|threads\.net\/\w|mastodon\.)/i;

/**
 * 词数统计（defuddle countWords 移植）：拉丁词按空白切分，每个 CJK 字符计一个词
 * （中文无空格，整段散文若按空白切分会被当成 1 个词，导致中文页面内容分塌缩）。
 */
function countWords(text) {
  if (!text) return 0;
  let cjkCount = 0, wordCount = 0, inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3040 && code <= 0x309f) || // Hiragana
      (code >= 0x30a0 && code <= 0x30ff) || // Katakana
      (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
      (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
      (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
      (code >= 0xac00 && code <= 0xd7af)    // Korean Hangul
    ) {
      cjkCount++;
      inWord = false;
    } else if (code <= 32) {
      inWord = false;
    } else if (!inWord) {
      wordCount++;
      inWord = true;
    }
  }
  return cjkCount + wordCount;
}

function elClassName(el) {
  return ((el.getAttribute && el.getAttribute('class')) || '').toLowerCase();
}

// C-05：单次自底向上后序遍历预计算子树指标，写入 WeakMap<Element, Stats>，
// 供 scoreContent / findMainContent / isLikelyContent / scoreNonContentBlock / isStructuralJunk 复用，
// 把 O(N*D) / O(N^2) 重复 textContent + querySelectorAll 降为 O(N)。
const SUBTREE_MEDIA_TAGS = new Set(['PRE', 'TABLE', 'FIGURE', 'PICTURE']);
const SUBTREE_HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function scanTextStats(text) {
  let cjkCount = 0, wordCount = 0, inWord = false;
  let startsLatin = false, endsLatin = false;
  let commaCount = 0, nonWsLen = 0, hasPunct = false;
  let seen = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3040 && code <= 0x309f) || // Hiragana
      (code >= 0x30a0 && code <= 0x30ff) || // Katakana
      (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
      (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
      (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
      (code >= 0xac00 && code <= 0xd7af)    // Korean Hangul
    ) {
      cjkCount++;
      nonWsLen++;
      inWord = false;
      if (!seen) { seen = true; startsLatin = false; }
      endsLatin = false;
    } else if (code <= 32) {
      inWord = false;
      if (!seen) { seen = true; startsLatin = false; }
      endsLatin = false;
    } else {
      nonWsLen++;
      if (!seen) { seen = true; startsLatin = true; }
      endsLatin = true;
      if (!inWord) {
        wordCount++;
        inWord = true;
      }
      if (code === 44 || code === 0xff0c) commaCount++; // , or ，
      if (code === 46 || code === 63 || code === 33 || code === 0x3002 || code === 0xff01 || code === 0xff1f) {
        hasPunct = true;
      }
    }
  }
  return {
    textLen: text.length,
    nonWsLen,
    wordCount: cjkCount + wordCount,
    startsLatin,
    endsLatin,
    commaCount,
    hasPunct,
    hasDate: text.length >= 8 && CONTENT_DATE_RE.test(text),
    hasAuthor: text.length >= 4 && CONTENT_AUTHOR_RE.test(text),
    hasNavHint: text.length >= 3 && NAV_HINT_RE.test(text),
  };
}

/**
 * 迭代式后序遍历，一次为 root 下所有缺失节点计算并缓存子树统计指标到 statsMap（WeakMap）。
 * 若部分子节点已有缓存（如移除个别节点后仅失效其祖先链），直接复用子节点缓存，不重复扫描未改动子树。
 */
function computeSubtreeStats(root, statsMap = new WeakMap()) {
  if (!root) return statsMap;
  const stack = [root];
  const order = [];
  while (stack.length) {
    const node = stack.pop();
    if (statsMap.has(node)) continue;
    order.push(node);
    const children = node.children;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        if (!statsMap.has(children[i])) stack.push(children[i]);
      }
    }
  }
  for (let idx = order.length - 1; idx >= 0; idx--) {
    const el = order[idx];
    let textLen = 0, nonWsLen = 0, wordCount = 0;
    let startsLatin = false, endsLatin = false;
    let commaCount = 0, hasPunct = false;
    let hasDate = false, hasAuthor = false, hasNavHint = false;
    let pCount = 0, liCount = 0, ulOlCount = 0, imgCount = 0;
    let aCount = 0, linkTextLen = 0, linkNonWsLen = 0;
    let headingCount = 0, hasMedia = false;
    let hasNavHeading = false, hasSocialLink = false;
    let firstHeading = null;

    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const val = child.nodeValue || '';
        if (!val.length) continue;
        const ts = scanTextStats(val);
        if (textLen === 0) {
          startsLatin = ts.startsLatin;
        } else if (endsLatin && ts.startsLatin) {
          wordCount--;
        }
        endsLatin = ts.endsLatin;
        textLen += ts.textLen;
        nonWsLen += ts.nonWsLen;
        wordCount += ts.wordCount;
        commaCount += ts.commaCount;
        if (ts.hasPunct) hasPunct = true;
        if (ts.hasDate) hasDate = true;
        if (ts.hasAuthor) hasAuthor = true;
        if (ts.hasNavHint) hasNavHint = true;
      } else if (child.nodeType === 1) {
        const cs = statsMap.get(child);
        if (!cs) continue;
        if (cs.textLen > 0) {
          if (textLen === 0) {
            startsLatin = cs.startsLatin;
          } else if (endsLatin && cs.startsLatin) {
            wordCount--;
          }
          endsLatin = cs.endsLatin;
          textLen += cs.textLen;
          nonWsLen += cs.nonWsLen;
          wordCount += cs.wordCount;
          commaCount += cs.commaCount;
          if (cs.hasPunct) hasPunct = true;
          if (cs.hasDate) hasDate = true;
          if (cs.hasAuthor) hasAuthor = true;
          if (cs.hasNavHint) hasNavHint = true;
        }
        const tag = (child.tagName || '').toUpperCase();
        pCount += cs.pCount + (tag === 'P' ? 1 : 0);
        liCount += cs.liCount + (tag === 'LI' ? 1 : 0);
        ulOlCount += cs.ulOlCount + (tag === 'UL' || tag === 'OL' ? 1 : 0);
        imgCount += cs.imgCount + (tag === 'IMG' ? 1 : 0);
        aCount += cs.aCount + (tag === 'A' ? 1 : 0);
        linkTextLen += cs.linkTextLen + (tag === 'A' ? cs.textLen : 0);
        linkNonWsLen += cs.linkNonWsLen + (tag === 'A' ? cs.nonWsLen : 0);
        headingCount += cs.headingCount + (SUBTREE_HEADING_TAGS.has(tag) ? 1 : 0);
        if (cs.hasMedia || SUBTREE_MEDIA_TAGS.has(tag)) hasMedia = true;
        if (cs.hasNavHeading) hasNavHeading = true;
        if (cs.hasSocialLink) hasSocialLink = true;
        if (SUBTREE_HEADING_TAGS.has(tag)) {
          if (!firstHeading) firstHeading = child;
          if (!hasNavHeading && (cs.hasNavHint || (cs.textLen > 0 && NAV_HINT_RE.test(child.textContent || '')))) {
            hasNavHeading = true;
          }
        } else if (!firstHeading && cs.firstHeading) {
          firstHeading = cs.firstHeading;
        }
        if (tag === 'A' && !hasSocialLink) {
          const href = child.getAttribute('href') || '';
          if (href && SOCIAL_PROFILE_RE.test(href)) hasSocialLink = true;
        }
      }
    }

    statsMap.set(el, {
      wordCount,
      textLen,
      nonWsLen,
      startsLatin,
      endsLatin,
      commaCount,
      hasPunct,
      hasDate,
      hasAuthor,
      hasNavHint,
      pCount,
      liCount,
      ulOlCount,
      imgCount,
      aCount,
      linkTextLen,
      linkNonWsLen,
      headingCount,
      hasMedia,
      hasNavHeading,
      hasSocialLink,
      firstHeading,
    });
  }
  return statsMap;
}

function getSubtreeStats(el, statsMap = null) {
  if (statsMap && statsMap.has(el)) return statsMap.get(el);
  const map = statsMap || new WeakMap();
  computeSubtreeStats(el, map);
  return map.get(el);
}

/**
 * 内容分（defuddle ContentScorer.scoreElement 移植）：
 * 文本量 + 段落 + 逗号 + 日期/作者/class 特征 加分；图片密度、链接密度 扣分。
 * 链接密度是乘法因子（上限 0.5）——"卡片/导航"这类链接文字占比高的块被按比例压分。
 */
function scoreContent(el, statsMap = null) {
  const s = getSubtreeStats(el, statsMap);
  const words = s.wordCount;
  let score = words;
  score += s.pCount * 10;
  score += s.commaCount;
  score -= (s.imgCount / (words || 1)) * 3;
  const cls = elClassName(el);
  if (CONTENT_CLASS_RE.test(cls)) score += 15;
  if (s.hasDate) score += 10;
  if (s.hasAuthor) score += 10;
  const linkDensity = Math.min(s.linkTextLen / (s.textLen || 1), 0.5);
  score *= (1 - linkDensity);
  return score;
}

// 全块评分兜底容器（defuddle BLOCK_ELEMENTS）
const BLOCK_CANDIDATE_SELECTOR = 'div, section, article, main, aside, header, footer, nav, content';

/**
 * 无入口容器命中时的兜底：对所有块元素按内容分取最高（>50 才采用）。
 */
function findBestScoredBlock(doc = document, statsMap = null) {
  const map = statsMap || computeSubtreeStats(doc.body || doc.documentElement);
  let best = null, bestScore = 0;
  for (const el of doc.querySelectorAll(BLOCK_CANDIDATE_SELECTOR)) {
    const s = scoreContent(el, map);
    if (s > bestScore) { bestScore = s; best = el; }
  }
  return best && bestScore > 50 ? best : null;
}

/**
 * 主内容入口容器选择器（defuddle ENTRY_POINT_ELEMENTS 移植 + 本项目既有选择器）。
 * 越靠前优先级越高：命中即得 base = (len - index) * 40，再叠加内容分。
 */
const ENTRY_POINT_SELECTORS = [
  '#post', '.post-content', '.post-body', '.article-content', '#article-content',
  '.js-article-content', '.article_post', '.article-wrapper', '.entry-content',
  '.content-article', '.instapaper_body', '.post', '.markdown-body',
  'article', '[role="article"]', 'main', '[role="main"]',
  '.main-content', '.article-body', '#content', '#main', '#article', '.content-body'
];

/**
 * 主内容定位（defuddle findMainContent 移植）：
 * 1) 遍历入口选择器评分取最高（Set 去重，避免同一元素被多选择器重复评分）；仅 body 命中时退回全块评分；
 * 2) 深度优先——top 内含更高优先级选择器命中的子节点且子节点 >50 词时取子节点
 *    （防 <main> 因包裹噪音获胜；空卡片 <50 词不被采纳）；
 *    但 top 内含多个同级候选 = 列表页，保留父容器不塌缩；
 * 3) 兜底返回 body（保证总有内容）。
 */
function findMainContent(doc = document) {
  const statsRoot = doc.body || doc.documentElement;
  const statsMap = statsRoot ? computeSubtreeStats(statsRoot) : new WeakMap();
  const candidates = [];
  const seen = new Set();
  ENTRY_POINT_SELECTORS.forEach((selector, index) => {
    for (const el of doc.querySelectorAll(selector)) {
      if (seen.has(el)) continue;
      seen.add(el);
      candidates.push({ el, score: (ENTRY_POINT_SELECTORS.length - index) * 40 + scoreContent(el, statsMap), selectorIndex: index });
    }
  });

  if (!candidates.length || (candidates.length === 1 && candidates[0].el === doc.body)) {
    return findBestScoredBlock(doc, statsMap) || doc.body;
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];
  let best = top;

  for (let i = 1; i < candidates.length; i++) {
    const child = candidates[i];
    if (child.selectorIndex < best.selectorIndex && best.el.contains(child.el)) {
      const childWords = getSubtreeStats(child.el, statsMap).wordCount;
      if (childWords > 50) {
        let siblings = 0;
        for (const c of candidates) {
          if (c.selectorIndex === child.selectorIndex && top.el.contains(c.el) && ++siblings > 1) break;
        }
        if (siblings > 1) continue; // 列表页：多个同级候选，父容器才是真内容
        best = child;
      }
    }
  }

  if (best.el === doc.body) {
    return findBestScoredBlock(doc, statsMap) || doc.body;
  }
  return best.el;
}

/**
 * 卡片网格识别（defuddle isCardGrid 移植精简）：多标题 + 多图、每标题散文极少
 * （"相关推荐/你可能喜欢"等卡片列表典型形态）。
 */
function isCardGrid(el, words, stats = null) {
  const s = stats || getSubtreeStats(el);
  return s.headingCount >= 2 && s.imgCount >= 2 && words < s.headingCount * 10;
}

/**
 * 是否为很可能的内容块（defuddle isLikelyContent 移植）——真则去噪时不移除。
 */
function isLikelyContent(el, statsMap = null) {
  const role = el.getAttribute('role');
  if (role && ['article', 'main', 'contentinfo'].includes(role)) return true;
  const cls = elClassName(el);
  const id = (el.id || '').toLowerCase();
  // class/id 命中内容特征词并非免疫充分条件：若同一名字里还带编辑器/布局噪声词
  // （如 "article-layout-mode-menu" 这类发布页混入的编辑器画板），不当作"很可能的内容"，
  // 仍交给评分去噪——否则编辑器画板会因含 "article" 子串而躲过删除。
  if (!EDITOR_NOISE_CLASS_RE.test(cls + ' ' + id) &&
      (CONTENT_INDICATOR_RE.test(cls) || CONTENT_INDICATOR_RE.test(id))) return true;
  const s = getSubtreeStats(el, statsMap);
  if (s.hasMedia) return true;
  const words = s.wordCount;
  // 纯标题包裹（页面构建器常见），非导航标题即内容：子树全部非空白字符皆在首个标题内即等价于 headingText === text.trim()
  if (s.firstHeading && s.nonWsLen > 0) {
    const hs = getSubtreeStats(s.firstHeading, statsMap);
    if (hs && hs.nonWsLen > 0 && hs.nonWsLen === s.nonWsLen) {
      if (!s.hasNavHeading) return true;
    }
  }
  // 含导航标题（"Related articles" 等）的小块 → 非内容
  if (words < 1000 && s.hasNavHeading) {
    if (words < 200) return false;
    if (s.aCount / (words || 1) > 0.2) return false;
  }
  // 卡片网格：多标题多图、每标题散文极少
  if (isCardGrid(el, words, s)) return false;
  // <80 词的社交 profile 链接块（作者介绍/社交组件）
  if (words < 80 && s.hasSocialLink) return false;
  const contentBlocks = s.pCount + s.liCount;
  if (words > 50 && contentBlocks > 1) return true;
  if (words > 100) return true;
  if (words > 30 && contentBlocks > 0) return true;
  if (words >= 10 && s.hasPunct) {
    if (s.aCount / words < 0.1) return true;
  }
  return false;
}

/**
 * 非内容块评分（defuddle scoreNonContentBlock 移植精简）：<0 即移除。
 * 导航特征词 / 高链接密度 / 链接文字占比 / 列表结构 / class 命中 扣分；逗号加分。
 */
function scoreNonContentBlock(el, statsMap = null) {
  const s = getSubtreeStats(el, statsMap);
  const words = s.wordCount;
  if (words < 3) return 0;
  let score = s.commaCount;
  if (s.hasNavHint) score -= 20; // 与原 (textLower.match(NAV_HINT_RE) || []).length * 10 等价（单捕获组无 g 标志命中长 2）
  const links = s.aCount;
  const linkDensity = links / (words || 1);
  if (linkDensity > 0.5) score -= 15;
  if (links > 1 && words < 80) {
    if (s.nonWsLen > 0 && s.linkNonWsLen / s.nonWsLen > 0.8) score -= 15;
  }
  const lists = s.ulOlCount;
  if (lists > 0 && links > lists * 3) score -= 10;
  score -= ((elClassName(el).match(NAV_HINT_CLASS_RE) || []).length) * 10;
  if (isCardGrid(el, words, s)) score -= 20;
  return score;
}

/**
 * 去噪（defuddle scoreAndRemove 移植精简）：移除选中容器内明显非内容的块
 * （导航/侧栏/相关推荐/页脚等），保留"很可能的内容"块。
 * C-05：先序遍历前先做单次自底向上 statsMap 缓存；已被祖先连带移除的节点直接跳过（!root.contains(el)）；
 * 因先序访问时当前节点尚未移除任何后代，其 statsMap 指标恒精确。
 */
function cleanNoiseBlocks(root) {
  const statsMap = computeSubtreeStats(root);
  for (const el of Array.from(root.querySelectorAll('div, section, article, main, aside, header, footer, nav'))) {
    if (!root.contains(el)) continue;
    if (isLikelyContent(el, statsMap)) continue;
    if (scoreNonContentBlock(el, statsMap) < 0) el.remove();
  }
}

// —— 结构噪音检测（现代 defuddle removeBySelector 思路的移植精简）——
// 评分去噪完全依赖词数/链接密度，双语（沉浸式翻译）文本会把词数翻倍，导致
// "相关推荐/站内导航/页脚声明"这类块被误判为正文（Schwab 复现：Mosaic score=4、
// nav score=0、PageFooter isLikelyContent=true）。此处改用不依赖词数的结构信号：
//  1) 标签级：<nav>/<aside>/<footer>/<header>（现代 defuddle 直接移除，带内容守卫）；
//  2) data-component / data-dl-component.type / data-testid 等组件名约定（语义名，非自由 class）；
//  3) 元素内首个标题命中"相关推荐/导航"短语（配合 isLikelyContent 守卫防误删正文容器）。
// 注意：class/id 故意不做结构级硬删除（词频统计的 class 匹配由 scoreNonContentBlock 软扣分处理），
// 避免 "popular-mechanics"/"correlated-market"/"legal-news" 这类含子串的品牌/复合词被整体误删。
// data-component 组件名（React/Next.js 设计系统常见约定）：只保留语义无歧义的非内容名，
// Mosaic/TermList/Widget 等通用布局名不在此列（可能命中非 Schwab 站的正文包装器）；
// Schwab 的 Mosaic/TermList/PageFooter 由 data-dl-component.type（related/term/page-footer）命中。
const STRUCTURAL_JUNK_COMPONENT_RE = /(?:related(?:content|posts|stories|articles|news)?|recommend(?:ed|ations)?|recirc|read-?next|up-?next|more-?from|more-?stories|page-?footer|section-?nav|mega-?nav|navbar|nav-?menu|menubar|breadcrumb|pagination|sidebar|newsletter|subscribe|share|disclaimer|disclosure|fineprint|topic-?list|most-?read|most-?popular|author-?bio|byline|trending|popular)/i;
// data-dl-component.type 语义字段（Next.js 设计系统：related/term/page-footer/section_nav；
// highlight/cta 是正文面板/广告位，命中保留）
const STRUCTURAL_JUNK_DL_TYPE_RE = /(?:related|term|page-?footer|section-?nav|mega-?nav|recommend|footer|breadcrumb|pagination|sidebar|disclaimer)/i;
// 相关推荐/导航标题短语（元素内首个标题或 data-dl-component.title 命中即整体移除）。
// 只保留无歧义的相关推荐短语；"table of contents"/"in this article"/"up next" 等可作正文小节标题，不在此列
const RELATED_HEADING_RE = /(?:more from|explore more|you may also like|you might also like|related (?:articles|stories|reading|content|posts)|read next|continue reading|recommended for you)/i;
// 常见测试钩子属性（class/id 单独交 scoreNonContentBlock 软扣分）
const STRUCTURAL_JUNK_ATTRS = ['data-component', 'data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy', 'data-component-name'];

function isStructuralJunk(el, statsMap = null) {
  const tag = el.tagName;
  if (tag === 'NAV') return true;
  if (tag === 'ASIDE') {
    // callout 类 aside 与有实质内容的 aside（引文/作者介绍等）可能是正文，其余为侧栏噪音
    if (!elClassName(el).includes('callout') && !isLikelyContent(el, statsMap)) return true;
  }
  if (tag === 'FOOTER') {
    // 内容型 footer（多个段落：作者/页脚文章信息）保留，纯链接/声明的移除
    if (getSubtreeStats(el, statsMap).pCount < 2) return true;
  }
  if (tag === 'HEADER') {
    // 内容型 header 保留：含标题（可能被 div 包裹，故查任意后代）、多个段落、或含图；
    // 其余（纯导航壳）移除
    const s = getSubtreeStats(el, statsMap);
    if (!(s.headingCount > 0 || s.pCount >= 2 || s.imgCount > 0)) return true;
  }
  // 页面构建器/富文本编辑器打入发布页的"插入块"画板（Knowable 的 *-layout-mode-menu、
  // Froala/拖拽式 js-insert-html-block、data-id="insert…"）：名字是编辑器专属名词，
  // 与真实正文绝缘，作结构信号整体移除（不参与词频评分——双语文案词数会失真）。
  // 用 class/id 而非评分，避免"article-layout-mode-menu"里 "article" 子串触发免疫。
  const jCls = elClassName(el);
  if (/layout-mode-menu|block-?inserter|insert-?palette|editor-?-menu|builder-?-menu/i.test(jCls)) return true;
  if ((el.id || '').toLowerCase().includes('layout-mode-menu')) return true;
  if (el.matches && el.matches('[data-id^="insert"], .js-insert-html-block')) return true;
  for (const name of STRUCTURAL_JUNK_ATTRS) {
    const v = el.getAttribute && el.getAttribute(name);
    if (v && STRUCTURAL_JUNK_COMPONENT_RE.test(v)) return true;
  }
  const dlType = el.getAttribute && el.getAttribute('data-dl-component.type');
  if (dlType && STRUCTURAL_JUNK_DL_TYPE_RE.test(dlType)) return true;
  const dlTitle = el.getAttribute && el.getAttribute('data-dl-component.title');
  if (dlTitle && RELATED_HEADING_RE.test(dlTitle)) return true;
  // 标题短语命中且该块"很可能不是内容"时才整体移除——防正文容器首个标题恰好是短语时被误删
  const s = getSubtreeStats(el, statsMap);
  if (s.firstHeading && RELATED_HEADING_RE.test(s.firstHeading.textContent || '') && !isLikelyContent(el, statsMap)) return true;
  return false;
}

/**
 * 结构噪音移除：从下往上遍历选中容器，把 isStructuralJunk 命中的块整体移除。
 * 自底向上保证嵌套噪音（如 Mosaic 内的标题）先于其祖先被清除——否则祖先的首个标题
 * 会命中"相关推荐"短语，导致整个正文容器被误删。只作用于克隆，根元素不在遍历范围。
 */
function removeStructuralJunk(root) {
  const statsMap = computeSubtreeStats(root);
  const els = Array.from(root.querySelectorAll('div, section, article, main, aside, header, footer, nav'));
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    if (!root.contains(el)) continue;
    if (isStructuralJunk(el, statsMap)) {
      for (let anc = el.parentElement; anc; anc = anc.parentElement) {
        statsMap.delete(anc);
        if (anc === root) break;
      }
      el.remove();
    }
  }
}

// 空容器保留条件：无文本且无媒体/表格/代码等实质内容（纯装饰 <hr>/空壳 <div> 移除）
const EMPTY_CONTAINER_KEEP_TAGS = new Set([
  'IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'SVG',
  'TABLE', 'PRE', 'CODE', 'OBJECT', 'EMBED', 'MATH', 'FIGURE', 'FIGCAPTION'
]);
const EMPTY_CONTAINER_REMOVE_TAGS = new Set([
  'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'NAV', 'SPAN', 'HR'
]);

/**
 * 空壳清理（C-05 O(N) 重写）：结构噪音移除后，包裹 nav/footer 的空 <div>/<hr> 会残留，
 * 单次自底向上后序遍历检查直接 childNodes（非空白文本或含保留标签的子树），
 * 无需每节点全子树 el.textContent + el.querySelector。
 */
function removeEmptyContainers(root) {
  if (!root) return;
  const stack = [root];
  const order = [];
  while (stack.length) {
    const node = stack.pop();
    order.push(node);
    const children = node.children;
    if (children) {
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
  const hasContent = new WeakSet();
  for (let idx = order.length - 1; idx >= 0; idx--) {
    const el = order[idx];
    const tag = (el.tagName || '').toUpperCase();
    let keep = EMPTY_CONTAINER_KEEP_TAGS.has(tag);
    if (!keep) {
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          if (child.nodeValue && /\S/.test(child.nodeValue)) { keep = true; break; }
        } else if (child.nodeType === 1) {
          if (hasContent.has(child)) { keep = true; break; }
        }
      }
    }
    if (keep) {
      hasContent.add(el);
    } else if (el !== root && EMPTY_CONTAINER_REMOVE_TAGS.has(tag)) {
      el.remove();
    }
  }
}

/**
 * 提取文章主要内容（defuddle 逻辑移植）。
 * 返回 { el, title, content, textContent }；el 为 flatten + 去噪后的 clone，
 * 保证 content 与 extractPlainText 复用同一份（HTML 与 AI 摘要文本一致）。
 */
function extractArticleContent() {
  const mainEl = findMainContent();
  if (!mainEl) return null;
  const clone = flattenImmersive(mainEl);
  // 结构去噪先行（不依赖词数，双语文本下依然可靠），再评分去噪；评分去噪留下的空壳收尾清理
  removeStructuralJunk(clone);
  cleanNoiseBlocks(clone);
  removeEmptyContainers(clone);
  return {
    el: clone,
    title: document.title,
    content: clone.innerHTML,
    textContent: clone.textContent
  };
}

/**
 * 构建文章HTML
 */
