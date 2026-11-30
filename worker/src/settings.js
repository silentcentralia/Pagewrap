// worker/src/settings.js
import { jsonResponse } from "./util.js";
import { isMultiUserEnabled, requireUser } from "./auth.js";
import { callChat } from "./llm.js";

const LLM_INCOMPLETE = "LLM 配置不完整（API Base URL / 模型 / API Key 缺一不可）";

// 读用户 LLM 设置行（settings/llm-test/summarize 共用，避免 4 处手写同一条 SELECT）
export async function getUserSettingsRow(env, userId) {
  return env.DB.prepare("SELECT * FROM user_settings WHERE user_id = ?").bind(userId).first();
}

export const FIELD_TYPES = ["rich_text","outline","bullet_list","task_list","table","quote_list","markdown","text"];

// 2026-09-10：与扩展 llm-config.js DEFAULT_FIELDS 同源，默认收敛为三字段（摘要 → 要点 → 大纲）。
// schema 越简单、字段越少，模型把 JSON 信封写坏的机会越小，输出也更稳定。
export const DEFAULT_FIELDS = {
  summary:      { label: "摘要",       prompt: "Summarize the core content of the page. Strict rules:\n1. 1-3 sentences stating the core message the author wants to convey.\n2. Strip away background, detail, and rhetoric; keep only the conclusion.\n3. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}", outputType: "rich_text", enabled: true },
  key_points:   { label: "要点",       prompt: "Extract the core conclusion or main point the author wants to convey. Strict rules:\n1. Be extremely concise (1-2 sentences or max 3 short bullets).\n2. Strip away all background, evidence, and rhetoric; keep only the final conclusion.\n3. Adapt to genre: for research, state core findings; for essays, state central philosophy; for news, state the essence of the event.\n4. Output directly without introductory phrases.\nReply in Chinese.\n\n{{content}}", outputType: "bullet_list", enabled: true },
  // 大纲 prompt 改为英文 + 结尾 Reply in Chinese.，与 summary / key_points 两个兄弟字段体例一致。
  // 不要重新加回「标题沿用页面原有的措辞」——它与 Reply in Chinese. 互斥（英文页面不可能既沿用
  // 原文措辞又用中文作答），且与 system prompt 的 write in your own words 直接冲突。
  // 2026-09-11（F36）：新增 {{headings}} 占位符——锚点清单由扩展 summarize 注入；worker 端
  // 无页面上下文，buildPrompt 会把它剥掉，规则 4 兜底输出无链接大纲（不产生死锚点）。
  // 2026-09-15（F36 迭代）：规则 4/5 重写 + 输出示例。v3 规则 5「link text identical to the
  // heading text」与清单里的原文标题冲突（清单英文、大纲标题是译文），实测模型只在文本恰好
  // 匹配的首条输出链接；v4 明确「链接文本=大纲里自己写的标题文本，只有 id 取自清单」。
  // 与 extension/llm-config.js DEFAULT_FIELDS.outline 逐字同源（跨端守卫测试）。
  // 2026-09-17（v7）：把粒度与链接解耦（v6 的 EVERY bullet + 段落清单把模型推向逐段复述）——规则 2
  // 加粒度上限（每节 ≤2-5 条、相邻段落合并一条、跳过过渡段），规则 6 改「链到论点起始段落、清单是
  // 索引不是作业范围」。
  outline:      { label: "大纲",       prompt: "Outline the main content of the page in Markdown. Strict rules:\n1. One heading per line, using ## / ### / #### for nesting depth (max 3 levels, start at ##, never use #).\n2. Under each heading, write an unordered list (each line starting with \"- \") summarizing that section. Keep the outline high-level: at most 2-5 bullets per section; one bullet may summarize several consecutive paragraphs — merge related paragraphs and skip transitional or repetitive ones. This is a table of contents with brief notes, not a paragraph-by-paragraph retelling.\n3. Do not use code blocks, tables, or extra explanatory text.\n4. Two anchor lists are provided below (heading anchors, paragraph anchors). Use ONLY anchor ids copied exactly from them — never invent or modify an id. If a list is empty, skip the rule that needs it.\n5. EVERY heading line must be a Markdown link [heading](#id): use the heading anchor whose text corresponds to that section (match by meaning, not by wording); if none fits, use the paragraph anchor whose content starts that section. Write each heading in your own words — a Chinese translation or summary, never a copy of the original heading text. Only the id comes from a list.\n6. Link each bullet to the paragraph anchor where that point begins: - [bullet text](#ws-par-12). Keep the bullet text your own Chinese summary, never source wording. Multiple bullets may share one anchor, and you may ignore anchors you don't need — never create extra bullets just to use up anchors. Leave a bullet unlinked only when no paragraph anchor fits at all.\nExample heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)\nExample bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)\nIf the page is short enough to fit in one paragraph, keep the headings only.\nHeading anchors (format: id | level | heading text):\n{{headings}}\nParagraph anchors (format: id | first characters of the paragraph):\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}", outputType: "outline", enabled: true },
};

