import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadOptions, readExtFile } from './setup.mjs';

async function bootOptions(env) {
  loadOptions(env);
  const ev = new env.window.Event('DOMContentLoaded');
  env.window.document.dispatchEvent(ev);
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}
function loginMock(payload, status = 200) {
  return { match: (u, i) => /\/api\/login$/.test(u) && (i?.method || '').toUpperCase() === 'POST',
    response: { ok: status < 400, status, json: payload } };
}

test('options 单密码登录成功 → mode:token，存 authToken 并显示已登录', async () => {
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: { serverUrl: 'https://w.test' },
    fetchMocks: [loginMock({ success: true, token: 'T' }, 200)] });
  const win = await bootOptions(env);
  win.document.getElementById('loginPassword').value = 'pw';
  await win.document.getElementById('loginBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get('authToken'), 'T');
  assert.equal(win.document.getElementById('loggedInView').classList.contains('hide'), false);
  const call = env.fetchCalls.find((c) => /\/api\/login$/.test(c.url));
  assert.deepEqual(JSON.parse(call.init.body), { password: 'pw', mode: 'token' });
});

test('options 退出登录 → 先调 POST /api/logout 再清除本地 authToken（修复 Bug #11）', async () => {
  const env = makeEnv({
    htmlText: readExtFile('options.html'),
    storage: { serverUrl: 'https://w.test', authToken: 'TOK-1' },
    fetchMocks: [{ match: (u, i) => /\/api\/logout$/.test(u) && (i?.method || '').toUpperCase() === 'POST',
      response: { ok: true, status: 200, json: { success: true } } }]
  });
  const win = await bootOptions(env);
  await win.document.getElementById('logoutBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  const logoutCall = env.fetchCalls.find((c) => /\/api\/logout$/.test(c.url));
  assert.ok(logoutCall, '登出前必须调用服务端 POST /api/logout');
  assert.equal(logoutCall.init.headers.Authorization, 'Bearer TOK-1');
  assert.equal(env.storageMap.has('authToken'), false);
  assert.equal(win.document.getElementById('loginForm').classList.contains('hide'), false);
});

test('options 单人模式不再有用户名输入框与注册按钮', () => {
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: {} });
  const win = loadOptions(env);
  assert.equal(win.document.getElementById('loginUsername'), null);
  assert.equal(win.document.getElementById('registerBtn'), null);
});

// ---- F29：AI 字段编辑器 + LLM 连接——本地存储（不再同步 /api/me/settings、不再经 worker 转发）----

// 便捷构造：storage 含指定 LLM 字段（其余默认空），加载后返回 window
async function bootLlm(env) {
  const win = await loadOptions(env);
  await new Promise((r) => setTimeout(r, 10));
  return win;
}

test("O1 打开 options → 从 chrome.storage.local 读 LLM 配置 → 渲染字段行 + 输入框（key 本地回读）", async () => {
  const env = makeEnv({
    storage: { serverUrl: "https://w.test", authToken: "T", llm: {
      apiBase: "https://llm/v1", model: "m", apiKey: "sk-secret",
      fields: { summary: { label: "摘要", prompt: "p {{content}}", outputType: "rich_text", enabled: true } },
    } },
    htmlText: readExtFile("options.html"),
  });
  const win = await bootLlm(env);
  const rows = win.document.querySelectorAll("[data-field-row]");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.key, "summary", "字段 key 自动管理（不在界面展示）");
  assert.equal(rows[0].querySelector(".field-label").value, "摘要");
  assert.equal(rows[0].querySelector(".field-type").value, "rich_text");
  assert.equal(win.document.getElementById("llmApiBase").value, "https://llm/v1");
  assert.equal(win.document.getElementById("llmModel").value, "m");
  assert.equal(win.document.getElementById("llmApiKey").value, "sk-secret", "key 本地回读（不清空）");
  assert.ok(win.document.getElementById("llmSaveStatus"), "本地保存状态区存在");
});

