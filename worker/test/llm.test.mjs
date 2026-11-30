// worker/test/llm.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, buildPrompt, summarizeFields, schemaFor, parseFieldValue, callChat, chatHeaders, shapeHint, fieldMessages, OPENCODE_AI_HOST } from "../src/llm.js";
import fs from "node:fs";

test("shapeHint: 字符串 schema → 反复述指令（不复述原文）；结构化 schema → JSON shape", () => {
  assert.ok(shapeHint({ type: "string" }).includes("不要逐字复述"), "字符串类要求不复述原文");
  assert.ok(shapeHint({ type: "string" }).includes("不要 JSON"), "字符串类保留防 JSON 包装提示");
  assert.ok(!shapeHint({ type: "string" }).includes("Output JSON shape"), "字符串类不提示 JSON shape");
  assert.ok(shapeHint({ type: "array", items: { type: "string" } }).includes("Output JSON shape"), "结构化类仍用 JSON shape");
});

test("fieldMessages: 字符串 schema 用干净 system prompt（摘除结构化抽取框架）；结构化 schema 用 SYSTEM_STRUCTURED", () => {
  const s = fieldMessages("总结 {{content}}", { type: "string" });
  assert.equal(s[0].role, "system");
  assert.ok(!s[0].content.includes("extract structured data"), "字符串字段不再用结构化抽取框架");
  assert.ok(!s[0].content.includes("JSON object"), "字符串字段不再要求 JSON object（与 shapeHint 矛盾消除）");
  assert.ok(s[0].content.includes("Do NOT copy or reproduce"), "字符串字段要求不复述原文");
  assert.ok(!s[1].content.includes("Output JSON shape"), "字符串字段 user 不再提示 JSON shape");
  assert.ok(s[1].content.includes("不要逐字复述"), "字符串字段 user 含反复述约束");
  const o = fieldMessages("要点 {{content}}", schemaFor("bullet_list"));
  assert.ok(o[0].content.includes("structured data"), "结构化字段仍用 SYSTEM_STRUCTURED");
  assert.ok(o[1].content.includes("Output JSON shape"), "结构化字段 user 含 JSON shape");
  // 2026-09-10：大纲降为 Markdown 字符串后走字符串类框架（不再被当结构化抽取）
  const ol = fieldMessages("大纲 {{content}}", schemaFor("outline"));
  assert.ok(!ol[0].content.includes("structured data"), "大纲改用字符串类 system prompt");
  assert.ok(ol[1].content.includes("不要逐字复述"), "大纲 user 含反复述约束");
});

test("fieldMessages: hard=true 降级硬约束仅追加到结构化字段", () => {
  const hard = fieldMessages("关键观点 {{content}}", { type: "array", items: { type: "string" } }, true);
  assert.ok(hard[1].content.includes("只输出一个符合上述 JSON shape 的 JSON 值本身"), "降级硬约束已追加");
  const s = fieldMessages("总结 {{content}}", { type: "string" }, true);
  assert.ok(!s[1].content.includes("只输出一个符合"), "字符串字段不追加结构化硬约束");
});

test("callChat: base 已含 /chat/completions 时不重复拼接（兼容两种填法）", async () => {
  const orig = global.fetch;
  let captured = null;
  global.fetch = async (url, init) => {
    captured = String(url);
    return { ok: true, json: async () => ({ choices: [{ message: { content: "x" } }] }) };
  };
  try {
    await callChat("https://api.openai.com/v1/chat/completions", "k", "m", [{ role: "user", content: "x" }]);
    assert.equal(captured, "https://api.openai.com/v1/chat/completions", "base 已含端点 → 不重复拼接");
    await callChat("https://api.openai.com/v1", "k", "m", [{ role: "user", content: "x" }]);
    assert.equal(captured, "https://api.openai.com/v1/chat/completions", "base 为根地址 → 自动追加");
    await callChat("https://api.openai.com/v1/", "k", "m", [{ role: "user", content: "x" }]);
    assert.equal(captured, "https://api.openai.com/v1/chat/completions", "尾斜杠 → 去斜杠后追加");
  } finally {
    global.fetch = orig;
  }
});

test("callChat: 超时中止 → 抛 LLM 请求超时（不挂起）", async () => {
  const orig = global.fetch;
  // mock fetch 永不 resolve，但尊重 AbortSignal：abort 时以 AbortError reject（模拟真实超时）
  global.fetch = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => {
      const e = new Error("aborted"); e.name = "AbortError"; reject(e);
    });
  });
  try {
    await assert.rejects(
      callChat("https://llm/v1", "k", "m", [{ role: "user", content: "x" }], { timeoutMs: 50 }),
      /超时/
    );
  } finally {
    global.fetch = orig;
  }
});

