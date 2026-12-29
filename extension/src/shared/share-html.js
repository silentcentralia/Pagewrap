/**
 * 分享与导出成品 HTML 组装器（零 JS、零 on* 事件，完全兼容 Worker 内容域 script-src 'none' 与离线 file://）
 *
 * 两条路径：
 * 1. buildFullPageShareHtml（完整页面 SingleFile HTML，在线分享与本地导出共用）：
 *    - 仅嵌入 AI 总结（绝不嵌入网页问答）；
 *    - 若未生成 AI 总结或关闭了嵌入设置（embedSummary === false）：返回 100% 纯净原样 SingleFile HTML，零额外注入；
 *    - 若开启嵌入且有 AI 总结：在 </body> 前注入脱离文档流的 Declarative Shadow DOM（<template shadowrootmode="open">）
 *      悬浮右侧抽屉，默认收起为右侧边缘小标签，纯 CSS checkbox + label 切换展开/关闭，零 DOM/样式污染。
 * 2. buildMainShareHtml（主要内容在线分享阅读页）：
 *    - 去掉旧固定绿色顶栏；
 *    - 阅读列顶部展示轻量来源栏 + 可选内联 AI 总结卡片，正文紧随其后。
 */

import { esc, renderField, hasSummaryContent } from './render.js';

function isSafeHttpUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

function renderSummaryBodyHtml(summaryJson) {
  if (!summaryJson || typeof summaryJson !== 'object') return '';
  const { fields, formats, labels } = summaryJson;
  if (!fields || typeof fields !== 'object') return '';
  return Object.keys(fields).map((k) => {
    const label = (labels && labels[k]) || k;
    const html = renderField(fields[k], (formats && formats[k]) || 'markdown', { sortable: false });
    if (!html) return '';
    return `<section class="pw-field"><div class="pw-field-label">${esc(label)}</div><div class="pw-field-val">${html}</div></section>`;
  }).join('');
}

function renderSourceMetaHtml(meta, title, url) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const pageTitle = title || m.title || '';
  const pageUrl = url || m.url || '';
  const items = [];
  if (m.site) items.push(`<span>${esc(m.site)}</span>`);
  if (m.author) items.push(`<span>${esc(m.author)}</span>`);
  if (m.published) items.push(`<span>${esc(m.published)}</span>`);
  else if (m.capturedAt) items.push(`<span>抓取于 ${esc(formatTime(m.capturedAt))}</span>`);

  const titleHtml = pageTitle ? `<div class="pw-src-title">${esc(pageTitle)}</div>` : '';
  const metaLine = items.length ? `<div class="pw-src-meta">${items.join('<span class="pw-dot">·</span>')}</div>` : '';
  const linkHtml = isSafeHttpUrl(pageUrl)
    ? `<a class="pw-src-link" href="${esc(pageUrl.trim())}" target="_blank" rel="noopener noreferrer">${esc(pageUrl.trim())}</a>`
    : '';
  if (!titleHtml && !metaLine && !linkHtml) return '';
  return `<div class="pw-source">${titleHtml}${metaLine}${linkHtml}</div>`;
}

