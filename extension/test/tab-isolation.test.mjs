// tab-isolation.test.mjs — F57 面板状态完全 per-tab 隔离（jsdom 页面测试）
//
// 这一组用例防的是「共享 DOM ≠ 共享状态」这一类坏情况：侧栏是每窗口单实例，切标签页复用同一个面板 DOM，
// 于是**任何**归属别的 tab 的东西（进行中的抓取/摘要/问答/上传、状态徽章、输入草稿、选中态、取消目标）
// 都有机会写进当前展示 tab 的面板。用例逐条复刻这些串页路径，并断言切回原 tab 时原样恢复。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadSidepanel, readExtFile } from './setup.mjs';

const HTML = () => readExtFile('sidepanel.html');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function boot(env) {
  loadSidepanel(env);
  await tick();
  return env.window;
}

async function activate(env, tabId) {
  env.onActivatedListeners[0]({ tabId });
  await tick();
}

const el = (win, id) => win.document.getElementById(id);

function captureOf(title, url, extra = {}) {
  return { html: '<p>' + title + '-content</p>', mode: 'main', title, url, text: title + ' text', meta: {}, ...extra };
}

const LLM_CFG = {
  apiBase: 'https://llm.test/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  fields: { summary: { label: '摘要', prompt: '总结 {{content}}', outputType: 'rich_text', enabled: true } },
};

// F39 字段按钮渲染用的 LLM 配置（两个字段）
const F39_LLM_CFG = {
  apiBase: 'https://llm.test/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  fields: {
    summary: { label: '摘要', prompt: '总结 {{content}}', outputType: 'rich_text', enabled: true },
    outline: { label: '大纲', prompt: '大纲 {{content}}', outputType: 'outline', enabled: false },
  },
};

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
// SSE 流式 Response 形对象（与 qa.test.mjs 同形）；gate 非空时在读完 head 后阻塞，
// 供「流式进行中切走」这类用例控制时机（不 gate 就一瞬间跑完，测不到进行中态）
function sseResponse(chunks, { head = 0, gate = null } = {}) {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true, status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: { getReader: () => ({
      async read() {
        if (gate && i === head) await gate;
        return i < chunks.length ? { done: false, value: encoder.encode(chunks[i++]) } : { done: true, value: undefined };
      },
    }) },
  };
}

// ---- 1. 抓取在 A 上发起、切到 B 之后才完成 ----
// 修复前：capturePage 的 await 返回后无条件 `currentCapture = response.data` + showCapturedContent()，
// 把 A 的页面预览与「抓取完成」状态写进正在展示的 B 面板。
test('F57 抓取在 A 完成时已切到 B → 不写进 B 的面板；切回 A 恢复该抓取', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1 });
  let finishCapture = null;
  const sent = [];
  env.chrome.tabs.sendMessage = (tabId, msg) => {
    sent.push({ tabId, action: msg.action });
    if (msg.action === 'capture') return new Promise((res) => { finishCapture = () => res({ success: true, data: captureOf('A', 'https://a.test/') }); });
    return Promise.resolve({});
  };
  const win = await boot(env);

  const pending = win.capturePage('main'); // 在 tab1 上发起（内容脚本挂起不回）
  await tick();
  await activate(env, 2); // 用户切到 tab2
  finishCapture();        // A 的抓取此刻才完成
  await pending;

  assert.equal(win.currentCapture, null, 'B 的 currentCapture 不被 A 的抓取覆盖');
  assert.equal(el(win, 'previewPane').style.display, 'none', 'B 不渲染 A 的预览');
  assert.doesNotMatch(el(win, 'captureStatusText').textContent, /抓取完成/, 'B 的抓取徽章不显示 A 的完成状态');

  await activate(env, 1); // 切回 A
  assert.equal(win.currentCapture && win.currentCapture.title, 'A', '切回 A 恢复 A 的抓取内容');
  assert.equal(el(win, 'previewPane').style.display, 'block', '切回 A 渲染预览');
  assert.match(el(win, 'previewFrame').srcdoc, /A-content/, '切回 A 预览的是 A 的内容');
  assert.match(el(win, 'captureStatusText').textContent, /抓取完成/, '切回 A 显示 A 自己的完成状态');
});

