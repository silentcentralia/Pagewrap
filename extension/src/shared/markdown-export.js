/**
 * 主要内容 Markdown 离线导出：
 * - YAML Frontmatter（严格转义，避免冒号/引号/换行破坏 YAML）
 * - 可选 AI 总结（仅总结、不导问答；自动清理 #ws-anc-* / #ws-par-* 死锚点链接）
 * - 正文由 turndown + turndown-plugin-gfm 转换（支持 GFM 表格/删除线/任务列表、代码块语言、
 *   相对 URL 转绝对 URL、沉浸式翻译双语自动分行）
 */

import TurndownService from 'turndown';
import * as gfmModule from 'turndown-plugin-gfm';
import { hasSummaryContent } from './render.js';

const gfm = gfmModule.gfm || (gfmModule.default && gfmModule.default.gfm);

/** 清理 AI 总结中仅用于网页跳转的页内死锚点链接 [文案](#ws-anc-N) / [文案](#ws-par-N) → 纯文案 */
export function stripDeadAnchorLinks(text) {
  return String(text == null ? '' : text)
    .replace(/\[([^\]]+)\]\(\s*#?(?:ws-(?:anc|par)-[A-Za-z0-9_-]+)\s*\)/g, '$1');
}

function yamlEscape(val) {
  const s = String(val == null ? '' : val)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${s}"`;
}

function buildYamlFrontmatter({ title, url, meta }) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const lines = ['---'];
  const fields = [
    ['title', title || m.title || ''],
    ['url', url || m.url || ''],
    ['site', m.site || ''],
    ['author', m.author || ''],
    ['published', m.published || ''],
    ['capturedAt', m.capturedAt || ''],
  ];
  for (const [k, v] of fields) {
    const trimmed = String(v || '').trim();
    if (trimmed) lines.push(`${k}: ${yamlEscape(trimmed)}`);
  }
  lines.push('---');
  return lines.length > 2 ? lines.join('\n') : '';
}

function escapeMdTableCell(val) {
  return String(val == null ? '' : val)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function renderOutlineTreeMd(nodes, depth = 0) {
  if (!Array.isArray(nodes)) return '';
  const indent = '  '.repeat(depth);
  const lines = [];
  for (const node of nodes) {
    if (!node || node.title == null) continue;
    lines.push(`${indent}- ${String(node.title).trim()}`);
    if (Array.isArray(node.children) && node.children.length) {
      lines.push(renderOutlineTreeMd(node.children, depth + 1));
    }
  }
  return lines.join('\n');
}

function renderFieldMarkdown(value, format) {
  if (value == null) return '';
  if (value && typeof value === 'object' && value.error) return '';
  switch (format) {
    case 'rich_text':
    case 'markdown':
      return stripDeadAnchorLinks(String(value)).trim();
    case 'text':
      return String(value).trim();
    case 'bullet_list':
      if (!Array.isArray(value) || !value.length) return '';
      return value.map((item) => `- ${stripDeadAnchorLinks(String(item)).trim()}`).join('\n');
    case 'outline':
      if (Array.isArray(value)) return renderOutlineTreeMd(value);
      return stripDeadAnchorLinks(String(value)).trim();
    case 'task_list': {
      if (!Array.isArray(value) || !value.length) return '';
      const lines = value
        .map((item) => {
          const text = typeof item === 'string' ? item.trim() : String((item && item.text) || '').trim();
          if (!text) return '';
          return `- [${item && typeof item === 'object' && item.done ? 'x' : ' '}] ${text}`;
        })
        .filter(Boolean);
      return lines.join('\n');
    }
    case 'table': {
      if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows) || !value.columns.length) return '';
      const header = `| ${value.columns.map(escapeMdTableCell).join(' | ')} |`;
      const sep = `| ${value.columns.map(() => '---').join(' | ')} |`;
      const rows = value.rows.map((r) => `| ${value.columns.map((_, i) => escapeMdTableCell(r && r[i])).join(' | ')} |`);
      return [header, sep, ...rows].join('\n');
    }
    case 'quote_list':
      if (!Array.isArray(value) || !value.length) return '';
      return value.map((q) => {
        const quote = String((q && q.quote) || '').trim().split(/\r?\n/).map((l) => `> ${l}`).join('\n');
        const reason = q && q.reason ? `\n> — ${String(q.reason).trim()}` : '';
        return quote + reason;
      }).join('\n\n');
    default:
      return String(typeof value === 'string' ? value : JSON.stringify(value)).trim();
  }
}

export function renderSummaryMarkdown(summaryJson) {
  if (!hasSummaryContent(summaryJson)) return '';
  const { fields, formats, labels } = summaryJson;
  const blocks = [];
  for (const key of Object.keys(fields)) {
    const body = renderFieldMarkdown(fields[key], (formats && formats[key]) || 'markdown');
    if (!body) continue;
    const label = (labels && labels[key]) || key;
    blocks.push(`### ${label}\n\n${body}`);
  }
  if (!blocks.length) return '';
  return `## AI 总结\n\n${blocks.join('\n\n')}`;
}

