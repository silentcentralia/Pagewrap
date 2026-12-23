// qa.test.mjs — F37 网页问答：LLMClient.chat 流式/回落 + popup 问答逻辑（messages 构造、
// 逐轮勾选、场景守卫、流式渲染）+ sidepanel per-tab 对话保留
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadLlmClient } from './setup.mjs';

function loadClient(env) {
  loadLlmClient(env);
  return env.window.LLMClient;
}

const CFG = {
  apiBase: 'https://llm.test/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  fields: {},
};

// 构造 SSE 流式 Response 形对象：chunks 是 SSE 文本片段数组（模拟网络分片，可故意切开 JSON 行）
function sseResponse(chunks) {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: {
      getReader() {
        return {
          async read() {
            if (i < chunks.length) return { done: false, value: encoder.encode(chunks[i++]) };
            return { done: true, value: undefined };
          },
        };
      },
    },
  };
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

test('chat: SSE 流式逐 delta 回调 + 汇总全文返回 + finish_reason', async () => {
  const env = makeEnv({
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      // 故意把一条 JSON 行劈成两个网络分片，验证跨片拼接
      raw: sseResponse([
        sse({ choices: [{ delta: { content: '你好' } }] }).slice(0, 20),
        sse({ choices: [{ delta: { content: '你好' } }] }).slice(20),
        sse({ choices: [{ delta: { content: '，世界' } }] }),
        ': keep-alive 注释行\n\n',
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]),
    }],
  });
  const C = loadClient(env);
  const deltas = [];
  let finish = '';
  const out = await C.chat(CFG, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '页面内容…\n问题：这是什么？' },
  ], { onDelta: (frag, full) => deltas.push([frag, full]), onFinishReason: (r) => { finish = r; } });
  assert.equal(out, '你好，世界', '完整回答 = delta 之和');
  assert.deepEqual(deltas.map((d) => d[0]), ['你好', '，世界'], '两个文本 delta 各回调一次');
  assert.deepEqual(deltas.map((d) => d[1]), ['你好', '你好，世界'], 'full 参数为累计全文');
  assert.equal(finish, 'stop', 'finish_reason 透传');
  // 请求体带 stream:true 且包含完整 messages
  const body = JSON.parse(env.fetchCalls[0].init.body);
  assert.equal(body.stream, true);
  assert.equal(body.messages.length, 2);
});

test('chat: 端点忽略 stream 参数回非 SSE 响应（无 event-stream）→ 回落路径仍拿到全文', async () => {
  // fetch mock 返回非 SSE / 非 JSON 文本头且无 body → callLLMStream 判 noStream → chat 回落 callLLM
  let calls = 0;
  const env = makeEnv({
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      response: { ok: true, status: 200, json: { choices: [{ message: { content: '整包回答' }, finish_reason: 'stop' }] } },
    }],
  });
  env.window.fetch = async (url, init) => {
    calls++;
    return {
      ok: true, status: 200,
      headers: { get: () => (calls === 1 ? 'text/plain' : 'application/json') }, // 首请求非 event-stream
      body: undefined,
      json: async () => ({ choices: [{ message: { content: '整包回答' }, finish_reason: 'stop' }] }),
      text: async () => '',
    };
  };
  const C = loadClient(env);
  const deltas = [];
  const out = await C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: (f) => deltas.push(f) });
  assert.equal(out, '整包回答', '回落非流式仍返回完整回答');
  assert.equal(deltas.length, 0, '无 delta 回调');
  assert.equal(calls, 2, '流式尝试 1 次 + 回落 1 次');
});

test('chat: 流式 HTTP 400（端点拒绝 stream 参数）且未吐 delta → 回落非流式', async () => {
  let calls = 0;
  const env = makeEnv({});
  env.window.fetch = async () => {
    calls++;
    if (calls === 1) {
      return { ok: false, status: 400, headers: { get: () => 'application/json' }, body: undefined, text: async () => 'stream not supported' };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, body: undefined, json: async () => ({ choices: [{ message: { content: '回落回答' } }] }), text: async () => '' };
  };
  const C = loadClient(env);
  const out = await C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: () => {} });
  assert.equal(out, '回落回答');
  assert.equal(calls, 2);
});

test('chat: 429 限流不回落（重试只会翻倍等待）；未配置 LLM 直接抛', async () => {
  let calls = 0;
  const env = makeEnv({});
  env.window.fetch = async () => {
    calls++;
    return { ok: false, status: 429, headers: { get: () => 'application/json' }, body: undefined, text: async () => 'rate limited' };
  };
  const C = loadClient(env);
  await assert.rejects(() => C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: () => {} }), /429/);
  assert.equal(calls, 1, '429 不做流式回落重试');
  await assert.rejects(() => C.chat({ apiBase: '', apiKey: '', model: '' }, []), /请在设置页配置 LLM/);
});

test('chat: 外部 signal 取消 → canceled 标记（popup 区分于超时）', async () => {
  const env = makeEnv({});
  const encoder = new TextEncoder();
  const ac = new AbortController();
  env.window.fetch = async (url, init) => {
    // 立刻触发取消，再返回一个永远读不完的流
    ac.abort();
    return {
      ok: true, status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader() {
          return {
            async read() {
              // 用 signal 检查模拟 fetch 的 abort 行为
              if (ac.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
              return { done: false, value: encoder.encode(sse({ choices: [{ delta: { content: 'x' } }] })) };
            },
          };
        },
      },
    };
  };
  const C = loadClient(env);
  await assert.rejects(
    () => C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: () => {}, signal: ac.signal }),
    (e) => e.canceled === true && /已取消/.test(e.message)
  );
});

test('chat: 流式空输出（event-stream 但无 delta）→ noStream 回落非流式', async () => {
  let calls = 0;
  const env = makeEnv({});
  const encoder = new TextEncoder();
  env.window.fetch = async () => {
    calls++;
    if (calls === 1) return sseResponse(['data: [DONE]\n\n']);
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, body: undefined, json: async () => ({ choices: [{ message: { content: '兜底' } }] }), text: async () => '' };
  };
  const C = loadClient(env);
  const out = await C.chat(CFG, [{ role: 'user', content: 'q' }], { onDelta: () => {} });
  assert.equal(out, '兜底');
  assert.equal(calls, 2);
});

// ---- popup-qa.js 问答逻辑（F37）：askQa 全流程 / 勾选过滤 / 场景守卫 / 清空 / 失败回退 ----
import { loadPopup, loadSidepanel, readExtFile as readExtFile2 } from './setup.mjs';

