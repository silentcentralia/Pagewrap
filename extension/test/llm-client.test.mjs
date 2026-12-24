// LLM 客户端单测（F51 拆分后 = llm-config/prompt/http/parse/api.js 五件套，统一经 window.LLMClient facade）：
// 方案 A 合并单次调用（全文只发一次）+ 本地配置 + 逐字段解析/降级/超时
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadLlmClient } from './setup.mjs';

function loadClient(env) {
  // 加载顺序与清单来自 modules.json（llm 组），不在测试里手写文件列表
  loadLlmClient(env);
  return env.window.LLMClient;
}

// llm-client 在 jsdom window 域内运行，产出的对象原型是 window 的 Object.prototype，
// 与 node 域字面量不同，deepStrictEqual 会因原型不一致误报——统一用 JSON 序列化比较。
const jsonEq = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));

const CFG = {
  apiBase: 'https://llm.test/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  fields: {
    summary:    { label: '摘要',     prompt: '用简洁的语言总结页面内容：\n\n{{content}}', outputType: 'rich_text',   enabled: true },
    outline:    { label: '大纲',     prompt: '列出文章结构：\n\n{{content}}',            outputType: 'outline',     enabled: true },
    key_points: { label: '关键观点', prompt: '提炼关键观点：\n\n{{content}}',            outputType: 'bullet_list', enabled: true },
  },
};

test('sanitizeFields: 空/非法输入 → 默认三字段；自定义键清洗与截断', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const def = C.sanitizeFields(null);
  assert.equal(Object.keys(def).length, 3, '空输入回退默认三字段');
  assert.equal(def.summary.outputType, 'rich_text');
  const custom = C.sanitizeFields({
    k1: { label: 'L', prompt: 'p {{content}}', outputType: 'table', enabled: false },
    'bad key': { prompt: 'x' },           // 非法 key 丢弃
    k2: { prompt: ' ' },                 // 空 prompt 丢弃
    legacy: { prompt: 'pp', enabled: true }, // 无 outputType → 旧键迁移
  });
  assert.equal(Object.keys(custom).length, 2, '非法/空项被过滤');
  assert.equal(custom.k1.outputType, 'table');
  assert.equal(custom.legacy.outputType, 'markdown', '未知键无 outputType → markdown 兜底');
  // 旧键迁移映射
  const migrated = C.sanitizeFields({ keypoints: { prompt: 'k', enabled: true } });
  assert.equal(migrated.keypoints.outputType, 'rich_text', '旧键 keypoints → rich_text');
});

test('buildChatUrl: 根地址/完整端点/尾斜杠三种填法', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  assert.equal(C.buildChatUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(C.buildChatUrl('https://api.openai.com/v1/chat/completions'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(C.buildChatUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
});

test('buildCombinedSchema: 根对象含全部启用字段 + strict 约束（outline 降为 Markdown 字符串）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = [
    { key: 'summary', outputType: 'rich_text' },
    { key: 'outline', outputType: 'outline' },
    { key: 'key_points', outputType: 'bullet_list' },
  ];
  const s = C.buildCombinedSchema(enabled);
  assert.equal(s.type, 'object');
  jsonEq(s.required, ['summary', 'outline', 'key_points']);
  assert.equal(s.additionalProperties, false, 'strict 禁额外键');
  assert.equal(s.properties.summary.type, 'string');
  jsonEq(s.properties.key_points, { type: 'array', items: { type: 'string' } });
  // 2026-09-10：大纲改为 Markdown 字符串，不再需要递归 $defs/$ref（递归结构是格式跑偏的主要来源）
  jsonEq(s.properties.outline, { type: 'string' });
  assert.equal(s.$defs, undefined, '不再注入 outline_item $defs');
});

test('buildCombinedPrompt: 全文注入一次 + 每字段一条指令（去 {{content}} 占位符）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const content = 'LONG_ARTICLE_TEXT';
  const prompt = C.buildCombinedPrompt(enabled, content);
  const occurrences = prompt.split('LONG_ARTICLE_TEXT').length - 1;
  assert.equal(occurrences, 1, '全文只注入一次');
  assert.ok(prompt.includes('- summary（摘要，文本）：用简洁的语言总结页面内容：'), 'summary 指令保留（去占位符）');
  assert.ok(!prompt.includes('{{content}}'), '字段指令内不再含占位符');
  assert.ok(prompt.includes('JSON 对象'), '明确要求输出 JSON 对象');
});

test('parseCombinedResponse: 混合字段解析 + 单字段失败只降级该字段', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const MD = '## H1\n- 本节小结\n### H2\n- 子节小结';
  const raw = JSON.stringify({
    summary: 'S',
    outline: MD,
    key_points: '该字段模型给成了字符串', // bullet_list 收到非数组字符串 → 解析失败降级
  });
  const r = C.parseCombinedResponse(enabled, raw);
  assert.equal(r.fields.summary, 'S');
  assert.equal(r.fields.outline, MD, '大纲 Markdown 原样透传，不经 JSON 解析');
  jsonEq(r.fields.key_points, { error: '解析失败' }); // 单字段失败只降级该字段
  jsonEq(r.formats, { summary: 'rich_text', outline: 'outline', key_points: 'bullet_list' });
  assert.equal(r.labels.summary, '摘要');
});

test('parseFieldValue: 大纲新契约为 Markdown 透传；旧 {title,children} 数组仍按树形接受', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const MD = '## 标题\n- 小结';
  assert.equal(C.parseFieldValue('outline', MD), MD, 'Markdown 原样返回（不 JSON.parse）');
  // 弱模型/旧调用仍回传数组时走旧树形契约，交给树形渲染器（存量分享兼容）
  jsonEq(C.parseFieldValue('outline', '[{"title":"A","children":[{"title":"B","children":[]}]}]'),
    [{ title: 'A', children: [{ title: 'B', children: [] }] }]);
  // 抢救路径传入的是 JSON 编码字符串 → 解出原文
  assert.equal(C.parseFieldValue('outline', JSON.stringify(MD)), MD);
});

test('parseCombinedResponse: 字符串字段收到 JSON 包装字符串/对象 → 优雅解包', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = [{ key: 'summary', outputType: 'rich_text', label: '摘要' }];
  // 模型把纯文本又包了一层 JSON 字符串
  assert.equal(C.parseCombinedResponse(enabled, JSON.stringify({ summary: '"S"' })).fields.summary, 'S');
  // 字符串字段收到对象 → jsonToReadable 有损降级（取首个非空字符串值）
  const obj = C.parseCombinedResponse(enabled, JSON.stringify({ summary: { text: '正文', type: 'essay' } }));
  assert.equal(obj.fields.summary, '正文');
});

test('parseCombinedResponse: bullet_list 为数组 / 换行字符串 / markdown 要点', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = [{ key: 'key_points', outputType: 'bullet_list', label: '要点' }];
  jsonEq(
    C.parseCombinedResponse(enabled, JSON.stringify({ key_points: ['a', 'b'] })).fields.key_points,
    ['a', 'b']
  );
  // 模型把数组拍平成 {result: 'a\nb'} → unwrapStructured 按行拆分
  const flat = C.parseCombinedResponse(enabled, JSON.stringify({ key_points: { result: 'a\nb' } }));
  jsonEq(flat.fields.key_points, ['a', 'b']); // 换行字符串按行拆分
  const md = C.parseCombinedResponse(enabled, JSON.stringify({ key_points: '- a\n- b\n尾部说明' }));
  jsonEq(md.fields.key_points, ['a', 'b']); // markdown 要点 + 忽略尾注
});

test('parseCombinedResponse: 顶层非 JSON（纯文本降级）→ 字符串字段取原文、结构化字段标失败', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = [
    { key: 'summary', outputType: 'rich_text', label: '摘要' },
    { key: 'outline', outputType: 'outline', label: '大纲' },
  ];
  const r = C.parseCombinedResponse(enabled, '```\nplain prose not json\n```');
  assert.equal(r.fields.summary, 'plain prose not json');
  jsonEq(r.fields.outline, { error: '解析失败' });
});

test('summarize: 单次调用（合并 schema）、Authorization 头、全文只发一次', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const content = 'FULL_TEXT_ARTICLE';
  const captured = [];
  env.window.fetch = async (url, init) => {
    captured.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T\n- 小结', key_points: ['a'] }) } }] }) };
  };
  const r = await C.summarize(CFG, content);
  assert.equal(captured.length, 1, '多字段合并为一次调用');
  const body = JSON.parse(captured[0].init.body);
  assert.equal(body.model, CFG.model);
  assert.equal(captured[0].init.headers.Authorization, 'Bearer sk-test');
  assert.ok(body.response_format.json_schema, '走 json_schema 结构化输出');
  assert.equal(body.messages.length, 2, 'system + user 两条消息');
  const occurrences = body.messages[1].content.split(content).length - 1;
  assert.equal(occurrences, 1, 'user 消息里全文只出现一次');
  // 合并 schema 含全部启用字段
  const schema = body.response_format.json_schema.schema;
  jsonEq(Object.keys(schema.properties).sort(), ['key_points', 'outline', 'summary']);
  // 解析结果
  assert.equal(r.fields.summary, 'S');
  assert.equal(r.fields.outline, '## T\n- 小结', '大纲 Markdown 原样透传');
  jsonEq(r.fields.key_points, ['a']);
});

test('summarize: 未配置 LLM → 明确报错；无启用字段 → 明确报错', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await assert.rejects(() => C.summarize({ ...CFG, apiKey: '' }, 'x'), /请在设置页配置 LLM/);
  await assert.rejects(() => C.summarize({ ...CFG, fields: { summary: { ...CFG.fields.summary, enabled: false } } }, 'x'), /没有启用的摘要字段/);
});

