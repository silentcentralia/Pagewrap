// worker/src/llm.js
import { DEFAULT_FIELDS, safeParseFields } from "./settings.js";

export function resolveConfig(env, userSettings) {
  if (userSettings && userSettings.llm_api_key) {
    const base = userSettings.llm_api_base || env.LLM_API_BASE;
    const model = userSettings.llm_model || env.LLM_MODEL;
    if (base && model) return { kind: "openai", base, key: userSettings.llm_api_key, model };
  }
  if (env.LLM_API_BASE && env.LLM_API_KEY && env.LLM_MODEL) {
    return { kind: "openai", base: env.LLM_API_BASE, key: env.LLM_API_KEY, model: env.LLM_MODEL };
  }
  if (env.AI) return { kind: "workers-ai", model: env.LLM_MODEL || "@cf/meta/llama-3.1-8b-instruct" };
  return null;
}

// 单次 LLM 调用超时默认 120s（2026-08-10 由 60s 上调）：
// 用户勾选字段多/长文全文一次发送时，弱模型/慢端点单次生成可达数十秒，60s 易被触发。
// 可用 env.LLM_TIMEOUT_MS 覆盖；popup 侧 /api/summarize 超时（150s）保持在其之上让具体错误先透出。
export const DEFAULT_LLM_TIMEOUT_MS = 120000;

/**
 * 组装 chat/completions 端点 URL：base 已含该端点则不重复拼接（兼容
 * "填根地址 https://api.openai.com/v1" 与 "填完整端点 .../chat/completions"
 * 两种填法——后者常见于 Obsidian Web Clipper 用户）。
 */
export function buildChatUrl(base) {
  const b = String(base || "").replace(/\/+$/, "");
  return /\/chat\/completions$/.test(b) ? b : `${b}/chat/completions`;
}

// ---- OpenCode Go / Zen 会话头（2026-09-18）----
// 与扩展 llm-http.js 同源（F51 拆分后：LLM 客户端在 extension/llm-{config,prompt,http,parse,api}.js；三处字面量由 worker/test/llm.test.mjs 的
// 跨端守卫比对）：opencode.ai/zen（含 Go 订阅端点 zen/go，错误里的 "Console Go"）自
// 2026-09-06 起要求每个推理请求带 `x-opencode-session`——每条会话一个稳定 id，
// 缺失即 400 MissingSessionID。只对 opencode.ai 注入，其它端点（含用户自建代理）不认识该头。
export const OPENCODE_AI_HOST = /(^|\.)opencode\.ai$/i;

export function isOpencodeEndpoint(base) {
  try { return OPENCODE_AI_HOST.test(new URL(String(base)).hostname); } catch { return false; }
}

// 会话 id：opaque 随机串（不含用户/页面信息）。
function newSessionId() {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return "ws-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

/** 请求头：opencode 端点自动补 x-opencode-session（会话 id 缺省现生成，保证请求不裸奔）。 */
export function chatHeaders(base, key, sessionId) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
  if (isOpencodeEndpoint(base)) headers["x-opencode-session"] = sessionId || newSessionId();
  return headers;
}