async function bootPopup(env) {
  loadPopup(env);
  env.window.document.dispatchEvent(new env.window.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}

const QA_CFG = {
  apiBase: 'https://llm.test/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  fields: { summary: { label: '摘要', prompt: '总结 {{content}}', outputType: 'rich_text', enabled: true } },
};

function markQaCaptured(win) {
  win.currentCapture = { html: '<p>a</p>', mode: 'main', title: '测试页', url: 'https://a.test/', text: '页面正文文本', meta: {} };
  win.currentSummary = null;
  win.currentQa = null;
  win.showCapturedContent();
}

// 造问答状态（多对话模型）：convs = 「每个对话的轮次数组」的数组；默认活动对话 = 最后一个。
function seedQa(win, convs, activeIndex = Math.max(0, convs.length - 1)) {
  win.currentQa = {
    sceneCapture: win.currentCapture,
    conversations: convs.map((turns, i) => ({ sessionId: 'sess-' + i, turns })),
    activeIndex,
  };
  return win.currentQa;
}

// 活动对话的轮次（断言用短手）
const activeTurns = (win) => win.currentQa.conversations[win.currentQa.activeIndex].turns;

test('askQa 全流程：流式回答落轮次 + 渲染 + 请求 messages 含 system/context/问题', async () => {
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      raw: sseResponse([
        sse({ choices: [{ delta: { content: '答案' } }] }),
        sse({ choices: [{ delta: { content: '第一' } }] }),
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]),
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '这篇文章讲了什么？';
  await win.askQa();
  await new Promise((r) => setTimeout(r, 120)); // 等节流渲染 flush

  assert.equal(activeTurns(win).length, 1, '一轮落库');
  assert.equal(activeTurns(win)[0].q, '这篇文章讲了什么？');
  assert.equal(activeTurns(win)[0].a, '答案第一', '流式 delta 汇总为完整回答');
  const box = win.document.getElementById('qaMessages');
  assert.ok(box.innerHTML.includes('这篇文章讲了什么？'), '问题已渲染（esc 纯文本）');
  assert.ok(box.innerHTML.includes('答案第一'), '回答已渲染');
  assert.match(win.document.getElementById('qaInfo').textContent, /1 轮/);
  // 请求体：system + context user + assistant 确认 + 问题 user
  const body = JSON.parse(env.fetchCalls[0].init.body);
  assert.equal(body.messages.length, 4);
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[1].content.includes('页面正文文本'), '页面全文作为首条 user context');
  assert.ok(body.messages[1].content.includes('测试页'), 'context 带标题');
  assert.equal(body.messages[3].content, '这篇文章讲了什么？');
  assert.equal(win.document.getElementById('qaSendBtn').disabled, false, '完成后发送恢复可用');
});

test('askQa 多轮：第二轮 messages 追加第一轮 q/a 历史', async () => {
  let call = 0;
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      raw: () => sseResponse([sse({ choices: [{ delta: { content: '答' + (++call) } }] }), 'data: [DONE]\n\n']),
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '问1';
  await win.askQa();
  win.document.getElementById('qaInput').value = '问2';
  await win.askQa();
  const body = JSON.parse(env.fetchCalls[1].init.body);
  const roles = body.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'user', 'assistant', 'user'], '历史完整追加');
  assert.equal(body.messages[3].content, '问1');
  assert.equal(body.messages[4].content, '答1');
  assert.equal(body.messages[5].content, '问2');
});

test('askQa 失败（HTTP 500）：轮次移除、问题退回输入框、错误可行动', async () => {
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      response: { ok: false, status: 500, json: { error: 'boom' } },
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '会失败的问题';
  await win.askQa();
  assert.equal(activeTurns(win).length, 0, '失败轮次不留在会话里');
  assert.equal(win.document.getElementById('qaInput').value, '会失败的问题', '问题退回输入框（不吞用户输入）');
  assert.match(win.document.getElementById('qaStatusText').textContent, /HTTP 500/);
});

test('buildQaJson 逐轮勾选过滤：include=false 与空回答轮不上传', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [[
    { q: '问1', a: '答1', include: true },
    { q: '问2', a: '答2', include: false },
    { q: '问3', a: '', include: true },   // 未完成轮（流式中）不上传
  ]]);
  const j = win.buildQaJson();
  assert.equal(j.version, 1);
  // jsdom window 域对象与 node 字面量原型不同，deepStrictEqual 会误报——JSON 序列化比较（同 llm-client.test）
  assert.equal(JSON.stringify(j.turns), JSON.stringify([{ q: '问1', a: '答1' }]), '只含勾选且有回答的轮次');
  // 全部未勾选 → null
  win.currentQa.conversations[0].turns[0].include = false;
  assert.equal(win.buildQaJson(), null, '全部未勾选=不上传');
  // 场景不匹配（qa 属于旧抓取对象）→ null
  win.currentQa.conversations[0].turns[0].include = true;
  win.currentQa.sceneCapture = { other: true };
  assert.equal(win.buildQaJson(), null, '对话不属于当前抓取 → 不上传');
});

test('buildQaJson 拍平【全部对话】的勾选轮次（按对话序→轮次序），并截断到 worker 的 20 轮上限', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [
    [{ q: 'A1', a: 'a1', include: true }, { q: 'A2', a: 'a2', include: false }],
    [{ q: 'B1', a: 'b1', include: true }],
  ]);
  const j = win.buildQaJson();
  assert.equal(JSON.stringify(j.turns), JSON.stringify([{ q: 'A1', a: 'a1' }, { q: 'B1', a: 'b1' }]),
    '跨对话拍平：旧对话里勾选的轮次也上传，未勾选的不上传');
  // 超过 20 轮 → 截断到 20（worker sanitizeQa 只保留前 20，客户端先截断避免服务端静默丢）
  seedQa(win, [[...Array(25)].map((_, i) => ({ q: 'q' + i, a: 'a' + i, include: true }))]);
  const capped = win.buildQaJson();
  assert.equal(capped.turns.length, 20, '截断到 20 轮');
  assert.equal(capped.turns[0].q, 'q0');
  assert.equal(capped.turns[19].q, 'q19');
});

test('提示行显示已勾选轮次，超过 20 轮时转红提示（分享页只保留前 20）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [[{ q: '问1', a: '答1', include: true }]]);
  win.renderQaTurns();
  const hint = win.document.getElementById('qaHint');
  assert.match(hint.textContent, /已勾选 1 轮/, '显示已勾选数');
  seedQa(win, [[...Array(21)].map((_, i) => ({ q: 'q' + i, a: 'a' + i, include: true }))]);
  win.renderQaTurns();
  assert.match(hint.textContent, /只保留前 20 轮/, '超限明说（不静默丢）');
  assert.ok(hint.classList.contains('qa-hint-warn'), '超限用警告样式');
});

