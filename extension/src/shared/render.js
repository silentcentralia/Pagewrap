/**
 * 白名单安全 Markdown 与 AI 摘要字段渲染器（纯函数，零脚本注入）。
 * 被侧栏（panel）与分享/导出 HTML（share-html.js）共同使用。
 */

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const MD_FRAG_RE = /\[([^\]]+)\]\(#([A-Za-z0-9_-]+)\)/g;

export function mdInline(s) {
  return s
    .replace(MD_FRAG_RE, '<a href="#$2" style="color:inherit;text-decoration:underline">$1</a>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code style="background:var(--surface-2);padding:1px 4px;border-radius:3px">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

const HEADING_SIZE = { 1: 1.15, 2: 1.07, 3: 1, 4: 0.93, 5: 0.9, 6: 0.9 };
const HEADING_INDENT = 12;
const LIST_BASE = 18;
const HEADING_TOP = 8;
const HEADING_BOTTOM = 2;

const RAIL_WIDTH = 2;
const RAIL_PAD = HEADING_INDENT - RAIL_WIDTH;
const RAIL_COLORS = ['#c2d9b2', '#d6e6cd', '#eaf2e6'];
const railStyle = (depth) => `border-left:${RAIL_WIDTH}px solid ${RAIL_COLORS[Math.min(depth, RAIL_COLORS.length - 1)]};padding-left:${RAIL_PAD}px`;
const OUTLINE_RAIL = railStyle(0);

const MD_TABLE_CELL = 'padding:5px 8px;min-width:6em';
const MD_TABLE_SEP_RE = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;

function isMdTableSeparator(line) {
  const s = String(line).trim();
  return s.includes('-') && MD_TABLE_SEP_RE.test(s);
}

function splitMdTableRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function renderMdTable(header, rows, inlineFn) {
  const th = `<th style="${MD_TABLE_CELL};background:var(--surface-2);text-align:left;font-size:12px">`;
  const td = `<td style="${MD_TABLE_CELL};border-top:1px solid var(--border);font-size:12px">`;
  const head = header.map((c) => `${th}${inlineFn(c)}</th>`).join('');
  const body = rows.map((r) => `<tr>${header.map((_, i) => `${td}${inlineFn(r[i] ?? '')}</td>`).join('')}</tr>`).join('');
  return `<table style="border-collapse:collapse;width:100%;margin:6px 0"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function renderMarkdown(text) {
  const lines = esc(text).split('\n');
  const out = [];
  let inCode = false;
  let minLevel = 7;
  for (let i = 0, fence = false; i < lines.length; i++) {
    if (/^```/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const m = lines[i].match(/^\s*(#{1,6})\s+/);
    if (m && m[1].length < minLevel) minLevel = m[1].length;
  }
  if (minLevel === 7) minLevel = 0;

  let railDepth = 0;
  const closeRailsTo = (d) => { while (railDepth > d) { out.push('</div>'); railDepth--; } };
  const openRailsTo = (d) => { while (railDepth < d) { railDepth++; out.push(`<div style="${railStyle(railDepth)}">`); } };

  let items = null;
  let curAnchor = null;

  const renderList = (children) => {
    const childOl = children.length > 0 && children.every((c) => c.ol);
    const tag = childOl ? 'ol' : 'ul';
    const lis = children.map((c) => {
      const linked = c.anchor && !/\]\((?:https?:|#)[^)]*\)/.test(c.text);
      const body = linked
        ? `<a href="#${c.anchor}" style="color:inherit;text-decoration:underline">${mdInline(c.text)}</a>`
        : mdInline(c.text);
      return `<li>${body}${c.children.length ? renderList(c.children) : ''}</li>`;
    }).join('');
    const style = childOl
      ? 'margin:0 0 2px;padding-left:24px;list-style:decimal'
      : `margin:0 0 2px;padding-left:${LIST_BASE}px;list-style:disc`;
    return `<${tag} style="${style}">${lis}</${tag}>`;
  };

  const flushList = () => {
    if (!items) return;
    const root = { children: [] };
    const stack = [];
    for (const it of items) {
      while (stack.length && stack[stack.length - 1].indent >= it.indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].node : root;
      const node = { ol: it.ol, text: it.text, anchor: it.anchor, children: [] };
      parent.children.push(node);
      stack.push({ indent: it.indent, node });
    }
    out.push(renderList(root.children));
    items = null;
  };

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (/^```/.test(line)) {
      flushList();
      if (inCode) { out.push('</pre>'); inCode = false; }
      else { out.push('<pre style="background:var(--surface-2);padding:6px;overflow-x:auto">'); inCode = true; }
      continue;
    }
    if (inCode) { out.push(`${line}\n`); continue; }
    if (line.includes('|') && !isMdTableSeparator(line) && li + 1 < lines.length && isMdTableSeparator(lines[li + 1])) {
      flushList();
      const header = splitMdTableRow(line);
      const rows = [];
      let ri = li + 2;
      while (ri < lines.length && lines[ri].trim() && lines[ri].includes('|') && !isMdTableSeparator(lines[ri])) {
        rows.push(splitMdTableRow(lines[ri]));
        ri++;
      }
      out.push(renderMdTable(header, rows, mdInline));
      li = ri - 1;
      continue;
    }
    const h = line.match(/^\s*(#{1,6})\s+(.*)/);
    if (h) {
      flushList();
      const lv = h[1].length;
      const top = out.length ? HEADING_TOP : 0;
      const depth = Math.max(0, lv - minLevel);
      closeRailsTo(depth);
      openRailsTo(depth);
      const am = h[2].match(/\[([^\]]*)\]\(#([A-Za-z0-9_-]+)\)/);
      curAnchor = am ? am[2] : null;
      out.push(`<h${lv} style="margin:${top}px 0 ${HEADING_BOTTOM}px;font-size:${HEADING_SIZE[lv] || 0.9}em;font-weight:700">${mdInline(h[2])}</h${lv}>`);
      continue;
    }
    const q = line.match(/^&gt;\s?(.*)/);
    if (q) {
      flushList();
      out.push(`<blockquote style="border-left:3px solid var(--border-strong);padding-left:8px;color:var(--text-2)">${mdInline(q[1])}</blockquote>`);
      continue;
    }
    const lm = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (lm) {
      const indent = lm[1].replace(/\t/g, '  ').length;
      if (!items) items = [];
      items.push({ indent, ol: /^\d+\./.test(lm[2]), text: lm[3], anchor: curAnchor });
      continue;
    }
    flushList();
    if (line.trim()) out.push(`<p>${mdInline(line)}</p>`);
  }
  flushList();
  closeRailsTo(0);
  return out.join('');
}

export function normalizeOutlineAnchors(text) {
  const s = String(text == null ? '' : text);
  if (!s || !s.includes('](')) return s;
  const BARE_LINK_RE = /\[([^\]]+)\]\(\s*(#?)\s*([A-Za-z0-9_-]+)\s*\)/g;
  const WHOLE_BULLET_RE = /^\s*(?:[-*]|\d+\.)\s+\[[^\]]+\]\(\s*#?\s*[A-Za-z0-9_-]+\s*\)\s*[。.]?\s*$/;
  const WS_ID_RE = /^ws-(?:anc|par)-/;
  const lines = s.split('\n');
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode || !line.includes('](')) continue;
    const isHeading = /^\s*#{1,6}\s+/.test(line);
    const isWholeBullet = !isHeading && WHOLE_BULLET_RE.test(line);
    const parts = line.split(/(`[^`]*`)/);
    let changed = false;
    for (let pi = 0; pi < parts.length; pi += 2) {
      const seg = parts[pi];
      if (!seg || !seg.includes('](')) continue;
      const next = seg.replace(BARE_LINK_RE, (whole, label, hash, id, offset) => {
        if (hash === '#' && whole === `[${label}](#${id})`) return whole;
        const prevCh = offset > 0 ? seg[offset - 1] : '';
        if (/[A-Za-z0-9_$]/.test(prevCh)) return whole;
        if (hash === '#' || WS_ID_RE.test(id) || isHeading || isWholeBullet) {
          changed = true;
          return `[${label}](#${id})`;
        }
        return whole;
      });
      if (next !== seg) parts[pi] = next;
    }
    if (changed) lines[i] = parts.join('');
  }
  return lines.join('\n');
}

export function renderField(value, format, opts = {}) {
  const sortable = opts.sortable !== false;
  if (value == null) return '';
  if (value && value.error) return `<div style="color:var(--text-3)">（解析失败：${esc(value.error)}）</div>`;
  switch (format) {
    case 'rich_text':
    case 'markdown':
      return `<div style="line-height:1.7">${renderMarkdown(value)}</div>`;
    case 'text':
      return `<div>${esc(value)}</div>`;
    case 'bullet_list': {
      const list = (Array.isArray(value) ? value : []).map((i) => String(i ?? '').trim()).filter(Boolean);
      if (!list.length) return '';
      return `<ul style="line-height:1.7;padding-left:18px">${list.map((i) => `<li style="margin:3px 0">${esc(i)}</li>`).join('')}</ul>`;
    }
    case 'outline': {
      if (!Array.isArray(value)) {
        return `<div style="line-height:1.7;${OUTLINE_RAIL}">${renderMarkdown(normalizeOutlineAnchors(String(value)))}</div>`;
      }
      const walk = (n, depth) => `<ul style="${depth ? railStyle(depth) : 'padding-left:14px'};list-style:none">${n.map((x) => {
        const weight = depth === 0 ? ';font-weight:bold' : '';
        return `<li><details open><summary style="cursor:pointer${weight}">${esc(x.title)}</summary>${(x.children || []).length ? walk(x.children, depth + 1) : ''}</details></li>`;
      }).join('')}</ul>`;
      return `<div style="${OUTLINE_RAIL}">${walk(value, 0)}</div>`;
    }
    case 'task_list': {
      const list = (Array.isArray(value) ? value : [])
        .map((i) => {
          if (typeof i === 'string') return { text: i.trim(), done: false };
          if (i && typeof i === 'object') return { text: String(i.text ?? '').trim(), done: !!i.done };
          return null;
        })
        .filter((i) => i && i.text);
      if (!list.length) {
        return opts.emptyHint ? `<div style="color:var(--text-3);font-size:12px">${esc(opts.emptyHint)}</div>` : '';
      }
      return `<ul style="list-style:none;padding-left:2px">${list.map((i) => `<li><label><input type="checkbox" disabled${i.done ? ' checked' : ''}> ${esc(i.text)}</label></li>`).join('')}</ul>`;
    }
    case 'table':
      if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return '';
      return `<table style="border-collapse:collapse;width:100%"><thead><tr>${value.columns.map((c, i) => (
        sortable
          ? `<th data-i="${i}" style="cursor:pointer;padding:4px 8px;background:var(--surface-2,#eef1f6);text-align:left">${esc(c)} ⇅</th>`
          : `<th style="padding:5px 8px;background:var(--surface-2,#eef1f6);text-align:left">${esc(c)}</th>`
      )).join('')}</tr></thead><tbody>${value.rows.map((r) => `<tr>${value.columns.map((_, i) => `<td style="padding:5px 8px;border-top:1px solid var(--border,#eee)">${esc(r[i] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    case 'quote_list':
      return (Array.isArray(value) ? value : []).map((q) => `<blockquote style="border-left:3px solid var(--brand-7);padding:6px 10px;background:var(--surface-2);margin:6px 0">${esc(q.quote)}${q.reason ? `<div style="color:var(--text-3);font-size:11px;margin-top:3px">— ${esc(q.reason)}</div>` : ''}</blockquote>`).join('');
    default:
      return `<div>${esc(typeof value === 'string' ? value : JSON.stringify(value))}</div>`;
  }
}

export function hasSummaryContent(summaryJson) {
  if (!summaryJson || typeof summaryJson !== 'object') return false;
  const { fields, formats } = summaryJson;
  if (!fields || typeof fields !== 'object') return false;
  return Object.keys(fields).some((k) => {
    const html = renderField(fields[k], (formats && formats[k]) || 'markdown', { sortable: false });
    return !!html.trim();
  });
}

export function renderFields(s) {
  const { fields, formats, labels } = s || {};
  if (!fields || !Object.keys(fields).length) return '<p style="color:var(--text-3)">无摘要结果</p>';
  return Object.keys(fields).map((k) => {
    const format = (formats && formats[k]) || 'markdown';
    const html = renderField(fields[k], format, {
      sortable: true,
      emptyHint: format === 'task_list' ? '（本页无明确行动项）' : '',
    });
    if (!html) return '';
    return `<div style="margin:10px 0"><b style="font-size:1.15em;color:var(--brand-7)">${esc((labels && labels[k]) || k)}</b><div style="margin-top:2px">${html}</div></div>`;
  }).join('');
}

export function sortTable(th) {
  const t = th.closest('table');
  const i = +th.dataset.i;
  const b = t.querySelector('tbody');
  const rows = [].slice.call(b.rows);
  rows.sort((a, c) => {
    const av = a.cells[i].textContent.trim();
    const cv = c.cells[i].textContent.trim();
    const n = parseFloat(av);
    const m = parseFloat(cv);
    if (!isNaN(n) && !isNaN(m)) return n - m;
    return av.localeCompare(cv);
  });
  rows.forEach((r) => b.appendChild(r));
}