test('summarize: json_schema 4xx（DeepSeek/Qwen 类端点）→ 降级 json_object 成功', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  let calls = 0;
  env.window.fetch = async (url, init) => {
    calls++;
    const b = JSON.parse(init.body);
    if (b.response_format && b.response_format.type === 'json_schema') {
      return { ok: false, status: 400, json: async () => ({}), text: async () => 'bad schema' };
    }
    assert.equal(b.response_format.type, 'json_object', '降级走 json_object');
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['k'] }) } }] }) };
  };
  const r = await C.summarize(CFG, 'text');
  assert.equal(r.fields.summary, 'S');
  assert.ok(calls >= 2, '发生降级重试');
});

// ---- 端点能力探测（2026-08-20）：json_schema 被 400 拒绝后记忆，下次跳过直接 json_object ----
test('summarize: json_schema 400 → 记住端点能力 → 第二次跳过 json_schema（尝试 1/2 · JSON）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  let calls = [];
  env.window.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const b = JSON.parse(init.body);
    if (b.response_format && b.response_format.type === 'json_schema') {
      return { ok: false, status: 400, json: async () => ({}), text: async () => 'bad schema' };
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['a'] }) } }] }) };
  };
  // 第一次：完整降级链（json_schema 被拒 → json_object），并记忆端点能力
  await C.summarize(CFG, 'text');
  assert.ok(calls.some((b) => b.response_format?.type === 'json_schema'), '第一次走 json_schema');
  const caps = env.storageMap.get('llmCapabilities');
  assert.equal(caps['https://llm.test/v1|gpt-4o-mini'], true, '端点能力已记忆到本地存储（按 base|model）');
  // 第二次：跳过 json_schema 直接 json_object（尝试链减为 [json_object, plain]）
  calls = [];
  const stages = [];
  await C.summarize(CFG, 'text', { onStage: (s, d) => stages.push({ s, d }) });
  assert.equal(calls.some((b) => b.response_format?.type === 'json_schema'), false, '第二次不再发 json_schema');
  assert.equal(calls[0].response_format.type, 'json_object', '第二次从 json_object 开始');
  assert.equal(calls.length, 1, '第二次只调用一次（无降级）');
  const llmStages = stages.filter((x) => x.s === 'llm').map((x) => x.d);
  jsonEq(llmStages.map((d) => d.mode), ['json_object'], '尝试链为 [json_object]');
  assert.equal(llmStages[0].attempt, 1);
  assert.equal(llmStages[0].total, 2, '跳过 json_schema 后总模式数为 2');
});

test('summarize: 端点能力按 base|model 隔离——换模型不跳过 json_schema', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  let schemaCalls = 0;
  env.window.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.response_format?.type === 'json_schema') { schemaCalls++; return { ok: false, status: 400, json: async () => ({}), text: async () => 'x' }; }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['a'] }) } }] }) };
  };
  await C.summarize(CFG, 'text'); // 记住 https://llm.test/v1|gpt-4o-mini
  schemaCalls = 0;
  await C.summarize({ ...CFG, model: 'other-model' }, 'text'); // 换模型 → 不跳过
  assert.equal(schemaCalls, 1, '换模型仍尝试 json_schema（能力按 base|model 隔离）');
});

test('summarize: 非格式类 4xx（429 限流 / 401 鉴权）不降级重试、不记端点能力', async () => {
  // 历史缺陷：降级触发器写成 /^LLM HTTP 4/ —— 429/401 也被当成「端点拒绝 json_schema」，
  // 于是把一次限流记成「该端点不支持 json_schema」（此后永久跳过结构化输出），并把等待翻倍。
  for (const status of [429, 401, 403]) {
    const env = makeEnv({});
    const C = loadClient(env);
    const modes = [];
    env.window.fetch = async (url, init) => {
      const b = JSON.parse(init.body);
      modes.push(b.response_format ? b.response_format.type : 'none');
      return { ok: false, status, json: async () => ({}), text: async () => `err ${status}` };
    };
    await assert.rejects(() => C.summarize(CFG, 'text'), new RegExp(`LLM HTTP ${status}`));
    assert.equal(modes.length, 1, `HTTP ${status} 只发一次请求（不降级重试）`);
    assert.equal(env.storageMap.get('llmCapabilities'), undefined, `HTTP ${status} 不写端点能力记忆`);
  }
});

test('summarize: json_object 被 400 拒 → 仍降级到纯文本（格式类降级链保留）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const modes = [];
  env.window.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    modes.push(b.response_format ? b.response_format.type : 'none');
    if (b.response_format) return { ok: false, status: 400, json: async () => ({}), text: async () => 'bad response_format' };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['a'] }) } }] }) };
  };
  const r = await C.summarize(CFG, 'text');
  jsonEq(modes, ['json_schema', 'json_object', 'none'], 'json_schema → json_object → 纯文本三级降级');
  assert.equal(r.fields.summary, 'S');
});

test('summarize: 超时 → 抛「LLM 请求超时」不挂起', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  env.window.fetch = async (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  });
  await assert.rejects(() => C.summarize(CFG, 'x', { timeoutMs: 30 }), /请求超时/);
});

test('summarize: 外部 signal 取消 → 抛「已取消」（canceled 标记，区分于超时）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const ctrl = new AbortController();
  // 模拟真实 fetch 语义：signal 已中止（可能发生在 fetch 创建前，如 summarize 先 await loadCapabilities）
  // 时立即 reject；否则等 abort 事件。
  env.window.fetch = async (url, init) => new Promise((_, reject) => {
    const fail = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
    if (init.signal.aborted) { fail(); return; }
    init.signal.addEventListener('abort', fail);
  });
  const p = C.summarize(CFG, 'x', { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, (e) => {
    assert.equal(e.message, '已取消');
    assert.equal(e.canceled, true, '取消错误带 canceled 标记（popup 区分于超时）');
    return true;
  });
});

// ---- 诊断阶段回调（onStage）：pack/llm/retry/parse/done + 尝试/模式 + 耗时 ----
test('summarize: onStage 阶段序列（pack→llm→parse→done）+ 尝试/模式 + llmMs/totalMs/bytes', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const stages = [];
  env.window.fetch = async (url, init) => {
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['a'] }) } }] }) };
  };
  const r = await C.summarize(CFG, 'FULL_TEXT_ARTICLE', { onStage: (stage, detail) => stages.push({ stage, detail }) });
  assert.equal(r.fields.summary, 'S', 'onStage 不影响结果');
  jsonEq(stages.map((s) => s.stage), ['pack', 'llm', 'parse', 'done']);
  assert.equal(stages[0].detail.bytes, 'FULL_TEXT_ARTICLE'.length, 'pack 上报文本字节数');
  assert.equal(stages[0].detail.fields, 3, 'pack 上报启用字段数');
  assert.equal(stages[1].detail.attempt, 1);
  assert.equal(stages[1].detail.total, 3, '降级链共 3 种模式');
  assert.equal(stages[1].detail.mode, 'json_schema');
  assert.equal(stages[1].detail.base, CFG.apiBase);
  assert.equal(stages[1].detail.model, CFG.model);
  assert.ok(stages[3].detail.llmMs >= 0, 'done 上报 LLM 用时');
  assert.ok(stages[3].detail.totalMs >= stages[3].detail.llmMs, 'done 总用时 ≥ LLM 用时');
  assert.equal(stages[3].detail.fields, 3);
});

test('summarize: json_schema 4xx → retry 阶段 + 第二次 llm 尝试（json_object）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const stages = [];
  env.window.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.response_format && b.response_format.type === 'json_schema') {
      return { ok: false, status: 400, json: async () => ({}), text: async () => 'bad' };
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: [], key_points: ['a'] }) } }] }) };
  };
  await C.summarize(CFG, 'text', { onStage: (stage, detail) => stages.push({ stage, detail }) });
  jsonEq(stages.map((s) => s.stage), ['pack', 'llm', 'retry', 'llm', 'parse', 'done']);
  assert.equal(stages[1].detail.mode, 'json_schema');
  assert.equal(stages[1].detail.attempt, 1);
  assert.equal(stages[2].detail.from, 'json_schema');
  assert.equal(stages[2].detail.to, 'json_object');
  assert.equal(stages[3].detail.mode, 'json_object');
  assert.equal(stages[3].detail.attempt, 2);
});

test('testConnection: 发最小 ping 请求，成功返回 true；未配置报错', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  env.window.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    assert.equal(b.messages[1].content, 'ping');
    assert.equal(b.response_format, undefined, '测试连接不带 response_format');
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  assert.equal(await C.testConnection(CFG), true);
  await assert.rejects(() => C.testConnection({ apiBase: '', apiKey: '', model: '' }), /请先填写/);
});

test('loadConfig/saveConfig: chrome.storage.local 读写 llm 键（本地存储，不依赖 worker）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await C.saveConfig({ apiBase: ' https://a/v1 ', apiKey: ' sk ', model: ' m ', fields: CFG.fields });
  const got = await C.loadConfig();
  assert.equal(got.apiBase, 'https://a/v1', 'apiBase 去空白');
  assert.equal(got.apiKey, ' sk ', 'apiKey 原样保留');
  assert.equal(got.model, 'm');
  assert.equal(got.fields.summary.outputType, 'rich_text');
  assert.equal(env.storageMap.get('llm').apiKey, ' sk ', '明文 key 存本地 storage');
});

