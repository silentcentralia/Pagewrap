/**
 * content/anchor.js — doctype/charset 收尾 + 标题与段落锚点注入 + live DOM 按原文定位跳转
 */

export function withDoctype(html) {
  const s = String(html || '');
  if (!s) return s;
  return /^\s*<!doctype/i.test(s) ? s : '<!DOCTYPE html>\n' + s;
}

export function ensureCharsetMeta(doc) {
  if (!doc || !doc.head || doc.querySelector('meta[charset], meta[http-equiv="content-type"]')) return;
  const meta = doc.createElement('meta');
  meta.setAttribute('charset', 'UTF-8');
  doc.head.insertBefore(meta, doc.head.firstChild);
}

export function injectHeadingAnchors(doc, root) {
  const scope = root || (doc && doc.body) || null;
  const headings = [];
  if (!doc || !scope) return headings;
  const LEGAL_ID = /^[A-Za-z0-9_-]+$/;
  scope.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
    const text = (h.textContent || '').trim();
    if (!text) return;
    let id = h.getAttribute('id');
    if (!id || !LEGAL_ID.test(id)) {
      id = 'ws-anc-' + headings.length;
      h.setAttribute('id', id);
    }
    headings.push({ id, level: Number(h.tagName[1]), text });
  });
  return headings;
}

export const PARAGRAPH_ANCHOR_MAX_LEN = 200;

export function injectParagraphAnchors(doc, root) {
  const scope = root || (doc && doc.body) || null;
  const paragraphs = [];
  if (!doc || !scope) return paragraphs;
  const LEGAL_ID = /^[A-Za-z0-9_-]+$/;
  scope.querySelectorAll('p, li, blockquote, pre, dd').forEach((el) => {
    if (el.querySelector('p, li, blockquote, pre, dd')) return;
    const norm = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!norm) return;
    const text = norm.length > PARAGRAPH_ANCHOR_MAX_LEN ? norm.slice(0, PARAGRAPH_ANCHOR_MAX_LEN) : norm;
    let id = el.getAttribute('id');
    if (!id || !LEGAL_ID.test(id)) {
      id = 'ws-par-' + paragraphs.length;
      el.setAttribute('id', id);
    }
    paragraphs.push({ id, text });
  });
  return paragraphs;
}

export function normAnchorText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

const ANCHOR_FUZZY_MIN = 12;

function getNormalizedBlocks(doc, selector, cache) {
  if (cache && cache.has(selector)) return cache.get(selector);
  const raw = doc.body.querySelectorAll(selector);
  const list = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    list[i] = [el, normAnchorText(el.textContent)];
  }
  if (cache) cache.set(selector, list);
  return list;
}

export function findBlockByText(doc, selector, text, cache = null) {
  if (!doc || !doc.body || typeof text !== 'string') return null;
  const target = normAnchorText(text);
  if (target.length < 2) return null;
  const blocks = getNormalizedBlocks(doc, selector, cache);
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i][1] === target) return blocks[i][0];
  }
  if (target.length < ANCHOR_FUZZY_MIN) return null;
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i][1];
    if (t.length >= ANCHOR_FUZZY_MIN && (t.startsWith(target) || target.startsWith(t))) return blocks[i][0];
  }
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i][1];
    if (t.length >= ANCHOR_FUZZY_MIN && (t.includes(target) || target.includes(t))) return blocks[i][0];
  }
  return null;
}

export function findHeadingByText(doc, text, cache = null) {
  return findBlockByText(doc, 'h1, h2, h3, h4, h5, h6', text, cache);
}

export function findParagraphByText(doc, text, cache = null) {
  return findBlockByText(doc, 'p, li, blockquote, pre, dd', text, cache);
}

export function resolveLiveAnchor(id, text, cache = null, doc = document) {
  const key = String(id == null ? '' : id);
  if (!key) return null;
  const byId = doc.getElementById(key);
  if (byId) return byId;
  if (typeof text !== 'string' || !text) return null;
  return key.startsWith('ws-par-')
    ? findParagraphByText(doc, text, cache)
    : findHeadingByText(doc, text, cache);
}
