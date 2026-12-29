/**
 * llm/parse.js — 响应解析与降级（围栏剥离 / 宽松 JSON 修复 / 逐字段校验与类型转换）
 */

export function stripFences(raw) {
  const t = String(raw || '').trim();
  if (t.length < 6 || !t.startsWith('```') || !t.endsWith('```')) return t;
  const body = t.slice(3, -3);
  return body.replace(/^json(?=\s|$|[{[])/i, '').trim();
}

export function extractBalanced(text) {
  const s = String(text || '');
  const start = s.search(/[{[]/);
  if (start < 0) return null;
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

export const CONTROL_ESCAPE = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };

export function sanitizeLooseJson(text) {
  const s = String(text || '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === '\\') { out += c; esc = true; continue; }
      if (c === '"') { out += c; inStr = false; continue; }
      const code = c.charCodeAt(0);
      if (code < 0x20) { out += CONTROL_ESCAPE[code] || ('\\u' + code.toString(16).padStart(4, '0')); continue; }
      out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ',') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '}' || s[j] === ']') continue;
    }
    out += c;
  }
  return out;
}

export function parseLooseJson(text) {
  const t = stripFences(String(text == null ? '' : text));
  if (!t) return null;
  const sliced = extractBalanced(t);
  const bases = (sliced && sliced !== t) ? [t, sliced] : [t];
  const candidates = [];
  for (const base of bases) candidates.push(base, sanitizeLooseJson(base));
  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch { /* next */ }
  }
  return null;
}

export function scanJsonValue(s, i) {
  while (i < s.length && /\s/.test(s[i])) i++;
  const c = s[i];
  if (c === '"') {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === '"') return s.slice(i, j + 1);
    }
    return null;
  }
  if (c === '{' || c === '[') {
    const open = c;
    const close = c === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === open) depth++;
      else if (ch === close && --depth === 0) return s.slice(i, j + 1);
    }
    return null;
  }
  let j = i;
  while (j < s.length && !/[,\}\]\s]/.test(s[j])) j++;
  return j > i ? s.slice(i, j) : null;
}

export function salvageFields(keys, text) {
  const s = String(text || '');
  const out = {};
  for (const key of keys) {
    const m = new RegExp('"' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*:').exec(s);
    if (!m) continue;
    const raw = scanJsonValue(s, m.index + m[0].length);
    if (raw != null) out[key] = raw;
  }
  return Object.keys(out).length ? out : null;
}

export function jsonToReadable(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(jsonToReadable).filter(Boolean).join('\n');
  if (v && typeof v === 'object') {
    for (const key of Object.keys(v)) {
      const val = v[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    for (const key of Object.keys(v)) {
      const r = jsonToReadable(v[key]);
      if (r) return r;
    }
    return JSON.stringify(v);
  }
  return '';
}

export function unwrapStructured(outputType, parsed) {
  if (['bullet_list', 'task_list', 'outline', 'quote_list'].includes(outputType)) {
    if (typeof parsed === 'string') {
      try { return unwrapStructured(outputType, JSON.parse(parsed)); } catch { return parsed; }
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.result)) return parsed.result;
      if (outputType === 'bullet_list' && typeof parsed.result === 'string' && parsed.result.trim()) {
        return parsed.result.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      }
      if (outputType === 'task_list' && typeof parsed.result === 'string') {
        return parsed.result;
      }
      for (const k of Object.keys(parsed)) if (Array.isArray(parsed[k])) return parsed[k];
    }
  }
  return parsed;
}

export function markdownListToArray(text) {
  const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
  const bullets = lines.filter((l) => /^[-*•]\s+/.test(l) || /^\d+[.)]\s+/.test(l));
  if (!bullets.length) return null;
  return bullets.map((l) => l.replace(/^[-*•]\s+|^\d+[.)]\s+/, '').trim()).filter(Boolean);
}