const LEGACY_TYPE = { summary: "rich_text", keypoints: "rich_text", tags: "text", outline: "markdown" };
const KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_FIELDS = 12, MAX_PROMPT = 2000, MAX_LABEL = 30;

export function sanitizeFields(input, existing = null) {
  const src = input && typeof input === "object" ? input : {};
  const base = existing && typeof existing === "object" && Object.keys(existing).length ? existing : DEFAULT_FIELDS;
  const out = {};
  for (const [key, def] of Object.entries(src)) {
    if (Object.keys(out).length >= MAX_FIELDS) break;
    if (!KEY_RE.test(key)) continue;
    const d = def && typeof def === "object" ? def : {};
    const prompt = typeof d.prompt === "string" ? d.prompt.trim() : "";
    if (!prompt) continue;
    const cur = (existing && existing[key]) || DEFAULT_FIELDS[key];
    // 类型回退优先级：存量 store 值 → 旧键迁移映射 → 新默认字段定义 → markdown
    const fallback = (existing?.[key]?.outputType) || LEGACY_TYPE[key] || DEFAULT_FIELDS[key]?.outputType || "markdown";
    out[key] = {
      label: (typeof d.label === "string" && d.label.trim() ? d.label.trim() : (cur?.label || key)).slice(0, MAX_LABEL),
      prompt: prompt.slice(0, MAX_PROMPT),
      outputType: FIELD_TYPES.includes(d.outputType) ? d.outputType : fallback,
      enabled: typeof d.enabled === "boolean" ? d.enabled : (cur ? cur.enabled : true),
    };
  }
  // 未提供字段 → 保留既有（PUT 只改 LLM key 时不丢用户字段）；全空 → 默认种子
  return Object.keys(out).length ? out : JSON.parse(JSON.stringify(base));
}

export function safeParseFields(input) {
  if (typeof input === "string") {
    try { return sanitizeFields(JSON.parse(input)); } catch { return JSON.parse(JSON.stringify(DEFAULT_FIELDS)); }
  }
  if (input && typeof input === "object") return sanitizeFields(input);
  return JSON.parse(JSON.stringify(DEFAULT_FIELDS));
}

export class SettingsValidationError extends Error {}