test("O2 按类型添加字段 → 预填预设 + debounce 保存到 chrome.storage.local", async () => {
  const env = makeEnv({
    storage: { llm: { apiBase: "", model: "", apiKey: "", fields: { summary: { label: "摘要", prompt: "p {{content}}", outputType: "rich_text", enabled: true } } } },
    htmlText: readExtFile("options.html"),
  });
  const win = await bootLlm(env);
  // 选类型"表格"添加 → 自动 key=data（当前无冲突）、预填预设
  win.document.getElementById("addFieldType").value = "table";
  win.document.getElementById("addField").click();
  const row = win.document.querySelector('[data-field-row][data-key="data"]');
  assert.ok(row, "添加了 data 字段行");
  assert.equal(row.querySelector(".field-label").value, "数据表格", "预填类型预设显示名");
  assert.ok(row.querySelector(".field-prompt").value.includes("table"), "预填类型预设提示词");
  // 富文本预设：默认名称「内容总结」、默认提示词含 {{content}}；同类型追加序号
  win.document.getElementById("addFieldType").value = "rich_text";
  win.document.getElementById("addField").click();
  const rtRow = win.document.querySelector('[data-field-row][data-key="summary_2"]');
  assert.ok(rtRow, "同类型第二个字段 key 追加序号 summary_2");
  // 2026-09-10：预设改为复用默认字段集的优化提示词（不再是一句最简单的英文）
  assert.equal(rtRow.querySelector(".field-prompt").value, win.LLMClient.DEFAULT_FIELDS.summary.prompt,
    "富文本预设 = 默认字段「摘要」的优化提示词");
  assert.ok(rtRow.querySelector(".field-prompt").value.includes("Strict rules"), "预填的是优化版体例而非一句话英文");
  // 编辑 data 行 prompt（重新查询：每次 add 会整体重渲染，旧节点已脱离 DOM）→ debounce 本地保存
  const dataRow = win.document.querySelector('[data-field-row][data-key="data"]');
  dataRow.querySelector(".field-prompt").value = "cp {{content}}";
  dataRow.querySelector(".field-prompt").dispatchEvent(new env.window.Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 1100)); // 等 debounce
  const saved = env.storageMap.get("llm");
  assert.ok(saved, "debounce 后保存 llm 键到本地");
  assert.equal(saved.fields.data.outputType, "table");
  assert.equal(saved.fields.data.prompt, "cp {{content}}");
  assert.equal(saved.fields.summary_2.outputType, "rich_text");
  assert.equal(saved.apiKey, "", "未填 key 则保存空串");
});

test("O2b 添加字段的预设提示词 = 优化版（与默认字段同源，不退回一句话英文）", async () => {
  const env = makeEnv({ storage: {}, htmlText: readExtFile("options.html") });
  const win = await bootLlm(env);
  const def = win.LLMClient.DEFAULT_FIELDS;
  // 空存储 → 字段编辑器载入默认三字段，故同类型新增拿到 _2 后缀
  for (const [type, key, defKey] of [["rich_text", "summary_2", "summary"], ["bullet_list", "key_points_2", "key_points"], ["outline", "outline_2", "outline"]]) {
    win.document.getElementById("addFieldType").value = type;
    win.document.getElementById("addField").click();
    const row = win.document.querySelector(`[data-field-row][data-key="${key}"]`);
    assert.ok(row, `添加了 ${key} 字段行`);
    assert.equal(row.querySelector(".field-prompt").value, def[defKey].prompt,
      `${type} 预设与默认字段「${def[defKey].label}」逐字相同（防两处提示词质量漂移）`);
  }
  // 默认字段集已不含的类型：预设同样要是优化体例，且都保留 {{content}} 占位符
  for (const [type, key] of [["task_list", "action_items"], ["table", "data"], ["quote_list", "quotes"], ["markdown", "markdown"], ["text", "text"]]) {
    win.document.getElementById("addFieldType").value = type;
    win.document.getElementById("addField").click();
    const v = win.document.querySelector(`[data-field-row][data-key="${key}"]`).querySelector(".field-prompt").value;
    assert.ok(v.includes("{{content}}"), `${type} 预设保留 {{content}} 占位符`);
    assert.ok(v.length > 80, `${type} 预设是优化体例而非一句话英文（实际 ${v.length} 字符）`);
  }
  // 2026-10-11：任务列表预设与 llm-config.js 的 TASK_LIST_PROMPT 逐字相同（不同写两份：
  // llm-config.js 的那串同时被老用户迁移用，两处一漂移就会出现「新加的字段是新提示词、
  // 老字段迁移成旧提示词」的静默分叉）
  assert.equal(
    win.document.querySelector('[data-field-row][data-key="action_items"]').querySelector(".field-prompt").value,
    win.LLMClient.TASK_LIST_PROMPT,
    "任务列表预设与 LLMClient.TASK_LIST_PROMPT 逐字相同（迁移与预设同源）"
  );
});