// ---- 2026-09-11：大纲提示词改英文后的一次性迁移（存量用户否则永远看不到新默认值）----
test('迁移前置：LEGACY_OUTLINE_PROMPT 就是上一版发出去的那串（改坏它迁移会静默失效）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const L = C.LEGACY_OUTLINE_PROMPT;
  assert.equal(L.length, 201, '运行时长度与上一版种子一致（源码字面量 207 字符，含 6 个 \\n 转义）');
  assert.ok(L.startsWith('忽略页面无关元素，用 Markdown 输出页面主要内容的大纲'), '开头与上一版一致');
  assert.ok(L.includes('标题沿用页面原有的措辞'), '含被去掉的那句——它正是旧种子的标志');
  assert.ok(L.endsWith('{{content}}'), '结尾保留占位符');
  assert.notEqual(L, C.DEFAULT_FIELDS.outline.prompt, '新旧种子不同，迁移才有意义');
});

test('迁移：存量「未改过」的大纲提示词 → 换成新英文种子并写回本地', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    summary: { label: '摘要', prompt: 'sp {{content}}', outputType: 'rich_text', enabled: true },
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '未改过的旧默认 → 换成新种子');
  assert.equal(cfg.fields.summary.prompt, 'sp {{content}}', '其它字段一字不动');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '迁移结果写回本地');
});

test('迁移：用户自己改过的大纲提示词 → 不覆盖、也不写回', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: '我的自定义大纲 {{content}}', outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, '我的自定义大纲 {{content}}', '自定义提示词不被迁移覆盖');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, '我的自定义大纲 {{content}}', '也不写回');
});

// ---- 2026-10-11：任务列表提示词重写（旧版只写「提取明确动作」，把页面边角内容当成任务）----
test('F59 前置：LEGACY_TASK_LIST_PROMPT 就是上一版发出去的那串（改坏它迁移会静默失效）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const L = C.LEGACY_TASK_LIST_PROMPT;
  assert.ok(L.startsWith('List the concrete, actionable steps this page suggests.'), '开头与上一版一致');
  assert.ok(L.includes('Keep only explicit actions'), '含「只保留明确动作」那句——它正是旧串的标志，也是把订阅/关注选成任务的原因');
  assert.ok(L.endsWith('Reply in Chinese.\n\n{{content}}'), '结尾保留占位符');
  assert.notEqual(L, C.TASK_LIST_PROMPT, '新旧提示词不同，迁移才有意义');
});

test('F59 新任务列表提示词：限定来源 + 排除页面边角内容 + 无任务时允许空数组 + 按用户要求不放示例', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const p = C.TASK_LIST_PROMPT;
  assert.ok(p.includes("comes from the article's own subject"), '限定任务必须来自文章主题本身');
  assert.ok(p.includes('subscribe') && p.includes('follow') && p.includes('like') && p.includes('share') && p.includes('comment'), '排除清单含订阅/关注/点赞/分享/评论');
  assert.ok(p.includes('sign up') && p.includes('log in') && p.includes('buy') && p.includes('read related articles'), '排除清单含注册/登录/购买/相关阅读');
  assert.ok(p.includes('bylines') && p.includes('author bios') && p.includes('ads') && p.includes('navigation text'), '排除署名/日期/作者简介/广告/导航文字');
  assert.ok(p.includes('return an empty array []'), '无任务时允许返回空数组（否则模型只能拿边角内容凑非空）');
  assert.ok(p.includes('Never fill the list with site or author promotion'), '明写不许用站点/作者推广内容凑数');
  assert.ok(p.includes('One sentence per item') && p.includes('in your own words') && p.includes('Output directly without introductory phrases'), '保留原有格式要求（每项一句、自己措辞、不写开场白）');
  assert.ok(!/Example/i.test(p), '按用户裁定不放正例/反例');
  assert.ok(p.endsWith('Reply in Chinese.\n\n{{content}}'), '{{content}} 仍在末尾（worker 守卫与 stripContentPlaceholder 依赖）');
  assert.ok(p.length <= 2000 && p.length > 80, `长度在契约内（实际 ${p.length} 字符，MAX_PROMPT=2000）`);
});

test('F59 任务列表提示词能进合并提示词：{{content}} 被剥掉、规则原样保留', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = [{ key: 'action_items', label: '任务列表', prompt: C.TASK_LIST_PROMPT, outputType: 'task_list' }];
  const built = C.buildCombinedPrompt(enabled, '页面正文', [], []);
  assert.ok(!built.includes('{{content}}'), '字段指令里不残留 {{content}} 占位符');
  assert.ok(built.includes('comes from the article\'s own subject'), '限定来源规则进了提示词');
  assert.ok(built.includes('return an empty array []'), '空数组出口进了提示词');
  assert.ok(built.includes('页面正文'), '页面正文注入一次');
});

test('F59 迁移：存着旧任务列表预设的字段 → 换成新提示词并写回；其它字段一字不动', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    summary: { label: '摘要', prompt: 'sp {{content}}', outputType: 'rich_text', enabled: true },
    action_items: { label: '任务列表', prompt: C.LEGACY_TASK_LIST_PROMPT, outputType: 'task_list', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.action_items.prompt, C.TASK_LIST_PROMPT, '未改过的旧预设 → 换成新提示词');
  assert.equal(cfg.fields.summary.prompt, 'sp {{content}}', '其它字段一字不动');
  assert.equal(env.storageMap.get('llm').fields.action_items.prompt, C.TASK_LIST_PROMPT, '迁移结果写回本地');
});

test('F59 迁移：用户改过的任务列表提示词 → 不覆盖、也不写回；非预设 key 但同类型也迁移', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    action_items: { label: '任务列表', prompt: '我的自定义任务提示词 {{content}}', outputType: 'task_list', enabled: true },
  });
  let cfg = await C.loadConfig();
  assert.equal(cfg.fields.action_items.prompt, '我的自定义任务提示词 {{content}}', '自定义提示词不被迁移覆盖');
  assert.equal(env.storageMap.get('llm').fields.action_items.prompt, '我的自定义任务提示词 {{content}}', '也不写回');

  // 字段改名（key 不是预设的 action_items）时仍是同一类字段：按 outputType 匹配才迁移得到
  const env2 = makeEnv({});
  const C2 = loadClient(env2);
  await chrome_storage_seed(env2, {
    my_tasks: { label: '待办', prompt: C2.LEGACY_TASK_LIST_PROMPT, outputType: 'task_list', enabled: true },
  });
  cfg = await C2.loadConfig();
  assert.equal(cfg.fields.my_tasks.prompt, C2.TASK_LIST_PROMPT, '改过名的任务列表字段同样被迁移');

  // 别的类型即使提示词与旧任务预设逐字相同也不动（防误伤）
  const env3 = makeEnv({});
  const C3 = loadClient(env3);
  await chrome_storage_seed(env3, {
    notes: { label: '备注', prompt: C3.LEGACY_TASK_LIST_PROMPT, outputType: 'text', enabled: true },
  });
  cfg = await C3.loadConfig();
  assert.equal(cfg.fields.notes.prompt, C3.LEGACY_TASK_LIST_PROMPT, '非 task_list 类型不动');
});

// 直接写入 storage（不经 saveConfig，模拟「上一版扩展存下的字段」）
async function chrome_storage_seed(env, fields) {
  await env.window.chrome.storage.local.set({ llm: { apiBase: '', model: '', apiKey: '', fields } });
}

// ---- 2026-09-10：默认字段集（摘要/要点/大纲）与大纲 Markdown 契约 ----
test('DEFAULT_FIELDS: 默认仅三字段，顺序为 摘要 → 要点 → 大纲，大纲走 Markdown 契约', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  jsonEq(Object.keys(C.DEFAULT_FIELDS), ['summary', 'key_points', 'outline'], '默认字段与顺序固定');
  for (const k of ['summary', 'key_points', 'outline']) {
    assert.equal(C.DEFAULT_FIELDS[k].enabled, true, `${k} 默认启用`);
    assert.ok(C.DEFAULT_FIELDS[k].prompt.includes('{{content}}'), `${k} 保留 {{content}} 占位符`);
  }
  assert.equal(C.DEFAULT_FIELDS.summary.outputType, 'rich_text');
  assert.equal(C.DEFAULT_FIELDS.key_points.outputType, 'bullet_list');
  assert.equal(C.DEFAULT_FIELDS.outline.outputType, 'outline');
  assert.equal(C.DEFAULT_FIELDS.key_points.label, '要点');
  // 大纲 prompt 必须把「## 标题 + 无序列表小结」这个结构写死，否则模型回到老结构
  const p = C.DEFAULT_FIELDS.outline.prompt;
  assert.ok(p.includes('##'), '大纲 prompt 指明从 ## 起的分级标题');
  assert.ok(p.includes('- '), '大纲 prompt 指明小结用无序列表');
  // 2026-09-11：改英文 + 结尾 Reply in Chinese.，并去掉「标题沿用页面原有的措辞」
  // 2026-09-15 v6：输出示例行改为中文（示例会诱导输出语言，英文示例行正是 v5 照抄原文的诱因之一）——
  // 除两行示例外指令正文仍全英文，与 summary / key_points 体例一致
  const noExamples = p
    .replace(/Example heading line: ## \[[^\]]*\]\(#ws-anc-3\)/, '')
    .replace(/Example bullet line: - \[[^\]]*\]\(#ws-par-7\)/, '');
  assert.ok(!/[一-鿿]/.test(noExamples), '大纲 prompt 指令正文全英文（示例行特意用中文，v6 反照抄）');
  assert.ok(/[一-鿿]/.test(p), '示例行是中文（v6 标志，防止回归成英文原文示例）');
  assert.ok(p.endsWith('Reply in Chinese.\n\n{{content}}'), '结尾 Reply in Chinese. 且保留占位符');
  assert.ok(!p.includes('沿用') && !/verbatim/i.test(p), '不再要求沿用页面原有措辞（与 Reply in Chinese. 互斥）');
});

// ---- 2026-09-10：响应信封宽容化（一坏全坏的四个真实来源）----
test('parseCombinedResponse: 字符串值内裸换行 → 修复控制字符后仍可解析（Markdown 大纲最易触发）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  // 模型把多行 Markdown 原样写进 JSON 字符串（未转义成 \n）——JSON 规范禁止裸控制字符
  const raw = '{"summary":"S","outline":"## 第一节\n- 小结一\n### 子节\n- 子节小结","key_points":["a"]}';
  const r = C.parseCombinedResponse(enabled, raw);
  assert.equal(r.fields.summary, 'S');
  assert.equal(r.fields.outline, '## 第一节\n- 小结一\n### 子节\n- 子节小结', '裸换行被修复而非整包降级');
  jsonEq(r.fields.key_points, ['a']);
});