test("resolveConfig: 用户 key 优先 → 全局 env → Workers AI → null", () => {
  const user = { llm_api_base: "https://u/v1", llm_api_key: "uk", llm_model: "um" };
  const env = { LLM_API_BASE: "https://g/v1", LLM_API_KEY: "gk", LLM_MODEL: "gm" };
  assert.deepEqual(resolveConfig(env, user), { kind: "openai", base: "https://u/v1", key: "uk", model: "um" });
  assert.deepEqual(resolveConfig(env, null), { kind: "openai", base: "https://g/v1", key: "gk", model: "gm" });
  assert.deepEqual(resolveConfig({ AI: {} }, null), { kind: "workers-ai", model: "@cf/meta/llama-3.1-8b-instruct" });
  assert.equal(resolveConfig({}, null), null);
  // 用户只配 key → base/model 回退全局
  const partial = resolveConfig(env, { llm_api_base: "", llm_api_key: "uk", llm_model: "" });
  assert.equal(partial.base, "https://g/v1");
  assert.equal(partial.key, "uk");
  assert.equal(partial.model, "gm");
});

test("buildPrompt: 替换 {{content}}", () => {
  assert.equal(buildPrompt("总结：{{content}}", "正文"), "总结：正文");
});

test("buildPrompt: prompt 无 {{content}} 占位符 → 末尾追加页面内容（2026-08-10 回归：预设字段缺占位符导致 LLM 收不到正文）", () => {
  assert.equal(buildPrompt("a summary of the page in Chinese.", "正文"), "a summary of the page in Chinese.\n\n正文");
  assert.equal(buildPrompt("", "正文"), "\n\n正文", "空 prompt 也追加内容");
});

test("schemaFor: 各类型生成正确 schema", () => {
  assert.deepEqual(schemaFor("rich_text"), { type: "string" });
  assert.equal(schemaFor("bullet_list").type, "object");
  assert.equal(schemaFor("bullet_list").properties.result.items.type, "string");
  // 2026-09-10：大纲降为 Markdown 字符串，不再有递归 $defs/$ref
  assert.deepEqual(schemaFor("outline"), { type: "string" });
  assert.equal(schemaFor("task_list").properties.result.items.type, "object");
  assert.equal(schemaFor("table").properties.columns.type, "array");
  assert.deepEqual(schemaFor("quote_list").properties.result.items.required, ["quote", "reason"]);
  assert.deepEqual(schemaFor("unknown"), { type: "string" }, "未知类型回退字符串");
});

test("schemaFor: 结构化 root 包成 object（strict json_schema 合法；root 数组会被 400 拒绝）", () => {
  for (const t of ["bullet_list", "task_list", "quote_list"]) {
    const sch = schemaFor(t);
    assert.equal(sch.type, "object", `${t} root 为 object`);
    assert.deepEqual(Object.keys(sch.properties), ["result"], `${t} 单一 result 属性`);
    assert.equal(sch.additionalProperties, false, `${t} additionalProperties:false`);
    assert.deepEqual(sch.required, ["result"], `${t} required 声明`);
  }
  assert.equal(schemaFor("bullet_list").properties.result.type, "array");
  assert.equal(schemaFor("task_list").properties.result.items.type, "object");
  assert.equal(schemaFor("quote_list").properties.result.items.required.join(","), "quote,reason");
  assert.equal(schemaFor("table").type, "object", "table 原本就是 object");
});

test("parseFieldValue: 字符串类剥围栏/JSON字符串；结构化类按类型校验；畸形回退", () => {
  assert.equal(parseFieldValue("rich_text", "hello"), "hello");
  assert.equal(parseFieldValue("rich_text", '"hello"'), "hello", "JSON 字符串解包");
  assert.equal(parseFieldValue("rich_text", "```\nhello\n```"), "hello", "剥代码围栏");
  assert.deepEqual(parseFieldValue("bullet_list", '["a","b"]'), ["a", "b"]);
  assert.deepEqual(parseFieldValue("bullet_list", "not json"), { error: "解析失败" });
  assert.deepEqual(parseFieldValue("task_list", '[{"text":"a","done":true}]'), [{ text: "a", done: true }]);
  assert.equal(parseFieldValue("table", '{"columns":["x"],"rows":[["1"]]}').columns[0], "x");
  assert.equal(parseFieldValue("quote_list", '[{"quote":"q","reason":"r"}]')[0].reason, "r");
});

