/**
 * 主要内容 Markdown 离线导出：
 * - YAML Frontmatter（严格转义，避免冒号/引号/换行破坏 YAML）
 * - 可选 AI 总结（仅总结、不导问答；原文有正文标题时将大纲标题锚点重写为通用 GFM #slug 支持点击跳转，
 *   原文无标题及所有段落/死锚点自动清理为纯文案）
 * - 正文由 turndown + turndown-plugin-gfm 转换（支持 GFM 表格/删除线/任务列表、代码块语言、
 *   相对 URL 转绝对 URL、沉浸式翻译双语自动分行）
 */

import TurndownService from 'turndown';
import * as gfmModule from 'turndown-plugin-gfm';
import { hasSummaryContent } from './render.js';

const gfm = gfmModule.gfm || (gfmModule.default && gfmModule.default.gfm);

const ANCHOR_LINK_RE = /\[((?:[^[\]]|\[[^\]]*\])+)\]\(\s*(#([^\s)]+)|ws-(?:anc|par)-[A-Za-z0-9_-]+)\s*\)/g;
const ATX_BODY_HEADING_RE = /^ {0,3}(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;

function matchCodeFenceOpen(line) {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!m) return null;
  const fence = m[1];
  const ch = fence[0];
  if (ch === '`' && line.slice(m[0].length).includes('`')) return null;
  return { ch, len: fence.length };
}

function isCodeFenceClose(line, openFence) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!(m && m[1][0] === openFence.ch && m[1].length >= openFence.len);
}

/** 去除 CommonMark ATX 标题行尾闭合 # 序列（如 "Section ###" → "Section"，保留 "C#" 与 "Section \#"） */
function stripAtxClosingHashes(rawHeading) {
  return String(rawHeading || '')
    .replace(/(?:^|[ \t]+)#+[ \t]*$/, '')
    .trim();
}

/** 提取 Markdown 行内文本的渲染纯文本（去行内代码反引号、图片、链接 URL、加粗/斜体标记与反斜杠转义） */
export function stripMarkdownInline(md) {
  let s = String(md == null ? '' : md);
  const codeSpans = [];
  s = s.replace(/(`+)([\s\S]*?)\1/g, (_m, _ticks, inner) => {
    const idx = codeSpans.length;
    codeSpans.push(inner.trim());
    return `\u0000CODE${idx}\u0000`;
  });
  for (let i = 0; i < 3; i++) {
    const next = s
      // GitHub / VS Code / Typora 计算标题 slug 时图片不计入文本
      .replace(/!\[[^\]]*\]\((?:[^()\s]|\([^)]*\))*(?:\s+"[^"]*")?\)/g, '')
      .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^)]*\))*(?:\s+"[^"]*")?\)/g, '$1');
    if (next === s) break;
    s = next;
  }
  const escaped = [];
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, (_m, ch) => {
    const idx = escaped.length;
    escaped.push(ch);
    return `\u0000ESC${idx}\u0000`;
  });
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, '');
  for (let i = 0; i < 2; i++) {
    const next = s
      .replace(/(\*\*|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/(^|[^\p{L}\p{N}])__(?=\S)([\s\S]*?\S)__(?=$|[^\p{L}\p{N}])/gu, '$1$2')
      .replace(/\*(?=\S)([^*]*?\S)\*/g, '$1')
      .replace(/(^|[^\p{L}\p{N}])_(?=\S)([^_]*?\S)_(?=$|[^\p{L}\p{N}])/gu, '$1$2');
    if (next === s) break;
    s = next;
  }
  s = s
    .replace(/\u0000ESC(\d+)\u0000/g, (_m, i) => escaped[Number(i)] || '')
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)] || '');
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 通用 GFM 标题 slug 生成（兼容 GitHub / VS Code / Typora 等）：
 * 转小写、移除非字母/数字/下划线/连字符的标点符号、空格替换为连字符，完整保留 Unicode（含中日韩）。
 */
export function slugifyGfm(text) {
  return String(text == null ? '' : text)
    .trim()
    .toLowerCase()
    .replace(/[\r\n\t\u00a0\u3000]/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}_ -]+/gu, '')
    .replace(/ /g, '-');
}

export class GfmSlugger {
  constructor() {
    this.occurrences = Object.create(null);
  }

  slug(text) {
    const base = slugifyGfm(text);
    if (!base) return '';
    let candidate = base;
    if (Object.prototype.hasOwnProperty.call(this.occurrences, base)) {
      let i = this.occurrences[base];
      do {
        candidate = `${base}-${i}`;
        i++;
      } while (Object.prototype.hasOwnProperty.call(this.occurrences, candidate));
      this.occurrences[base] = i;
    } else {
      this.occurrences[base] = 1;
    }
    this.occurrences[candidate] = Math.max(this.occurrences[candidate] || 0, 1);
    return candidate;
  }
}

/**
 * 重写或清理 AI 总结中的页内锚点链接：
 * - 命中 idToSlug（原文正文存在对应标题）→ 改写为 [文案](#gfm-slug)；
 * - 未命中（段落锚点、无标题网页、残留原 HTML id）→ 剥为纯文案，避免“找不到标题”死链；
 * - 外部链接（https:// 等）、图片 ![...](...)、代码围栏与行内代码保持原样。
 */
export function rewriteAnchorLinks(text, idToSlug = null) {
  const s = String(text == null ? '' : text);
  if (!s || !s.includes('](')) return s;
  const map = idToSlug instanceof Map && idToSlug.size ? idToSlug : null;
  const lines = s.split('\n');
  let openFence = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (openFence) {
      if (isCodeFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const opened = matchCodeFenceOpen(line);
    if (opened) {
      openFence = opened;
      continue;
    }
    if (!line.includes('](')) continue;

    const parts = line.split(/(`+[^`]*`+)/);
    let changed = false;
    for (let pi = 0; pi < parts.length; pi += 2) {
      const seg = parts[pi];
      if (!seg || !seg.includes('](')) continue;
      const next = seg.replace(ANCHOR_LINK_RE, (whole, label, rawHref, hashId, offset) => {
        if (offset > 0 && seg[offset - 1] === '!') return whole;
        const id = hashId != null ? hashId : rawHref;
        if (map) {
          let slug = map.get(id);
          if (!slug && id.includes('%')) {
            try { slug = map.get(decodeURIComponent(id)); } catch { /* ignore */ }
          }
          if (slug) {
            changed = true;
            return `[${label}](#${slug})`;
          }
        }
        changed = true;
        return label;
      });
      if (next !== seg) parts[pi] = next;
    }
    if (changed) lines[i] = parts.join('');
  }
  return lines.join('\n');
}

/** 清理 AI 总结中仅用于网页跳转的页内死锚点链接（含 #ws-anc-* / #ws-par-* 与任意原网页 #id）→ 纯文案 */
export function stripDeadAnchorLinks(text) {
  return rewriteAnchorLinks(text, null);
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

function renderOutlineTreeMd(nodes, depth = 0, idToSlug = null) {
  if (!Array.isArray(nodes)) return '';
  const indent = '  '.repeat(depth);
  const lines = [];
  for (const node of nodes) {
    if (!node || node.title == null) continue;
    const title = rewriteAnchorLinks(String(node.title), idToSlug).trim();
    if (!title) continue;
    lines.push(`${indent}- ${title}`);
    if (Array.isArray(node.children) && node.children.length) {
      const sub = renderOutlineTreeMd(node.children, depth + 1, idToSlug);
      if (sub) lines.push(sub);
    }
  }
  return lines.join('\n');
}

function wrapOutlineHeadingBold(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  if (t.includes('**')) return t;
  return `**${t}**`;
}

/**
 * 将字符串形式的大纲格式化为嵌套列表：
 * - 先按 idToSlug 重写/清理锚点链接（原文有标题时改写为通用 GFM #slug，无标题或段落锚点剥为纯文案）；
 * - 将大纲内的 ## / ### / #### 转为缩进加粗列表项，避免与正文标题重名引发自跳转或污染文档目录树。
 */
function formatOutlineMarkdown(rawOutline, idToSlug = null) {
  const rewritten = rewriteAnchorLinks(String(rawOutline == null ? '' : rawOutline), idToSlug).trim();
  if (!rewritten) return '';

  const lines = rewritten.split(/\r?\n/);
  const out = [];
  const levelStack = [];
  let openFence = null;

  for (const rawLine of lines) {
    if (openFence) {
      if (isCodeFenceClose(rawLine, openFence)) openFence = null;
      out.push(rawLine);
      continue;
    }
    const opened = matchCodeFenceOpen(rawLine);
    if (opened) {
      openFence = opened;
      out.push(rawLine);
      continue;
    }

    const headingMatch = /^\s*(#{1,6})\s+(.*)$/.exec(rawLine);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = stripAtxClosingHashes(headingMatch[2]);
      if (!text) continue;
      while (levelStack.length && levelStack[levelStack.length - 1] >= level) {
        levelStack.pop();
      }
      const depth = levelStack.length;
      levelStack.push(level);
      out.push(`${'  '.repeat(depth)}- ${wrapOutlineHeadingBold(text)}`);
      continue;
    }

    if (!rawLine.trim()) {
      if (!levelStack.length && out.length && out[out.length - 1] !== '') {
        out.push('');
      }
      continue;
    }

    const bulletMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(rawLine);
    if (bulletMatch) {
      const baseIndent = bulletMatch[1].replace(/\t/g, '  ');
      const marker = bulletMatch[2] === '*' || bulletMatch[2] === '+' ? '-' : bulletMatch[2];
      const body = bulletMatch[3].trim();
      if (!body) continue;
      if (levelStack.length) {
        const headingDepth = levelStack.length - 1;
        out.push(`${'  '.repeat(headingDepth + 1)}${baseIndent}${marker} ${body}`);
      } else {
        out.push(`${baseIndent}${marker} ${body}`);
      }
      continue;
    }

    if (levelStack.length) {
      const headingDepth = levelStack.length - 1;
      out.push(`${'  '.repeat(headingDepth + 1)}- ${rawLine.trim()}`);
    } else {
      out.push(rawLine.trim());
    }
  }

  return out.join('\n').trim();
}

function renderFieldMarkdown(value, format, idToSlug = null) {
  if (value == null) return '';
  if (value && typeof value === 'object' && value.error) return '';
  switch (format) {
    case 'rich_text':
    case 'markdown':
      return rewriteAnchorLinks(String(value), idToSlug).trim();
    case 'text':
      return String(value).trim();
    case 'bullet_list':
      if (!Array.isArray(value) || !value.length) return '';
      return value.map((item) => `- ${rewriteAnchorLinks(String(item), idToSlug).trim()}`).join('\n');
    case 'outline':
      if (Array.isArray(value)) return renderOutlineTreeMd(value, 0, idToSlug);
      return formatOutlineMarkdown(String(value), idToSlug);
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

export function renderSummaryMarkdown(summaryJson, opts = {}) {
  if (!hasSummaryContent(summaryJson)) return '';
  const idToSlug = opts && opts.idToSlug instanceof Map ? opts.idToSlug : null;
  const { fields, formats, labels } = summaryJson;
  const blocks = [];
  for (const key of Object.keys(fields)) {
    const body = renderFieldMarkdown(fields[key], (formats && formats[key]) || 'markdown', idToSlug);
    if (!body) continue;
    const label = (labels && labels[key]) || key;
    blocks.push(`### ${label}\n\n${body}`);
  }
  if (!blocks.length) return '';
  return `## AI 总结\n\n${blocks.join('\n\n')}`;
}

function collectAtxHeadingTexts(md) {
  const out = [];
  const lines = String(md || '').split(/\r?\n/);
  let openFence = null;
  for (const line of lines) {
    if (openFence) {
      if (isCodeFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const opened = matchCodeFenceOpen(line);
    if (opened) {
      openFence = opened;
      continue;
    }
    const m = ATX_BODY_HEADING_RE.exec(line);
    if (!m) continue;
    const text = stripMarkdownInline(stripAtxClosingHashes(m[2] || ''));
    if (text) out.push(text);
  }
  return out;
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

function findHeadingAncestor(node) {
  let p = node && node.parentNode;
  while (p && p.nodeType === 1) {
    if (/^H[1-6]$/i.test(p.nodeName || '')) return p;
    p = p.parentNode;
  }
  return null;
}

function findTableCellAncestor(node) {
  let p = node && node.parentNode;
  while (p && p.nodeType === 1) {
    const tag = (p.nodeName || '').toUpperCase();
    if (tag === 'TD' || tag === 'TH') return p;
    p = p.parentNode;
  }
  return null;
}

function findHeadingDescendant(node) {
  if (!node || !node.childNodes) return null;
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i];
    if (child.nodeType !== 1) continue;
    if (/^H[1-6]$/i.test(child.nodeName || '')) return child;
    const found = findHeadingDescendant(child);
    if (found) return found;
  }
  return null;
}

function samePageHashTarget(rawHref, baseUrl) {
  if (rawHref.startsWith('#')) return rawHref.slice(1);
  if (!baseUrl || !rawHref.includes('#')) return null;
  try {
    const base = new URL(baseUrl);
    const target = new URL(rawHref, base);
    const normPath = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
    if (
      target.origin === base.origin &&
      normPath(target.pathname) === normPath(base.pathname) &&
      (!target.search || target.search === base.search) &&
      target.hash
    ) {
      return target.hash.slice(1);
    }
  } catch { /* ignore */ }
  return null;
}

function collectDescendantIds(node) {
  const ids = [];
  const walk = (el) => {
    if (!el || !el.childNodes) return;
    for (let i = 0; i < el.childNodes.length; i++) {
      const child = el.childNodes[i];
      if (child.nodeType !== 1) continue;
      const cid = (child.getAttribute && child.getAttribute('id')) || '';
      if (cid.trim()) ids.push(cid.trim());
      walk(child);
    }
  };
  walk(node);
  return ids;
}

function collectWrappingAnchorIds(node, excludeId = '') {
  const ids = [];
  let anc = node && node.parentNode;
  while (anc && anc.nodeType === 1) {
    if ((anc.nodeName || '').toUpperCase() === 'A') {
      const aid = ((anc.getAttribute && anc.getAttribute('id')) || '').trim();
      if (aid && aid !== excludeId) ids.push(aid);
      break;
    }
    anc = anc.parentNode;
  }
  return ids;
}

function createTurndown(baseUrl, pageTitle, sentinelTag) {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
  });
  if (gfm) td.use(gfm);
  td.remove(['style', 'script', 'noscript', 'template']);

  const escapedTag = sentinelTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sentinelLeadRe = new RegExp(`^${escapedTag}\\d+\\uE001`);

  // 追踪正文标题（带临时私有区标记，交由最终 bodyMd 闭环校验），并去重 buildArticleHtml 顶部重复的首个 H1
  let strippedLeadH1 = false;
  const leadH1Ids = [];
  const headingRecords = [];
  const normTitle = String(pageTitle || '').replace(/\s+/g, ' ').trim();
  td.addRule('trackedHeadings', {
    filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
    replacement(content, node) {
      const level = Number(node.nodeName.charAt(1));
      const id = ((node.getAttribute && node.getAttribute('id')) || '').trim();

      // ATX 标题行内不会触发有序列表，去掉 turndown 冗余的 "1\. " 转义并折叠换行
      const line = String(content || '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .replace(/^(\d+)\\\.(\s+)/, '$1.$2');

      // GFM 表格单元格内不允许换行与 ATX 标题，直接退化为行内文案以免破坏表格结构
      if (findTableCellAncestor(node)) {
        return line;
      }

      if (!strippedLeadH1 && normTitle && level === 1) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text === normTitle) {
          strippedLeadH1 = true;
          if (id) leadH1Ids.push(id);
          for (const aid of collectWrappingAnchorIds(node, id)) leadH1Ids.push(aid);
          return '';
        }
      }
      if (!line) return '';

      const innerIds = collectDescendantIds(node).concat(collectWrappingAnchorIds(node, id));
      const idx = headingRecords.length;
      headingRecords.push({ id, innerIds });
      return `\n\n${'#'.repeat(level)} ${sentinelTag}${idx}\uE001${line}\n\n`;
    },
  });

  // 沉浸式翻译双语段落：正文译文另起一行，标题内改用空格拼接以免折断 ATX 标题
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
    replacement(content, node) {
      const text = content.trim();
      if (!text) return '';
      return findHeadingAncestor(node) ? ` ${text}` : `\n${text}`;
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

  // 避免行内格式标签（<strong>/<b>/<em>/<i>/<del>/<s>/<strike>/<code>）包裹 <h1..h6> 时破坏 ATX 标题语法
  td.addRule('unwrapHeadingFormatting', {
    filter(node) {
      if (node.nodeType !== 1) return false;
      const tag = (node.nodeName || '').toUpperCase();
      if (!['STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'STRIKE', 'CODE'].includes(tag)) return false;
      if (tag === 'CODE' && node.parentNode && (node.parentNode.nodeName || '').toUpperCase() === 'PRE') return false;
      if (findTableCellAncestor(node)) return false;
      return !!findHeadingDescendant(node);
    },
    replacement(content) {
      const trimmed = content.trim();
      return trimmed ? `\n\n${trimmed}\n\n` : '';
    },
  });

  // 链接：相对路径解析为绝对地址，过滤 javascript:；
  // 清理标题内的自锚点图标与自链接，并解包包裹标题的 <a href="#..."><h3>...</h3></a> 避免产出非法的 [### Title](#id)
  td.addRule('absoluteLinks', {
    filter(node) {
      return node.nodeName === 'A' && !!node.getAttribute('href');
    },
    replacement(content, node) {
      const rawHref = (node.getAttribute('href') || '').trim();
      if (/^javascript:/i.test(rawHref)) return content;

      // 情形 1：<a> 位于标题内部（如 <h2><a href="#sec">#</a> Title</h2>）
      const headingEl = findHeadingAncestor(node);
      if (headingEl) {
        const targetId = samePageHashTarget(rawHref, baseUrl);
        if (targetId !== null) {
          const plain = content.trim();
          if (!plain || /^[#¶§🔗]+$/.test(plain)) return '';
          const headingId = ((headingEl.getAttribute && headingEl.getAttribute('id')) || '').trim();
          if (!targetId || (headingId && targetId === headingId)) {
            return plain;
          }
        }
      }

      // 情形 2：<a> 包裹了标题（如 <a href="#sec"><h3 id="sec">Title</h3></a>）
      if (!findTableCellAncestor(node) && findHeadingDescendant(node)) {
        const trimmed = content.trim();
        if (!trimmed) return '';
        const targetId = samePageHashTarget(rawHref, baseUrl);
        if (targetId !== null) {
          const cleaned = trimmed
            .replace(/^\s*[#¶§🔗]+\s*\n+(?=(?:#{1,6}\s))/, '')
            .replace(/(\n+\s*[#¶§🔗]+\s*)$/, '')
            .trim();
          return cleaned ? `\n\n${cleaned}\n\n` : '';
        }
        const href = resolveMaybeRelativeUrl(rawHref, baseUrl);
        if (!href) return `\n\n${trimmed}\n\n`;
        const title = (node.getAttribute('title') || '').replace(/"/g, '\\"').trim();
        const titlePart = title ? ` "${title}"` : '';
        const wrapHeadingLink = (_m, hashes, text) => {
          const sm = sentinelLeadRe.exec(text);
          const lead = sm ? sm[0] : '';
          const body = sm ? text.slice(lead.length) : text;
          return `${hashes} ${lead}[${body}](${href}${titlePart})`;
        };
        const singleHeading = /^(#{1,6})\s+([^\r\n]+)$/.exec(trimmed);
        if (singleHeading) {
          return `\n\n${wrapHeadingLink(null, singleHeading[1], singleHeading[2])}\n\n`;
        }
        const linked = trimmed.replace(/^(#{1,6})\s+([^\r\n]+)/m, wrapHeadingLink);
        return `\n\n${linked}\n\n`;
      }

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

  return {
    td,
    getHeadingState() {
      return { headingRecords, leadH1Ids };
    },
  };
}

/**
 * 闭环校验：直接以最终 bodyMd 文本为唯一事实源，按 CommonMark/GFM 规则扫描真正处于合法 ATX 标题行位置的标题。
 * 凡未能在最终 bodyMd 中成为合法标题的节点自动不建映射，从机制上保证大纲绝不产出“找不到标题”的死链。
 */
function verifyBodyHeadings(rawBodyMd, headingRecords, sentinelTag) {
  const escapedTag = sentinelTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sentinelRe = new RegExp(`${escapedTag}(\\d+)\\uE001`, 'g');
  const verifiedHeadings = [];
  const lines = String(rawBodyMd || '').split(/\r?\n/);
  let openFence = null;

  for (const line of lines) {
    if (openFence) {
      if (isCodeFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const opened = matchCodeFenceOpen(line);
    if (opened) {
      openFence = opened;
      continue;
    }
    const m = ATX_BODY_HEADING_RE.exec(line);
    if (!m) continue;
    const rawAfterHashes = m[2] || '';
    const ids = [];
    let sm;
    sentinelRe.lastIndex = 0;
    while ((sm = sentinelRe.exec(rawAfterHashes)) !== null) {
      const rec = headingRecords[Number(sm[1])];
      if (!rec) continue;
      if (rec.id) ids.push(rec.id);
      for (const innerId of rec.innerIds) {
        if (innerId) ids.push(innerId);
      }
    }
    const cleanedMd = rawAfterHashes.replace(sentinelRe, '');
    const plainText = stripMarkdownInline(stripAtxClosingHashes(cleanedMd));
    verifiedHeadings.push({ plainText, ids });
  }

  const cleanBodyMd = String(rawBodyMd || '')
    .replace(sentinelRe, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanBodyMd, verifiedHeadings };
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

  const fragment = extractBodyFragment(html);
  let sentinelTag = '\uE000PWHD';
  while (fragment.includes(sentinelTag)) sentinelTag += 'X';

  const { td, getHeadingState } = createTurndown(effectiveUrl, effectiveTitle, sentinelTag);
  const rawBodyMd = td.turndown(fragment);
  const { headingRecords, leadH1Ids } = getHeadingState();
  const { cleanBodyMd: bodyMd, verifiedHeadings } = verifyBodyHeadings(rawBodyMd, headingRecords, sentinelTag);

  if (embedSummary && hasSummaryContent(summaryJson)) {
    const slugger = new GfmSlugger();
    const titleSlug = effectiveTitle ? slugger.slug(stripMarkdownInline(effectiveTitle)) : '';

    // 先试渲染总结统计正文前出现的全部标题（## AI 总结、### 各字段名及非大纲字段内标题），
    // 以保证正文标题在存在同名冲突时获得准确的 GFM 去重后缀（如 #摘要-1）。
    const previewSummaryMd = renderSummaryMarkdown(summaryJson, { idToSlug: null });
    for (const hText of collectAtxHeadingTexts(previewSummaryMd)) {
      slugger.slug(hText);
    }

    // 仅当最终 bodyMd 中确实存在合法正文标题时，才建立 id → GFM slug 跳转映射；
    // 原文无正文标题（仅有被去重的顶层页面标题 H1，或仅在表格等非法位置）时，不做跳转并清理全部页内锚点。
    const idToSlug = new Map();
    const hasRealBodyHeadings = verifiedHeadings.some((h) => !!slugifyGfm(h.plainText));
    if (hasRealBodyHeadings) {
      if (titleSlug) {
        for (const hid of leadH1Ids) {
          if (hid && !idToSlug.has(hid)) idToSlug.set(hid, titleSlug);
        }
      }
      for (const h of verifiedHeadings) {
        const slug = slugger.slug(h.plainText);
        if (!slug) continue;
        for (const hid of h.ids) {
          if (hid && !idToSlug.has(hid)) {
            idToSlug.set(hid, slug);
          }
        }
      }
    }

    const summaryMd = idToSlug.size
      ? renderSummaryMarkdown(summaryJson, { idToSlug })
      : previewSummaryMd;
    if (summaryMd) {
      parts.push(summaryMd);
      parts.push('---');
    }
  }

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