// ---- 2. 摘要进行中切走：A 的进度/禁用态不得出现在 B 的面板 ----
// 修复前：summaryProg 的计时器与状态徽章是窗口级的，切到 B 后 B 的摘要徽章继续显示 A 的
//「打包页面文本…/正在调用… · 已等待 Ns」，摘要按钮的禁用态也串页。
test('F57 摘要在 A 进行中切到 B → B 无 A 的摘要进度；切回 A 恢复进度与「取消」', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1, storage: { llm: LLM_CFG } });
  let finishLLM = null;
  env.window.fetch = () => new Promise((res) => {
    finishLLM = () => res({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY-A' }) } }] }),
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY-A' }) } }] }),
    });
  });
  const win = await boot(env);

  win.currentCapture = captureOf('A', 'https://a.test/', { ownerTabId: 1 });
  win.showCapturedContent();
  const pending = win.generateSummary(); // 在 A 上生成（LLM 挂起）
  await tick();
  assert.match(el(win, 'summaryStatusText').textContent, /打包|正在调用/, 'A 面板显示摘要进度');

  await activate(env, 2); // 切到 B
  assert.equal(el(win, 'summaryStatus').style.display, 'none', 'B 的摘要徽章隐藏（不显示 A 的进度）');
  assert.equal(el(win, 'summaryBtn').disabled, false, 'B 空闲 → 摘要按钮保持可用（不继承 A 的生成中禁用态）');
  assert.equal(el(win, 'summaryCancelBtn').style.display, 'none', 'B 不显示 A 的「取消」');

  await activate(env, 1); // 切回 A（生成仍在进行）
  assert.equal(el(win, 'summaryStatus').style.display, '', '切回 A 恢复摘要进度徽章');
  assert.match(el(win, 'summaryStatusText').textContent, /打包|正在调用/, '切回 A 显示 A 自己的进度文案');
  assert.equal(el(win, 'summaryBtn').disabled, true, '切回 A 仍是生成中（按钮保持禁用）');
  assert.equal(el(win, 'summaryCancelBtn').style.display, '', '切回 A 恢复「取消」按钮');

  finishLLM();
  await pending;
  assert.equal(win.currentSummary && win.currentSummary.fields.summary, 'SUMMARY-A', 'A 的摘要落在 A 的面板');
  assert.match(el(win, 'summaryStatusText').textContent, /摘要已生成/, 'A 显示完成状态');
});

// ---- 3. 输入草稿与抓取方式选中态按 tab 归属 ----
test('F57 问答输入草稿与抓取方式选中态 per-tab：切走不残留、切回原样恢复', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1, storage: { llm: F39_LLM_CFG } });
  const win = await boot(env);

  win.applyCaptureSelection('main');
  win.currentCapture = captureOf('A', 'https://a.test/', { ownerTabId: 1 });
  win.showCapturedContent(); // 渲染字段按钮（隔一个微任务完成）
  await tick(10);
  assert.equal(win.document.querySelectorAll('.field-chip').length, 2, 'tab1 渲染出字段按钮');
  el(win, 'qaInput').value = '草稿 A';
  await activate(env, 2);
  assert.equal(el(win, 'qaInput').value, '', 'B 的输入草稿为空（不残留 A 的草稿）');
  assert.equal(el(win, 'captureMain').classList.contains('selected'), false, 'B 没有抓取方式选中态');
  assert.equal(win.document.querySelectorAll('.field-chip').length, 0, 'B 的字段按钮也不残留（连隐藏的旧节点一并清掉）');

  el(win, 'qaInput').value = '草稿 B';
  win.applyCaptureSelection('selection');
  await activate(env, 1);
  assert.equal(el(win, 'qaInput').value, '草稿 A', '切回 A 恢复 A 的草稿');
  assert.ok(el(win, 'captureMain').classList.contains('selected'), '切回 A 恢复 A 的抓取方式选中态');
  assert.ok(!el(win, 'captureSelection').classList.contains('selected'), 'A 的选中态不与 B 混');

  await activate(env, 2);
  assert.equal(el(win, 'qaInput').value, '草稿 B', '再切回 B 恢复 B 自己的草稿');
  assert.ok(el(win, 'captureSelection').classList.contains('selected'), '再切回 B 恢复 B 自己的选中态');
});

// ---- 4. 「取消」只作用于当前展示 tab 自己的任务 ----
// 修复前：currentCaptureTabId 是窗口级变量，切到 B 后它仍指向 A → 在 B 上点「取消」会把 captureAbort
// 发给 A（中断了用户已经切走的那次抓取），而 B 面板上根本没显示任何进度。
test('F57 「取消」归属：B 上点取消不打断 A；切回 A 后取消仍能打到 A', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1 });
  const sent = [];
  env.chrome.tabs.sendMessage = (tabId, msg) => {
    sent.push({ tabId, action: msg.action });
    if (msg.action === 'capture') return new Promise(() => {}); // 一直挂起，模拟长抓取
    return Promise.resolve({});
  };
  const win = await boot(env);

  win.capturePage('main');
  await tick();
  assert.equal(win.currentCaptureTabId, 1, 'A 上抓取中：取消目标 = tab1');

  await activate(env, 2);
  assert.equal(win.currentCaptureTabId, null, '切到 B 后面板没有 A 的取消目标');
  sent.length = 0;
  el(win, 'captureCancelBtn').click();
  await tick();
  assert.deepEqual(sent, [], 'B 上点「取消」不发任何消息（不中断 A 的任务）');

  await activate(env, 1);
  assert.equal(win.currentCaptureTabId, 1, '切回 A 恢复取消目标');
  el(win, 'captureCancelBtn').click();
  await tick();
  assert.ok(sent.some((m) => m.tabId === 1 && m.action === 'captureAbort'), '切回 A 后「取消」打到 A 的抓取');
});