test('parseCombinedResponse: 围栏外有前言/后记 → 抽出首个配平 JSON 对象', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const body = JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] });
  for (const raw of [`好的，以下是结果：\n\`\`\`json\n${body}\n\`\`\``, `\`\`\`json\n${body}\n\`\`\`\n希望对你有帮助！`, body + body]) {
    const r = C.parseCombinedResponse(enabled, raw);
    assert.equal(r.fields.summary, 'S', `前言/后记/拼接不应整包降级：${JSON.stringify(raw.slice(0, 20))}`);
    assert.equal(r.fields.outline, '## T');
  }
});

test('parseCombinedResponse: 尾随逗号 → 清理后仍可解析；缺尾括号 → 逐字段抢救', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const comma = '{"summary":"S","outline":"## T","key_points":["a",]}';
  const r1 = C.parseCombinedResponse(enabled, comma);
  assert.equal(r1.fields.summary, 'S');
  assert.equal(r1.fields.outline, '## T');
  jsonEq(r1.fields.key_points, ['a']);
  // 整个信封缺尾括号：拓扑不可解析，但三个键各自配平 → 全部抢救回来
  const r2 = C.parseCombinedResponse(enabled, '{"summary":"S","outline":"## T","key_points":["a"]');
  assert.equal(r2.fields.summary, 'S', '字符串字段从抢救路径取值，而不是吞下整段原文');
  assert.equal(r2.fields.outline, '## T');
  jsonEq(r2.fields.key_points, ['a']);
});

test('parseCombinedResponse: 完全非 JSON → 保持旧降级语义（字符串字段取原文、结构化字段标失败）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const r = C.parseCombinedResponse(enabled, '模型完全不守格式的纯散文输出。');
  assert.equal(r.fields.summary, '模型完全不守格式的纯散文输出。');
  jsonEq(r.fields.outline, { error: '解析失败' });
});

test('parseCombinedResponse: 信封不可解析但给了原因 → 结构化字段报具体原因', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(CFG.fields).map(([key, f]) => ({ key, ...f }));
  const r = C.parseCombinedResponse(enabled, '不是 JSON', { failReason: '输出被长度上限截断' });
  jsonEq(r.fields.outline, { error: '输出被长度上限截断' });
  jsonEq(r.fields.key_points, { error: '输出被长度上限截断' });
});

test('summarize: finish_reason=length → 报「输出被长度上限截断」，不再退化成笼统解析失败', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  env.window.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"summary":"S","outline":"## 标题\n- 小结' }, finish_reason: 'length' }] }),
  });
  const r = await C.summarize(CFG, 'text');
  jsonEq(r.fields.outline, { error: '输出被长度上限截断' });
  jsonEq(r.fields.key_points, { error: '输出被长度上限截断' });
  assert.equal(r.fields.summary, 'S', '抢救到的字段照常返回，不整包丢弃');
});

test('summarize: finish_reason=stop 的正常响应不受影响', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  env.window.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] }) }, finish_reason: 'stop' }] }),
  });
  const r = await C.summarize(CFG, 'text');
  assert.equal(r.fields.outline, '## T');
});

test('parseFieldValue: 大纲里的方括号内容不被误判成旧树形（内容不丢）', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const MD = '## 标题\n- 见 [原文](https://example.com/a)\n- 区间 [1, 2] 的取值';
  assert.equal(C.parseFieldValue('outline', MD), MD, '含链接/方括号的 Markdown 原样保留');
});

// ---- 2026-09-11（F36）：大纲 {{headings}} 锚点清单 + 一次性迁移 ----
// 2026-09-15 迭代：v3 规则 5「link text identical to the heading text」与清单原文冲突（清单是
// 英文原文、大纲标题是译文），实测只在文本恰好匹配的首条输出链接 → v4 改「链接文本=大纲里
// 自己写的标题文本」+ 加输出示例；迁移链扩为 v1/v2/v3 → v4。
// 2026-09-15 迭代三：v4 只有标题锚点——正文没有小节标题的页面（实测 BBC 中文文章正文只有 h1）
// 小结没处链；v5 加 {{paragraphs}} 段落锚点清单（规则 6 小结链段落、规则 5 无标题章节链开篇段落）。
// 2026-09-15 迭代三补丁：v5 两处措辞被实测推翻——「whose text matches that section」+ 丢了
// v4 的「(your own wording or translation)」+ 英文示例行把模型推向照抄原文标题；规则 6 的
// 「no paragraph clearly corresponds → unlinked」被滥用导致大量小结不链。v6 改 match by
// meaning + never a copy + 中文示例行 + EVERY bullet 默认链接。
// 2026-09-17 v7：v6 的「Link EVERY bullet」+ 120 条段落锚点清单把模型推向逐段复述——要保证
// 条条小结有锚点可链，最省事的做法就是一段一条（startuphacks 护城河文实测 9 段 9 条）。
// v7 把粒度与链接解耦：规则 2 加粒度上限（每节 ≤2-5 条、相邻段落合并成一条、跳过过渡段）；
// 规则 6 改「小结链到该论点起始段落；多条小结可共用锚点；清单是索引不是作业范围，
// 禁止为用完锚点而多写小结」。
test('F36 种子守卫：新大纲种子含 {{headings}}/{{paragraphs}} 与锚点规则；v2/v3/v4/v5/v6 冻结为历史种子', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const p = C.DEFAULT_FIELDS.outline.prompt;
  assert.ok(p.includes('{{headings}}'), '新种子含 {{headings}} 占位符');
  assert.ok(p.includes('{{paragraphs}}'), '新种子含 {{paragraphs}} 段落锚点占位符');
  assert.ok(p.includes('EVERY heading line must be a Markdown link'), '规则 5：每个标题行都必须是链接');
  assert.ok(p.includes('Use ONLY anchor ids copied exactly from them'), '规则 4：锚点 id 逐字取自清单');
  // v6 规则 5：按意思匹配锚点（不是按字面）；标题必须自写译文/概括，禁止照抄原文标题
  assert.ok(p.includes('match by meaning, not by wording'), 'v6：锚点按意思匹配（v5 的 matches that section 把模型推向照抄）');
  assert.ok(!p.includes('whose text matches that section'), 'v5 照抄诱因措辞已移除');
  assert.ok(p.includes('never a copy of the original heading text'), 'v6：明令禁止照抄原文标题');
  assert.ok(p.includes('Chinese translation or summary'), 'v6：标题=中文翻译或概括');
  assert.ok(p.includes('use the paragraph anchor whose content starts that section'), '规则 5：无匹配标题锚点 → 链开篇段落');
  // v7 规则 2：粒度上限（v6 的「EVERY bullet」+ 段落锚点清单把模型推向逐段复述）
  assert.ok(p.includes('at most 2-5 bullets per section'), 'v7：每节小结条数上限');
  assert.ok(p.includes('merge related paragraphs and skip transitional or repetitive ones'), 'v7：相邻段落合并、过渡/重复段跳过');
  assert.ok(p.includes('not a paragraph-by-paragraph retelling'), 'v7：明确不是逐段复述');
  // v7 规则 6：小结链到论点起始段落；锚点清单是索引不是作业范围
  assert.ok(p.includes('Link each bullet to the paragraph anchor where that point begins'), 'v7：小结链到该论点起始段落');
  assert.ok(p.includes('Multiple bullets may share one anchor'), 'v7：多条小结可共用一个锚点');
  assert.ok(p.includes('never create extra bullets just to use up anchors'), 'v7：禁止为用完锚点而多写小结');
  assert.ok(!p.includes('Link EVERY bullet to the paragraph anchor it summarizes'), 'v6 全链措辞已移除（逐段复述的诱因）');
  assert.ok(!p.includes('Leave a bullet unlinked only if no anchor corresponds at all'), 'v6 不链措辞已移除');
  assert.ok(!p.includes('If no paragraph clearly corresponds, leave that bullet unlinked'), 'v5 宽松逃生口措辞已移除');
  // 示例行是中文（模型模仿示例——英文示例行会诱导输出英文原文）
  assert.ok(p.includes('Example heading line: ## [闸门理论如何改变疼痛医学](#ws-anc-3)'), 'v6：标题示例行是中文自写标题');
  assert.ok(p.includes('Example bullet line: - [痛觉纤维绕过闸门直接进入大脑](#ws-par-7)'), 'v6：小结示例行是中文自写小结');
  assert.ok(p.endsWith('Reply in Chinese.\n\n{{content}}'), '{{content}} 仍在末尾（worker 守卫断言依赖）');
  // V2/V3/V4/V5 冻结守卫：改坏任一会让对应版本用户的迁移静默失效
  const v2 = C.LEGACY_OUTLINE_PROMPT_V2;
  assert.ok(v2.startsWith('Outline the main content of the page in Markdown.'), 'V2 开头与上一版英文种子一致');
  assert.ok(!v2.includes('{{headings}}'), 'V2 无锚点占位符（它正是「无锚点版」的标志）');
  assert.ok(v2.endsWith('Reply in Chinese.\n\n{{content}}'));
  const v3 = C.LEGACY_OUTLINE_PROMPT_V3;
  assert.ok(v3.includes('Keep the link text identical to the heading text'), 'V3 保留矛盾措辞（它正是 v3 的标志）');
  assert.ok(v3.includes('{{headings}}'), 'V3 含锚点占位符');
  const v4 = C.LEGACY_OUTLINE_PROMPT_V4;
  assert.ok(v4.includes('{{headings}}') && !v4.includes('{{paragraphs}}'), 'V4 只含标题锚点占位符（它正是 v4 的标志）');
  assert.ok(v4.includes('EVERY heading line must be a Markdown link'), 'V4 保留标题行必须链接的规则');
  const v5 = C.LEGACY_OUTLINE_PROMPT_V5;
  assert.ok(v5.includes('{{headings}}') && v5.includes('{{paragraphs}}'), 'V5 含两个锚点占位符（它正是 v5 的标志）');
  assert.ok(v5.includes('whose text matches that section'), 'V5 保留照抄诱因措辞（它正是 v5 的标志）');
  assert.ok(v5.includes('If no paragraph clearly corresponds, leave that bullet unlinked'), 'V5 保留宽松逃生口（它正是 v5 的标志）');
  const v6 = C.LEGACY_OUTLINE_PROMPT_V6;
  assert.ok(v6.includes('{{headings}}') && v6.includes('{{paragraphs}}'), 'V6 含两个锚点占位符（它正是 v6 的标志）');
  assert.ok(v6.includes('Link EVERY bullet to the paragraph anchor it summarizes'), 'V6 保留全链措辞（它正是 v6 的标志，也是 v7 要修的逐段复述诱因）');
  assert.notEqual(v2, p, 'V2 与新种子不同，迁移才有意义');
  assert.notEqual(v3, p, 'V3 与新种子不同，迁移才有意义');
  assert.notEqual(v4, p, 'V4 与新种子不同，迁移才有意义');
  assert.notEqual(v5, p, 'V5 与新种子不同，迁移才有意义');
  assert.notEqual(v6, p, 'V6 与新种子不同，迁移才有意义');
  assert.notEqual(v2, C.LEGACY_OUTLINE_PROMPT, 'V2 与 v1 中文种子不同');
  assert.ok(p.length <= 2000, '新种子不超过 MAX_PROMPT（否则 sanitizeFields 会截断自己）');
});