const DSD_DRAWER_CSS = `
:host {
  all: initial !important;
  color-scheme: light dark;
  --brand-1: #eaf5ee;
  --brand-2: #d5ebd9;
  --brand-5: #176b4b;
  --brand-6: #135a3f;
  --brand-7: #176b4b;
  --brand-ink: #ffffff;
  --surface: #ffffff;
  --surface-2: #f4f6f4;
  --text-1: #1c211e;
  --text-2: #4a544d;
  --text-3: #747d77;
  --border: #e5e9e6;
  --border-strong: #d1d8d3;
  --shadow: 0 12px 36px rgba(0, 0, 0, 0.18);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-1);
}
@media (prefers-color-scheme: dark) {
  :host {
    --brand-1: #1e3427;
    --brand-2: #284433;
    --brand-5: #6bc797;
    --brand-6: #7cd3a5;
    --brand-7: #6bc797;
    --brand-ink: #10281b;
    --surface: #1b201d;
    --surface-2: #252c28;
    --text-1: #edf3ef;
    --text-2: #b2bcb5;
    --text-3: #7d8880;
    --border: #2e3832;
    --border-strong: #3f4d44;
    --shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
  }
}
*, *::before, *::after { box-sizing: border-box; }
.pw-toggle {
  position: fixed;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  opacity: 0;
  pointer-events: none;
}
.pw-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 18, 0.34);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.22s ease;
  z-index: 1;
}
.pw-toggle:checked ~ .pw-backdrop {
  opacity: 1;
  pointer-events: auto;
}
.pw-tab {
  position: fixed;
  right: 0;
  top: 38%;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px 9px 11px;
  border-radius: 10px 0 0 10px;
  border: 1px solid var(--border);
  border-right: none;
  background: var(--surface);
  color: var(--brand-7);
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.01em;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14);
  cursor: pointer;
  user-select: none;
  pointer-events: auto;
  transition: transform 0.2s ease, opacity 0.2s ease, background 0.15s ease;
}
.pw-tab:hover {
  background: var(--brand-1);
}
.pw-tab svg {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.pw-toggle:checked ~ .pw-tab {
  opacity: 0;
  transform: translateX(100%);
  pointer-events: none;
}
.pw-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 3;
  width: min(420px, 92vw);
  background: var(--surface);
  color: var(--text-1);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  transform: translateX(100%);
  transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
  pointer-events: auto;
}
.pw-toggle:checked ~ .pw-drawer {
  transform: translateX(0);
}
.pw-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.pw-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-1);
}
.pw-title-badge {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--brand-1);
  color: var(--brand-7);
}
.pw-title-badge svg {
  width: 13px;
  height: 13px;
}
.pw-close {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  color: var(--text-2);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  transition: background 0.15s ease, color 0.15s ease;
}
.pw-close:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.pw-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px 24px;
}
.pw-source {
  padding: 10px 12px;
  margin-bottom: 14px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-2);
}
.pw-src-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
  margin-bottom: 3px;
  word-break: break-word;
}
.pw-src-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  color: var(--text-2);
}
.pw-dot { color: var(--text-3); }
.pw-src-link {
  display: block;
  margin-top: 4px;
  color: var(--brand-7);
  text-decoration: none;
  word-break: break-all;
}
.pw-src-link:hover { text-decoration: underline; }
.pw-field {
  margin: 0 0 14px;
}
.pw-field:last-child { margin-bottom: 0; }
.pw-field-label {
  font-size: 14px;
  font-weight: 700;
  color: var(--brand-7);
  margin-bottom: 4px;
}
.pw-field-val {
  font-size: 13.5px;
  color: var(--text-1);
  word-break: break-word;
}
.pw-field-val p { margin: 5px 0; }
.pw-field-val ul, .pw-field-val ol { margin: 4px 0; }
.pw-field-val a { color: var(--brand-7); }
.pw-field-val table { font-size: 12.5px; }
@media print {
  .pw-tab, .pw-backdrop, .pw-drawer { display: none !important; }
}
`.trim();

const SPARKLE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>';

function buildDsdSummaryDrawer({ meta, summaryJson, title, url }) {
  const summaryHtml = renderSummaryBodyHtml(summaryJson);
  if (!summaryHtml) return '';
  const sourceHtml = renderSourceMetaHtml(meta, title, url);
  return (
    `<div id="pagewrap-ai-summary-host" style="all:initial;position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none">` +
      `<template shadowrootmode="open">` +
        `<style>${DSD_DRAWER_CSS}</style>` +
        `<input type="checkbox" id="pw-drawer-toggle" class="pw-toggle" aria-label="切换 AI 总结抽屉">` +
        `<label for="pw-drawer-toggle" class="pw-backdrop" aria-label="关闭 AI 总结"></label>` +
        `<label for="pw-drawer-toggle" class="pw-tab" role="button" tabindex="0" title="展开 AI 总结">${SPARKLE_SVG}<span>AI 总结</span></label>` +
        `<aside class="pw-drawer" role="complementary" aria-label="AI 总结">` +
          `<div class="pw-header">` +
            `<div class="pw-title"><span class="pw-title-badge">${SPARKLE_SVG}</span><span>AI 总结</span></div>` +
            `<label for="pw-drawer-toggle" class="pw-close" role="button" tabindex="0" aria-label="关闭">✕</label>` +
          `</div>` +
          `<div class="pw-body">${sourceHtml}${summaryHtml}</div>` +
        `</aside>` +
      `</template>` +
    `</div>`
  );
}

/**
 * 找到顶层文档最后的 </body> 位置（避免误命中嵌入式 <template>/srcdoc 内的 </body>）。
 */
function insertBeforeLastTag(html, tagCloseLower, snippet) {
  const lower = html.toLowerCase();
  const idx = lower.lastIndexOf(tagCloseLower);
  if (idx >= 0) {
    return html.slice(0, idx) + snippet + html.slice(idx);
  }
  return null;
}

/**
 * 完整页面（SingleFile）分享与本地导出 HTML 组装：
 * - 无总结或 embedSummary === false：原样返回 SingleFile HTML，不做任何修改；
 * - 有总结且 embedSummary !== false：在顶层 </body> 前注入 Declarative Shadow DOM 悬浮侧边抽屉。
 */