// ---- 5. 流式问答在 A 进行中切走 ----
test('F57 问答在 A 流式进行中切到 B → B 无 A 的问答进度与回答；切回 A 恢复', async () => {
  let releaseStream = null;
  const gate = new Promise((res) => { releaseStream = res; });
  const env = makeEnv({
    htmlText: HTML(), activeTabId: 1, storage: { llm: LLM_CFG },
    fetchMocks: [{
      match: (url) => url.includes('/chat/completions'),
      // 先送一个 delta 然后阻塞：模拟「回答正在流式生成中」
      raw: sseResponse([
        sse({ choices: [{ delta: { content: '答案' } }] }),
        sse({ choices: [{ delta: { content: '-A' } }] }),
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ], { head: 1, gate }),
    }],
  });
  const win = await boot(env);

  win.currentCapture = captureOf('A', 'https://a.test/', { ownerTabId: 1 });
  win.showCapturedContent();
  el(win, 'qaInput').value = 'A 页的问题';
  const pending = win.askQa();
  await tick(30); // 等第一个 delta 到（流被 gate 挡住）
  assert.match(el(win, 'qaStatusText').textContent, /正在思考/, 'A 面板显示问答进度');

  await activate(env, 2);
  assert.equal(el(win, 'qaStatus').style.display, 'none', 'B 的问答徽章隐藏（不显示 A 的进度）');
  assert.ok(!el(win, 'qaMessages').innerHTML.includes('答案-A'), 'B 的面板不出现 A 的流式回答');
  assert.equal(el(win, 'qaSendBtn').disabled, false, 'B 空闲 → 提问按钮保持可用（不继承 A 的流式禁用态）');

  releaseStream(); // A 的流式回答此刻才跑完（面板正在展示 B）
  await pending;
  await tick(120); // 等流式节流 flush
  assert.ok(!el(win, 'qaMessages').innerHTML.includes('答案-A'), 'B 的面板仍未出现 A 的回答');

  await activate(env, 1);
  assert.match(el(win, 'qaMessages').innerHTML, /答案-A/, '切回 A 恢复 A 的问答内容');
  assert.equal(win.currentQa.conversations[0].turns[0].a, '答案-A', 'A 的轮次完整落库');
  assert.equal(el(win, 'qaSendBtn').disabled, false, '切回 A 后提问按钮可用（A 的问答已结束）');
  assert.match(el(win, 'qaStatusText').textContent, /回答完成/, '切回 A 显示 A 自己的完成状态');
});

// ---- 6. 上传在 A 完成后才切走：结果链接归档回 A，不显示在 B ----
test('F57 上传完成时已切到 B → 链接归档回 A（B 不显示），切回 A 恢复「打开/复制」', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1, storage: { serverUrl: 'https://w.test' } });
  const shareUrl = 'https://w.test/s/aaa111';
  let resolveUpload = null;
  env.chrome.runtime.sendMessage = (msg) => {
    if (msg.action === 'uploadContent') return new Promise((res) => { resolveUpload = () => res({ success: true, data: { shareUrl } }); });
    return Promise.resolve({});
  };
  const win = await boot(env);

  win.currentCapture = captureOf('A', 'https://a.test/', { ownerTabId: 1 });
  win.showCapturedContent();
  const pending = win.saveShare(); // 上传挂起
  await tick();
  await activate(env, 2);
  resolveUpload();
  await pending;

  assert.equal(el(win, 'resultLink').classList.contains('show'), false, 'B 不显示 A 的分享结果');
  assert.equal(win.currentShareUrl, null, 'B 的面板没有链接');

  await activate(env, 1);
  assert.equal(el(win, 'resultLink').classList.contains('show'), true, '切回 A 恢复「打开链接/复制链接」');
  assert.equal(el(win, 'shareUrl').href, shareUrl, '切回 A 的链接与生成时一致');
  assert.equal(el(win, 'saveBtn').textContent, '保存并生成链接', 'A 的顶栏按钮文案已复位');
});