test('F36 迁移：存 v5（段落锚点首版）→ 直达新种子并写回', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT_V5, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, 'v5 逐字相同 → 换新种子');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '写回本地');
});

// 2026-09-17 v7：v6（全链版）用户直达 v7——逐字相同才换，改过的不碰。
test('F36 迁移：存 v6（EVERY bullet 全链版）→ 直达 v7 种子并写回', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT_V6, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, 'v6 逐字相同 → 换 v7 种子');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '写回本地');
});

test('F36 迁移：存 v4（标题锚点版）→ 直达新种子并写回', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT_V4, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, 'v4 逐字相同 → 换新种子');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '写回本地');
});

test('F36 迁移：存 v2（英文无锚点）→ 直达新种子并写回', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT_V2, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, 'v2 逐字相同 → 换新种子');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '写回本地');
});

test('F36 迁移：存 v3（锚点首版）→ 直达新种子并写回；改过一个字的不动', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  await chrome_storage_seed(env, {
    outline: { label: '大纲', prompt: C.LEGACY_OUTLINE_PROMPT_V3, outputType: 'outline', enabled: true },
  });
  const cfg = await C.loadConfig();
  assert.equal(cfg.fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, 'v3 逐字相同 → 换新种子');
  assert.equal(env.storageMap.get('llm').fields.outline.prompt, C.DEFAULT_FIELDS.outline.prompt, '写回本地');

  const env2 = makeEnv({});
  const C2 = loadClient(env2);
  const custom = C.LEGACY_OUTLINE_PROMPT_V3.slice(0, -5) + '改过';
  await chrome_storage_seed(env2, {
    outline: { label: '大纲', prompt: custom, outputType: 'outline', enabled: true },
  });
  await C2.loadConfig();
  assert.equal(env2.storageMap.get('llm').fields.outline.prompt, custom, '改过一字 → 不迁移');
});

test('F36 applyHeadingsPlaceholder：有清单注入清单；空/缺省注入兜底说明；无占位符不动', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const hs = [{ id: 'ws-anc-0', level: 1, text: '第一章' }, { id: 'intro', level: 2, text: 'Intro' }];
  const withList = C.applyHeadingsPlaceholder('A\n{{headings}}\nB', hs);
  assert.ok(withList.includes('- ws-anc-0 | h1 | 第一章'), '清单逐条注入');
  assert.ok(withList.includes('- intro | h2 | Intro'), '源页自带 id 同样可用');
  assert.ok(!withList.includes('{{headings}}'), '占位符字面量不残留');
  assert.equal(C.applyHeadingsPlaceholder('无占位符 prompt', hs), '无占位符 prompt', '无占位符原样返回');
  const empty = C.applyHeadingsPlaceholder('X {{headings}} Y', []);
  assert.ok(empty.includes('none — output plain headings without links'), '空清单注入兜底说明');
  assert.ok(!empty.includes('{{headings}}'));
  assert.ok(C.applyHeadingsPlaceholder('X {{headings}} Y', undefined).includes('none —'), '缺省等同空清单');
});

test('F36 buildHeadingsBlock：三重截断（条数 200 / 单条文本 80 / 整块 6000）+ 空白折叠 + 空项跳过', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  // 空白折叠 + 长文本截断到 80
  const long = '标题'.repeat(60); // 120 字符
  const b1 = C.buildHeadingsBlock([{ id: 'a', level: 2, text: '  多  空白 \n 折叠  ' }, { id: 'b', level: 3, text: long }]);
  assert.ok(b1.includes('| 多 空白 折叠'), '内部空白折叠为单空格');
  assert.ok(b1.includes('标题'.repeat(40)), '保留 80 字符');
  assert.ok(!b1.includes('标题'.repeat(41)), '超出 80 的部分被截断');
  // 条数上限 200
  const many = Array.from({ length: 250 }, (_, i) => ({ id: 'id-' + i, level: 2, text: 'T' + i }));
  const b2 = C.buildHeadingsBlock(many);
  assert.equal(b2.split('\n').length, 200, '最多 200 条');
  assert.ok(b2.includes('T199'), '到第 200 条');
  assert.ok(!b2.includes('T200'), '第 201 条被截断');
  // 整块 6000 字符上限 + truncated 标记
  const huge = Array.from({ length: 200 }, (_, i) => ({ id: 'x' + i, level: 2, text: '字'.repeat(80) }));
  const b3 = C.buildHeadingsBlock(huge);
  assert.ok(b3.endsWith('…(truncated)'), '超 6000 字符打 truncated 标记');
  // 空文本/无 id 项跳过；全空 → 兜底说明
  assert.ok(C.buildHeadingsBlock([{ level: 2, text: 'no id' }, { id: 'z', text: '  ' }]).includes('none —'), '全被跳过时给兜底说明');
  assert.ok(C.buildHeadingsBlock([]).includes('none —'), '空清单兜底');
});

test('F36 buildParagraphBlock：三重截断（120/60/8000）+ 空白折叠 + 空项跳过；applyParagraphsPlaceholder 同语义', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  // 空白折叠 + 截断到 60
  const long = '段落'.repeat(50); // 100 字符
  const b1 = C.buildParagraphBlock([{ id: 'ws-par-0', text: '  多  空白 \n 折叠  ' }, { id: 'ws-par-1', text: long }]);
  assert.ok(b1.includes('| 多 空白 折叠'), '内部空白折叠为单空格');
  assert.ok(b1.includes('段落'.repeat(30)), '保留 60 字符');
  assert.ok(!b1.includes('段落'.repeat(31)), '超出 60 的部分被截断');
  // 条数上限 120
  const many = Array.from({ length: 150 }, (_, i) => ({ id: 'ws-par-' + i, text: 'P' + i }));
  const b2 = C.buildParagraphBlock(many);
  assert.equal(b2.split('\n').length, 120, '最多 120 条');
  assert.ok(b2.includes('P119'), '到第 120 条');
  assert.ok(!b2.includes('P120'), '第 121 条被截断');
  // 整块 8000 字符上限
  const huge = Array.from({ length: 120 }, (_, i) => ({ id: 'ws-par-' + i, text: '字'.repeat(60) }));
  const b3 = C.buildParagraphBlock(huge);
  assert.ok(b3.endsWith('…(truncated)'), '超 8000 字符打 truncated 标记');
  // 空项跳过 / 空清单兜底
  assert.ok(C.buildParagraphBlock([{ text: 'no id' }, { id: 'z', text: '  ' }]).includes('none —'), '全被跳过时给兜底说明');
  assert.ok(C.buildParagraphBlock([]).includes('none —'), '空清单兜底');
  // 占位符替换
  const withList = C.applyParagraphsPlaceholder('A\n{{paragraphs}}\nB', [{ id: 'ws-par-3', text: '正文段落' }]);
  assert.ok(withList.includes('- ws-par-3 | 正文段落'), '清单逐条注入');
  assert.ok(!withList.includes('{{paragraphs}}'), '占位符字面量不残留');
  assert.equal(C.applyParagraphsPlaceholder('无占位符', []), '无占位符', '无占位符原样返回');
  assert.ok(C.applyParagraphsPlaceholder('X {{paragraphs}} Y', undefined).includes('none —'), '缺省等同空清单');
});