function resolveMaybeRelativeUrl(rawUrl, baseUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^(?:https?:|data:|mailto:|#)/i.test(s)) return s;
  if (!baseUrl) return s;
  try {
    return new URL(s, baseUrl).href;
  } catch {
    return s;
  }
}

function extractBodyFragment(html) {
  const s = String(html || '');
  const m = /<body(?:\s[^>]*)?>([\s\S]*?)<\/body>/i.exec(s);
  return m ? m[1] : s;
}

function createTurndown(baseUrl, pageTitle) {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
  });
  if (gfm) td.use(gfm);
  td.remove(['style', 'script', 'noscript', 'template']);

  // 移除 buildArticleHtml 顶部与标题重复的第一个 H1（导出文件顶部已统一放 # title）
  let strippedLeadH1 = false;
  const normTitle = String(pageTitle || '').replace(/\s+/g, ' ').trim();
  td.addRule('dedupeLeadH1', {
    filter(node) {
      if (strippedLeadH1 || !normTitle) return false;
      if (node.nodeName !== 'H1') return false;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text === normTitle) {
        strippedLeadH1 = true;
        return true;
      }
      return false;
    },
    replacement() {
      return '';
    },
  });

  // 沉浸式翻译双语段落：译文另起一行，避免原文与译文黏在一起
  td.addRule('immersiveTranslate', {
    filter(node) {
      if (node.nodeType !== 1) return false;
      const tag = (node.nodeName || '').toUpperCase();
      if (tag === 'IMMERSIVE-TRANSLATE-WRAP') return true;
      const cls = (node.getAttribute && node.getAttribute('class')) || '';
      if (/\bimmersive-translate-target-wrapper\b/.test(cls)) {
        // 若外层已经是 immersive-translate-wrap，由外层负责换行，避免重复空行
        let p = node.parentNode;
        while (p && p.nodeType === 1) {
          if ((p.nodeName || '').toUpperCase() === 'IMMERSIVE-TRANSLATE-WRAP') return false;
          p = p.parentNode;
        }
        return true;
      }
      return false;
    },
    replacement(content) {
      const text = content.trim();
      return text ? `\n${text}` : '';
    },
  });

  // 图片：保留远程 URL 并把相对路径解析为绝对地址
  td.addRule('absoluteImages', {
    filter: 'img',
    replacement(_content, node) {
      const src = resolveMaybeRelativeUrl(node.getAttribute('src') || '', baseUrl);
      if (!src) return '';
      const alt = (node.getAttribute('alt') || '').replace(/[\r\n]+/g, ' ').trim();
      const title = (node.getAttribute('title') || '').replace(/"/g, '\\"').trim();
      const titlePart = title ? ` "${title}"` : '';
      return `![${alt}](${src}${titlePart})`;
    },
  });

  // 链接：相对路径解析为绝对地址，过滤 javascript:
  td.addRule('absoluteLinks', {
    filter(node) {
      return node.nodeName === 'A' && !!node.getAttribute('href');
    },
    replacement(content, node) {
      const rawHref = (node.getAttribute('href') || '').trim();
      if (/^javascript:/i.test(rawHref)) return content;
      const href = resolveMaybeRelativeUrl(rawHref, baseUrl);
      const text = content.trim() || href;
      if (!href) return text;
      const title = (node.getAttribute('title') || '').replace(/"/g, '\\"').trim();
      const titlePart = title ? ` "${title}"` : '';
      return `[${text}](${href}${titlePart})`;
    },
  });

  // 代码块：支持 language-* 与 lang-* 类名
  td.addRule('fencedCodeWithLang', {
    filter(node) {
      return node.nodeName === 'PRE' && node.firstChild && node.firstChild.nodeName === 'CODE';
    },
    replacement(_content, node) {
      const code = node.firstChild;
      const cls = (code.getAttribute && code.getAttribute('class')) || (node.getAttribute && node.getAttribute('class')) || '';
      const langMatch = /(?:language|lang)-([A-Za-z0-9_+-]+)/i.exec(cls);
      const lang = langMatch ? langMatch[1] : '';
      const raw = (code.textContent || '').replace(/\n$/, '');
      const fence = raw.includes('```') ? '~~~~' : '```';
      return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
    },
  });

  return td;
}

/**
 * 构建完整可下载的 Markdown 文本（主要内容本地导出）。
 */
export function buildMarkdownExport({ html, title, url, meta, summaryJson, embedSummary = true } = {}) {
  const effectiveTitle = String(title || (meta && meta.title) || '').trim();
  const effectiveUrl = String(url || (meta && meta.url) || '').trim();
  const parts = [];

  const fm = buildYamlFrontmatter({ title: effectiveTitle, url: effectiveUrl, meta });
  if (fm) parts.push(fm);

  if (effectiveTitle) parts.push(`# ${effectiveTitle}`);

  if (embedSummary && hasSummaryContent(summaryJson)) {
    const summaryMd = renderSummaryMarkdown(summaryJson);
    if (summaryMd) {
      parts.push(summaryMd);
      parts.push('---');
    }
  }

  const fragment = extractBodyFragment(html);
  const td = createTurndown(effectiveUrl, effectiveTitle);
  const bodyMd = td.turndown(fragment).replace(/\n{3,}/g, '\n\n').trim();
  if (bodyMd) parts.push(bodyMd);

  return parts.join('\n\n') + '\n';
}

/**
 * 清洗下载文件名（去除各系统非法字符、折叠空白、截断长度）。
 */
export function sanitizeDownloadFilename(title, ext = 'html') {
  const cleanExt = String(ext || 'html').replace(/^\.+/, '').toLowerCase() || 'html';
  let base = String(title || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (!base) base = 'page';
  if (base.length > 80) base = base.slice(0, 80).trim().replace(/\.+$/, '') || 'page';
  return `${base}.${cleanExt}`;
}
