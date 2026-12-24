/**
 * llm-parse.js — 响应解析与降级（围栏剥离 / 宽松 JSON 修复 / 逐字段校验与类型转换）
 *
 * 由 llm-client.js（969 行单 IIFE）按域拆出（F51 模块拆分，2026-09-22）。对外契约未变：
 * popup / sidepanel / options 仍只用 window.LLMClient（见 llm-api.js 的兼容门面）。
 * 模块之间只通过命名空间对象互访（window.LLMParse），不共享裸全局符号——
 * 跨文件共享符号必须用 var / function / 命名空间对象（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';
  // ---- 响应解析（移植 worker llm.js：stripFences/jsonToReadable/unwrap/validate）----
  function stripFences(raw) {
    const t = String(raw || '').trim();
    if (t.length < 6 || !t.startsWith('```') || !t.endsWith('```')) return t;
    const body = t.slice(3, -3);
    return body.replace(/^json(?=\s|$|[{[])/i, '').trim();
  }

  /**
   * 抽出首个花括号/方括号配平的 JSON 片段（跳过字符串内部）。
   * stripFences 要求整个响应恰好是一个围栏块——模型在围栏前后多写一个字就完全失效；
   * 这里改为「从正文里找出 JSON 本身」，围栏、前言、后记、多段拼接都能容忍。
   * 找不到配平片段时返回 null（交由调用方按纯文本处理）。
   */
  function extractBalanced(text) {
    const s = String(text || '');
    const start = s.search(/[{[]/);
    if (start < 0) return null;
    const open = s[start], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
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
    return null; // 未配平（被截断等）→ 不返回半截片段，交给逐字段抢救
  }

  // JSON 字符串内必须转义的控制字符（模型把多行 Markdown 原样塞进字符串时最常见）
  const CONTROL_ESCAPE = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };

  /**
   * 宽容清理：①字符串内的裸控制字符补转义；②字符串外的尾随逗号丢弃。
   * 只做这两件语法级修复，不猜测字段结构——语义仍由各字段的 validateField 负责。
   */
  function sanitizeLooseJson(text) {
    const s = String(text || '');
    let out = '', inStr = false, esc = false;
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
        // 尾随逗号（后随 } 或 ]）→ 丢弃；正常分隔逗号照常输出
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === '}' || s[j] === ']') continue;
      }
      out += c;
    }
    return out;
  }

  /**
   * 宽容解析一段 JSON 文本：原样 → 抽出配平片段 → 清理控制字符/尾随逗号，逐轮重试。
   * 返回 null 表示这段文本不是 JSON。供信封解析与结构化字段解析共用。
   */
  function parseLooseJson(text) {
    const t = stripFences(String(text == null ? '' : text));
    if (!t) return null;
    const sliced = extractBalanced(t);
    const bases = (sliced && sliced !== t) ? [t, sliced] : [t];
    const candidates = [];
    for (const base of bases) candidates.push(base, sanitizeLooseJson(base));
    for (const cand of candidates) {
      try { return JSON.parse(cand); } catch { /* 下一轮 */ }
    }
    return null;
  }

  /**
   * 逐字段抢救：信封整体不可解析（缺尾括号、内部有坏字符等）时的兜底。
   * 逐个在原文里定位 `"key"`，从它的值起点配平扫描出一个完整值，再整体交给 parseFieldValue。
   * 目的是把「一处写坏 → 所有字段一起降级」缩成「只有那个字段降级」。
   * 返回 {key: 原始 JSON 片段}；一个都没找到时返回 null（保持旧的整包降级语义）。
   */
  function salvageFields(keys, text) {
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

  // 从 i 起配平扫描出一个完整的 JSON 值，返回其原文片段（字符串含引号）；不完整返回 null
  function scanJsonValue(s, i) {
    while (i < s.length && /\s/.test(s[i])) i++;
    const c = s[i];
    if (c === '"') {
      for (let j = i + 1; j < s.length; j++) {
        if (s[j] === '\\') { j++; continue; }
        if (s[j] === '"') return s.slice(i, j + 1);
      }
      return null; // 字符串未闭合（截断）
    }
    if (c === '{' || c === '[') {
      const open = c, close = c === '{' ? '}' : ']';
      let depth = 0, inStr = false, esc = false;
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
    // 裸标量（数字/true/false/null）：扫到分隔符为止
    let j = i;
    while (j < s.length && !/[,\}\]\s]/.test(s[j])) j++;
    return j > i ? s.slice(i, j) : null;
  }

  // 把模型返回的 JSON 值转成可读文本（字符串类字段收到对象/数组时的有损降级）。
  function jsonToReadable(v) {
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

  function unwrapStructured(outputType, parsed) {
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

  function markdownListToArray(text) {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    const bullets = lines.filter((l) => /^[-*•]\s+/.test(l) || /^\d+[.)]\s+/.test(l));
    if (!bullets.length) return null;
    return bullets.map((l) => l.replace(/^[-*•]\s+|^\d+[.)]\s+/, '').trim()).filter(Boolean);
  }

  /**
   * 归一化大纲里的锚点链接：模型偶发漏写页内链接的 `#`（例如 `## [标题](ws-anc-0)` 或
   * `## [标题](h-add-more-agents)`），导致渲染器不识别为锚点链接、原文裸露且无法点击。
   * 仅匹配合法锚点白名单 `[A-Za-z0-9_-]+`，跳过 ``` 围栏与行内反引号片段，也不改写
   * 紧跟在 ASCII 标识符后的 `[key](arg)`。
   */
  function normalizeOutlineAnchors(text, knownIds) {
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

  function parseFieldValue(outputType, raw) {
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
      // 新契约：大纲是 Markdown 字符串，原样透传（仅补齐偶发漏写的锚点 `#`）。
      // 兼容：弱模型或旧调用仍回传 {title,children} 数组时走旧树形契约，交给树形渲染器。
      const parsed = parseLooseJson(text);
      if (typeof parsed === 'string') return normalizeOutlineAnchors(parsed.slice(0, 20000));
      const cand = unwrapStructured('outline', parsed);
      if (Array.isArray(cand)) {
        if (!cand.length) return '';
        // 仅当确实像大纲树时才认（避免把 Markdown 里的 "[1, 2]" 之类吞成空大纲）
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

  function validateField(outputType, value) {
    switch (outputType) {
      case 'outline': {
        const walk = (n) => Array.isArray(n)
          ? n.filter((x) => x && typeof x === 'object' && x.title != null)
               .map((x) => ({ title: String(x.title), children: walk(x.children) })).slice(0, 200)
          : [];
        return walk(value);
      }
      case 'bullet_list':
        return Array.isArray(value) ? value.map((x) => typeof x === 'string' ? x : jsonToReadable(x)).slice(0, 200) : null;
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

  /**
   * 解析合并响应：{fields, formats, labels}（与 worker /api/summarize 旧响应同契约，渲染器不变）。
   * 单字段解析失败只降级该字段为 {error}，不影响其余字段。
   */
  /**
   * 解析合并响应：{fields, formats, labels}（与 worker /api/summarize 旧响应同契约，渲染器不变）。
   * 单字段解析失败只降级该字段为 {error}，不影响其余字段。
   *
   * 信封宽容化（2026-09-10）：模型写坏 JSON 信封时不再「一处坏 → 全部字段降级」。
   * 顺序为 宽容解析 → 逐字段抢救 → 旧的整包降级语义（保留可预期的最后兜底）。
   * @param {object} [opts] opts.failReason 结构化字段失败时的原因文案（如「输出被长度上限截断」）
   */
  function parseCombinedResponse(enabled, raw, opts = {}) {
    const text = String(raw || '');
    const failErr = { error: opts.failReason || '解析失败' };
    const isStringy = (t) => ['rich_text', 'markdown', 'text'].includes(t);
    // 整包不可用时字符串字段的兜底取值：去围栏后的原文（旧语义，保持可预期）
    const wholesale = stripFences(text).slice(0, 20000);
    let parsed = parseLooseJson(text);
    let salvaged = false;
    if (parsed === null) {
      parsed = salvageFields(enabled.map((f) => f.key), text);
      salvaged = parsed !== null;
    }
    const knownAnchorIds = collectAnchorIds(opts.headings, opts.paragraphs);
    const fields = {}, formats = {}, labels = {};
    for (const f of enabled) {
      formats[f.key] = f.outputType;
      labels[f.key] = f.label;
      const hit = parsed !== null && Object.prototype.hasOwnProperty.call(parsed, f.key);
      if (!hit) {
        // 信封整体不可用，或抢救到的信封里没有这个键（如输出被截断）→ 只降级该字段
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

  // 估算 UTF-8 字节数（TextEncoder 可用时用它；jsdom/旧环境回退按字符数近似）
  function byteLength(s) {
    const str = String(s || '');
    if (typeof TextEncoder !== 'undefined') {
      try { return new TextEncoder().encode(str).length; } catch { /* 回退 */ }
    }
    return str.length;
  }

  // ---- 模块导出：本文件全部顶层声明挂到命名空间；跨文件引用一律走 LLMParse.xxx ----
  window.LLMParse = {
    stripFences,
    extractBalanced,
    CONTROL_ESCAPE,
    sanitizeLooseJson,
    parseLooseJson,
    salvageFields,
    scanJsonValue,
    jsonToReadable,
    unwrapStructured,
    markdownListToArray,
    parseFieldValue,
    normalizeOutlineAnchors,
    validateField,
    parseCombinedResponse,
    byteLength,
  };
})();