test('F36 buildCombinedPrompt：锚点清单注入 outline 指令；其它字段不受影响；{{content}} 照旧剥离', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(C.DEFAULT_FIELDS).map(([key, f]) => ({ key, ...f }));
  const hs = [{ id: 'ws-anc-3', level: 2, text: '第三节' }];
  const ps = [{ id: 'ws-par-7', text: '痛觉纤维绕过闸门直接进入大脑。' }];
  const prompt = C.buildCombinedPrompt(enabled, 'PAGE_TEXT', hs, ps);
  assert.ok(prompt.includes('- ws-anc-3 | h2 | 第三节'), '标题锚点清单进 user 消息');
  assert.ok(prompt.includes('- ws-par-7 | 痛觉纤维绕过闸门'), 'v5：段落锚点清单进 user 消息');
  assert.ok(!prompt.includes('{{headings}}'), '占位符不残留');
  assert.ok(!prompt.includes('{{paragraphs}}'), 'v5：段落占位符不残留');
  assert.ok(!prompt.includes('{{content}}'), '{{content}} 仍被剥离（全文只注入一次）');
  assert.ok(prompt.includes('PAGE_TEXT'));
  assert.ok(prompt.includes('Summarize the core content'), 'summary 指令不受影响');
  // 不传 headings/paragraphs：空清单兜底说明，机制不破坏老调用
  const promptNoHs = C.buildCombinedPrompt(enabled, 'PAGE_TEXT');
  assert.ok(promptNoHs.includes('none — output plain headings without links'));
  assert.ok(promptNoHs.includes('none — skip bullet linking'));
});

test('F36 summarize：opts.headings 经 {{headings}} 进入 user 消息', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const captured = [];
  env.window.fetch = async (url, init) => {
    captured.push(init);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] }) } }] }) };
  };
  // 用默认种子（含 {{headings}}/{{paragraphs}}）构造配置——测试用 CFG 的大纲 prompt 无占位符，注入无从发生
  const cfg = { ...CFG, fields: { outline: { ...C.DEFAULT_FIELDS.outline } } };
  await C.summarize(cfg, 'BODY', { headings: [{ id: 'ws-anc-0', level: 1, text: '章一' }], paragraphs: [{ id: 'ws-par-0', text: '正文第一段' }] });
  const body = JSON.parse(captured[0].body);
  assert.ok(body.messages[1].content.includes('- ws-anc-0 | h1 | 章一'), '锚点清单到达 LLM');
  assert.ok(body.messages[1].content.includes('- ws-par-0 | 正文第一段'), 'v5：段落清单到达 LLM');
});

// ---- F38 opencode 会话头（2026-09-18）----
// 缺陷现场：把 opencode.ai/zen（Go 订阅端点，报错里的 "Console Go"）配成扩展 LLM 后，每个请求
// 都 400 MissingSessionID（"Request is missing x-opencode-session and cannot be routed
// efficiently"）——厂商自 2026-09-06 起要求每个推理请求带「每条会话一个稳定 id」的该头。
const OPENCODE_CFG = { ...CFG, apiBase: 'https://opencode.ai/zen/go/v1' };
const OK_COMBINED = {
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] }) } }] }),
};

test('F38 summarize: opencode.ai 端点自动带 x-opencode-session，其它端点（含伪装后缀）不带', async () => {
  const cases = [
    ['https://opencode.ai/zen/go/v1', true],
    ['https://opencode.ai/zen/v1', true],
    ['https://api.opencode.ai/v1', true],
    ['https://llm.test/v1', false],
    ['https://opencode.ai.evil.com/v1', false], // 后缀伪装不是 opencode 端点（别把会话 id 送给第三方）
    ['https://notopencode.ai/v1', false],
  ];
  for (const [apiBase, expect] of cases) {
    const env = makeEnv({});
    const C = loadClient(env);
    let headers = null;
    env.window.fetch = async (url, init) => { headers = init.headers; return OK_COMBINED; };
    await C.summarize({ ...CFG, apiBase }, 'text');
    assert.equal('x-opencode-session' in headers, expect, `${apiBase} → 会话头${expect ? '应带' : '不应带'}（实际：${Object.keys(headers).join(',')}）`);
    assert.equal(headers.Authorization, 'Bearer sk-test', '鉴权头不受影响');
    if (expect) assert.ok(String(headers['x-opencode-session']).length >= 8, '会话 id 非空');
  }
});

test('F38 summarize: 一次调用的降级链共用一个会话 id，新一次调用换新 id', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const ids = [];
  env.window.fetch = async (url, init) => {
    ids.push(init.headers['x-opencode-session']);
    const b = JSON.parse(init.body);
    if (b.response_format?.type === 'json_schema') return { ok: false, status: 400, json: async () => ({}), text: async () => 'bad schema' };
    return OK_COMBINED;
  };
  await C.summarize(OPENCODE_CFG, 'text');
  assert.equal(ids.length, 2, 'json_schema 被 400 拒 → 降级一次 json_object');
  assert.ok(ids[0], '第一次请求就带会话头（不是重试才补）');
  assert.equal(new Set(ids).size, 1, '同一次总结的两次请求共用同一会话 id（厂商才认得出是同一条对话）');
  const first = ids[0];
  ids.length = 0;
  await C.summarize(OPENCODE_CFG, 'text'); // 端点能力已记忆 → 直接 json_object，一次成功
  assert.notEqual(ids[0], first, '新一次总结 = 新会话 id');
});

test('F38 chat: 流式与其非流式回落共用会话 id；调用方给的 id 原样上行，缺省也必带', async () => {
  for (const sessionId of ['conv-1', undefined]) {
    const env = makeEnv({});
    const C = loadClient(env);
    const seen = [];
    let n = 0;
    env.window.fetch = async (url, init) => {
      seen.push(init.headers['x-opencode-session']);
      // 第一次：返回既非 event-stream 也非 JSON 的响应 → chat 回落非流式
      if (++n === 1) return { ok: true, status: 200, headers: { get: () => 'text/plain' }, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '回答' } }] }) };
    };
    const answer = await C.chat(OPENCODE_CFG, [{ role: 'user', content: '问题' }], { sessionId, onDelta: () => {} });
    assert.equal(answer, '回答', '回落非流式仍拿到回答');
    assert.equal(seen.length, 2, '未返回 event-stream/JSON → 回落一次非流式');
    assert.equal(new Set(seen).size, 1, '流式请求与它的回落请求共用会话 id');
    if (sessionId) assert.equal(seen[0], sessionId, '调用方给的会话 id 原样上行（同一对话各轮一致）');
    else assert.ok(seen[0], '未传 sessionId 也要带一个——缺头是硬 400');
  }
});

test('F38 testConnection: opencode 端点带会话头（设置页「测试连接」不再是 400）', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const seen = [];
  env.window.fetch = async (url, init) => {
    seen.push(init.headers['x-opencode-session']);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  await C.testConnection({ ...OPENCODE_CFG });
  assert.ok(seen[0], '测试连接同样带会话头');
});

// ---- 多平台预设 / /models 拉取 / models.dev 参考目录 / 联网搜索与额外 JSON 参数 ----
test('LLMProviders: 主流平台识别与各平台联网搜索参数映射', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  assert.ok(C.PROVIDERS.length >= 10, '内置至少 10 个主流平台预设');
  assert.equal(C.detectPresetByBase('https://api.deepseek.com').id, 'deepseek');
  assert.equal(C.detectPresetByBase('https://dashscope.aliyuncs.com/compatible-mode/v1').id, 'qwen');
  assert.equal(C.detectPresetByBase('http://localhost:11434/v1').id, 'ollama');

  jsonEq(C.webSearchPayloadFor({ providerId: 'deepseek' }).body, { tools: [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }] });
  jsonEq(C.webSearchPayloadFor({ providerId: 'qwen' }).body, { enable_search: true });
  jsonEq(C.webSearchPayloadFor({ providerId: 'openrouter' }).body, { plugins: [{ id: 'web' }] });
  jsonEq(C.webSearchPayloadFor({ providerId: 'openai' }).body, { tools: [{ type: 'web_search' }] });
  jsonEq(C.webSearchPayloadFor({ providerId: 'zhipu' }).body, { tools: [{ type: 'web_search', web_search: { enable: true } }] });
  jsonEq(C.webSearchPayloadFor({ providerId: 'xai' }).body, { search_parameters: { mode: 'auto' } });
  assert.equal(C.webSearchPayloadFor({ providerId: 'custom', apiBase: 'https://my.proxy/v1' }).supported, false);
  // 即使选了 custom 但填了 DeepSeek 官方地址，也能自动识别联网参数
  jsonEq(C.webSearchPayloadFor({ providerId: 'custom', apiBase: 'https://api.deepseek.com/v1' }).body, { tools: [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }] });
});