test('「新对话」追加新对话并【保留旧对话】；场景令牌：重抓取（新对象）后 showCapturedContent 重置问答', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [[{ q: '旧问', a: '旧答', include: true }]]);
  win.renderQaTurns();
  win.startNewConversation();
  assert.equal(win.currentQa.conversations.length, 2, '旧对话保留，追加一个新对话');
  assert.equal(win.currentQa.activeIndex, 1, '新对话成为活动对话');
  assert.equal(win.currentQa.conversations[0].turns[0].q, '旧问', '旧对话的轮次不丢');
  assert.ok(win.document.getElementById('qaMessages').innerHTML.includes('旧问'), '旧对话仍在页面上');
  // 重抓取 → 新 capture 对象 → 旧对话不跟到新抓取上
  const old = win.currentCapture;
  win.currentCapture = { ...old, text: '新页面' };
  win.showCapturedContent();
  assert.equal(win.currentQa, null, '新抓取对象开新问答（旧对话上下文已过期）');
});

test('shareQaSection / assembleFullShareHtml：勾选问答烘进 full 模式分享 HTML（web-share-qa）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const qaJson = { version: 1, turns: [{ q: '问<b>x</b>', a: '**答**要点' }] };
  const html = win.shareQaSection(qaJson);
  assert.ok(html.includes('id="web-share-qa"'), '问答区容器');
  assert.ok(html.includes('Q：问&lt;b&gt;x&lt;/b&gt;'), '问题 esc 转义');
  assert.ok(html.includes('<strong>答</strong>'), '回答走 Markdown 白名单渲染');
  const full = win.assembleFullShareHtml('<html><head></head><body>正文</body></html>', {}, null, 'T', qaJson);
  assert.ok(full.includes('id="web-share-qa"'), '烘进完整分享 HTML');
  assert.ok(win.assembleFullShareHtml('<html><head></head><body>x</body></html>', {}, null, 'T', null).includes('web-share-qa') === false, '无问答不渲染问答区');
});

// ---- sidepanel per-tab 对话保留（F37）：切 tab 缓存/恢复 + 场景守卫归档 ----

test('切 tab：对话随缓存走，切回恢复；无缓存 tab 清问答', async () => {
  const env = makeEnv({ htmlText: readExtFile2('sidepanel.html'), activeTabId: 1 });
  loadSidepanel(env);
  const win = env.window;
  await new Promise((r) => setTimeout(r, 0));

  markQaCaptured(win);
  seedQa(win, [[{ q: 'A页问题', a: 'A页回答', include: true }]]);

  env.onActivatedListeners[0]({ tabId: 2 }); // 切走：tab1 缓存含 qa
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.currentQa, null, '切到无缓存 tab：问答面板清空');

  env.onActivatedListeners[0]({ tabId: 1 }); // 切回：恢复 tab1 的对话
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.currentQa.conversations[0].turns.length, 1, '切回恢复该 tab 自己的对话');
  assert.equal(win.currentQa.conversations[0].turns[0].q, 'A页问题');
  assert.ok(win.document.getElementById('qaMessages').innerHTML.includes('A页问题'), '恢复后渲染');
});

test('问答流式期间切走 → 完成后归档回原页（archiveQaToOrigin），切回即见，不串当前面板', async () => {
  const env = makeEnv({
    htmlText: readExtFile2('sidepanel.html'),
    activeTabId: 1, activeTabUrl: 'https://a.test/',
    storage: { llm: QA_CFG },
  });
  let finishLLM;
  env.window.fetch = () => new Promise((resolve) => {
    finishLLM = () => resolve(sseResponse([
      sse({ choices: [{ delta: { content: '归档回答' } }] }),
      'data: [DONE]\n\n',
    ]));
  });
  loadSidepanel(env);
  const win = env.window;
  await new Promise((r) => setTimeout(r, 0));

  markQaCaptured(win);
  win.document.getElementById('qaInput').value = 'A页问题';
  const pending = win.askQa();
  await new Promise((r) => setTimeout(r, 0));

  env.onActivatedListeners[0]({ tabId: 2 }); // 流式期间切走
  await new Promise((r) => setTimeout(r, 0));
  finishLLM();
  await pending;
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(win.currentQa, null, '未把 A 页回答写进当前（空白）面板');
  env.onActivatedListeners[0]({ tabId: 1 }); // 切回 A
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.currentQa.conversations[0].turns[0].a, '归档回答', '回答已归档回原页，切回即见');
  assert.ok(win.document.getElementById('qaMessages').innerHTML.includes('归档回答'), '归档内容渲染');
});

// ---- F37 修复守卫（2026-09-17 用户实测「回答展示不完整」）----
// 根因：给 #qaMessages 加了 max-height:360px + overflow-y:auto 自建了**第二个滚动容器**，
// 违反 2026-08-20「面板是唯一滚动容器」决策——长回答被齐腰截断，且滚动条 auto-hide 让
// 「下面还有内容」完全不可见。此测试锁住该 CSS 决策，防回归。
test('F37 回归守卫：sidepanel.html 的 #qaMessages 不得自建滚动容器', () => {
  const f = 'sidepanel.html';
  const rule = readExtFile2(f).match(/#qaMessages\s*\{([\s\S]*?)\}/);
  assert.ok(rule, f + ' 能定位 #qaMessages 规则');
  assert.ok(!/max-height/.test(rule[1]), f + '：#qaMessages 不得设 max-height（长回答会被截断）');
  assert.ok(!/overflow/.test(rule[1]), f + '：#qaMessages 不得设 overflow（自建滚动条 = 第二滚动容器）');
});

// F38（2026-09-18）：opencode 端点要求 x-opencode-session 稳定到「一条会话」——
// 问答的「一条会话」= 面板里的一串对话（多对话模型下每个对话各一条），所以 id 存在「对话对象」
// 上跨轮复用（每轮新生成会让厂商把同一条对话当成 N 条，丢掉路由/前缀缓存优化），点「新对话」才是新会话。
test('F38 问答：同一对话各轮共用同一 opencode 会话 id，新对话后换新', async () => {
  let n = 0;
  const env = makeEnv({
    storage: { llm: { ...QA_CFG, apiBase: 'https://opencode.ai/zen/go/v1' } },
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      raw: () => sseResponse([sse({ choices: [{ delta: { content: '答' + (++n) } }] }), 'data: [DONE]\n\n']),
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '问1';
  await win.askQa();
  win.document.getElementById('qaInput').value = '问2';
  await win.askQa();
  const ids = env.fetchCalls.map((c) => c.init.headers['x-opencode-session']);
  assert.equal(ids.length, 2, '两轮各一次请求');
  assert.ok(ids[0] && ids[1], '两轮都带会话头');
  assert.equal(ids[0], ids[1], '同一对话的两轮共用同一会话 id');
  assert.equal(win.currentQa.conversations[0].sessionId, ids[0], '会话 id 存在对话对象上（切 tab 归档/恢复时随之保留）');
  // 点「新对话」= 新会话 → 新 id（厂商侧不该把两条无关对话算成一条）；旧对话保留
  win.startNewConversation();
  win.document.getElementById('qaInput').value = '问3';
  await win.askQa();
  assert.notEqual(env.fetchCalls[2].init.headers['x-opencode-session'], ids[0], '新对话换新会话 id');
  assert.equal(win.currentQa.conversations.length, 2, '旧对话未被清掉');
  assert.equal(activeTurns(win)[0].q, '问3', '第三问进入新对话');
});

// ---- F37（2026-09-19）：多对话模型（新对话保留旧对话 + 可切换）+ 轮行改问题+checkbox + 问答/预览换位 ----

test('多轮对话渲染在【单个】.qa-conversation frame 内（统一会话，非每轮独立卡片）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [[
    { q: '问1', a: '答1', include: true },
    { q: '问2', a: '答2', include: false },
  ]]);
  win.renderQaTurns();
  const messages = win.document.getElementById('qaMessages');
  assert.equal(messages.querySelectorAll('.qa-conversation').length, 1, '单个对话 = 单个 conversation frame');
  assert.equal(messages.querySelectorAll('.qa-turn').length, 2, '两轮的 .qa-turn 都在该 frame 内');
  const conv = messages.querySelector('.qa-conversation');
  assert.equal(conv.children.length, 2, 'conversation 的直接子元素 = 两轮的 .qa-turn');
  assert.ok(messages.innerHTML.includes('问1') && messages.innerHTML.includes('问2'), '两轮内容都渲染');
});