export function resolveSettingsUpdate(existing, body) {
  const llmApiBase = body.llmApiBase !== undefined ? String(body.llmApiBase) : (existing?.llm_api_base || "");
  if (llmApiBase !== "") {
    let u;
    try { u = new URL(llmApiBase); } catch { throw new SettingsValidationError("API Base URL 无效"); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new SettingsValidationError("API Base URL 必须是 http(s)");
  }
  const llmApiKey = body.llmApiKey !== undefined && body.llmApiKey !== ""
    ? String(body.llmApiKey)
    : (existing?.llm_api_key || "");
  const llmModel = body.llmModel !== undefined ? String(body.llmModel) : (existing?.llm_model || "");
  const baseFields = existing?.fields ? safeParseFields(existing.fields) : DEFAULT_FIELDS;
  const fields = sanitizeFields(body.fields, baseFields);
  return { llm_api_base: llmApiBase, llm_api_key: llmApiKey, llm_model: llmModel, fields };
}

export async function handleGetSettings(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireUser(request, env);
  if (!gate.ok) return gate.response;
  const row = await getUserSettingsRow(env, gate.user.id);
  const fields = row?.fields ? safeParseFields(row.fields) : DEFAULT_FIELDS;
  return jsonResponse({
    success: true,
    settings: {
      llmApiBase: row?.llm_api_base || "",
      llmModel: row?.llm_model || "",
      hasApiKey: Boolean(row?.llm_api_key),
      globalLlmConfigured: Boolean(env.LLM_API_BASE && env.LLM_API_KEY && env.LLM_MODEL),
      fields,
    },
  });
}

export async function handlePutSettings(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireUser(request, env);
  if (!gate.ok) return gate.response;
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
  const existing = await getUserSettingsRow(env, gate.user.id);
  let next;
  try { next = resolveSettingsUpdate(existing, data || {}); }
  catch (e) { if (e instanceof SettingsValidationError) return jsonResponse({ error: e.message }, 400); throw e; }
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, llm_api_base, llm_api_key, llm_model, fields, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       llm_api_base = excluded.llm_api_base,
       llm_api_key = excluded.llm_api_key,
       llm_model = excluded.llm_model,
       fields = excluded.fields,
       updated_at = excluded.updated_at`
  ).bind(gate.user.id, next.llm_api_base, next.llm_api_key, next.llm_model, JSON.stringify(next.fields), new Date().toISOString()).run();
  return jsonResponse({
    success: true,
    settings: {
      llmApiBase: next.llm_api_base,
      llmModel: next.llm_model,
      hasApiKey: Boolean(next.llm_api_key),
      globalLlmConfigured: Boolean(env.LLM_API_BASE && env.LLM_API_KEY && env.LLM_MODEL),
      fields: next.fields,
    },
  });
}

/**
 * POST /api/me/llm-test — 测试 LLM 连接（options 页「测试连接」按钮）。
 * 用表单值（缺省回落已存配置 / 全局 env）发一条最小 chat 请求（prompt "ping"），
 * 返回 { success: true } 或 { success: false, error }——不展示对话内容，
 * "测试成功" = 端点接受 base/key/model 且返回了合法 chat 响应（含 content）。
 */
export async function handleLlmTest(request, env) {
  let userId = null;
  if (isMultiUserEnabled(env)) {
    const gate = await requireUser(request, env);
    if (!gate.ok) return gate.response;
    userId = gate.user.id;
  }
  let data = {};
  try { data = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
  const stored = userId !== null ? await getUserSettingsRow(env, userId) : null;
  const callerBase = String(data.llmApiBase || "").trim();
  const callerModel = String(data.llmModel || "").trim();
  const callerKey = String(data.llmApiKey || "").trim();
  const storedBase = stored?.llm_api_base || "";
  const storedModel = stored?.llm_model || "";
  const storedKey = stored?.llm_api_key || "";
  // 安全：调用方/存量提供了 base 或 model → 视为"自配端点"，key 必须同源（调用方或存量）；
  // 绝不把全局 env.LLM_API_KEY 附带到调用方指定的 base（否则攻击者可自填 base 窃取 key）。
  // 仅当调用方/存量都没给端点时，才全走全局 env（base+model+key 一致组合）。
  const own = callerBase || callerModel || storedBase || storedModel;
  const base = own ? (callerBase || storedBase) : env.LLM_API_BASE;
  const model = own ? (callerModel || storedModel) : env.LLM_MODEL;
  const key = own ? (callerKey || storedKey) : env.LLM_API_KEY;
  if (!base || !model || !key) {
    return jsonResponse({ success: false, error: LLM_INCOMPLETE }, 200);
  }
  return runLlmTest(base, model, key);
}

// 发一条最小 chat 请求（prompt "ping"，20s 超时）验证配置，不展示对话内容
async function runLlmTest(base, model, key) {
  try {
    await callChat(base, key, model, [{ role: "user", content: "ping" }], { timeoutMs: 20000 });
    return jsonResponse({ success: true, message: "连接成功" }, 200); // callChat 已保证返回 string content
  } catch (e) {
    return jsonResponse({ success: false, error: e.message }, 200);
  }
}