test('Ollama 本地端点可免 API Key；远程端点仍要求 API Key', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  assert.equal(C.isConfigReady({ apiBase: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' }), true);
  assert.equal(C.isConfigReady({ apiBase: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' }), false);

  let sentHeaders = null;
  env.window.fetch = async (url, init) => {
    sentHeaders = init.headers;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  await C.testConnection({ apiBase: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' });
  assert.equal('Authorization' in sentHeaders, false, '无 key 时不发空 Bearer 头');
});

test('fetchProviderModels: 构造 /models 地址、去重排序并支持剥离 /chat/completions', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  assert.equal(C.buildModelsUrl('https://api.openai.com/v1/chat/completions'), 'https://api.openai.com/v1/models');
  assert.equal(C.buildModelsUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/models');

  let calledUrl = '', calledAuth = '';
  env.window.fetch = async (url, init) => {
    calledUrl = String(url);
    calledAuth = init.headers.Authorization;
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'a-model' }] }) };
  };
  const models = await C.fetchProviderModels('https://api.deepseek.com', 'sk-k');
  assert.equal(calledUrl, 'https://api.deepseek.com/models');
  assert.equal(calledAuth, 'Bearer sk-k');
  jsonEq(models, ['a-model', 'z-model']);
});

test('fetchModelsDevCatalog: 优先读单平台分片、404 回退 api.json、结果写入本地缓存', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const urls = [];
  env.window.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/providers/deepseek.json')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        deepseek: {
          id: 'deepseek',
          api: 'https://api.deepseek.com',
          models: { 'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek Flash' }, 'deepseek-chat': { id: 'deepseek-chat', name: 'DeepSeek Chat' } },
        },
      }),
    };
  };
  const first = await C.fetchModelsDevCatalog('deepseek');
  assert.equal(first.fromCache, false);
  jsonEq(first.models.map((m) => m.id), ['deepseek-chat', 'deepseek-flash']);
  assert.equal(urls.length, 2, '分片 404 后回退全量 api.json');

  // 第二次未传 force → 走本地缓存不再发请求
  urls.length = 0;
  const second = await C.fetchModelsDevCatalog('deepseek');
  assert.equal(second.fromCache, true);
  assert.equal(urls.length, 0, '命中 24h 本地缓存');
});

test('多平台 profiles 存储与切换 + 额外 JSON 参数合并与保留键保护', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const p1 = C.createProfile('openai', { id: 'p1', apiKey: 'sk-1' });
  const p2 = C.createProfile('deepseek', { id: 'p2', apiKey: 'sk-2', model: 'deepseek-flash', webSearch: true, extraBody: '{"temperature":0.2,"model":"hack"}' });
  await C.saveConfig({ profiles: [p1, p2], activeProfileId: 'p1', fields: CFG.fields });
  let cfg = await C.loadConfig();
  assert.equal(cfg.activeProfileId, 'p1');
  assert.equal(cfg.apiBase, 'https://api.openai.com/v1');
  assert.equal(cfg.profiles.length, 2);

  cfg = await C.setActiveProfile('p2');
  assert.equal(cfg.activeProfileId, 'p2');
  assert.equal(cfg.apiBase, 'https://api.deepseek.com');
  assert.equal(cfg.webSearch, true);

  // buildRequestExtras：保护 model/messages/stream/response_format 不被 extraBody 覆盖
  const { extraBodyObj, webSearchApplied } = C.buildRequestExtras(cfg, { useWebSearch: true });
  assert.equal(webSearchApplied, true);
  assert.equal(extraBodyObj.temperature, 0.2);
  assert.equal('model' in extraBodyObj, false, '核心字段 model 被剥离，不能被 extraBody 篡改');
  assert.ok(Array.isArray(extraBodyObj.tools));
  assert.throws(() => C.parseExtraBody('{bad json'), /合法的 JSON/);
});

test('chat 联网搜索 400 自动降级（去掉联网参数重试一次），summarize 不发送联网参数', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const dsCfg = { ...CFG, providerId: 'deepseek', apiBase: 'https://api.deepseek.com', model: 'deepseek-chat', webSearch: true, extraBody: '{"temperature":0.3}' };

  // summarize 不应带 tools（不开启联网搜索），但应保留用户显式 extraBody
  const sumBodies = [];
  env.window.fetch = async (url, init) => {
    sumBodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] }) } }] }) };
  };
  await C.summarize(dsCfg, 'article');
  assert.equal(sumBodies[0].tools, undefined, 'summarize 不附加联网搜索参数');
  assert.equal(sumBodies[0].temperature, 0.3, 'summarize 保留用户 extraBody');

  // chat 开启联网时若端点因模型不支持工具返回 400 → 自动去掉 tools 重试一次并回调 onWebSearchFallback
  const chatBodies = [];
  let fellBack = false;
  env.window.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    chatBodies.push(b);
    if (b.tools) return { ok: false, status: 400, json: async () => ({}), text: async () => 'deepseek_web_search not supported for model' };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '降级后的回答' } }] }) };
  };
  const ans = await C.chat(dsCfg, [{ role: 'user', content: 'hi' }], {
    stream: false,
    webSearch: true,
    onWebSearchFallback: () => { fellBack = true; },
  });
  assert.equal(ans, '降级后的回答');
  assert.equal(fellBack, true, '触发了联网降级回调');
  assert.equal(chatBodies.length, 2);
  assert.ok(chatBodies[0].tools, '第一次请求带联网工具');
  assert.equal(chatBodies[1].tools, undefined, '第二次降级去掉联网工具');
  assert.equal(chatBodies[1].temperature, 0.3, '降级仍保留用户自定义 extraBody');
});

// ---- L-01：callLLMStream 200 JSON 就地解析（单次请求、不记忆 noStream）+ 非 SSE/JSON 取消流 ----
test('L-01 callLLMStream: 200 application/json 单次请求就地解析、回调 onDelta/onFinishReason 且不持久化 noStream', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const requests = [];
  env.window.fetch = async (url, init) => {
    requests.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
      json: async () => ({ choices: [{ message: { content: '整包JSON回答' }, finish_reason: 'stop' }] }),
    };
  };
  const deltas = [];
  let finish = '';
  const ans1 = await C.chat(CFG, [{ role: 'user', content: 'hi' }], {
    onDelta: (frag, full) => deltas.push([frag, full]),
    onFinishReason: (r) => { finish = r; },
  });
  assert.equal(ans1, '整包JSON回答', '直接返回 JSON content');
  assert.equal(requests.length, 1, '只发 1 次请求（不再二次调用 callLLM 造成双倍计费）');
  assert.equal(requests[0].stream, true, '首次请求带 stream:true');
  jsonEq(deltas, [['整包JSON回答', '整包JSON回答']], 'onDelta(content, content) 被回调一次');
  assert.equal(finish, 'stop', 'finish_reason 透传');
  assert.equal(env.storageMap.get('llmCapabilities'), undefined, '严格不记忆/持久化 noStream');

  // 第二次调用同样发 stream:true（不缓存 noStream），仍单次完成
  const ans2 = await C.chat(CFG, [{ role: 'user', content: 'hi again' }], { onDelta: () => {} });
  assert.equal(ans2, '整包JSON回答');
  assert.equal(requests.length, 2, '第二次调用也只发 1 次请求');
  assert.equal(requests[1].stream, true, '未记忆 noStream，仍尝试 stream:true');
  assert.equal(env.storageMap.get('llmCapabilities'), undefined, 'storage 中仍无任何 noStream 记忆');
});

test('L-01 callLLMStream: 200 非 SSE 且非 JSON → 先 cancel body 再抛 noStream 回落非流式', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  let cancelled = false;
  let calls = 0;
  env.window.fetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/plain' },
        body: {
          cancel() {
            cancelled = true;
            return Promise.reject(new Error('ignore cancel error'));
          },
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '非流式兜底' }, finish_reason: 'stop' }] }),
    };
  };
  const ans = await C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: () => {} });
  assert.equal(cancelled, true, '抛 noStream 前显式调用 res.body.cancel() 释放连接');
  assert.equal(ans, '非流式兜底');
  assert.equal(calls, 2, '非 SSE 且非 JSON 才回落 callLLM');
  assert.equal(env.storageMap.get('llmCapabilities'), undefined, '不记忆 noStream');
});

// ---- L-02：callStructured 选择性 400/422 降级（非格式类 400/422 立即抛出且不污染 llmCapabilities）----
test('L-02 callStructured: 非格式类 400/422（上下文超限/安全过滤/配额鉴权/无效模型）不降级、不污染 llmCapabilities', async () => {
  const nonSchemaBodies = [
    '{"error":{"code":"context_length_exceeded","message":"This model maximum context length is 8192 tokens"}}',
    'Request has too many tokens (exceeds token limit)',
    'Invalid parameter: max_tokens exceeds limit',
    'payload too large',
    '{"error":{"code":"content_filter","message":"Blocked by safety policy"}}',
    'Rejected by moderation system',
    '{"error":{"code":"invalid_api_key","message":"Incorrect API key"}}',
    '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check billing"}}',
    '{"error":{"code":"rate_limit_exceeded"}}',
    '{"error":{"code":"model_not_found","message":"The model gpt-99 does not exist"}}',
    // 超过 200 字符截断阈值后才出现关键错误码 → 通过 err.body 仍能准确识别
    'x'.repeat(260) + ' context_length_exceeded',
  ];
  for (const status of [400, 422]) {
    for (const errBody of nonSchemaBodies) {
      const env = makeEnv({});
      const C = loadClient(env);
      const modes = [];
      env.window.fetch = async (url, init) => {
        const b = JSON.parse(init.body);
        modes.push(b.response_format ? b.response_format.type : 'none');
        return { ok: false, status, json: async () => ({}), text: async () => errBody };
      };
      await assert.rejects(() => C.summarize(CFG, 'text'), new RegExp(`LLM HTTP ${status}`));
      assert.equal(modes.length, 1, `HTTP ${status} (${errBody.slice(0, 40)}) 不应降级重试`);
      assert.equal(env.storageMap.get('llmCapabilities'), undefined, `HTTP ${status} (${errBody.slice(0, 40)}) 不得污染 llmCapabilities`);
    }
  }
});