test('多个对话渲染为多个 frame，仅活动对话带 .active；点旧对话可切回继续追问', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [
    [{ q: '旧问', a: '旧答', include: true }],
    [{ q: '新问', a: '新答', include: true }],
  ], 1);
  win.renderQaTurns();
  const messages = win.document.getElementById('qaMessages');
  const convs = messages.querySelectorAll('.qa-conversation');
  assert.equal(convs.length, 2, '两个对话 = 两个 frame（旧对话未被清掉）');
  assert.ok(!convs[0].classList.contains('active'), '第一个不是活动对话');
  assert.ok(convs[1].classList.contains('active'), '活动对话（第 2 个）带 .active');
  // 点第一个对话 → 它变成活动对话
  win.switchConversation(0);
  assert.equal(win.currentQa.activeIndex, 0, '点旧对话即切回它');
  assert.ok(messages.querySelectorAll('.qa-conversation')[0].classList.contains('active'), '标记随之转移');
});

test('点对话 frame 触发切换（事件委托）；点勾选框不触发切换', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [
    [{ q: '旧问', a: '旧答', include: true }],
    [{ q: '新问', a: '新答', include: true }],
  ], 1);
  win.renderQaTurns();
  const messages = win.document.getElementById('qaMessages');
  const first = messages.querySelectorAll('.qa-conversation')[0];
  // 点旧对话的「回答问题」区域 → 切换
  first.querySelector('.qa-a').click();
  assert.equal(win.currentQa.activeIndex, 0, '点对话即切换活动对话');
  // 点第二个对话里的勾选框 → 不改活动对话，但改 include
  win.switchConversation(1);
  const box = messages.querySelectorAll('.qa-conversation')[1].querySelector('input[type=checkbox]');
  box.checked = false;
  box.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(win.currentQa.activeIndex, 1, '点勾选框不切换活动对话');
  assert.equal(win.currentQa.conversations[1].turns[0].include, false, '勾选写回对应对话的轮次');
});

test('轮行 = [勾选框] + 问题文本（不再显示「第 N 轮」）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [[{ q: '这篇讲了什么？', a: '答', include: true }]]);
  win.renderQaTurns();
  const turn = win.document.querySelector('.qa-turn');
  const q = turn.querySelector('.qa-q');
  assert.ok(q, '问题行存在');
  assert.equal(q.querySelector('input[type=checkbox]').checked, true, '勾选框在问题行左侧');
  assert.equal(q.querySelector('.qa-q-text').textContent, '这篇讲了什么？', '直接显示用户的问题');
  assert.equal(turn.querySelector('.qa-q-text').previousElementSibling.tagName, 'INPUT', '勾选框在问题文本之前');
  assert.ok(!/第\s*1\s*轮/.test(win.document.getElementById('qaMessages').innerHTML), '不再显示「第 N 轮」');
  assert.equal(turn.querySelector('.qa-turn-hd'), null, '旧的轮次标题行已移除');
});

test('「新对话」后提问进入新对话，且【只带新对话的上下文】（旧对话内容不进请求）', async () => {
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (u) => u.includes('/chat/completions'),
      raw: () => sseResponse([sse({ choices: [{ delta: { content: '答' } }] }), 'data: [DONE]\n\n']),
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '旧对话的问题';
  await win.askQa();
  win.startNewConversation();
  win.document.getElementById('qaInput').value = '新对话的问题';
  await win.askQa();
  const messages = win.document.getElementById('qaMessages');
  assert.equal(messages.querySelectorAll('.qa-conversation').length, 2, '两个 frame：旧对话保留 + 新对话');
  assert.ok(messages.innerHTML.includes('旧对话的问题'), '旧对话仍显示在页面上');
  assert.equal(win.currentQa.conversations.length, 2, '两个对话共存');
  assert.equal(activeTurns(win).length, 1, '新对话只有自己的一轮');
  // 第二次请求的 messages 不含旧对话内容（上下文隔离）
  const body2 = JSON.parse(env.fetchCalls[1].init.body);
  const joined = body2.messages.map((m) => m.content).join('\n');
  assert.ok(joined.includes('新对话的问题'), '带新问题');
  assert.ok(!joined.includes('旧对话的问题'), '不含旧对话的轮次（上下文从新开始）');
  assert.equal(JSON.stringify(body2.messages.slice(3)), JSON.stringify([{ role: 'user', content: '新对话的问题' }]),
    '历史里只有新对话自己的轮次');
});

test('问答 section 位于网页抓取卡片（含预览）之后；输入区并入 #qaSection（底部问答舱）', () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile2(f);
    const capture = html.indexOf('id="captureSection"');
    const preview = html.indexOf('id="previewPane"');
    const qa = html.indexOf('id="qaSection"');
    const qaBody = html.indexOf('id="qaBody"');
    const compose = html.indexOf('id="qaCompose"');
    const bar = html.indexOf('<div id="bottomBar"');
    assert.ok(capture > 0 && preview > 0 && qa > 0 && compose > 0, f + ' 四个区块都在');
    assert.ok(capture < preview && preview < qa, f + '：预览并入「网页抓取」卡片（在抓取区之后、问答之前）');
    // 2026-09-25 二轮（用户要求「问答 frame 紧贴输入框并合并」）：输入区回到 #qaSection 内部、紧随历史之后
    assert.ok(qa < qaBody && qaBody < compose && compose < bar, f + '：输入区在 #qaSection 内、历史之后（同一张卡）');
    assert.equal(html.indexOf('class="footer"'), -1, f + '：版本 footer 已移除（含分隔线）');
  }
});