export function buildFullPageShareHtml(singleFileHtml, opts = {}) {
  const src = String(singleFileHtml || '');
  const embedSummary = opts.embedSummary !== false;
  if (!embedSummary || !hasSummaryContent(opts.summaryJson)) {
    return src;
  }
  const drawer = buildDsdSummaryDrawer({
    meta: opts.meta,
    summaryJson: opts.summaryJson,
    title: opts.title,
    url: opts.url,
  });
  if (!drawer) return src;
  const withBody = insertBeforeLastTag(src, '</body>', drawer);
  if (withBody !== null) return withBody;
  const withHtml = insertBeforeLastTag(src, '</html>', drawer);
  if (withHtml !== null) return withHtml;
  return src + drawer;
}

const MAIN_SHARE_STYLE = `<style>
:root {
  color-scheme: light dark;
  --brand-1: #eaf5ee;
  --brand-7: #176b4b;
  --surface: #ffffff;
  --surface-2: #f4f6f4;
  --text-1: #1c211e;
  --text-2: #4a544d;
  --text-3: #747d77;
  --border: #e5e9e6;
  --border-strong: #d1d8d3;
}
@media (prefers-color-scheme: dark) {
  :root {
    --brand-1: #1e3427;
    --brand-7: #6bc797;
    --surface: #1b201d;
    --surface-2: #252c28;
    --text-1: #edf3ef;
    --text-2: #b2bcb5;
    --text-3: #7d8880;
    --border: #2e3832;
    --border-strong: #3f4d44;
  }
  body { background: #141816 !important; color: var(--text-1) !important; }
  h1, h2, h3, h4, h5, h6 { color: var(--text-1) !important; }
  pre, code { background: var(--surface-2) !important; color: var(--text-1) !important; }
  blockquote { color: var(--text-2) !important; }
}
.pw-main-source {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 14px;
  margin: 0 0 18px;
  font-size: 13px;
  color: var(--text-2);
  line-height: 1.5;
}
.pw-main-source .pw-src-title { font-size: 14px; font-weight: 600; color: var(--text-1); margin-bottom: 3px; }
.pw-main-source .pw-src-meta { display: flex; flex-wrap: wrap; gap: 6px; }
.pw-main-source .pw-dot { color: var(--text-3); }
.pw-main-source .pw-src-link { display: block; margin-top: 4px; color: var(--brand-7); text-decoration: none; word-break: break-all; font-size: 12px; }
.pw-main-source .pw-src-link:hover { text-decoration: underline; }
.pw-main-summary {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
  background: var(--surface);
  color: var(--text-1);
  border: 1px solid var(--border);
  border-left: 3px solid var(--brand-7);
  border-radius: 10px;
  padding: 14px 16px;
  margin: 0 0 24px;
  font-size: 14px;
  line-height: 1.65;
}
.pw-main-summary-head {
  font-size: 15px;
  font-weight: 700;
  color: var(--brand-7);
  margin: 0 0 10px;
}
.pw-main-summary .pw-field { margin: 10px 0; }
.pw-main-summary .pw-field:last-child { margin-bottom: 0; }
.pw-main-summary .pw-field-label { font-size: 14px; font-weight: 700; color: var(--brand-7); margin-bottom: 3px; }
.pw-main-summary .pw-field-val a { color: var(--brand-7); }
</style>`;

/**
 * 主要内容在线分享阅读页 HTML 组装（无固定顶栏，清爽阅读流内展示来源 + 可选 AI 总结卡片）。
 */
export function buildMainShareHtml(articleHtml, opts = {}) {
  const src = String(articleHtml || '');
  const embedSummary = opts.embedSummary !== false;
  const sourceInner = renderSourceMetaHtml(opts.meta, opts.title, opts.url);
  const sourceBlock = sourceInner ? `<div class="pw-main-source">${sourceInner.replace(/^<div class="pw-source">|<\/div>$/g, '')}</div>` : '';
  const summaryBody = embedSummary && hasSummaryContent(opts.summaryJson)
    ? renderSummaryBodyHtml(opts.summaryJson)
    : '';
  const summaryBlock = summaryBody
    ? `<section id="pagewrap-ai-summary" class="pw-main-summary" aria-label="AI 总结"><div class="pw-main-summary-head">AI 总结</div>${summaryBody}</section>`
    : '';
  const injectedTop = sourceBlock + summaryBlock;

  const hasHead = /<head(?:\s[^>]*)?>/i.test(src);
  const hasBody = /<body(?:\s[^>]*)?>/i.test(src);
  if (!hasHead && !hasBody) {
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${esc(opts.title || 'Shared Page')}</title>${MAIN_SHARE_STYLE}</head><body>${injectedTop}${src}</body></html>`;
  }
  let html = hasHead
    ? src.replace(/<head(?:\s[^>]*)?>/i, (m) => m + MAIN_SHARE_STYLE)
    : MAIN_SHARE_STYLE + src;
  html = hasBody
    ? html.replace(/<body(?:\s[^>]*)?>/i, (m) => m + injectedTop)
    : injectedTop + html;
  return html;
}