const TASK_TRUE_STRINGS = new Set(['true', 'yes', '1', 'done', 'completed', 'checked', 'finished', 'complete', '已完成', '完成', '是', 'x', '✓', '✔']);
const TASK_TEXT_KEYS = ['text', 'task', 'title', 'content', 'item', 'action', 'description', 'desc', 'todo', 'step', 'name', 'label', 'summary'];
const TASK_DONE_KEYS = ['done', 'completed', 'checked', 'finished', 'isDone', 'is_done', 'complete', 'status', 'state'];
const TASK_META_KEYS = new Set([...TASK_DONE_KEYS, 'priority', 'id', 'index', 'order', 'tag', 'tags', 'category', 'type']);
const TASK_LINE_RE = /^(?:[-*•+]\s+|\d+[.)]\s+|\d+、\s*|[（(]\d+[）)]\s*|\[(?:\s|[xX✓✔])\]\s*\S|[☐☑✅✔⬜]\s*\S)/;
const TASK_CHECKBOX_PREFIX_RE = /^\[(?:\s|[xX✓✔])\]\s*\S/;
const TASK_OWN_CHECKBOX_RE = /^(?:[-*•+]\s+|\d+[.)]\s+|\d+、\s*|[（(]\d+[）)]\s*)?(?:\[(?:\s|[xX✓✔])\]|[☐☑✅✔⬜])/;
const EMPTY_TASK_TEXT_RE = /^(?:null|none|n\/a|nil|empty|\[\]|(?:本页|本文|当前页面?)?(?:暂?无|没有)(?:任何|相关|明确|具体|可执行)?(?:任务|待办|行动项|行动步骤|步骤|操作步骤)?)[。.!！]?$/i;

function parseTaskBool(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') return TASK_TRUE_STRINGS.has(val.trim().toLowerCase());
  return false;
}

function parseTaskString(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let done = false;
  s = s.replace(/^(?:[-*•+]\s+|\d+[.)]\s+|\d+、\s*|[（(]\d+[）)]\s*)/, '').trim();
  const cb = /^\[(\s|[xX✓✔])\]\s*(.*)$/.exec(s);
  if (cb) {
    done = cb[1].trim() !== '';
    s = cb[2].trim();
  } else if (/^[☑✅✔]\s*/.test(s)) {
    done = true;
    s = s.replace(/^[☑✅✔]\s*/, '').trim();
  } else if (/^[☐⬜]\s*/.test(s)) {
    done = false;
    s = s.replace(/^[☐⬜]\s*/, '').trim();
  }
  return s ? { text: s, done } : null;
}

function splitInlineNumbered(s) {
  const startMatch = /^([（(]?)1([）)]|[.)]\s+|、\s*)/.exec(s);
  if (!startMatch) return null;
  const open = startMatch[1];
  const delimRaw = startMatch[2].trim();
  const buildMarker = (n) => {
    if (open) {
      const escOpen = open === '(' ? '\\(' : '（';
      const escClose = open === '(' ? '\\)' : '）';
      return new RegExp(`(?:^|[\\s;；。，,])${escOpen}${n}${escClose}\\s*`, 'g');
    }
    if (delimRaw === '、') return new RegExp(`(?:^|[\\s;；。，,])${n}、\\s*`, 'g');
    const escDelim = delimRaw === '.' ? '\\.' : '\\)';
    return new RegExp(`(?:^|[\\s;；。，,])${n}${escDelim}\\s+`, 'g');
  };

  const cuts = [];
  let cursor = 0;
  for (let n = 1; n <= 200; n++) {
    const re = buildMarker(n);
    re.lastIndex = cursor;
    const m = re.exec(s);
    if (!m) break;
    const startIdx = m.index === 0 ? 0 : m.index + 1;
    if (n === 1 && startIdx !== 0) break;
    cuts.push({ start: startIdx, contentStart: m.index + m[0].length });
    cursor = m.index + m[0].length;
  }
  if (cuts.length < 2) return null;
  const parts = [];
  for (let i = 0; i < cuts.length; i++) {
    const end = i + 1 < cuts.length ? cuts[i + 1].start : s.length;
    const chunk = s.slice(cuts[i].contentStart, end).replace(/[;；]\s*$/, '').trim();
    if (chunk) parts.push(chunk);
  }
  return parts.length >= 2 ? parts : null;
}