test('底部几何（2026-09-25）：输入坞靠纯 CSS 沉底，无 applyQaGeometry / 无容器底部留白；空底栏不常驻', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const container = win.document.querySelector('.container');
  const bar = win.document.getElementById('bottomBar');
  assert.equal(typeof win.applyQaGeometry, 'undefined', 'applyQaGeometry 已删除（沉底不再需要 JS 几何计算）');
  assert.equal(win.getComputedStyle(container).paddingBottom, '0px', '.container 无固定底部留白');
  // 沉底由 #qaSection{margin-top:auto} 承担（它是 .container flex 列里唯一的弹性留白吸收者）
  const pinRule = readExtFile2('sidepanel.html').match(/#qaSection\s*\{[\s\S]*?\}/);
  assert.ok(pinRule && /margin-top:\s*auto/.test(pinRule[0]), '问答卡 margin-top:auto → 内容不满一屏时被推到最底');
  markQaCaptured(win);
  assert.equal(bar.style.display, 'none', '抓取后空底栏仍隐藏（只承载历史遗留的占位）');
  assert.equal(container.style.paddingBottom, '', '抓取/分享都不再写内联底部留白');
  win.showResult('https://s.test/abc');
  assert.equal(bar.style.display, 'block', '分享成功后底栏 display 仍被置为 block（但 CSS display:none !important 使其不可见）');
  assert.equal(container.style.paddingBottom, '', '结果出现也不再写内联底部留白（结果按钮已在顶栏）');
  win.showCapturedContent();
  assert.equal(bar.style.display, 'none', '重抓后空底栏隐藏');
  assert.equal(container.style.paddingBottom, '', '重抓后仍无内联底部留白');
});

test('sidepanel 切到无缓存 tab：问答卡片常显，但内容清空、折叠体收起、箭头隐藏', async () => {
  const env = makeEnv({ htmlText: readExtFile2('sidepanel.html'), activeTabId: 1 });
  loadSidepanel(env);
  const win = env.window;
  await new Promise((r) => setTimeout(r, 0));
  markQaCaptured(win);
  const section = win.document.getElementById('qaSection');
  assert.equal(section.style.display, '', '抓取后卡片常显');
  // 造出一轮问答（有内容 = 可折叠）
  win.currentQa = { sceneCapture: win.currentCapture, conversations: [{ sessionId: 's', turns: [{ q: 'q', a: 'a' }] }], activeIndex: 0 };
  win.renderQaTurns();
  assert.equal(section.classList.contains('has-content'), true, '有轮次 → 问答卡有内容（标题栏可点，箭头显示）');
  env.onActivatedListeners[0]({ tabId: 2 }); // 无缓存 tab
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(section.style.display, '', '无缓存 tab 时卡片仍常显（三个 frame 同屏）');
  assert.equal(win.document.getElementById('qaMessages').innerHTML, '', '历史清空');
  assert.equal(win.document.getElementById('qaInfo').textContent, '', '轮次计数清空');
  assert.equal(section.classList.contains('has-content'), false, '无可折叠内容 → 标题栏不可点（箭头隐藏）');
  assert.ok(!win.document.getElementById('qaBody').classList.contains('expanded'), '折叠体收起');
});

// ---- F37「合并」改造（2026-09-20）→ 底部问答舱（2026-09-25 二轮，用户要求「问答 frame 紧贴输入框并合并，
// 去掉输入框上方重复的『网页问答』字样」）：历史与输入同属 #qaSection 一张卡（历史在上、输入在下，
// 相邻无空隙）；整卡由 #qaSection{margin-top:auto} 推到侧栏最底 → 读作「底部问答舱」。
// 坞自己的小标题/边框/投影已去掉（卡片标题栏就在正上方）。历史自然增长、面板保持唯一滚动容器。 ----

test('底部问答舱：抓取后零轮次显示「网页问答」卡片（标题 + 输入区，无空白历史区）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const section = win.document.getElementById('qaSection');
  const compose = win.document.getElementById('qaCompose');
  assert.equal(section.style.display, '', '初始即常显（三个 frame 同屏）');
  markQaCaptured(win); // 抓取后：卡片常显（输入区是唯一问答入口）
  assert.equal(section.style.display, '', '抓取后问答卡片仍常显');
  assert.ok(section.contains(compose), '输入区在问答卡内部（同一张卡，紧贴历史下方）');
  assert.equal(win.document.getElementById('qaMessages').innerHTML, '', '消息区为空（无空白历史）');
  assert.ok(win.document.getElementById('qaHeader').textContent.includes('网页问答'), '空态标题栏 = 「网页问答」（唯一身份标识）');
  assert.equal(win.document.getElementById('qaInfo').textContent, '', '空态无轮次计数');
  assert.equal(win.document.getElementById('qaSection').classList.contains('has-content'), false, '零轮次无可折叠内容 → 标题栏不可点（箭头隐藏）');
  assert.ok(!win.document.getElementById('qaBody').classList.contains('expanded'), '零轮次历史区折叠（不产生空白 frame）');
  assert.ok(compose.querySelector('textarea'), '输入框在卡内（提问入口）');
  assert.ok(!compose.querySelector('.qa-compose-title'), '输入区不再有自己的「网页问答」小标题（与卡片标题栏重复）');
  assert.ok(compose.querySelector('#qaNewBtn') && compose.querySelector('#qaSendBtn'), '新对话 / 提问按钮在输入区底部一行');
  assert.equal(compose.querySelector('.qa-compose-foot').contains(compose.querySelector('#qaSendBtn')), true, '按钮回到输入区底行（与提示同一行）');
});