// ---- 8. 渲染竞态：抄写 LLM 配置期间的切页——字段按钮不得画进新面板 ----
// 修复前：renderFieldChips 是异步的（读 chrome.storage.local），await 期间切 tab 后它继续把旧 tab 的
// 字段按钮（并把它自己的勾选态写进全局）画进新 tab 的空白面板。
test('F57 字段按钮异步渲染期间切 tab → 不画进新 tab 的面板', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1, storage: { llm: F39_LLM_CFG } });
  const win = await boot(env);

  win.currentCapture = captureOf('A', 'https://a.test/', { ownerTabId: 1 });
  win.showCapturedContent(); // 内部触发异步的 renderFieldChips（等 storage 读回来）
  // 不等它完成，立即切走（panelTabId 同步变为 2）
  env.onActivatedListeners[0]({ tabId: 2 });
  await tick(20); // 等那个未完成渲染的后续代码跑完

  assert.equal(el(win, 'fieldQuick').style.display, 'none', 'B 的字段快捷栏保持隐藏（没被 A 的异步渲染点亮）');
  assert.equal(win.document.querySelectorAll('.field-chip').length, 0, 'B 的面板上没有 A 的字段按钮');
  assert.equal(win.currentFieldSel, null, 'B 的字段勾选态不被 A 的渲染覆盖');

  await activate(env, 1);
  await tick(20);
  assert.equal(el(win, 'fieldQuick').style.display, 'block', '切回 A 自己重新渲染出字段快捷栏');
  assert.equal(win.document.querySelectorAll('.field-chip').length, 2, 'A 的字段按钮数量正确');
});

// ---- 9. 内容被 LRU 逐出后切回：面板与实际内容自洽（不谎报「抓取完成」） ----
test('F57 内容缓存被逐出后切回 → 空白就绪态 + 重新抓取提示（不残留「抓取完成」徽章）', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1 });
  const win = await boot(env);

  win.capturePage('main'); // 需要 content script 返回成功：用默认 mock（tabs.sendMessage 返回 success/data）
  await tick(10);
  assert.notEqual(win.currentCapture, null, 'tab1 已抓取');

  // 连访 11 个 tab（每个都先抓一份内容再切走，让它们各自入缓存），把 tab1 的条目挤出 LRU
  for (let id = 2; id <= 12; id++) {
    win.currentCapture = captureOf('T' + id, 'https://t' + id + '.test/');
    win.showCapturedContent();
    await activate(env, id);
  }
  assert.equal(win.tabCacheEntry(1), null, 'tab1 的内容条目已被 LRU 逐出');

  await activate(env, 1);
  assert.equal(win.currentCapture, null, 'tab1 的内容已被逐出 → 面板回到空白就绪态');
  assert.equal(el(win, 'previewPane').style.display, 'none', '不渲染已经不存在的预览');
  assert.match(el(win, 'captureStatusText').textContent, /页面已切换/, '提示重新抓取（徽章与内容自洽）');
});

// ---- 10. 关闭标签页即丢弃该 tab 的状态（会话内存级，容器不无界增长） ----
test('F57 关闭标签页 → 丢弃该 tab 的内容缓存与 UI 状态；在跑的进度计时器也被停掉', async () => {
  const env = makeEnv({ htmlText: HTML(), activeTabId: 1 });
  const win = await boot(env);

  win.currentCapture = captureOf('A', 'https://a.test/');
  win.showCapturedContent();
  el(win, 'qaInput').value = '草稿 A';
  win.applyCaptureSelection('main');
  await activate(env, 2); // 离开 tab1 → 内容与 UI 状态各自入槽

  assert.equal(win.tabCacheSize(), 1, 'tab1 内容已入缓存');
  assert.equal(win.panelUiStateCount(), 2, 'tab1/tab2 各有一份 UI 状态');

  // tab1 上还跑着一次长抓取（进度计时器每 100ms 写一次）——关闭 tab1 后必须连计时器一起停，
  // 否则它会反复把已丢掉的槽位重新建回来（E2E 实测：uiStates 2→2 而不是 2→1）。
  await activate(env, 1); // 回到 tab1（计时器只在正在展示的 tab 上跑）
  win.captureProg.begin(1);
  win.captureProg.show('正在序列化页面…', 1);
  assert.equal(win.panelUiOf(1).progs.capture.timerId != null, true, 'tab1 的进度计时器在跑');

  env.onRemovedListeners[0](1, { isWindowClosing: false });
  await tick(350); // 等三个 tick 周期：若计时器没停，槽位会被重新建出来
  assert.equal(win.tabCacheSize(), 0, '关闭 tab1 → 内容缓存丢弃');
  assert.equal(win.panelUiStateCount(), 1, '关闭 tab1 → UI 状态槽位丢弃且不被在跑的计时器复活');
});