function unescapeLiteralNewlines(s) {
  if (s.includes('\n') || !/(^|[^\\])\\n/.test(s)) return s;
  const unescaped = s.replace(/(^|[^\\])\\n/g, '$1\n');
  const uLines = unescaped.split('\n').map((l) => l.trim()).filter(Boolean);
  return uLines.length >= 2 ? unescaped : s;
}

function splitTaskStrings(raw) {
  let s = unescapeLiteralNewlines(String(raw == null ? '' : raw).trim());
  if (!s) return [];

  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const matched = lines.filter((l) => TASK_LINE_RE.test(l));
    if (matched.length >= 2) return matched;
    if (/[:：]$/.test(lines[0]) && lines.length >= 3) return lines.slice(1);
    return lines;
  }

  const cbMatches = s.match(/(?:^|\s)(?:[-*•+]\s+)?(?:\[(?:\s|[xX✓✔])\]|[☐☑✅✔⬜])\s*\S/g);
  if (cbMatches && cbMatches.length >= 2) {
    const parts = s.split(/(?=(?:^|\s)(?:[-*•+]\s+)?(?:\[(?:\s|[xX✓✔])\]|[☐☑✅✔⬜])\s*\S)/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) return parts;
  }

  const numbered = splitInlineNumbered(s);
  if (numbered) return numbered;

  if (/^[•·]\s+/.test(s)) {
    const parts = s.split(/\s+(?=[•·]\s+)/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) return parts;
  }

  return [s];
}

function parseTaskStringToItems(raw, fallbackDone) {
  const parts = splitTaskStrings(raw);
  const out = [];
  for (const part of parts) {
    const item = parseTaskString(part);
    if (!item) continue;
    const hasOwnCheckbox = TASK_OWN_CHECKBOX_RE.test(part.trim());
    out.push({
      text: item.text,
      done: hasOwnCheckbox ? item.done : (typeof fallbackDone === 'boolean' ? fallbackDone : item.done),
    });
  }
  return out;
}

export function markdownTaskListToArray(text) {
  const normalized = unescapeLiteralNewlines(String(text == null ? '' : text).trim());
  const lines = normalized.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const taskLines = lines.filter((l) => TASK_LINE_RE.test(l));
  if (!taskLines.length) return null;
  const items = taskLines.flatMap((l) => parseTaskStringToItems(l));
  return items.length ? items : null;
}

function normalizeTaskItems(x) {
  if (typeof x === 'string') return parseTaskStringToItems(x);
  if (Array.isArray(x)) {
    if (!x.length || typeof x[0] !== 'string') return [];
    const fallbackDone = x.length >= 2 && x[1] != null ? parseTaskBool(x[1]) : undefined;
    return parseTaskStringToItems(x[0], fallbackDone);
  }
  if (!x || typeof x !== 'object') return [];

  let rawText = '';
  for (const k of TASK_TEXT_KEYS) {
    if (typeof x[k] === 'string' && x[k].trim()) {
      rawText = x[k];
      break;
    }
  }
  if (!rawText) {
    for (const [k, v] of Object.entries(x)) {
      if (TASK_META_KEYS.has(k)) continue;
      if (typeof v === 'string' && v.trim()) {
        rawText = v;
        break;
      }
    }
  }
  if (!rawText) return [];

  let hasExplicitDone = false;
  let rawDone;
  for (const k of TASK_DONE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(x, k) && x[k] != null) {
      hasExplicitDone = true;
      rawDone = x[k];
      break;
    }
  }
  const fallbackDone = hasExplicitDone ? parseTaskBool(rawDone) : undefined;
  return parseTaskStringToItems(rawText, fallbackDone);
}