test('合并改造：首问落地后历史区展开渲染 frame；「新对话」不产生空白卡片', async () => {
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (u) => u.includes('/chat/completions'),
      raw: () => sseResponse([sse({ choices: [{ delta: { content: '答' } }] }), 'data: [DONE]\n\n']),
    }],
  });
  const win = await bootPopup(env);
  const section = win.document.getElementById('qaSection');
  const messages = win.document.getElementById('qaMessages');
  const body = win.document.getElementById('qaBody');
  markQaCaptured(win);
  assert.equal(section.style.display, '', '抓取后卡片常显（空态）');
  assert.ok(!body.classList.contains('expanded'), '空态历史区折叠');
  win.document.getElementById('qaInput').value = '问1';
  await win.askQa();
  assert.equal(section.style.display, '', '首问后卡片保持常显');
  assert.ok(body.classList.contains('expanded'), '首问后历史区展开');
  assert.equal(messages.querySelectorAll('.qa-conversation').length, 1, '渲染出对话 frame');
  assert.ok(win.document.getElementById('qaInfo').textContent.includes('1 轮'), '标题栏带轮次计数');
  assert.equal(win.document.getElementById('qaSection').classList.contains('has-content'), true, '有历史后卡片有内容（标题栏可点，箭头显示）');
  // 新对话：零轮次 → 不渲染空白卡片；再提问 → 新 frame 出现，旧 frame 保留
  win.startNewConversation();
  assert.equal(messages.querySelectorAll('.qa-conversation').length, 1, '「新对话」后不出现空白卡片（只有旧 frame）');
  assert.ok(!messages.innerHTML.includes('data-qa-conv="1"'), '空对话没有对应 frame');
  assert.equal(section.style.display, '', '有旧内容时卡片保持常显');
  win.document.getElementById('qaInput').value = '问2';
  await win.askQa();
  assert.equal(messages.querySelectorAll('.qa-conversation').length, 2, '新对话首问落地后出现第二个 frame');
  assert.equal(section.style.display, '', '有内容时卡片保持常显');
});

test('底部问答舱：收起态提问自动展开 #qaBody（新轮次可见）', async () => {
  const env = makeEnv({
    storage: { llm: QA_CFG },
    fetchMocks: [{
      match: (u) => u.includes('/chat/completions'),
      raw: () => sseResponse([sse({ choices: [{ delta: { content: '答' } }] }), 'data: [DONE]\n\n']),
    }],
  });
  const win = await bootPopup(env);
  const body = win.document.getElementById('qaBody');
  const compose = win.document.getElementById('qaCompose');
  markQaCaptured(win);
  win.document.getElementById('qaInput').value = '问1';
  await win.askQa();
  assert.ok(body.classList.contains('expanded'), '首问后自动展开');
  win.setAccordion(win.document.getElementById('qaHeader'), body, false); // 手动收起历史
  assert.ok(!body.classList.contains('expanded'), '已收起');
  assert.notEqual(compose.style.display, 'none', '收起历史后输入坞仍可见（它在卡片之外、常驻沉底）');
  win.document.getElementById('qaInput').value = '问2';
  await win.askQa();
  assert.ok(body.classList.contains('expanded'), '收起态提问后自动展开');
});

test('底部问答舱：sidepanel.html 的 #qaCompose 为卡内输入区（14px 对齐、透明底、无自绘边框）', () => {
  const f = 'sidepanel.html';
  const html = readExtFile2(f);
  const m = html.match(/#qaCompose\s*\{[\s\S]*?\}/);
  assert.ok(m, f + ' 存在 #qaCompose 样式规则');
  assert.ok(m[0].includes('padding: 4px 14px 14px'), f + '：左右 14px 与卡片内容基准（.acc-static-inner/.acc-body）对齐');
  assert.ok(m[0].includes('background: transparent'), f + '：透明底（卡片底兜底，与历史区一体）');
  assert.ok(!m[0].includes('position:'), f + '：不再自绘沉底定位（沉底由整卡的 #qaSection{margin-top:auto} 承担）');
  assert.ok(!m[0].includes('border-top'), f + '：不再自带边框（否则把「历史｜输入」这块舱体切成两半）');
  assert.ok(!m[0].includes('box-shadow'), f + '：不再自带投影');
  assert.equal(html.includes('qa-compose-head'), false, f + '：坞头部（重复的「网页问答」小标题那行）已移除');
  assert.equal(html.includes('qa-compose-title'), false, f + '：坞小标题样式已移除');
});

test('底部问答舱：卡片保持 .section 默认外观（只加 margin-top:auto 沉底），无合体态残留', () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile2(f);
    const sec = html.match(/\.section\s*\{[\s\S]*?\}/);
    assert.ok(sec, f + ' 存在 .section 基础规则');
    assert.ok(sec[0].includes('margin: 0'), f + '：.section 无内缩（扁平分区，与上方 frame 同宽）');
    assert.ok(sec[0].includes('border-top: 1px solid var(--border)'), f + '：.section 用细分隔线分区');
    assert.ok(!sec[0].includes('border-radius'), f + '：.section 无卡片圆角');
    assert.ok(!sec[0].includes('box-shadow'), f + '：.section 无卡片投影');
    // #qaSection 现在**有**一条专属覆盖，但只允许 margin-top:auto（沉底），不得改外观
    const qa = html.match(/#qaSection\s*\{[\s\S]*?\}/);
    assert.ok(qa, f + ' 存在 #qaSection 规则');
    assert.deepEqual(qa[0].replace(/\s+/g, ' ').match(/[a-z-]+:/g), ['margin-top:'], '#qaSection 只声明 margin-top（只管沉底，不覆盖外观）');
    assert.ok(!html.includes('qa-merged'), f + '：无合体态（qa-merged）规则残留');
  }
});

// ---- 自动抓取 + 问答联网搜索开关 ----
test('未抓取时提问：自动按「主要内容」抓取后直接回答；抓取失败保留输入问题；空问题不触发抓取', async () => {
  const captureMsgs = [];
  const env = makeEnv({
    storage: { llm: CFG },
    fetchMocks: [{
      match: (u) => /\/chat\/completions$/.test(u),
      response: { ok: true, status: 200, headers: { 'content-type': 'application/json' }, json: { choices: [{ message: { content: '自动抓取后的回答' } }] } },
    }],
  });
  env.window.chrome.tabs.sendMessage = async (tabId, msg) => {
    captureMsgs.push(msg);
    return { success: true, data: { html: '<p>正文内容</p>', text: '正文内容', title: '测试页', url: 'https://a.test/', meta: {} } };
  };
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('qaSendBtn').disabled, false, '未抓取时提问按钮可用');

  // 空输入不触发抓取
  win.document.getElementById('qaInput').value = '   ';
  await win.askQa();
  assert.equal(captureMsgs.length, 0, '空问题不触发自动抓取');

  // 填写问题后点击提问 → 自动 main 抓取 → 回答并展开问答卡
  win.document.getElementById('qaInput').value = '文章讲了什么？';
  await win.askQa();
  assert.equal(captureMsgs.length, 1);
  assert.equal(captureMsgs[0].mode, 'main', '默认以主要内容（main）模式抓取');
  assert.ok(win.document.getElementById('qaMessages').textContent.includes('自动抓取后的回答'));
  assert.equal(win.document.getElementById('qaBody').classList.contains('expanded'), true, '最终展开问答卡');
  assert.equal(win.document.getElementById('captureBody').classList.contains('expanded'), false, '抓取卡不抢展开');

  // 自动抓取失败 → 保留用户打好的问题，不吞字
  const envFail = makeEnv({ storage: { llm: CFG } });
  envFail.window.chrome.tabs.sendMessage = async () => ({ success: false, error: '无法抓取' });
  const winFail = await bootPopup(envFail);
  winFail.document.getElementById('qaInput').value = '别丢掉我的问题';
  await winFail.askQa();
  assert.equal(winFail.document.getElementById('qaInput').value, '别丢掉我的问题', '自动抓取失败保留输入框文本');
  assert.match(winFail.document.getElementById('qaStatusText').textContent, /无法抓取|抓取失败/);
});

