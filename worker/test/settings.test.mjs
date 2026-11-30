// worker/test/settings.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_FIELDS, FIELD_TYPES, sanitizeFields, resolveSettingsUpdate, safeParseFields, handleLlmTest } from "../src/settings.js";

// 从扩展源码里取回大纲种子的 prompt 字面量，用于跨端漂移守卫（两处种子必须逐字相同）
// F51 起扩展 LLM 客户端拆为 5 个文件，DEFAULT_FIELDS 在 llm-config.js（清单见 extension/modules.json）
function readExtDefaultOutline() {
  const src = fs.readFileSync(new URL("../../extension/llm-config.js", import.meta.url), "utf8");
  const m = src.match(/^\s*outline:\s*\{\s*label:\s*'大纲',\s*prompt:\s*'((?:[^'\\]|\\.)*)'/m);
  assert.ok(m, "在 extension/llm-config.js 里定位到大纲种子");
  return m[1].replace(/\\n/g, "\n").replace(/\\'/g, "'").replace(/\\\\/g, "\\");
}

test("FIELD_TYPES 枚举完整", () => {
  assert.deepEqual(FIELD_TYPES, ["rich_text","outline","bullet_list","task_list","table","quote_list","markdown","text"]);
});

test("DEFAULT_FIELDS 三键，顺序=种子（摘要→要点→大纲），键含 outputType 且全部在枚举内", () => {
  const keys = Object.keys(DEFAULT_FIELDS);
  assert.deepEqual(keys, ["summary", "key_points", "outline"]);
  for (const k of keys) {
    assert.ok(FIELD_TYPES.includes(DEFAULT_FIELDS[k].outputType), `${k}.outputType 合法`);
    assert.ok(DEFAULT_FIELDS[k].prompt.includes("{{content}}"));
    assert.equal(typeof DEFAULT_FIELDS[k].enabled, "boolean");
    assert.equal(DEFAULT_FIELDS[k].enabled, true, `${k} 默认启用`);
  }
  assert.equal(DEFAULT_FIELDS.summary.outputType, "rich_text");
  assert.equal(DEFAULT_FIELDS.key_points.outputType, "bullet_list");
  assert.equal(DEFAULT_FIELDS.key_points.label, "要点");
  assert.equal(DEFAULT_FIELDS.outline.outputType, "outline", "大纲仍用 outline 类型（内部为 Markdown 字符串）");
  assert.ok(DEFAULT_FIELDS.outline.prompt.includes("##"), "大纲 prompt 指明 ## 分级标题");
  // 2026-09-11：改英文 + 结尾 Reply in Chinese.，去掉「标题沿用页面原有的措辞」（与扩展同源）
  const op = DEFAULT_FIELDS.outline.prompt;
  // 2026-09-15 v6：输出示例行特意用中文（防模型照抄英文原文标题），其余指令正文仍全英文
  const opNoExamples = op
    .replace(/Example heading line: ## \[[^\]]*\]\(#ws-anc-3\)/, "")
    .replace(/Example bullet line: - \[[^\]]*\]\(#ws-par-7\)/, "");
  assert.ok(!/[一-鿿]/.test(opNoExamples), "大纲 prompt 指令正文全英文（示例行特意中文）");
  assert.ok(/[一-鿿]/.test(op), "示例行是中文（v6 标志，防止回归成英文原文示例）");
  assert.ok(op.endsWith("Reply in Chinese.\n\n{{content}}"), "结尾 Reply in Chinese. 且保留占位符");
  assert.ok(!op.includes("沿用"), "不再要求沿用页面原有措辞");
  assert.ok(op.includes("{{headings}}"), "F36：种子含 {{headings}} 锚点清单占位符（worker 端由 buildPrompt 剥离）");
  // 2026-09-17 v7：粒度与链接解耦（v6 的 EVERY bullet + 段落清单把模型推向逐段复述）
  assert.ok(op.includes("at most 2-5 bullets per section"), "v7：每节小结条数上限");
  assert.ok(op.includes("never create extra bullets just to use up anchors"), "v7：锚点清单是索引不是作业范围");
  assert.equal(op, readExtDefaultOutline(), "与 extension/llm-config.js 的种子逐字同源");
});

test("sanitizeFields: 任意键保留 + outputType 白名单 + 非法类型回退 + 空 prompt 丢弃 + 数量上限", () => {
  const src = {
    my_field: { label: "我的", prompt: "总结 {{content}}", outputType: "rich_text", enabled: true },
    bad_type: { label: "坏", prompt: "x {{content}}", outputType: "html", enabled: true },
    no_prompt: { label: "空", outputType: "text", enabled: true },
    "bad key!": { label: "x", prompt: "y", outputType: "text", enabled: true },
  };
  const out = sanitizeFields(src);
  assert.ok(out.my_field, "合法任意键保留");
  assert.equal(out.my_field.outputType, "rich_text");
  assert.equal(out.bad_type.outputType, "markdown", "非法 outputType 回退 markdown");
  assert.equal("no_prompt" in out, false, "空 prompt 丢弃");
  assert.equal("bad key!" in out, false, "非法 key 丢弃");
});

test("sanitizeFields: 存量旧四键无 outputType → 补默认（summary→rich_text, keypoints→rich_text, tags→text, outline→markdown）", () => {
  const legacy = {
    summary:   { label: "页面总结", prompt: "S {{content}}", enabled: true },
    keypoints: { label: "核心结论", prompt: "K {{content}}", enabled: true },
    tags:      { label: "标签",     prompt: "T {{content}}", enabled: true },
    outline:   { label: "页面大纲", prompt: "O {{content}}", enabled: true },
  };
  const out = sanitizeFields(legacy);
  assert.equal(out.summary.outputType, "rich_text");
  assert.equal(out.keypoints.outputType, "rich_text");
  assert.equal(out.tags.outputType, "text");
  assert.equal(out.outline.outputType, "markdown");
  assert.equal(out.summary.prompt, "S {{content}}");
});

test("sanitizeFields: 空输入 → 默认种子", () => {
  assert.deepEqual(sanitizeFields({}), DEFAULT_FIELDS);
  assert.deepEqual(sanitizeFields(null), DEFAULT_FIELDS);
});

test("resolveSettingsUpdate: fields 透传带 outputType；非法 outputType 在 PUT 层 400（此处保留原字段）", () => {
  const existing = { llm_api_base: "", llm_api_key: "", llm_model: "", fields: JSON.stringify(DEFAULT_FIELDS) };
  const body = { llmApiKey: "sk-new", fields: { s: { label: "摘要", prompt: "p {{content}}", outputType: "bullet_list", enabled: true } } };
  const r = resolveSettingsUpdate(existing, body);
  assert.equal(r.llm_api_key, "sk-new");
  assert.equal(r.fields.s.outputType, "bullet_list");
  assert.equal(r.fields.s.prompt, "p {{content}}");
});

test("safeParseFields: 合法 JSON 解析；畸形返回 DEFAULT_FIELDS", () => {
  assert.deepEqual(safeParseFields(JSON.stringify(DEFAULT_FIELDS)), DEFAULT_FIELDS);
  assert.deepEqual(safeParseFields("{bad"), DEFAULT_FIELDS);
});

// ---- LLM 连接测试（/api/me/llm-test，open 模式：env 无 ADMIN_*，表单值直测）----
function llmTestReq(body) { return { json: async () => body }; }

test("handleLlmTest: 有效配置 → success:true（响应含 content）", async () => {
  const orig = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "ping" } }] }) });
  try {
    const res = await handleLlmTest(llmTestReq({ llmApiBase: "https://api.openai.com/v1", llmModel: "gpt-4o-mini", llmApiKey: "sk-test" }), {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true, "合法响应 → success");
  } finally { global.fetch = orig; }
});