export function normalizeOutlineAnchors(text, knownIds) {
  const s = String(text == null ? '' : text);
  if (!s || !s.includes('](')) return s;
  const known = knownIds instanceof Set && knownIds.size ? knownIds : null;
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
        if (hash === '#' || (known && known.has(id)) || WS_ID_RE.test(id) || isHeading || isWholeBullet) {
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

function collectAnchorIds(headings, paragraphs) {
  const ids = new Set();
  if (Array.isArray(headings)) {
    for (const h of headings) if (h && h.id) ids.add(String(h.id));
  }
  if (Array.isArray(paragraphs)) {
    for (const p of paragraphs) if (p && p.id) ids.add(String(p.id));
  }
  return ids.size ? ids : null;
}

export function validateField(outputType, value) {
  switch (outputType) {
    case 'outline': {
      const walk = (n) => Array.isArray(n)
        ? n.filter((x) => x && typeof x === 'object' && x.title != null)
          .map((x) => ({ title: String(x.title), children: walk(x.children) })).slice(0, 200)
        : [];
      return walk(value);
    }
    case 'bullet_list':
      return Array.isArray(value) ? value.map((x) => (typeof x === 'string' ? x : jsonToReadable(x))).slice(0, 200) : null;
    case 'task_list': {
      if (Array.isArray(value)) {
        return value.flatMap(normalizeTaskItems).slice(0, 200);
      }
      const items = normalizeTaskItems(value);
      return items.length ? items.slice(0, 200) : null;
    }
    case 'table':
      if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return null;
      return {
        columns: value.columns.map(String).slice(0, 20),
        rows: value.rows.filter(Array.isArray).map((r) => r.map(String).slice(0, 20)).slice(0, 200),
      };
    case 'quote_list':
      return Array.isArray(value)
        ? value.filter((x) => x && typeof x === 'object' && x.quote != null)
          .map((x) => ({ quote: String(x.quote), reason: x.reason == null ? '' : String(x.reason) })).slice(0, 200)
        : null;
    default:
      return typeof value === 'string' ? value.slice(0, 20000) : JSON.stringify(value).slice(0, 20000);
  }
}

export function parseFieldValue(outputType, raw) {
  const text = stripFences(raw);
  if (['rich_text', 'markdown', 'text'].includes(outputType)) {
    try {
      const p = JSON.parse(text);
      if (typeof p === 'string') return p.slice(0, 20000);
      if (p && typeof p === 'object') return jsonToReadable(p).slice(0, 20000);
    } catch { /* 非 JSON，按纯文本返回 */ }
    return text.slice(0, 20000);
  }
  if (outputType === 'outline') {
    const parsed = parseLooseJson(text);
    if (typeof parsed === 'string') return normalizeOutlineAnchors(parsed.slice(0, 20000));
    const cand = unwrapStructured('outline', parsed);
    if (Array.isArray(cand)) {
      if (!cand.length) return '';
      if (cand.every((x) => x && typeof x === 'object' && !Array.isArray(x) && x.title != null)) {
        return validateField('outline', cand);
      }
    }
    return normalizeOutlineAnchors(text.slice(0, 20000));
  }
  if (outputType === 'bullet_list') {
    const bullets = markdownListToArray(text);
    if (bullets) return bullets.slice(0, 200);
  }
  if (outputType === 'task_list') {
    if (!text || EMPTY_TASK_TEXT_RE.test(text)) return [];
    const looksLikeJsonContainer = /^[{[]/.test(text) && !TASK_CHECKBOX_PREFIX_RE.test(text);
    if (!looksLikeJsonContainer) {
      const mdTasks = markdownTaskListToArray(text);
      if (mdTasks) return mdTasks.slice(0, 200);
    }
    const parsed = parseLooseJson(text);
    if (parsed === null) return { error: '解析失败' };
    const unwrapped = unwrapStructured('task_list', parsed);
    if (typeof unwrapped === 'string') {
      const inner = unwrapped.trim();
      if (!inner || EMPTY_TASK_TEXT_RE.test(inner)) return [];
      const innerMd = markdownTaskListToArray(inner);
      if (innerMd) return innerMd.slice(0, 200);
      return { error: '解析失败' };
    }
    const v = validateField('task_list', unwrapped);
    return v === null ? { error: '解析失败' } : v;
  }
  const parsed = parseLooseJson(text);
  if (parsed === null) return { error: '解析失败' };
  const v = validateField(outputType, unwrapStructured(outputType, parsed));
  return v === null ? { error: '解析失败' } : v;
}

const TASK_LIST_KEY_ALIASES = ['action_items', 'actionItems', 'tasks', 'taskList', 'todos', 'todo_list', 'checklist'];

function unwrapCombinedRoot(enabled, parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
  if (enabled.some((f) => Object.prototype.hasOwnProperty.call(parsed, f.key))) return parsed;
  for (const v of Object.values(parsed)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && enabled.some((f) => Object.prototype.hasOwnProperty.call(v, f.key))) {
      return v;
    }
  }
  return parsed;
}

function findFieldValueInParsed(parsed, f, enabled, enabledKeys, typeCounts, claimedAliases) {
  if (parsed === null) return { hit: false, value: undefined };
  if (Array.isArray(parsed)) {
    if (enabled.length === 1 && ['bullet_list', 'task_list', 'quote_list', 'outline'].includes(f.outputType)) {
      return { hit: true, value: parsed };
    }
    return { hit: false, value: undefined };
  }
  if (typeof parsed !== 'object') return { hit: false, value: undefined };
  if (Object.prototype.hasOwnProperty.call(parsed, f.key)) {
    return { hit: true, value: parsed[f.key] };
  }

  const candidates = [];
  if (f.label && f.label !== f.key) candidates.push(f.label);
  if ((typeCounts.get(f.outputType) || 0) === 1) {
    candidates.push(f.outputType);
    if (f.outputType === 'task_list') candidates.push(...TASK_LIST_KEY_ALIASES);
  }
  const lowerMap = new Map();
  for (const k of Object.keys(parsed)) {
    if (enabledKeys.has(k) || claimedAliases.has(k)) continue;
    lowerMap.set(k.toLowerCase(), k);
  }
  for (const cand of candidates) {
    const actual = Object.prototype.hasOwnProperty.call(parsed, cand) && !enabledKeys.has(cand) && !claimedAliases.has(cand)
      ? cand
      : lowerMap.get(String(cand).toLowerCase());
    if (actual != null) {
      claimedAliases.add(actual);
      return { hit: true, value: parsed[actual] };
    }
  }
  return { hit: false, value: undefined };
}

export function parseCombinedResponse(enabled, raw, opts = {}) {
  const text = String(raw || '');
  const failErr = { error: opts.failReason || '解析失败' };
  const isStringy = (t) => ['rich_text', 'markdown', 'text'].includes(t);
  const wholesale = stripFences(text).slice(0, 20000);
  let parsed = parseLooseJson(text);
  if (parsed === null) {
    parsed = salvageFields(enabled.map((f) => f.key), text);
  }
  parsed = unwrapCombinedRoot(enabled, parsed);
  const enabledKeys = new Set(enabled.map((f) => f.key));
  const typeCounts = new Map();
  for (const f of enabled) typeCounts.set(f.outputType, (typeCounts.get(f.outputType) || 0) + 1);
  const claimedAliases = new Set();
  const knownAnchorIds = collectAnchorIds(opts.headings, opts.paragraphs);
  const fields = {};
  const formats = {};
  const labels = {};
  for (const f of enabled) {
    formats[f.key] = f.outputType;
    labels[f.key] = f.label;
    const { hit, value } = findFieldValueInParsed(parsed, f, enabled, enabledKeys, typeCounts, claimedAliases);
    if (!hit) {
      fields[f.key] = isStringy(f.outputType) ? wholesale : failErr;
      continue;
    }
    let fieldVal = parseFieldValue(f.outputType, typeof value === 'string' ? value : JSON.stringify(value));
    if (typeof fieldVal === 'string' && (
      f.outputType === 'outline' ||
      (typeof f.prompt === 'string' && (f.prompt.includes('{{headings}}') || f.prompt.includes('{{paragraphs}}')))
    )) {
      fieldVal = normalizeOutlineAnchors(fieldVal, knownAnchorIds);
    }
    fields[f.key] = fieldVal;
  }
  return { fields, formats, labels };
}

export function byteLength(s) {
  const str = String(s || '');
  if (typeof TextEncoder !== 'undefined') {
    try { return new TextEncoder().encode(str).length; } catch { /* fallback */ }
  }
  return str.length;
}