test('问答联网搜索开关：点「联网」后 DeepSeek 请求附带 deepseek_web_search 且系统提示附带联网规则', async () => {
  const sentBodies = [];
  const env = makeEnv({
    storage: {
      llm: {
        activeProfileId: 'ds',
        profiles: [{ id: 'ds', presetId: 'deepseek', name: 'DeepSeek', apiBase: 'https://api.deepseek.com', apiKey: 'sk-ds', model: 'deepseek-flash', webSearch: false, extraBody: '' }],
      },
    },
    fetchMocks: [{
      match: (u) => /\/chat\/completions$/.test(u),
      response: (u, init) => {
        sentBodies.push(JSON.parse(init.body));
        return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, json: { choices: [{ message: { content: '联网回答' } }] } };
      },
    }],
  });
  const win = await bootPopup(env);
  markQaCaptured(win);
  const wsBtn = win.document.getElementById('qaWebSearchBtn');
  assert.ok(wsBtn, '存在联网开关按钮');
  assert.equal(wsBtn.classList.contains('on'), false, '默认关闭');
  wsBtn.click();
  assert.equal(wsBtn.classList.contains('on'), true, '点击后开启');
  assert.equal(wsBtn.getAttribute('aria-pressed'), 'true');

  win.document.getElementById('qaInput').value = '查一下最新进展';
  await win.askQa();
  assert.ok(sentBodies.length >= 1);
  assert.deepEqual(sentBodies[0].tools, [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }], 'DeepSeek 附带内置联网搜索工具');
  assert.ok(sentBodies[0].messages[0].content.includes('补充（联网搜索）'), '开启联网时系统提示附带联网标注规则');
});

// ---- U-08：splitMarkdownBlocks / 冻结块 O(L) 流式渲染 / rAF 限频 / O(1) switchConversation ----

test('U-08 splitMarkdownBlocks：按围栏外顶层空行切分；``` 与 ~~~ 未闭合围栏内空行绝不切分', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const split = (s) => JSON.parse(JSON.stringify(win.splitMarkdownBlocks(s)));

  // 普通段落按空行切分
  assert.deepEqual(split('第一段\n\n第二段\n\n尾部'), {
    frozen: ['第一段', '第二段'],
    tail: '尾部',
    consumedLen: '第一段\n\n第二段\n\n'.length,
  });

  // 单换行或末尾未换行的缩进空白不切分（防误切多级列表）
  assert.deepEqual(split('列表项1\n   '), { frozen: [], tail: '列表项1\n   ', consumedLen: 0 });

  // 未闭合 ``` 围栏内的空行绝不切分
  const openBacktick = '前段\n\n```js\nconst a = 1;\n\nconst b = 2;';
  assert.deepEqual(split(openBacktick), {
    frozen: ['前段'],
    tail: '```js\nconst a = 1;\n\nconst b = 2;',
    consumedLen: '前段\n\n'.length,
  });

  // 闭合 ``` 围栏后遇空行 → 整块代码冻结
  const closedBacktick = '前段\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n后段';
  assert.deepEqual(split(closedBacktick), {
    frozen: ['前段', '```js\nconst a = 1;\n\nconst b = 2;\n```'],
    tail: '后段',
    consumedLen: '前段\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n'.length,
  });

  // ~~~ 围栏同样保护内部空行
  const openTilde = '前段\n\n~~~\nline1\n\nline2';
  assert.deepEqual(split(openTilde), {
    frozen: ['前段'],
    tail: '~~~\nline1\n\nline2',
    consumedLen: '前段\n\n'.length,
  });
  const closedTilde = '前段\n\n~~~\nline1\n\nline2\n~~~\n\n收尾';
  assert.deepEqual(split(closedTilde), {
    frozen: ['前段', '~~~\nline1\n\nline2\n~~~'],
    tail: '收尾',
    consumedLen: '前段\n\n~~~\nline1\n\nline2\n~~~\n\n'.length,
  });

  // 四反引号围栏内的三反引号行不提前闭合
  const nestedFence = '````md\n```\ninner\n\n```\nstill inside';
  assert.deepEqual(split(nestedFence), { frozen: [], tail: nestedFence, consumedLen: 0 });
});

test('U-08 冻结块流式渲染：已完成段落保留 DOM 节点引用不重解析，仅更新 .qa-a-tail；最终与 renderMarkdown 100% 一致', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  const qa = seedQa(win, [[{ q: '测试流式', a: '', include: true }]]);
  const conv = qa.conversations[0];
  const turn = conv.turns[0];
  win.renderQaTurns();

  win.panelUiOf(win.panelTabId).qaStream = {
    conv, turn, el: null, frozenEl: null, tailEl: null,
    frozenEnd: 0, frozenCount: 0, lastFlushMs: 0, timerId: null, rafId: null,
  };

  // 记录流式阶段传给 renderMarkdown 的参数，验证不会重复解析已冻结块
  const parsedInputs = [];
  const origRenderMd = win.renderMarkdown;
  win.renderMarkdown = (s) => { parsedInputs.push(s); return origRenderMd(s); };

  // 1) 首段已完成 + 第二段进行中
  turn.a = '第一段内容\n\n第二段进行';
  win.flushQaStreamRender(false);
  const qaA = win.document.querySelector('.qa-a');
  const frozenEl = qaA.querySelector('.qa-a-frozen');
  const tailEl = qaA.querySelector('.qa-a-tail');
  assert.ok(frozenEl && tailEl, '流式期间拆分为 .qa-a-frozen + .qa-a-tail');
  const p1Node = frozenEl.firstChild;
  assert.equal(p1Node.textContent, '第一段内容', '首段已冻结');
  assert.equal(tailEl.textContent, '第二段进行', '尾段在 .qa-a-tail 渲染');

  // 2) 第二段继续增长，随后进入未闭合代码块（含内部空行）
  parsedInputs.length = 0;
  turn.a = '第一段内容\n\n第二段完成\n\n```js\nlet x = 1;\n\nlet y = 2;';
  win.flushQaStreamRender(false);
  assert.equal(frozenEl.firstChild, p1Node, '第一段 DOM 节点保持原对象引用（用户划词选区不被破坏）');
  assert.equal(frozenEl.children.length, 2, '第二段完成并追加进 .qa-a-frozen');
  const p2Node = frozenEl.children[1];
  assert.ok(!parsedInputs.some((s) => s.includes('第一段内容')), '已冻结的第一段绝不被再次传给 renderMarkdown');
  assert.match(tailEl.innerHTML, /<pre/, '未闭合围栏代码块完整留在 .qa-a-tail 中');

  // 3) 代码块闭合 + 引入更浅标题（检验最终全文对齐）
  parsedInputs.length = 0;
  turn.a = '第一段内容\n\n第二段完成\n\n```js\nlet x = 1;\n\nlet y = 2;\n```\n\n### 小节\n\n## 主节';
  win.flushQaStreamRender(false);
  assert.equal(frozenEl.firstChild, p1Node, '第一段引用仍未变');
  assert.equal(frozenEl.children[1], p2Node, '第二段引用仍未变');
  assert.ok(!parsedInputs.some((s) => s.includes('第一段内容') || s.includes('第二段完成')), '仅解析新增片段，O(L)');

  // 4) 最终强制对齐：与一次性 renderMarkdown(fullAnswer) 100% 字节一致
  const fullAnswer = turn.a;
  win.flushQaStreamRender(true);
  assert.equal(qaA.querySelector('.qa-a-frozen'), null, '完成后移除流式包装容器');
  assert.equal(qaA.innerHTML, origRenderMd(fullAnswer), '最终 HTML 与非流式 renderMarkdown(fullAnswer) 100% 一致');
});