test("O3 移除网页 LLM 设置跳转按钮", () => {
  const env = makeEnv({ storage: {}, htmlText: readExtFile("options.html") });
  const win = loadOptions(env);
  assert.equal(win.document.getElementById("llmSettingsBtn"), null, "llmSettingsBtn 已移除");
});

test("O4 上移/下移重排字段行（fieldsCache 与 DOM 同步 + 本地保存）", async () => {
  const fields = {
    a: { label: "A", prompt: "pa {{content}}", outputType: "rich_text", enabled: true },
    b: { label: "B", prompt: "pb {{content}}", outputType: "rich_text", enabled: true },
    c: { label: "C", prompt: "pc {{content}}", outputType: "rich_text", enabled: true },
  };
  const env = makeEnv({ storage: { llm: { apiBase: "", model: "", apiKey: "", fields } }, htmlText: readExtFile("options.html") });
  const win = await bootLlm(env);
  const keys = () => [...win.document.querySelectorAll("[data-field-row]")].map((n) => n.dataset.key);
  assert.deepEqual(keys(), ["a", "b", "c"]);
  win.document.querySelector("[data-field-row] .field-down").click(); // a ↓ → b,a,c
  assert.deepEqual(keys(), ["b", "a", "c"]);
  win.document.querySelectorAll("[data-field-row]")[1].querySelector(".field-up").click(); // a ↑ → a,b,c
  assert.deepEqual(keys(), ["a", "b", "c"]);
  win.document.querySelectorAll("[data-field-row]")[2].querySelector(".field-up").click(); // c ↑ → a,c,b
  assert.deepEqual(keys(), ["a", "c", "b"]);
});

test("O5 编辑 LLM 连接输入 → debounce 保存到本地 storage（key 不清空、可回读）", async () => {
  const env = makeEnv({ storage: { llm: { apiBase: "", model: "", apiKey: "", fields: { summary: { label: "S", prompt: "p {{content}}", outputType: "rich_text", enabled: true } } } }, htmlText: readExtFile("options.html") });
  const win = await bootLlm(env);
  const keyInput = win.document.getElementById("llmApiKey");
  keyInput.value = "sk-new";
  keyInput.dispatchEvent(new env.window.Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 1100)); // 等 debounce
  const saved = env.storageMap.get("llm");
  assert.ok(saved, "LLM 输入后 debounce 保存");
  assert.equal(saved.apiKey, "sk-new", "key 保留在本地存储");
  assert.equal(keyInput.value, "sk-new", "输入框不回读清空（本地回读）");
});

// ---- 测试连接：扩展直接 fetch LLM 端点（不再经 worker /api/me/llm-test）----
test("O6 测试连接 → 直连 LLM 发 ping → 显示连接成功", async () => {
  const captured = [];
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: {} });
  env.window.fetch = async (url, init) => {
    captured.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'pong' } }] }) };
  };
  const win = await bootOptions(env);
  win.document.getElementById('llmApiBase').value = 'https://api.openai.com/v1';
  win.document.getElementById('llmModel').value = 'gpt-4o-mini';
  win.document.getElementById('llmApiKey').value = 'sk-new';
  win.document.getElementById('llmTestBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(captured.length, 1, '测试连接只发一次请求');
  assert.match(captured[0].url, /\/chat\/completions$/, '直达 LLM 端点');
  const body = JSON.parse(captured[0].init.body);
  assert.equal(body.messages[1].content, 'ping', '发最小 ping 请求');
  assert.equal(captured[0].init.headers.Authorization, 'Bearer sk-new');
  assert.equal(win.document.getElementById('llmTestStatus').textContent, '连接成功');
});

test("O6b 测试连接失败（LLM 401）→ 显示具体错误而非对话内容", async () => {
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: {} });
  env.window.fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => 'bad key' });
  const win = await bootOptions(env);
  win.document.getElementById('llmApiBase').value = 'https://api.openai.com/v1';
  win.document.getElementById('llmModel').value = 'gpt-4o-mini';
  win.document.getElementById('llmApiKey').value = 'sk-new';
  win.document.getElementById('llmTestBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('llmTestStatus').textContent, /401/, '失败显示具体错误');
});