test("parseFieldValue: 字符串类收到 JSON 对象/数组 → 提取可读文本而非原始 JSON", () => {
  // 用户实测：自定义字段（label「新字段」）prompt 让模型返回 JSON 数组，被原样渲染
  assert.equal(parseFieldValue("rich_text", '{"type":"essay"}'), "essay", "单对象取首个字符串值");
  assert.equal(
    parseFieldValue("text", '[{"type":"essay"},{"type":"emulative envy"},{"type":"web_summary"}]'),
    "essay\nemulative envy\nweb_summary",
    "对象数组逐项取字符串值并换行"
  );
  assert.equal(parseFieldValue("rich_text", '"hello"'), "hello", "JSON 字符串仍解包");
  assert.equal(parseFieldValue("rich_text", "plain text"), "plain text", "非 JSON 原样返回");
  assert.equal(parseFieldValue("bullet_list", '[{"type":"essay"},{"type":"web_summary"}]')[0], "essay", "bullet_list 元素为对象时取可读值而非 [object Object]");
});

test("parseFieldValue: 结构化字段接受 {result:[...]} 包裹 / 任意键包裹 / 裸数组", () => {
  assert.deepEqual(parseFieldValue("bullet_list", '{"result":["a","b"]}'), ["a", "b"], "objectRoot 包裹的 result 解包");
  assert.deepEqual(parseFieldValue("bullet_list", '{"key_points":["a","b"]}'), ["a", "b"], "字段名包裹的对象容错解包");
  assert.deepEqual(parseFieldValue("bullet_list", '["a","b"]'), ["a", "b"], "裸数组仍兼容");
  assert.deepEqual(parseFieldValue("outline", '{"result":[{"title":"A","children":[]}]}'), [{ title: "A", children: [] }], "outline result 解包");
  assert.deepEqual(parseFieldValue("task_list", '{"result":[{"text":"a","done":true}]}'), [{ text: "a", done: true }], "task_list result 解包");
});

test("parseFieldValue: bullet_list 降级模式容忍 markdown 要点（- / * / 数字）", () => {
  assert.deepEqual(parseFieldValue("bullet_list", "- 一\n- 二"), ["一", "二"], "短横线要点");
  assert.deepEqual(parseFieldValue("bullet_list", "* 一\n* 二"), ["一", "二"], "星号要点");
  assert.deepEqual(parseFieldValue("bullet_list", "1. 一\n2. 二"), ["一", "二"], "数字要点");
  assert.deepEqual(parseFieldValue("bullet_list", "普通的一句话"), { error: "解析失败" }, "非列表文本不误转");
});

test("parseFieldValue: bullet_list 容忍尾部说明行 / 双重 JSON 编码 / result 换行字符串", () => {
  assert.deepEqual(parseFieldValue("bullet_list", "- 一\n- 二\n（以上 3 条）"), ["一", "二"], "要点后跟说明行");
  const dbl = JSON.stringify(JSON.stringify(["一", "二"])); // '"["一","二"]"' 数组被再包一层 JSON 字符串
  assert.deepEqual(parseFieldValue("bullet_list", dbl), ["一", "二"], "双重 JSON 编码解包（数组字符串再解析）");
  assert.deepEqual(parseFieldValue("bullet_list", '{"result":"一\\n二"}'), ["一", "二"], "result 为换行字符串按行拆分");
});

test("callStructured: json_schema 400 → 降级 json_object 重试（DeepSeek/Qwen 路径）", async () => {
  const orig = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.response_format && body.response_format.type === "json_schema") {
      return { ok: false, status: 400, text: async () => "json_schema not supported" };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"result":["一","二"]}' } }] }) };
  };
  try {
    const r = await summarizeFields({}, { llm_api_base: "https://x/v1", llm_api_key: "k", llm_model: "m", fields: {
      k: { label: "K", prompt: "提炼 3-5 条关键观点：\n\n{{content}}", outputType: "bullet_list", enabled: true } } }, "abc");
    assert.deepEqual(r.fields.k, ["一", "二"], "json_object 降级响应解析成功");
    assert.equal(calls.length, 2, "json_schema 400 → json_object 重试");
    assert.equal(calls[1].response_format.type, "json_object", "第二次请求用 json_object 模式");
  } finally { global.fetch = orig; }
});