test('L-02 callStructured: response_format / json_schema 400/422 仍正常降级并记忆能力', async () => {
  for (const [status, errText] of [
    [400, '{"error":{"message":"Invalid parameter: response_format type json_schema is not supported"}}'],
    [422, '{"detail":"response_format.json_schema is not supported for this endpoint"}'],
  ]) {
    const env = makeEnv({});
    const C = loadClient(env);
    const modes = [];
    env.window.fetch = async (url, init) => {
      const b = JSON.parse(init.body);
      modes.push(b.response_format ? b.response_format.type : 'none');
      if (b.response_format?.type === 'json_schema') {
        return { ok: false, status, json: async () => ({}), text: async () => errText };
      }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: '## T', key_points: ['a'] }) } }] }) };
    };
    const r = await C.summarize(CFG, 'text');
    assert.equal(r.fields.summary, 'S');
    jsonEq(modes, ['json_schema', 'json_object'], `HTTP ${status} 格式拒绝正常降级`);
    assert.equal(env.storageMap.get('llmCapabilities')['https://llm.test/v1|gpt-4o-mini'], true, `HTTP ${status} 格式拒绝记忆端点能力`);
  }
});

// ---- L-03：buildCombinedPrompt / combinedMessages 静态指令在前、动态内容在后（KV 前缀缓存友好）----
test('L-03 buildCombinedPrompt & combinedMessages: 静态指令与 JSON shape 在前，动态锚点与页面内容在后，两页共享长静态前缀', () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const enabled = Object.entries(C.DEFAULT_FIELDS).map(([key, f]) => ({ key, ...f }));
  const schema = C.buildCombinedSchema(enabled);

  const p1 = C.buildCombinedPrompt(
    enabled,
    'PAGE_ALPHA_CONTENT_111',
    [{ id: 'ws-anc-0', level: 2, text: 'Alpha Section' }],
    [{ id: 'ws-par-0', text: 'Alpha first paragraph' }]
  );
  const p2 = C.buildCombinedPrompt(
    enabled,
    'PAGE_BETA_CONTENT_222',
    [{ id: 'ws-anc-9', level: 2, text: 'Beta Section' }],
    [{ id: 'ws-par-9', text: 'Beta first paragraph' }]
  );

  // 静态字段要求位于动态锚点与页面内容之前
  const idxFields = p1.indexOf('字段要求');
  const idxOutlineRule = p1.indexOf('Outline the main content of the page in Markdown.');
  const idxHeadingsBlock = p1.indexOf('- ws-anc-0 | h2 | Alpha Section');
  const idxParasBlock = p1.indexOf('- ws-par-0 | Alpha first paragraph');
  const idxPageContent = p1.indexOf('页面内容：\nPAGE_ALPHA_CONTENT_111');
  assert.ok(idxFields >= 0 && idxOutlineRule > idxFields, '字段要求与大纲规则在静态前缀内');
  assert.ok(idxOutlineRule < idxHeadingsBlock, '静态指令在动态标题锚点之前');
  assert.ok(idxHeadingsBlock < idxParasBlock, '标题锚点在段落锚点之前');
  assert.ok(idxParasBlock < idxPageContent, '动态锚点在页面正文之前（所有动态内容集中在末尾）');

  // 两个完全不同的页面共享完全一致的长静态前缀（至少覆盖到动态锚点区起点）
  const dynamicStart = p1.indexOf('\n\nHeading anchors (format: id | level | heading text; link as [heading](#id)):\n- ws-anc-0');
  assert.ok(dynamicStart > 1500, `静态前缀足够长以触发 KV 缓存（实际 ${dynamicStart} 字符）`);
  assert.equal(p1.slice(0, dynamicStart), p2.slice(0, dynamicStart), '不同页面共享逐字一致的静态前缀');
  assert.ok(p1.includes('Paragraph anchors (format: id | first characters of the paragraph; link as [bullet](#id)):'), '动态段落锚点区同样提示 #id 链接语法');

  // combinedMessages 同样把 Output JSON shape（及 hard 规则）放进静态前缀
  const m1 = env.window.LLMPrompt.combinedMessages(
    enabled, 'PAGE_ALPHA_CONTENT_111', schema, false,
    [{ id: 'ws-anc-0', level: 2, text: 'Alpha Section' }],
    [{ id: 'ws-par-0', text: 'Alpha first paragraph' }]
  );
  const m2 = env.window.LLMPrompt.combinedMessages(
    enabled, 'PAGE_BETA_CONTENT_222', schema, false,
    [{ id: 'ws-anc-9', level: 2, text: 'Beta Section' }],
    [{ id: 'ws-par-9', text: 'Beta first paragraph' }]
  );
  const u1 = m1[1].content, u2 = m2[1].content;
  const shapeIdx = u1.indexOf('Output JSON shape:');
  const dynIdx = u1.indexOf('\n\nHeading anchors (format: id | level | heading text; link as [heading](#id)):\n- ws-anc-0');
  assert.ok(shapeIdx > 0 && shapeIdx < dynIdx, 'Output JSON shape 位于动态内容之前');
  assert.equal(u1.slice(0, dynIdx), u2.slice(0, dynIdx), 'combinedMessages 含 schema 的完整静态前缀在两页间逐字一致');
});

test('F36 大纲锚点修复：模型漏写 #（如 [标题](ws-anc-0) / [标题](h-add-more-agents)）在解析阶段自动补齐为 #id', async () => {
  const env = makeEnv({});
  const C = loadClient(env);
  const rawOutline = [
    '## [Earendil 推出 Pi Roam](ws-anc-0)',
    '- [Pi Roam 让多名用户协作构建](#ws-par-0)',
    '- [小结漏了井号](ws-par-1)',
    '## [Pi Roam：长期运行智能体的协作平台](h-add-more-agents)',
    '- [带源页段落 id 且漏井号](p-intro)',
    '- 详见[某段](p-inline)与普通代码 handlers[key](event) 和 `[code](ws-anc-0)`',
    '- 外链 [官网](https://example.com) 与注入 [x](javascript:alert(1)) / [x](#a b) / [x](#)',
    '```',
    '## [代码块里不改](ws-anc-9)',
    '```',
  ].join('\n');
  env.window.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', key_points: ['a'], outline: rawOutline }) }, finish_reason: 'stop' }] }),
  });
  const r = await C.summarize(CFG, 'text', {
    headings: [
      { id: 'ws-anc-0', level: 1, text: 'Earendil introduces Pi Roam' },
      { id: 'h-add-more-agents', level: 2, text: 'Pi Roam: A collaboration platform' },
    ],
    paragraphs: [
      { id: 'ws-par-0', text: 'first' },
      { id: 'ws-par-1', text: 'second' },
      { id: 'p-intro', text: 'intro' },
      { id: 'p-inline', text: 'inline' },
    ],
  });
  const out = r.fields.outline;
  assert.ok(out.includes('## [Earendil 推出 Pi Roam](#ws-anc-0)'), '补齐 ws-anc-0 前缺失的 #');
  assert.ok(out.includes('## [Pi Roam：长期运行智能体的协作平台](#h-add-more-agents)'), '补齐源页标题 id 前缺失的 #');
  assert.ok(out.includes('- [Pi Roam 让多名用户协作构建](#ws-par-0)'), '已有 # 不重复叠加');
  assert.ok(out.includes('- [小结漏了井号](#ws-par-1)'), '补齐小结 ws-par-1 缺失的 #');
  assert.ok(out.includes('- [带源页段落 id 且漏井号](#p-intro)'), '补齐源页段落 id 缺失的 #');
  assert.ok(out.includes('详见[某段](#p-inline)'), '命中抓取清单的行内锚点也补齐 #');
  assert.ok(out.includes('handlers[key](event)'), '不误改紧邻 ASCII 标识符的数组调用语法');
  assert.ok(out.includes('`[code](ws-anc-0)`'), '不改写行内反引号代码');
  assert.ok(out.includes('[官网](https://example.com)'), 'http 外链保持原样');
  assert.ok(out.includes('[x](javascript:alert(1))') && out.includes('[x](#a b)') && out.includes('[x](#)'), '非白名单/注入向量原样保留不改写');
  assert.ok(out.includes('## [代码块里不改](ws-anc-9)'), '围栏代码块内不改写');
});

// ---- L-05：stripFences 防止 O(n^3) 正则回溯 ----
test('L-05 stripFences: 未闭合超长空白围栏 O(1) 返回（<50ms），正常围栏正确剥离', () => {
  const env = makeEnv({});
  loadClient(env);
  const { stripFences } = env.window.LLMParse;

  // 恶意外观输入：未闭合 ```json\n + 2000 空格 + x（旧正则在此触发 O(n^3) 回溯卡死）
  const unclosed = '```json\n' + ' '.repeat(2000) + 'x';
  const t0 = performance.now();
  const outUnclosed = stripFences(unclosed);
  const dtUnclosed = performance.now() - t0;
  assert.ok(dtUnclosed < 50, `未闭合围栏应在 <50ms 内返回（实际 ${dtUnclosed.toFixed(2)}ms）`);
  assert.equal(outUnclosed, unclosed, '未闭合围栏原样返回（trim 后）');

  // 闭合但含大量空白的围栏也保持 O(n) 瞬时完成
  const closedSpaces = '```json\n' + ' '.repeat(2000) + 'x\n```';
  const t1 = performance.now();
  const outClosed = stripFences(closedSpaces);
  const dtClosed = performance.now() - t1;
  assert.ok(dtClosed < 50, `含大量空白的闭合围栏也应在 <50ms 内完成（实际 ${dtClosed.toFixed(2)}ms）`);
  assert.equal(outClosed, 'x');

  // 常规与边界用例
  assert.equal(stripFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('```JSON\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('```json{"a":1}```'), '{"a":1}');
  assert.equal(stripFences('```\nplain text\n```'), 'plain text');
  assert.equal(stripFences('```'), '```', '长度不足 6 的纯反引号不误切');
  assert.equal(stripFences('``````'), '', '空围栏返回空串');
});