test("O7 API Key 密码框显示/隐藏切换", async () => {
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: {} });
  const win = await bootOptions(env);
  const input = win.document.getElementById('llmApiKey');
  const toggle = win.document.getElementById('llmKeyToggle');
  assert.equal(input.type, 'password', '默认密码框');
  toggle.click();
  assert.equal(input.type, 'text', '点显示 → text');
  assert.match(toggle.textContent, /隐藏/);
  toggle.click();
  assert.equal(input.type, 'password', '再点 → 回到密码框');
});

// ---- 2026-09-11 字段编辑器布局：控件统一样式 + 启用勾选移到左侧 + 提示词框锁宽 ----

test("O8 字段行结构：显示名 input 显式带 type=text、启用勾选在最左、按钮非提交型", async () => {
  const env = makeEnv({ storage: {}, htmlText: readExtFile("options.html") });
  const win = await bootLlm(env);
  const row = win.document.querySelector("[data-field-row]");
  // 根因：el() 建出来的 `<input>` 没有 type 属性节点 → CSS `input[type=text]` 匹配不到 →
  // 落到 UA 默认样式（2px inset 深灰边框/直角/零内边距），与旁边的下拉框并排像两种控件。
  const label = row.querySelector(".field-label");
  assert.equal(label.getAttribute("type"), "text", "显示名显式 type=text（否则 input[type=text] 规则不命中）");
  assert.equal(label.tagName, "INPUT");
  const head = row.querySelector(".field-head");
  assert.deepEqual([...head.children].map((n) => n.className),
    ["field-enabled", "field-label", "field-type", "field-btn field-up", "field-btn field-down", "field-btn field-del"],
    "头部顺序：启用勾选在最左，其后显示名 → 类型 → 排序/删除（类名同时是 CSS 钩子，一并钉住）");
  assert.ok(row.querySelector(".field-enabled").getAttribute("title"), "启用勾选带说明性 title");
  for (const b of row.querySelectorAll("button")) {
    assert.equal(b.getAttribute("type"), "button", "按钮显式 type=button（不意外提交）");
  }
  assert.equal(row.querySelector(".field-prompt").style.height, "38px",
    "提示词框按内容自适应高度（jsdom 量不出 scrollHeight → 回落 min-height）");
});

test("O9 字段排序按钮：首行 ↑ 置灰、末行 ↓ 置灰（单字段两个都置灰）", async () => {
  const fields = {
    a: { label: "A", prompt: "pa {{content}}", outputType: "rich_text", enabled: true },
    b: { label: "B", prompt: "pb {{content}}", outputType: "rich_text", enabled: true },
    c: { label: "C", prompt: "pc {{content}}", outputType: "rich_text", enabled: true },
  };
  const env = makeEnv({ storage: { llm: { apiBase: "", model: "", apiKey: "", fields } }, htmlText: readExtFile("options.html") });
  const win = await bootLlm(env);
  const rows = [...win.document.querySelectorAll("[data-field-row]")];
  assert.deepEqual(rows.map((r) => r.querySelector(".field-up").disabled), [true, false, false], "只有首行 ↑ 置灰");
  assert.deepEqual(rows.map((r) => r.querySelector(".field-down").disabled), [false, false, true], "只有末行 ↓ 置灰");

  const one = makeEnv({ storage: { llm: { apiBase: "", model: "", apiKey: "", fields: { a: fields.a } } }, htmlText: readExtFile("options.html") });
  const win1 = await bootLlm(one);
  const only = win1.document.querySelector("[data-field-row]");
  assert.equal(only.querySelector(".field-up").disabled, true, "单字段时 ↑ 置灰");
  assert.equal(only.querySelector(".field-down").disabled, true, "单字段时 ↓ 置灰");
});

test("O10 取消勾选启用 → 行淡出（is-off）且本地保存 enabled:false", async () => {
  const env = makeEnv({
    storage: { llm: { apiBase: "", model: "", apiKey: "", fields: { summary: { label: "摘要", prompt: "p {{content}}", outputType: "rich_text", enabled: true } } } },
    htmlText: readExtFile("options.html"),
  });
  const win = await bootLlm(env);
  const row = win.document.querySelector('[data-field-row][data-key="summary"]');
  assert.equal(row.classList.contains("is-off"), false, "默认勾选 = 不淡出");
  const chk = row.querySelector(".field-enabled");
  chk.checked = false;
  chk.dispatchEvent(new win.Event("change", { bubbles: true }));
  assert.ok(row.classList.contains("is-off"), "取消勾选后整行淡出（否则界面上看不出「已禁用」）");
  await new Promise((r) => setTimeout(r, 1100)); // 等 debounce
  assert.equal(env.storageMap.get("llm").fields.summary.enabled, false, "禁用状态落本地存储");
  chk.checked = true;
  chk.dispatchEvent(new win.Event("change", { bubbles: true }));
  assert.equal(row.classList.contains("is-off"), false, "重新勾选即恢复");
});

