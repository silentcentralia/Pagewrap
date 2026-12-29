/**
 * content/extract.js — 正文抽取与评分：沉浸式翻译扁平化 + 主内容定位 + 噪声块清理
 */

export function flattenImmersive(node) {
  const clone = node.cloneNode(true);
  const origWraps = Array.from(node.querySelectorAll('immersive-translate-wrap'));
  const cloneWraps = Array.from(clone.querySelectorAll('immersive-translate-wrap'));
  origWraps.forEach((w, i) => {
    const cw = cloneWraps[i];
    if (w.shadowRoot && cw) {
      cw.innerHTML = '';
      Array.from(w.shadowRoot.childNodes).forEach((c) => cw.appendChild(c.cloneNode(true)));
    }
  });
  return clone;
}

export function extractPlainText(articleEl, fallbackRoot = null, doc = document) {
  const article = articleEl ? { el: articleEl } : extractArticleContent(doc);
  let root = fallbackRoot || doc.body || doc.documentElement;
  if (article?.el && article.el.textContent.trim().length > 50) root = article.el;
  if (!root) return '';
  const clone = root.cloneNode(true);
  clone.querySelectorAll('script,style,noscript,svg,canvas,iframe,form').forEach((n) => n.remove());
  return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
}

const CONTENT_INDICATOR_RE = /article|content|entry|image|img|main|post|story|table|pre|figure/;
const CONTENT_CLASS_RE = /content|article|post/i;
const CONTENT_DATE_RE = /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s+\d{4})\b/i;
const CONTENT_AUTHOR_RE = /\b(?:by|written by|author:)\s+[A-Za-z\s]+\b/i;
const NAV_HINT_LIST = ['advertisement', 'banner', 'cookie', 'comments', 'copyright', 'footer', 'header', 'homepage', 'login', 'menu', 'more articles', 'most read', 'nav', 'navigation', 'newsletter', 'popular', 'privacy', 'recommended', 'register', 'related', 'responses', 'share', 'sidebar', 'sign in', 'sign up', 'signup', 'social', 'sponsored', 'subscribe', 'terms', 'trending', 'widget'];
const NAV_HINT_RE = new RegExp(`\\b(${NAV_HINT_LIST.map((s) => s.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');
const NAV_HINT_CLASS_RE = /advert|ad-|ads|banner|cookie|copyright|footer|header|homepage|menu|nav|newsletter|popular|privacy|recommended|related|rights|share|sidebar|social|sponsored|subscribe|terms|trending|widget|breadcrumb|pagination/i;
const EDITOR_NOISE_CLASS_RE = /(?:layout|editor|palette|toolbar|builder|insert)/i;
const SOCIAL_PROFILE_RE = /\b(?:linkedin\.com\/in|twitter\.com\/\w|x\.com\/\w|facebook\.com\/\w|instagram\.com\/\w|threads\.net\/\w|mastodon\.)/i;

export function countWords(text) {
  if (!text) return 0;
  let cjkCount = 0;
  let wordCount = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3040 && code <= 0x309f) ||
      (code >= 0x30a0 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xac00 && code <= 0xd7af)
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

const SUBTREE_MEDIA_TAGS = new Set(['PRE', 'TABLE', 'FIGURE', 'PICTURE']);
const SUBTREE_HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function scanTextStats(text) {
  let cjkCount = 0;
  let wordCount = 0;
  let inWord = false;
  let startsLatin = false;
  let endsLatin = false;
  let commaCount = 0;
  let nonWsLen = 0;
  let hasPunct = false;
  let seen = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3040 && code <= 0x309f) ||
      (code >= 0x30a0 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xac00 && code <= 0xd7af)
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
      if (code === 44 || code === 0xff0c) commaCount++;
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

export function computeSubtreeStats(root, statsMap = new WeakMap()) {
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
        if (textLen === 0) startsLatin = ts.startsLatin;
        else if (endsLatin && ts.startsLatin) wordCount--;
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
          if (textLen === 0) startsLatin = cs.startsLatin;
          else if (endsLatin && cs.startsLatin) wordCount--;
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
      wordCount, textLen, nonWsLen, startsLatin, endsLatin,
      commaCount, hasPunct, hasDate, hasAuthor, hasNavHint,
      pCount, liCount, ulOlCount, imgCount, aCount,
      linkTextLen, linkNonWsLen, headingCount, hasMedia,
      hasNavHeading, hasSocialLink, firstHeading,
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

export function scoreContent(el, statsMap = null) {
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

const BLOCK_CANDIDATE_SELECTOR = 'div, section, article, main, aside, header, footer, nav, content';

function findBestScoredBlock(doc = document, statsMap = null) {
  const map = statsMap || computeSubtreeStats(doc.body || doc.documentElement);
  let best = null;
  let bestScore = 0;
  for (const el of doc.querySelectorAll(BLOCK_CANDIDATE_SELECTOR)) {
    const s = scoreContent(el, map);
    if (s > bestScore) { bestScore = s; best = el; }
  }
  return best && bestScore > 50 ? best : null;
}

const ENTRY_POINT_SELECTORS = [
  '#post', '.post-content', '.post-body', '.article-content', '#article-content',
  '.js-article-content', '.article_post', '.article-wrapper', '.entry-content',
  '.content-article', '.instapaper_body', '.post', '.markdown-body',
  'article', '[role="article"]', 'main', '[role="main"]',
  '.main-content', '.article-body', '#content', '#main', '#article', '.content-body',
];

export function findMainContent(doc = document) {
  const statsRoot = doc.body || doc.documentElement;
  const statsMap = statsRoot ? computeSubtreeStats(statsRoot) : new WeakMap();
  const candidates = [];
  const seen = new Set();
  ENTRY_POINT_SELECTORS.forEach((selector, index) => {
    for (const el of doc.querySelectorAll(selector)) {
      if (seen.has(el)) continue;
      seen.add(el);
      candidates.push({
        el,
        score: (ENTRY_POINT_SELECTORS.length - index) * 40 + scoreContent(el, statsMap),
        selectorIndex: index,
      });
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
        if (siblings > 1) continue;
        best = child;
      }
    }
  }

  if (best.el === doc.body) {
    return findBestScoredBlock(doc, statsMap) || doc.body;
  }
  return best.el;
}

function isCardGrid(el, words, stats = null) {
  const s = stats || getSubtreeStats(el);
  return s.headingCount >= 2 && s.imgCount >= 2 && words < s.headingCount * 10;
}

export function isLikelyContent(el, statsMap = null) {
  const role = el.getAttribute('role');
  if (role && ['article', 'main', 'contentinfo'].includes(role)) return true;
  const cls = elClassName(el);
  const id = (el.id || '').toLowerCase();
  if (!EDITOR_NOISE_CLASS_RE.test(cls + ' ' + id) &&
      (CONTENT_INDICATOR_RE.test(cls) || CONTENT_INDICATOR_RE.test(id))) return true;
  const s = getSubtreeStats(el, statsMap);
  if (s.hasMedia) return true;
  const words = s.wordCount;
  if (s.firstHeading && s.nonWsLen > 0) {
    const hs = getSubtreeStats(s.firstHeading, statsMap);
    if (hs && hs.nonWsLen > 0 && hs.nonWsLen === s.nonWsLen) {
      if (!s.hasNavHeading) return true;
    }
  }
  if (words < 1000 && s.hasNavHeading) {
    if (words < 200) return false;
    if (s.aCount / (words || 1) > 0.2) return false;
  }
  if (isCardGrid(el, words, s)) return false;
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

export function scoreNonContentBlock(el, statsMap = null) {
  const s = getSubtreeStats(el, statsMap);
  const words = s.wordCount;
  if (words < 3) return 0;
  let score = s.commaCount;
  if (s.hasNavHint) score -= 20;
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

export function cleanNoiseBlocks(root) {
  const statsMap = computeSubtreeStats(root);
  for (const el of Array.from(root.querySelectorAll('div, section, article, main, aside, header, footer, nav'))) {
    if (!root.contains(el)) continue;
    if (isLikelyContent(el, statsMap)) continue;
    if (scoreNonContentBlock(el, statsMap) < 0) el.remove();
  }
}

const STRUCTURAL_JUNK_COMPONENT_RE = /(?:related(?:content|posts|stories|articles|news)?|recommend(?:ed|ations)?|recirc|read-?next|up-?next|more-?from|more-?stories|page-?footer|section-?nav|mega-?nav|navbar|nav-?menu|menubar|breadcrumb|pagination|sidebar|newsletter|subscribe|share|disclaimer|disclosure|fineprint|topic-?list|most-?read|most-?popular|author-?bio|byline|trending|popular)/i;
const STRUCTURAL_JUNK_DL_TYPE_RE = /(?:related|term|page-?footer|section-?nav|mega-?nav|recommend|footer|breadcrumb|pagination|sidebar|disclaimer)/i;
const RELATED_HEADING_RE = /(?:more from|explore more|you may also like|you might also like|related (?:articles|stories|reading|content|posts)|read next|continue reading|recommended for you)/i;
const STRUCTURAL_JUNK_ATTRS = ['data-component', 'data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy', 'data-component-name'];

export function isStructuralJunk(el, statsMap = null) {
  const tag = el.tagName;
  if (tag === 'NAV') return true;
  if (tag === 'ASIDE') {
    if (!elClassName(el).includes('callout') && !isLikelyContent(el, statsMap)) return true;
  }
  if (tag === 'FOOTER') {
    if (getSubtreeStats(el, statsMap).pCount < 2) return true;
  }
  if (tag === 'HEADER') {
    const s = getSubtreeStats(el, statsMap);
    if (!(s.headingCount > 0 || s.pCount >= 2 || s.imgCount > 0)) return true;
  }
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
  const s = getSubtreeStats(el, statsMap);
  if (s.firstHeading && RELATED_HEADING_RE.test(s.firstHeading.textContent || '') && !isLikelyContent(el, statsMap)) return true;
  return false;
}

export function removeStructuralJunk(root) {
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

const EMPTY_CONTAINER_KEEP_TAGS = new Set([
  'IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'SVG',
  'TABLE', 'PRE', 'CODE', 'OBJECT', 'EMBED', 'MATH', 'FIGURE', 'FIGCAPTION',
]);
const EMPTY_CONTAINER_REMOVE_TAGS = new Set([
  'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'NAV', 'SPAN', 'HR',
]);

export function removeEmptyContainers(root) {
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
    if (keep) hasContent.add(el);
    else if (el !== root && EMPTY_CONTAINER_REMOVE_TAGS.has(tag)) el.remove();
  }
}

export function extractArticleContent(doc = document) {
  const mainEl = findMainContent(doc);
  if (!mainEl) return null;
  const clone = flattenImmersive(mainEl);
  removeStructuralJunk(clone);
  cleanNoiseBlocks(clone);
  removeEmptyContainers(clone);
  return {
    el: clone,
    title: doc.title,
    content: clone.innerHTML,
    textContent: clone.textContent,
  };
}