// ---- F38 opencode 会话头（2026-09-18，与扩展 llm-http.js 同源；F51 拆分后路径见 extension/modules.json）----
// opencode.ai/zen（Go 订阅端点，错误里的 "Console Go"）自 2026-09-06 起要求每个推理请求带
// x-opencode-session（每条会话一个稳定 id），缺失即 400 MissingSessionID。worker 侧的
// /api/me/llm-test 与 /api/summarize 走同一条 callChat 路径，同样要带。
test("chatHeaders: opencode.ai 端点补 x-opencode-session，其余端点（含后缀伪装）不补", () => {
  const sent = chatHeaders("https://opencode.ai/zen/go/v1", "k", "conv-1");
  assert.equal(sent["x-opencode-session"], "conv-1", "调用方给的会话 id 原样上行");
  assert.equal(sent.Authorization, "Bearer k", "鉴权头不受影响");
  assert.ok(chatHeaders("https://opencode.ai/zen/v1", "k")["x-opencode-session"], "缺省会话 id 也要补上（缺头 = 硬 400）");
  for (const base of ["https://api.example.com/v1", "https://opencode.ai.evil.com/v1", "https://notopencode.ai/v1"]) {
    assert.equal("x-opencode-session" in chatHeaders(base, "k", "conv-1"), false, `${base} 不注入（别把会话 id 送给第三方）`);
  }
});

test("callChat: opencode 端点带会话头；一次总结内的降级链共用一个会话 id", async () => {
  const orig = global.fetch;
  const headers = [];
  global.fetch = async (url, init) => {
    headers.push(init.headers);
    const body = JSON.parse(init.body);
    if (body.response_format && body.response_format.type === "json_schema") {
      return { ok: false, status: 400, text: async () => "json_schema not supported" };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"result":["一"]}' } }] }) };
  };
  try {
    await callChat("https://opencode.ai/zen/go/v1", "k", "m", [{ role: "user", content: "ping" }]);
    assert.ok(headers[0]["x-opencode-session"], "测试连接（/api/me/llm-test）同样带会话头");
    headers.length = 0;
    await summarizeFields({}, { llm_api_base: "https://opencode.ai/zen/go/v1", llm_api_key: "k", llm_model: "m", fields: {
      k: { label: "K", prompt: "提炼 3-5 条关键观点：\n\n{{content}}", outputType: "bullet_list", enabled: true } } }, "abc");
    assert.equal(headers.length, 2, "json_schema 400 → json_object 重试");
    const ids = headers.map((h) => h["x-opencode-session"]);
    assert.ok(ids[0] && ids[1], "两次请求都带会话头");
    assert.equal(new Set(ids).size, 1, "同一次总结的两次请求共用同一会话 id（同一条对话）");
    headers.length = 0;
    await callChat("https://api.example.com/v1", "k", "m", [{ role: "user", content: "ping" }]);
    assert.equal("x-opencode-session" in headers[0], false, "其它端点不注入（用户自建端点不认识该头）");
  } finally { global.fetch = orig; }
});

test("F38 跨端同源守卫：扩展侧注入同名会话头 + 主机判定逐字一致", () => {
  // F51 起扩展侧拆为 llm-config/prompt/http/parse/api，opencode 会话头在 llm-http.js（清单见 extension/modules.json）
  const src = fs.readFileSync(new URL("../../extension/llm-http.js", import.meta.url), "utf8");
  assert.ok(src.includes("x-opencode-session"), "扩展侧注入同名会话头（改名单边改会 400）");
  assert.ok(src.includes(String(OPENCODE_AI_HOST)), "两镜像的主机判定正则逐字一致");
});

test("summarizeFields: 新契约返回 {fields, formats, labels}；每字段一次全量调用；禁用字段跳过", async () => {
  let calls = 0;
  const fakeCall = async (prompt, schema) => { calls++; return `"out:${prompt.length}"`; };
  const settings = { fields: {
    summary:   { label: "摘要",     prompt: "S {{content}}", outputType: "rich_text",   enabled: true },
    key_points:{ label: "关键观点", prompt: "K {{content}}", outputType: "bullet_list", enabled: false },
  } };
  const one = await summarizeFields({}, settings, "abc", { call: fakeCall });
  assert.equal(one.fields.summary, "out:5", "rich_text 返回字符串");
  assert.equal("key_points" in one.fields, false, "禁用字段不产出");
  assert.equal(one.formats.summary, "rich_text");
  assert.equal(one.labels.summary, "摘要");
  assert.equal(calls, 1);
});

