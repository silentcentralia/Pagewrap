/**
 * content/capture.js — 主要内容抓取（Readability 默认 / 自研提取回退）+ AI 摘要纯文本提取
 *
 * 「主要内容」模式固定保留图片远程 URL（不做 base64 内嵌，导出为干净 Markdown 或轻量在线阅读页）。
 */

import Readability from '../../vendor/readability/Readability.js';
import { flattenImmersive, extractArticleContent, extractPlainText } from './extract.js';
import { buildArticleHtml } from './build.js';
import { withDoctype, ensureCharsetMeta, injectHeadingAnchors, injectParagraphAnchors } from './anchor.js';
import { sanitizeCapturedDocument } from './sanitize.js';
import { extractMetadata } from './meta.js';

function resolveRelativeUrlsInArticle(doc, baseUrl) {
  if (!doc || !baseUrl) return;
  for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
    const raw = (img.getAttribute('src') || '').trim();
    if (!raw || /^(?:https?:|data:|blob:)/i.test(raw)) continue;
    try {
      img.setAttribute('src', new URL(raw, baseUrl).href);
    } catch { /* ignore invalid */ }
  }
  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    const raw = (a.getAttribute('href') || '').trim();
    if (!raw || /^(?:https?:|mailto:|tel:|#|javascript:)/i.test(raw)) continue;
    try {
      a.setAttribute('href', new URL(raw, baseUrl).href);
    } catch { /* ignore invalid */ }
  }
}

/**
 * 以 Mozilla Readability 提取主内容（在克隆 DOM 上运行，零 live 副作用，支持沉浸式翻译双语展开）。
 */
export function captureMainContentReadability(doc = document, loc = window.location) {
  if (typeof Readability !== 'function') return null;
  const cloneEl = flattenImmersive(doc.documentElement);
  const parsedDoc = new DOMParser().parseFromString(cloneEl.outerHTML, 'text/html');
  let article;
  try {
    article = new Readability(parsedDoc, { keepClasses: false, charThreshold: 100 }).parse();
  } catch {
    return null;
  }
  if (!article || !article.content) return null;
  const title = article.title || doc.title || '';
  const html = buildArticleHtml({ title, content: article.content });
  return {
    html,
    title,
    url: (loc && loc.href) || '',
    textContent: article.textContent || '',
  };
}

/**
 * 自研正文提取算法（当 Readability 不可读或用户显式选择插件默认算法时使用）。
 */
export function captureMainContentCustom(doc = document, loc = window.location) {
  const article = extractArticleContent(doc);
  if (!article) {
    const bodyClone = doc.body ? flattenImmersive(doc.body) : null;
    const html = buildArticleHtml({
      title: doc.title || '',
      content: bodyClone ? bodyClone.innerHTML : '',
    });
    return {
      html,
      title: doc.title || '',
      url: (loc && loc.href) || '',
      textContent: extractPlainText(bodyClone, doc.body, doc),
    };
  }
  const html = buildArticleHtml(article);
  return {
    html,
    title: article.title || doc.title || '',
    url: (loc && loc.href) || '',
    textContent: extractPlainText(article.el, doc.body, doc),
  };
}

/**
 * 并行供 SingleFile 完整页抓取使用的干净纯文本提取（Readability 优先，失败回退自研去噪纯文本）。
 */
export function extractCleanTextForAi(doc = document) {
  try {
    if (typeof Readability === 'function' && doc && doc.documentElement) {
      const cloneEl = flattenImmersive(doc.documentElement);
      const parsedDoc = new DOMParser().parseFromString(cloneEl.outerHTML, 'text/html');
      const article = new Readability(parsedDoc, { keepClasses: false, charThreshold: 100 }).parse();
      if (article && typeof article.textContent === 'string' && article.textContent.trim().length > 50) {
        return article.textContent.replace(/\s+/g, ' ').trim();
      }
    }
  } catch { /* fallback below */ }
  return extractPlainText(null, doc && doc.body, doc);
}

/**
 * 主要内容完整抓取流程：提取 → DOMPurify 消毒 → 相对资源绝对化 → charset/锚点注入 → 附加元数据。
 */
export async function handleMainCapture(method = 'readability', doc = document, loc = window.location) {
  const raw = (method && method !== 'readability')
    ? captureMainContentCustom(doc, loc)
    : (captureMainContentReadability(doc, loc) || captureMainContentCustom(doc, loc));

  const sanitized = sanitizeCapturedDocument(raw.html);
  let html = '';
  let headings = [];
  let paragraphs = [];

  if (sanitized && sanitized.nodeType === 9) {
    ensureCharsetMeta(sanitized);
    resolveRelativeUrlsInArticle(sanitized, (loc && loc.href) || doc.baseURI || '');
    headings = injectHeadingAnchors(sanitized, sanitized.body);
    paragraphs = injectParagraphAnchors(sanitized, sanitized.body);
    html = sanitized.documentElement ? sanitized.documentElement.outerHTML : '';
  } else if (typeof sanitized === 'string') {
    html = sanitized;
  }

  return {
    html: withDoctype(html),
    title: raw.title || doc.title || '',
    url: raw.url || (loc && loc.href) || '',
    text: typeof raw.textContent === 'string' ? raw.textContent.replace(/\s+/g, ' ').trim() : extractPlainText(null, doc.body, doc),
    headings,
    paragraphs,
    meta: extractMetadata(doc, loc),
  };
}
