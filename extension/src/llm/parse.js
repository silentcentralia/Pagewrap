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
    case 'task_list':
      return Array.isArray(value)
        ? value.filter((x) => x && typeof x === 'object').map((x) => ({ text: String(x.text ?? ''), done: !!x.done })).slice(0, 200)
        : null;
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
  const parsed = parseLooseJson(text);
  if (parsed === null) return { error: '解析失败' };
  const v = validateField(outputType, unwrapStructured(outputType, parsed));
  return v === null ? { error: '解析失败' } : v;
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
  const knownAnchorIds = collectAnchorIds(opts.headings, opts.paragraphs);
  const fields = {};
  const formats = {};
  const labels = {};
  for (const f of enabled) {
    formats[f.key] = f.outputType;
    labels[f.key] = f.label;
    const hit = parsed !== null && Object.prototype.hasOwnProperty.call(parsed, f.key);
    if (!hit) {
      fields[f.key] = isStringy(f.outputType) ? wholesale : failErr;
      continue;
    }
    const value = parsed[f.key];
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