test("summarizeFields: 全文一次发送——bullet_list 单次调用解析出数组（不分块）", async () => {
  let calls = 0;
  const fakeCall = async (prompt, schema) => { calls++; return '["p:一","p:二"]'; };
  const settings = { fields: {
    k: { label: "K", prompt: "K {{content}}", outputType: "bullet_list", enabled: true },
  } };
  const r = await summarizeFields({}, settings, "很长很长的全文，只发一次", { call: fakeCall });
  assert.deepEqual(r.fields.k, ["p:一", "p:二"], "单次调用解析出数组");
  assert.equal(calls, 1, "全文一次发送，仅一次调用");
});

test("summarizeFields: 字段结果键按声明顺序，即使注入 call 乱序完成", async () => {
  // 声明顺序 a→b→z；fake call 让 z 最快、a 最慢完成（乱序解析）
  const fakeCall = async (prompt, schema) => {
    const ms = prompt.includes("A") ? 40 : prompt.includes("B") ? 20 : 1;
    await new Promise(r => setTimeout(r, ms));
    return '"v"';
  };
  const settings = { fields: {
    a: { label: "A", prompt: "A {{content}}", outputType: "rich_text", enabled: true },
    b: { label: "B", prompt: "B {{content}}", outputType: "rich_text", enabled: true },
    z: { label: "Z", prompt: "Z {{content}}", outputType: "rich_text", enabled: true },
  } };
  const r = await summarizeFields({}, settings, "x", { call: fakeCall });
  assert.deepEqual(Object.keys(r.fields), ["a", "b", "z"], "fields 键序 = 设置声明顺序（非 LLM 完成顺序）");
  assert.equal(r.fields.a, "v");
  assert.equal(r.fields.z, "v");
});

test("summarizeFields: 未配置 → null", async () => {
  const r = await summarizeFields({}, null, "abc", { call: async () => "x" });
  assert.equal(r, null);
});

// ---- 2026-09-10：大纲 Markdown 契约 + 宽容解析 ----
test("parseFieldValue: 大纲为 Markdown 字符串时原样透传，数组旧契约仍按树形接受", () => {
  const MD = "## 第一节\n- 本节小结\n### 子节\n- 子节小结";
  assert.equal(parseFieldValue("outline", MD), MD, "Markdown 原样返回（不 JSON.parse）");
  assert.deepEqual(
    parseFieldValue("outline", '[{"title":"A","children":[{"title":"B","children":[]}]}]'),
    [{ title: "A", children: [{ title: "B", children: [] }] }],
    "旧 {title,children} 数组仍走树形契约"
  );
  assert.equal(parseFieldValue("outline", ""), "", "空数组 → 空串（渲染为空而非 [object]）");
  assert.deepEqual(parseFieldValue("outline", "[]"), "");
});

test("parseFieldValue: 大纲里的链接/方括号内容不被误判成旧树形", () => {
  const MD = "## 标题\n- 见 [原文](https://example.com/a)\n- 区间 [1, 2] 的取值";
  assert.equal(parseFieldValue("outline", MD), MD, "含链接/方括号的 Markdown 原样保留");
});

test("parseFieldValue: 宽容解析——围栏外有前言/后记、裸换行、尾随逗号", () => {
  assert.deepEqual(parseFieldValue("bullet_list", '好的：\n```json\n["a","b"]\n```'), ["a", "b"], "前言+围栏");
  assert.deepEqual(parseFieldValue("bullet_list", '["a","b",]'), ["a", "b"], "尾随逗号");
  // 结构化字段里字符串内的裸换行同样补转义（与尾随逗号一并清理）
  assert.deepEqual(parseFieldValue("bullet_list", '["a\nb",]'), ["a\nb"], "裸换行补转义");
});

// F36：{{headings}}/{{paragraphs}}（锚点清单）worker 端拿不到——剥离防占位符字面量漏进 prompt、防死锚点
test("buildPrompt: 剥离 {{headings}} 与 {{paragraphs}}（worker 无页面上下文，规则 4 兜底输出无链接大纲）", () => {
  const p = "Outline.\nAnchor list:\n{{headings}}\nParagraph list:\n{{paragraphs}}\nReply in Chinese.\n\n{{content}}";
  const out = buildPrompt(p, "正文");
  assert.ok(!out.includes("{{headings}}"), "占位符字面量不残留");
  assert.ok(!out.includes("{{paragraphs}}"), "段落占位符字面量不残留（迭代三）");
  assert.ok(out.endsWith("正文"), "{{content}} 仍正常替换");
});