test("O12 抓取设置「包含图片」：读取存储值 + 勾选变化即时写回（2026-09-23 从面板移入设置页）", async () => {
  const env = makeEnv({
    storage: { serverUrl: "https://w.test", includeImages: true },
    htmlText: readExtFile("options.html"),
  });
  const win = await bootOptions(env);
  const box = win.document.getElementById("includeImages");
  assert.ok(box, "设置页有「包含图片」复选框");
  assert.equal(box.checked, true, "打开设置页读取存储值（缺键回落 false）");
  box.checked = false;
  box.dispatchEvent(new win.Event("change"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get("includeImages"), false, "勾选变化即写回存储（面板抓取时读它）");
  assert.match(win.document.getElementById("statusBar").textContent, /包含图片/, "保存后有状态反馈");
});

test("O11 SYNC options.html CSS：控件统一选择器 + 提示词框锁宽 + 头部窄窗换行 + 下拉自绘箭头", () => {
  const html = readExtFile("options.html");
  // jsdom 不解析这些 CSS 的实际生效结果，故按源码结构守卫（同 popup SYNC 测试的做法）
  assert.ok(html.includes("input:not([type])"),
    "控件公共规则已含 input:not([type])——兜住不写 type 的 input（本轮根因）");
  assert.match(html, /\.field-prompt\s*\{[^}]*resize:\s*none/, "提示词框 resize:none（否则可被拖出卡片外，用户截图所见）");
  assert.match(html, /\.field-head\s*\{[^}]*flex-wrap:\s*wrap/, "字段头窄窗口换行，而不是把显示名压成 46px");
  assert.match(html, /select\s*\{[^}]*appearance:\s*none/, "下拉框自绘箭头（原生外观与 input 不同高）");
  assert.ok(html.includes("input[type=text], input[type=password], input:not([type]), select, textarea"),
    "input 与 select 共用同一条规格规则（内边距/边框/圆角一致，高度才对得上）");
});

test("O13 多平台 LLM 管理：添加 DeepSeek 与通义千问预设、独立保存 Key/联网开关、拉取 /models 与同步 models.dev", async () => {
  const fetched = [];
  const env = makeEnv({
    storage: {},
    htmlText: readExtFile("options.html"),
  });
  env.window.fetch = async (url) => {
    fetched.push(String(url));
    if (String(url).endsWith("/models")) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek-chat" }, { id: "deepseek-flash" }] }) };
    }
    if (String(url).includes("models.dev")) {
      return { ok: true, status: 200, json: async () => ({ id: "deepseek", api: "https://api.deepseek.com", models: { "deepseek-reasoner": { id: "deepseek-reasoner" } } }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const win = await bootLlm(env);

  // 添加 DeepSeek 预设 → 自动填好地址和默认模型
  win.document.getElementById("llmPresetSelect").value = "deepseek";
  win.document.getElementById("llmAddProfileBtn").click();
  assert.equal(win.document.getElementById("llmApiBase").value, "https://api.deepseek.com");
  assert.equal(win.document.getElementById("llmModel").value, "deepseek-chat");
  win.document.getElementById("llmApiKey").value = "sk-deepseek";
  win.document.getElementById("llmWebSearch").checked = true;
  win.document.getElementById("llmWebSearch").dispatchEvent(new win.Event("change", { bubbles: true }));
  win.document.getElementById("llmExtraBody").value = '{"temperature":0.5}';
  win.document.getElementById("llmExtraBody").dispatchEvent(new win.Event("input", { bubbles: true }));

  // 拉取平台 /models
  win.document.getElementById("llmFetchModelsBtn").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(fetched.some((u) => u === "https://api.deepseek.com/models"), "调用 DeepSeek /models 接口");
  const opts = [...win.document.getElementById("llmModelSelect").options].map((o) => o.value);
  assert.ok(opts.includes("deepseek-flash"), "拉取的模型写入下拉选项");

  // 从下拉选择 deepseek-flash
  win.document.getElementById("llmModelSelect").value = "deepseek-flash";
  win.document.getElementById("llmModelSelect").dispatchEvent(new win.Event("change", { bubbles: true }));
  assert.equal(win.document.getElementById("llmModel").value, "deepseek-flash");

  // 同步 models.dev 参考目录
  win.document.getElementById("llmSyncModelsDevBtn").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(fetched.some((u) => u.includes("models.dev/providers/deepseek.json")), "按需拉取 models.dev 分片");
  const optsAfterDev = [...win.document.getElementById("llmModelSelect").options].map((o) => o.value);
  assert.ok(optsAfterDev.includes("deepseek-reasoner"), "models.dev 参考模型并入下拉列表");

  // 再添加通义千问预设，各自 Key 互不覆盖
  win.document.getElementById("llmPresetSelect").value = "qwen";
  win.document.getElementById("llmAddProfileBtn").click();
  assert.equal(win.document.getElementById("llmApiBase").value, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  win.document.getElementById("llmApiKey").value = "sk-qwen";
  win.document.getElementById("llmApiKey").dispatchEvent(new win.Event("input", { bubbles: true }));

  await new Promise((r) => setTimeout(r, 1100)); // 等 debounce 落库
  const saved = env.storageMap.get("llm");
  assert.equal(saved.profiles.length, 3, "原默认 + DeepSeek + 通义千问 共 3 个配置");
  const ds = saved.profiles.find((p) => p.presetId === "deepseek");
  const qw = saved.profiles.find((p) => p.presetId === "qwen");
  assert.equal(ds.apiKey, "sk-deepseek");
  assert.equal(ds.model, "deepseek-flash");
  assert.equal(ds.webSearch, true);
  assert.equal(qw.apiKey, "sk-qwen");
  assert.equal(saved.activeProfileId, qw.id, "当前激活为通义千问");

  // 点 DeepSeek chip 一键切回
  win.document.querySelector(`[data-profile-id="${ds.id}"]`).click();
  assert.equal(win.document.getElementById("llmApiKey").value, "sk-deepseek");
  assert.equal(win.document.getElementById("llmWebSearch").checked, true);
});

test("O14 设置页左侧四个分页栏目：分组归属、点击切换与「关于本插件」信息（GitHub 与版本）", async () => {
  const env = makeEnv({ storage: {}, htmlText: readExtFile("options.html") });
  env.window.chrome.runtime.getManifest = () => ({ version: "1.2.3" });
  const win = await bootOptions(env);
  const doc = win.document;

  const tabs = [...doc.querySelectorAll(".options-nav [data-tab]")];
  assert.deepEqual(tabs.map((b) => b.dataset.tab), ["server", "llm", "capture", "about"], "四个左侧分页栏目按顺序存在");
  assert.equal(doc.querySelector('[data-panel="server"]').hidden, false, "默认显示服务器与账户分页");
  assert.equal(doc.querySelector('[data-panel="llm"]').hidden, true, "其余分页默认隐藏");

  // 确认各核心区块落入正确分页
  assert.ok(doc.querySelector('[data-panel="server"]').contains(doc.getElementById("serverUrl")));
  assert.ok(doc.querySelector('[data-panel="server"]').contains(doc.getElementById("loginForm")));
  assert.ok(doc.querySelector('[data-panel="llm"]').contains(doc.getElementById("llmProfileEditor")));
  assert.ok(doc.querySelector('[data-panel="capture"]').contains(doc.getElementById("extractionMethod")));
  assert.ok(doc.querySelector('[data-panel="capture"]').contains(doc.getElementById("fieldsEditor")));
  assert.ok(doc.querySelector('[data-panel="about"]').contains(doc.getElementById("privacyPolicyLink")));
  assert.ok(doc.querySelector('[data-panel="about"]').contains(doc.getElementById("aboutGithubLink")));

  // 点击切换到「AI 提供商」与「隐私与关于」
  doc.querySelector('[data-tab="llm"]').click();
  assert.equal(doc.querySelector('[data-panel="llm"]').hidden, false);
  assert.equal(doc.querySelector('[data-panel="server"]').hidden, true);
  assert.equal(doc.querySelector('[data-tab="llm"]').getAttribute("aria-selected"), "true");

  doc.querySelector('[data-tab="about"]').click();
  assert.equal(doc.querySelector('[data-panel="about"]').hidden, false);
  assert.equal(doc.getElementById("aboutVersion").textContent, "v1.2.3", "版本号从 manifest 读取");
  assert.equal(doc.getElementById("aboutGithubLink").href, "https://github.com/silentcentralia/Pagewrap", "GitHub 链接正确写入");
});