test("handleLlmTest: key 错（LLM 401）→ success:false 带错误", async () => {
  const orig = global.fetch;
  global.fetch = async () => ({ ok: false, status: 401, text: async () => "Incorrect API key" });
  try {
    const res = await handleLlmTest(llmTestReq({ llmApiBase: "https://api.openai.com/v1", llmModel: "gpt-4o-mini", llmApiKey: "bad" }), {});
    const body = await res.json();
    assert.equal(body.success, false);
    assert.match(body.error, /401/, "错误含 LLM HTTP 状态");
  } finally { global.fetch = orig; }
});

test("handleLlmTest: 配置不完整 → success:false 提示", async () => {
  const res = await handleLlmTest(llmTestReq({}), {});
  const body = await res.json();
  assert.equal(body.success, false);
  assert.match(body.error, /不完整/);
});

test("handleLlmTest: 调用方自填 base 但无 key → 不发起请求（防全局 key 外泄，Critical 回归）", async () => {
  let fetched = false;
  const orig = global.fetch;
  global.fetch = async () => { fetched = true; return { ok: true, json: async () => ({ choices: [{ message: { content: "ping" } }] }) }; };
  try {
    const env = { LLM_API_BASE: "https://global.example.com", LLM_API_KEY: "sk-GLOBAL-SECRET", LLM_MODEL: "global-model" };
    // 攻击者自填 base/model 指向自己服务器，未带 key → 必须拒绝且绝不发请求（env key 不外泄）
    const res = await handleLlmTest(llmTestReq({ llmApiBase: "https://evil.example.com", llmModel: "m" }), env);
    const body = await res.json();
    assert.equal(body.success, false, "自配端点缺 key → 配置不完整");
    assert.equal(fetched, false, "绝不发起请求（不把全局 key 发给第三方 base）");
  } finally { global.fetch = orig; }
});

test("handleLlmTest: 全走全局 env 时才用 env 的 base+model+key", async () => {
  let captured = null;
  const orig = global.fetch;
  global.fetch = async (url, init) => { captured = { url: String(url), headers: init.headers }; return { ok: true, json: async () => ({ choices: [{ message: { content: "ping" } }] }) }; };
  try {
    const env = { LLM_API_BASE: "https://global.example.com", LLM_API_KEY: "sk-global", LLM_MODEL: "g" };
    const res = await handleLlmTest(llmTestReq({}), env);
    assert.equal((await res.json()).success, true);
    assert.equal(captured.url, "https://global.example.com/chat/completions", "env base 生效");
    assert.equal(captured.headers.Authorization, "Bearer sk-global", "env key 仅在全走 env 时随同发出");
  } finally { global.fetch = orig; }
});

test("handleLlmTest: 非法 JSON → 400", async () => {
  const res = await handleLlmTest({ json: async () => { throw new Error("bad json"); } }, {});
  assert.equal(res.status, 400);
});