test('U-08 scheduleQaStreamRender：rAF 合并更新（~80ms 节流）及无 rAF 环境 setTimeout 回退', async () => {
  // 1) 有 rAF 环境：高频 delta 合并成单次 rAF，80ms 内后续 delta 经 setTimeout 节流再进 rAF
  {
    const env = makeEnv({});
    const win = await bootPopup(env);
    markQaCaptured(win);
    const qa = seedQa(win, [[{ q: 'q', a: '', include: true }]]);
    const turn = qa.conversations[0].turns[0];
    win.renderQaTurns();
    const ref = {
      conv: qa.conversations[0], turn, el: null, frozenEl: null, tailEl: null,
      frozenEnd: 0, frozenCount: 0, lastFlushMs: 0, timerId: null, rafId: null,
    };
    win.panelUiOf(win.panelTabId).qaStream = ref;

    const rafQueue = [];
    win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    win.cancelAnimationFrame = () => {};

    for (let i = 1; i <= 10; i++) {
      turn.a = 'chunk-' + i;
      win.scheduleQaStreamRender();
    }
    assert.equal(rafQueue.length, 1, '同帧内 10 次 delta 合并为 1 次 rAF');
    rafQueue.shift()();
    assert.match(win.document.querySelector('.qa-a').textContent, /chunk-10/, 'rAF 落地最新内容');

    // 紧接着 80ms 内再次到达 delta → 走 setTimeout 节流（不立即排队 rAF）
    turn.a = 'chunk-11';
    win.scheduleQaStreamRender();
    assert.equal(rafQueue.length, 0, '80ms 门控期内不立即触发第二次 rAF');
    assert.notEqual(ref.timerId, null, '已挂起 80ms 门控 timer');
    win.cancelQaStreamSchedule(ref);
  }

  // 2) 无 rAF 环境：自动回退 setTimeout 节流渲染
  {
    const env = makeEnv({});
    const win = await bootPopup(env);
    win.requestAnimationFrame = undefined;
    markQaCaptured(win);
    const qa = seedQa(win, [[{ q: 'q', a: 'fallback-text', include: true }]]);
    const ref = {
      conv: qa.conversations[0], turn: qa.conversations[0].turns[0], el: null, frozenEl: null, tailEl: null,
      frozenEnd: 0, frozenCount: 0, lastFlushMs: 0, timerId: null, rafId: null,
    };
    win.panelUiOf(win.panelTabId).qaStream = ref;
    win.renderQaTurns();

    win.scheduleQaStreamRender();
    assert.notEqual(ref.timerId, null, '无 rAF 时回退 setTimeout');
    await new Promise((r) => setTimeout(r, 110));
    assert.match(win.document.querySelector('.qa-a').textContent, /fallback-text/, 'setTimeout 回退正常渲染');
  }
});

test('U-08 switchConversation：O(1) 原地切换 .active 类（不重建 DOM），目标元素缺失时回退全量渲染', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  markQaCaptured(win);
  seedQa(win, [
    [{ q: '旧问', a: '旧答', include: true }],
    [{ q: '新问', a: '新答', include: true }],
  ], 1);
  win.renderQaTurns();

  const messages = win.document.getElementById('qaMessages');
  const conv0 = messages.querySelector('.qa-conversation[data-qa-conv="0"]');
  const conv1 = messages.querySelector('.qa-conversation[data-qa-conv="1"]');
  const answer0 = conv0.querySelector('.qa-a');
  assert.equal(conv0.classList.contains('active'), false);
  assert.equal(conv1.classList.contains('active'), true);

  let renderMarkdownCalls = 0;
  const origMd = win.renderMarkdown;
  win.renderMarkdown = (s) => { renderMarkdownCalls++; return origMd(s); };

  win.switchConversation(0);
  assert.equal(win.currentQa.activeIndex, 0);
  assert.equal(renderMarkdownCalls, 0, 'O(1) 切换不触发任何 renderMarkdown 重渲染');
  assert.equal(messages.querySelector('.qa-conversation[data-qa-conv="0"]'), conv0, 'DOM 节点引用原封不动');
  assert.equal(messages.querySelector('.qa-conversation[data-qa-conv="1"]'), conv1, '旧对话 DOM 节点原封不动');
  assert.equal(conv0.querySelector('.qa-a'), answer0, '子节点原封不动（保留划词/滚动状态）');
  assert.equal(conv0.classList.contains('active'), true, '目标对话加上 .active');
  assert.equal(conv1.classList.contains('active'), false, '原对话移除 .active');

  // 目标元素缺失（例如尚未渲染到 DOM 的新对话）→ 安全回退 renderQaTurns()
  win.currentQa.conversations.push({ sessionId: 'sess-2', turns: [{ q: '第三问', a: '第三答', include: true }] });
  win.switchConversation(2);
  assert.equal(win.currentQa.activeIndex, 2);
  assert.ok(renderMarkdownCalls > 0, '目标元素缺失时回退 renderQaTurns');
  assert.equal(messages.querySelector('.qa-conversation[data-qa-conv="2"]').classList.contains('active'), true);
});