export async function callChat(base, key, model, messages, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(buildChatUrl(base), {
      method: "POST",
      headers: chatHeaders(base, key, opts.sessionId),
      signal: ctrl.signal,
      body: JSON.stringify(opts.response_format ? { model, messages, response_format: opts.response_format } : { model, messages }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`LLM HTTP ${res.status}${text ? ": " + text.slice(0, 200) : ""}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("LLM 响应缺少 content");
    return content;
  } catch (e) {
    // AbortError = 超时中止（fetch 信号），转成可读错误；否则原样抛出
    if (e?.name === "AbortError") throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function callWorkersAI(env, model, messages, timeoutMs = DEFAULT_LLM_TIMEOUT_MS) {
  let timer;
  try {
    const res = await Promise.race([
      env.AI.run(model, { messages }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`LLM 请求超时（${timeoutMs}ms）`)), timeoutMs); }),
    ]);
    return res?.response || "";
  } finally {
    clearTimeout(timer); // 防定时器泄漏：env.AI.run 先返回时也要清掉 pending timer
  }
}

// 页面内容注入：prompt 含 {{content}} 时替换；**不含占位符时在末尾追加内容**——
// 2026-08-10 用户实测：字段预设 prompt 未写 {{content}} 导致 LLM 收不到网页文本、
// 回显"请提供需要总结的内容"。此处兜底保证页面内容必达 LLM（对既有存量字段同样生效）。
// {{headings}}/{{paragraphs}}（F36 锚点清单）在这里剥掉：worker 无页面上下文、拿不到
// 标题/段落锚点，剥离后大纲兜底输出无链接大纲——不把占位符字面量漏给 LLM、不产生死锚点。
export function buildPrompt(fieldPrompt, content) {
  const noHeadings = fieldPrompt.replaceAll("{{headings}}", "").replaceAll("{{paragraphs}}", "");
  return noHeadings.includes("{{content}}")
    ? noHeadings.replaceAll("{{content}}", content)
    : `${noHeadings}\n\n${content}`;
}

// strict 结构化输出要求 root 必须是 object（官方约束），root 数组会被 API 400 拒绝。
// 把裸数组/递归 schema 包进 {result: ...} 对象；outline 的 $defs 提到根层（strict 递归 $ref 只认根层 $defs）。
function objectRoot(inner) {
  const { $defs, ...rest } = inner;
  const root = {
    type: "object",
    properties: { result: rest },
    required: ["result"],
    additionalProperties: false,
  };
  if ($defs) root.$defs = $defs;
  return root;
}

export function schemaFor(outputType) {
  switch (outputType) {
    case "rich_text": case "markdown": case "text":
      return { type: "string" };
    case "bullet_list":
      return objectRoot({ type: "array", items: { type: "string" } });
    case "outline":
      // 2026-09-10：大纲改用 Markdown 字符串契约（与扩展 llm-parse.js 同源），
      // 不再走递归 {title,children} 树——递归 $ref 是格式跑偏的主要来源。
      return { type: "string" };
    case "task_list":
      return objectRoot({
        type: "array",
        items: {
          type: "object", properties: { text: { type: "string" }, done: { type: "boolean" } },
          required: ["text", "done"], additionalProperties: false,
        },
      });
    case "table":
      return { type: "object", properties: {
        columns: { type: "array", items: { type: "string" } },
        rows: { type: "array", items: { type: "array", items: { type: "string" } } },
      }, required: ["columns", "rows"], additionalProperties: false };
    case "quote_list":
      return objectRoot({
        type: "array",
        items: {
          type: "object", properties: { quote: { type: "string" }, reason: { type: "string" } },
          required: ["quote", "reason"], additionalProperties: false,
        },
      });
    default:
      return { type: "string" };
  }
}

function stripFences(raw) {
  const t = String(raw || "").trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m ? m[1].trim() : t;
}

/**
 * 从正文里抽出首个花括号/方括号配平的 JSON 片段（跳过字符串内部）。
 * stripFences 要求整个响应恰好是一个围栏块，模型在围栏前后多写一个字就失效；
 * 这里改为「找出 JSON 本身」，围栏、前言、后记都能容忍。找不到配平片段返回 null。
 * 与扩展 llm-parse.js extractBalanced 同源。
 */
function extractBalanced(text) {
  const s = String(text || "");
  const start = s.search(/[{[]/);
  if (start < 0) return null;
  const open = s[start], close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

// JSON 字符串内必须转义的控制字符（模型把多行 Markdown 原样塞进字符串时最常见）
const CONTROL_ESCAPE = { 8: "\\b", 9: "\\t", 10: "\\n", 12: "\\f", 13: "\\r" };

/**
 * 宽容清理：①字符串内的裸控制字符补转义；②字符串外的尾随逗号丢弃。
 * 只做语法级修复，不猜测字段结构——语义仍由 validateField 负责。与扩展同源。
 */
function sanitizeLooseJson(text) {
  const s = String(text || "");
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === "\\") { out += c; esc = true; continue; }
      if (c === '"') { out += c; inStr = false; continue; }
      const code = c.charCodeAt(0);
      if (code < 0x20) { out += CONTROL_ESCAPE[code] || ("\\u" + code.toString(16).padStart(4, "0")); continue; }
      out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue; // 尾随逗号
    }
    out += c;
  }
  return out;
}

/** 宽容解析一段 JSON 文本：原样 → 抽出配平片段 → 清理控制字符/尾随逗号，逐轮重试。 */
function parseLooseJson(text) {
  const t = stripFences(String(text == null ? "" : text));
  if (!t) return null;
  const sliced = extractBalanced(t);
  const bases = (sliced && sliced !== t) ? [t, sliced] : [t];
  const candidates = [];
  for (const base of bases) candidates.push(base, sanitizeLooseJson(base));
  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch {}
  }
  return null;
}

/**
 * 把模型返回的 JSON 值转成可读文本：对象取首个非空字符串值、数组逐项递归、否则 JSON.stringify。
 * 用于字符串类字段收到 JSON 对象/数组时的优雅降级——避免把 {"type":"essay"} 原样渲染给用户。
 * 注意：**有损降级**——若字段本意就是要提取一段以 { 或 [ 开头的合法 JSON 文本（如页面里的
 * JSON 配置串），此处会误判并替换成首个内层字符串。这是可接受的权衡（弱模型不守 schema 时
 * 保可读性优先），如遇"内容丢失"类问题先查此函数。
 */
export function jsonToReadable(v) {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(jsonToReadable).filter(Boolean).join("\n");
  if (v && typeof v === "object") {
    for (const key of Object.keys(v)) {
      const val = v[key];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    for (const key of Object.keys(v)) {
      const r = jsonToReadable(v[key]);
      if (r) return r;
    }
    return JSON.stringify(v);
  }
  return "";
}

// 结构化字段解析前归一化：优先取 objectRoot 的 result 键；降级模式（不支持 json_schema 的端点）
// 模型可能给裸数组/字段名包裹的对象/双重 JSON 编码字符串——统一归一成数组。table 本身是对象，不适用。
function unwrapStructured(outputType, parsed) {
  if (["bullet_list", "task_list", "outline", "quote_list"].includes(outputType)) {
    // 双重编码：模型把数组/对象再包一层 JSON 字符串（如 '"["a","b"]"'）→ 递归解一层
    if (typeof parsed === "string") {
      try { return unwrapStructured(outputType, JSON.parse(parsed)); } catch { return parsed; }
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.result)) return parsed.result;
      // bullet_list 的 result 可能是换行拼接的字符串（模型把数组拍平成文本）→ 按行拆分
      if (outputType === "bullet_list" && typeof parsed.result === "string" && parsed.result.trim()) {
        return parsed.result.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      }
      for (const k of Object.keys(parsed)) if (Array.isArray(parsed[k])) return parsed[k];
    }
  }
  return parsed;
}

// bullet_list 降级模式容错：模型在无 response_format 时可能输出 markdown 要点（- / * / 数字）。
// 收集要点行、忽略尾部/夹带的非要点说明行（至少 1 个要点行才认定是列表，普通散文不误转）。
function markdownListToArray(text) {
  const lines = String(text).split("\n").map(l => l.trim()).filter(Boolean);
  const bullets = lines.filter(l => /^[-*•]\s+/.test(l) || /^\d+[.)]\s+/.test(l));
  if (!bullets.length) return null;
  return bullets.map(l => l.replace(/^[-*•]\s+|^\d+[.)]\s+/, "").trim()).filter(Boolean);
}

export function parseFieldValue(outputType, raw) {
  const text = stripFences(raw);
  if (["rich_text", "markdown", "text"].includes(outputType)) {
    try {
      const p = JSON.parse(text);
      if (typeof p === "string") return p.slice(0, 20000);
      if (p && typeof p === "object") return jsonToReadable(p).slice(0, 20000);
    } catch {}
    return text.slice(0, 20000);
  }
  if (outputType === "outline") {
    // 新契约：大纲是 Markdown 字符串，原样透传（不解析结构）。与扩展 llm-parse.js 同源。
    // 兼容：仍回传 {title,children} 数组时走旧树形契约，交给树形渲染器。
    const parsed = parseLooseJson(text);
    if (typeof parsed === "string") return parsed.slice(0, 20000);
    const cand = unwrapStructured("outline", parsed);
    if (Array.isArray(cand)) {
      if (!cand.length) return "";
      // 仅当确实像大纲树时才认（避免把 Markdown 里的 "[1, 2]" 之类吞成空大纲）
      if (cand.every(x => x && typeof x === "object" && !Array.isArray(x) && x.title != null)) {
        return validateField("outline", cand);
      }
    }
    return text.slice(0, 20000);
  }
  if (outputType === "bullet_list") {
    const bullets = markdownListToArray(text);
    if (bullets) return bullets.slice(0, 200);
  }
  const parsed = parseLooseJson(text);
  if (parsed === null) return { error: "解析失败" };
  const v = validateField(outputType, unwrapStructured(outputType, parsed));
  return v === null ? { error: "解析失败" } : v;
}

function validateField(outputType, value) {
  switch (outputType) {
    case "outline": {
      const walk = (n) => Array.isArray(n)
        ? n.filter(x => x && typeof x === "object" && x.title != null)
             .map(x => ({ title: String(x.title), children: walk(x.children) })).slice(0, 200)
        : [];
      return walk(value);
    }
    case "bullet_list":
      return Array.isArray(value) ? value.map(x => typeof x === "string" ? x : jsonToReadable(x)).slice(0, 200) : null;
    case "task_list":
      return Array.isArray(value)
        ? value.filter(x => x && typeof x === "object").map(x => ({ text: String(x.text ?? ""), done: !!x.done })).slice(0, 200)
        : null;
    case "table":
      if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return null;
      return {
        columns: value.columns.map(String).slice(0, 20),
        rows: value.rows.filter(Array.isArray).map(r => r.map(String).slice(0, 20)).slice(0, 200),
      };
    case "quote_list":
      return Array.isArray(value)
        ? value.filter(x => x && typeof x === "object" && x.quote != null)
             .map(x => ({ quote: String(x.quote), reason: x.reason == null ? "" : String(x.reason) })).slice(0, 200)
        : null;
    default:
      return typeof value === "string" ? value.slice(0, 20000) : JSON.stringify(value).slice(0, 20000);
  }
}

const SYSTEM_STRUCTURED = "You are an assistant that extracts structured data from the given content. Respond with ONLY a JSON object matching the provided schema. No markdown fences, no explanation, no surrounding text. Do not repeat the field name or the schema type in the extracted value.";

// 字符串类字段（rich_text/markdown/text）是提炼/改写任务，不是结构化抽取——
// SYSTEM_STRUCTURED 的 "extracts structured data from the given content" 框架会诱导模型
// 把"提取到的值"字面理解为原文、复述内容（Bug 2 回显根因之一）。改用干净系统指令 + 明确不复述原文。
const SYSTEM_PLAIN = "You are a helpful assistant that rewrites or summarizes content in your own words. Produce the requested output directly. Do NOT copy or reproduce the source text verbatim.";

// 字符串类字段（rich_text/markdown/text）不要用 "Output JSON shape" 提示——那会诱导弱模型
// 回显字段名/schema 类型（实测出现 summary/string 噪点）；也不要"输出提取到的文本值本身"
//（字面读起来像"把原文那串文本原样输出"）。改为要求用自己的话输出、明确不复述原文。
export function shapeHint(schema) {
  return schema && schema.type === "string"
    ? "用自己的话输出结果，不要逐字复述或复制原文。不要 JSON 包装、不要代码围栏、不要字段名。"
    : `Output JSON shape: ${JSON.stringify(schema)}`;
}

// 单字段请求的 messages 组装：字符串 schema 走 SYSTEM_PLAIN（纯文本提炼，不带结构化框架），
// 结构化 schema 走 SYSTEM_STRUCTURED（JSON shape）。hard=true 追加降级硬约束（仅结构化）——
// 用于 provider 不支持 response_format.json_schema 时（DeepSeek/Qwen 等国产端点常见）。
export function fieldMessages(prompt, schema, hard = false) {
  const isString = schema && schema.type === "string";
  let user = `${prompt}\n\n${shapeHint(schema)}`;
  if (!isString && hard) user += "\n\n只输出一个符合上述 JSON shape 的 JSON 值本身，不要 markdown、不要解释、不要任何多余文字。";
  return [
    { role: "system", content: isString ? SYSTEM_PLAIN : SYSTEM_STRUCTURED },
    { role: "user", content: user },
  ];
}

async function callStructured(base, key, model, prompt, schema, fallbackInstruction, timeoutMs, sessionId) {
  const isString = schema && schema.type === "string";
  const messages = fieldMessages(prompt, schema);
  // 整条降级链（json_schema → json_object → 纯文本）共用一个会话 id：同一次总结 = 一条会话
  const baseOpts = { timeoutMs, sessionId: sessionId || newSessionId() };
  // 字符串 schema 不强制 response_format.json_schema——避免模型被 JSON 包装诱导；
  // parseFieldValue 对纯文本/JSON 字符串/对象都能解析恢复。
  const responseFormat = isString
    ? undefined
    : { type: "json_schema", json_schema: { name: "field_extract", strict: true, schema } };
  try {
    return await callChat(base, key, model, messages, {
      ...baseOpts,
      ...(responseFormat ? { response_format: responseFormat } : {}),
    });
  } catch (e) {
    if (fallbackInstruction && /^LLM HTTP 4/.test(e.message)) {
      const fb = fieldMessages(prompt, schema, true);
      if (isString) return await callChat(base, key, model, fb, baseOpts); // 字符串字段无 response_format，纯文本重试
      // 结构化字段：DeepSeek/Qwen 等国产端点不支持 json_schema，只认 json_object 模式——
      // 降级到 json_object（保证输出是合法 JSON，配合解析器宽容确定性解析）。
      try {
        return await callChat(base, key, model, fb, { ...baseOpts, response_format: { type: "json_object" } });
      } catch (e2) {
        // json_object 也被拒（极少数端点）→ 退回纯文本重试
        if (/^LLM HTTP 4/.test(e2.message)) return await callChat(base, key, model, fb, baseOpts);
        throw e2;
      }
    }
    throw e;
  }
}

/**
 * 汇总所有启用字段，返回 { fields, formats, labels }。
 * 每字段按 outputType 生成 JSON Schema，**全文一次发送** LLM（不分块、不 map-reduce），解析单响应。
 * fields 契约：DB 持久化 JSON 字符串或对象，统一经 safeParseFields 补齐/过滤字段。
 */
export async function summarizeFields(env, userSettings, text, { call = null } = {}) {
  const config = resolveConfig(env, userSettings);
  // 未配置时返回 null；但显式注入 call（测试注入）且存在 userSettings 时允许继续
  if (!config && !(call && userSettings)) return null;
  const fields = safeParseFields(userSettings?.fields) || DEFAULT_FIELDS;
  const enabled = Object.entries(fields).filter(([, f]) => f.enabled);
  const timeoutMs = Number(env.LLM_TIMEOUT_MS) || DEFAULT_LLM_TIMEOUT_MS;
  const sessionId = newSessionId(); // 一次总结（含全部字段与各自降级链）= 一条 opencode 会话
  const doCall = call || (config.kind === "workers-ai"
    ? async (prompt, schema) => callWorkersAI(env, config.model, [{ role: "user", content: `${prompt}\n\n${shapeHint(schema)}` }], timeoutMs)
    : (prompt, schema) => callStructured(config.base, config.key, config.model, prompt, schema, true, timeoutMs, sessionId));

  const formats = {}, labels = {};
  // 全文一次发送（不分块、不 map-reduce）：每字段一次调用，解析单响应。
  // text 是主内容纯文本（非 HTML，≤500KB），由调用方保证模型上下文足够。
  // Promise.all 保留输入数组顺序 → Object.fromEntries 键序与设置声明一致。
  const results = Object.fromEntries(await Promise.all(enabled.map(async ([key, f]) => {
    formats[key] = f.outputType;
    labels[key] = f.label;
    return [key, parseFieldValue(f.outputType, await doCall(buildPrompt(f.prompt, text), schemaFor(f.outputType)))];
  })));
  return { fields: results, formats, labels };
}
