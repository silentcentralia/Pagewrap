// sidepanel.js 粘合层测试：复用 popup 脚本组的状态（popup-core.js）+ tab 切换按 tabId 归属的"黏滞捕获"（切回恢复、不因页面导航清空）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadSidepanel, readExtFile } from './setup.mjs';

// 加载 sidepanel 三件套并等待 initTabSync 里的 tabs.query 微任务跑完（初始化 lastTabId）
async function bootSidepanel(env) {
  loadSidepanel(env);
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}

// 触发一次 onActivated 并让切换逻辑（同步 cacheTab/恢复，微任务等）跑完再断言
async function fireActivated(env, tabId) {
  env.onActivatedListeners[0]({ tabId });
  await new Promise((r) => setTimeout(r, 0));
}

// 把面板塞成「已抓取 + 已摘要」的状态（走真实渲染路径 showCapturedContent），供 reset/恢复断言
function markCaptured(win) {
  win.currentCapture = { html: '<p>x</p>', mode: 'main', title: 't', url: 'https://a.test/', text: 'txt', meta: {} };
  win.currentSummary = { fields: { summary: 's' }, formats: { summary: 'text' }, labels: { summary: '摘要' } };
  win.showCapturedContent(); // 渲染预览/摘要字段 + 展开网页抓取 frame + 摘要箭头按有无摘要显隐
  win.document.getElementById('saveBtn').disabled = false;
  win.document.getElementById('resultLink').classList.add('show');
}

test('onActivated 切换 tab → 清空抓取/摘要并回到就绪态', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  markCaptured(win);
  assert.ok(win.document.getElementById('captureBody').classList.contains('expanded'), '标记后：抓取折叠体展开');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), true, '标记后：摘要卡有内容（标题栏可点）');

  await fireActivated(env, 2);

  assert.equal(win.currentCapture, null, '切 tab 后清空 currentCapture');
  assert.equal(win.currentSummary, null, '切 tab 后清空 currentSummary');
  assert.equal(win.document.getElementById('previewPane').style.display, 'none', '隐藏预览');
  assert.ok(!win.document.getElementById('captureBody').classList.contains('expanded'), '抓取折叠体收起');
  assert.equal(win.document.getElementById('captureSection').classList.contains('has-content'), false, '抓取无可折叠内容 → 标题栏不可点');
  assert.equal(win.document.getElementById('summarySection').style.display, '', '摘要卡常显（三个 frame 同屏，不再整卡隐藏）');
  assert.ok(!win.document.getElementById('summaryBody').classList.contains('expanded'), '摘要折叠体收起');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), false, '摘要无可折叠内容 → 标题栏不可点');
  assert.equal(win.document.getElementById('qaSection').style.display, '', '问答卡常显');
  assert.equal(win.document.getElementById('qaSection').classList.contains('has-content'), false, '问答无可折叠内容 → 标题栏不可点');
  assert.equal(win.document.getElementById('saveBtn').disabled, false, '保存按钮顶部常驻、不随切页禁用');
  assert.equal(win.document.getElementById('summaryBtn').disabled, false, '未抓取页摘要按钮保持可用（点击自动按主要内容抓取）');
  assert.equal(win.document.getElementById('summaryFields').innerHTML, '', '摘要字段清空');
  assert.equal(win.document.getElementById('resultLink').classList.contains('show'), false, '结果链接隐藏');
  assert.match(win.document.getElementById('captureStatus').textContent, /页面已切换/, '状态条提示页面已切换');
});

test('onActivated 同 tab（无切换）→ 不重置', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  markCaptured(win);

  await fireActivated(env, 1); // lastTabId 已是 1

  assert.notEqual(win.currentCapture, null, '同 tab 事件不误清空');
  assert.equal(win.document.getElementById('saveBtn').disabled, false, '同 tab 事件不误禁用');
});

test('不再注册 onUpdated：页面在该 tab 内导航不自动清空侧栏（黏滞捕获）', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  assert.equal(env.onUpdatedListeners.length, 0, '已移除 onUpdated 活动页导航重置监听（导航不再自动清空）');

  markCaptured(win); // 捕获内容 url=a.test
  const cap = win.currentCapture;
  // 无 onUpdated 监听 = 该 tab 内续导航（点图片看大图/换路径）都不会触发任何重置
  assert.equal(win.currentCapture, cap, '捕获内容保持');
});

test('切走再切回（live url 已变）→ 按 tabId 恢复捕获内容，不因 url 不同判陈旧清空', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1, activeTabUrl: 'https://b.test/' });
  const win = await bootSidepanel(env); // lastTabId=1；切回时该 tab 的 live url 已是 b.test

  markCaptured(win); // 捕获时刻 url 是 a.test
  assert.equal(win.currentCapture.url, 'https://a.test/', '捕获时刻 url 记为 a.test');

  await fireActivated(env, 2); // 切走：缓存 tab1、面板清空（防串页）
  assert.equal(win.currentCapture, null, '切到无缓存的新 tab 面板清空');

  await fireActivated(env, 1); // 切回：live url 已变(b.test)但 tabId 相同 → 仍按 tabId 恢复捕获内容
  assert.notEqual(win.currentCapture, null, '恢复 currentCapture');
  assert.equal(win.currentCapture.url, 'https://a.test/', '恢复的是"捕获时刻"的内容与 url（非 live url，保存时也用它，三者自洽）');
  assert.deepEqual(win.currentSummary, { fields: { summary: 's' }, formats: { summary: 'text' }, labels: { summary: '摘要' } }, '恢复 currentSummary');
  assert.equal(win.tabCacheSize(), 1, '缓存不因 url 不同被判陈旧清除');
  assert.equal(win.document.getElementById('previewPane').style.display, 'block', '预览显示');
  assert.ok(win.document.getElementById('captureBody').classList.contains('expanded'), '抓取折叠体展开（恢复后预览可见）');
  assert.equal(win.document.getElementById('summarySection').style.display, '', '摘要卡常显');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), true, '摘要卡有内容（标题栏可点，可切过去查看）');
  assert.equal(win.document.getElementById('saveBtn').disabled, false, '保存按钮启用');
  assert.equal(win.document.getElementById('summaryBtn').disabled, false, '摘要按钮启用');
  assert.notEqual(win.document.getElementById('summaryFields').innerHTML, '', '摘要字段已渲染');
  assert.match(win.document.getElementById('captureStatus').textContent, /已恢复此页/, '状态条提示已恢复');
});

// 用户场景（2026-08-30）：浏览文章点开图片看大图后该 tab 一直没关、只是 live url / 导航变了，
// 侧栏依旧黏滞保持原抓取+摘要供继续阅读；是否重抓是用户自己的事。
test('加载时 lastTabId=活动 tab，切走再切回 → 恢复该 tab 自己的缓存（按 tabId 归属，不跨 tab 串）', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 7 });
  const win = await bootSidepanel(env); // lastTabId=7

  markCaptured(win); // 在 tab7 捕获内容#1
  const first = win.currentCapture;
  await fireActivated(env, 8); // 切走 → 缓存 tab7=内容#1、面板清空
  assert.equal(win.currentCapture, null);

  markCaptured(win); // 在 tab8 上（重新）捕获内容#2
  const second = win.currentCapture;
  await fireActivated(env, 7); // 切回 tab7 → 恢复 tab7 自己的缓存（内容#1），不吃进当前内容#2
  assert.equal(win.currentCapture, first, '切回恢复 tab7 自己的内容（按 tabId 归属）');
  assert.notEqual(win.currentCapture, second, '不把 tab8 的内容串到 tab7（防串页）');
});

test('切到无缓存 tab → 空白就绪态并要求重新抓取；该 tab 缓存不因此丢失，切回仍恢复', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  markCaptured(win);

  await fireActivated(env, 2); // 切到无缓存的 tab2
  assert.equal(win.currentCapture, null, '无缓存 tab 显示空白就绪态');
  assert.equal(win.tabCacheSize(), 1, 'tab1 的缓存保留（不被清）');
  assert.match(win.document.getElementById('captureStatus').textContent, /页面已切换/, '提示重新抓取');

  await fireActivated(env, 1); // 切回 tab1 → 恢复，证明缓存未失
  assert.notEqual(win.currentCapture, null, '切回 tab1 恢复原内容');
});

test('LRU：缓存超上限（10）淘汰最旧', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  for (let id = 1; id <= 11; id++) {
    markCaptured(win); // 每次重新武装 currentCapture（cacheTab 只缓存非空面板）
    win.cacheTab(id, 'https://t.test/' + id);
  }
  assert.equal(win.tabCacheSize(), 10, '超 10 条时淘汰最旧（tab1），保留 10 条');
});

// ---- 并发守卫回归（2026-08-30）：摘要 await 期间切走标签页，结果不得串进当前面板、须归档回原页缓存 ----
// 修复前：generateSummary 发起时抓 currentCapture.text，await LLM 数秒后才 `currentSummary = result` 无条件写入全局。
// 若 await 期间切到其它标签页，这段结果落进"当前面板"（别人的槽位），而原页(A)缓存条目在切走瞬间快照成 summary:null →
// 切回时摘要消失、只能重总结。修复后用对象身份当场景令牌：currentCapture !== sceneCapture 即面板换主人 → 归档回原页缓存。
const SIDE_LLM_CFG = {
  apiBase: 'https://llm.test/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  fields: { summary: { label: '摘要', prompt: '总结 {{content}}', outputType: 'rich_text', enabled: true } },
};

test('摘要 await 期间切走标签页 → 结果不写当前面板、归档回原页缓存（切回即恢复，无需重总结）', async () => {
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    activeTabId: 1, activeTabUrl: 'https://a.test/',
    storage: { serverUrl: 'https://w.test', authToken: 'T', authUsername: 'u', llm: SIDE_LLM_CFG },
  });
  let finishLLM; // 可控 promise：让 LLM 请求挂起，模拟"生成中用户切走"
  env.window.fetch = () => new Promise((resolve) => {
    finishLLM = () => resolve({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'NEW-SUMMARY' }) } }] }),
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'NEW-SUMMARY' }) } }] }),
    });
  });
  const win = await bootSidepanel(env);

  win.currentCapture = { html: '<p>a</p>', url: 'https://a.test/', text: 'pageA text' };
  win.currentSummary = null;

  const pending = win.generateSummary(); // 在 A 上发起摘要，LLM 请求挂起
  await new Promise((r) => setTimeout(r, 0));

  // 摘要进行中，用户切到标签 2：真实 onActivated → 离开 A 时 cacheTab 快照（此刻 summary 还是 null）+ 面板重置空白
  env.onActivatedListeners[0]({ tabId: 2 });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.currentCapture, null, '切走后面板回到空白就绪态');

  finishLLM(); // LLM 返回
  await pending;

  // 结果不得串进当前（切走后的空白）面板的全局槽位（防串页误存/误渲染别人页面）
  assert.equal(win.currentSummary, null, '未把 A 的摘要写进当前面板的全局 currentSummary');
  assert.ok(!win.document.getElementById('summaryFields').innerHTML.includes('NEW-SUMMARY'), '未渲染到当前面板');
  assert.equal(win.tabCacheSize(), 1, '原页 A 的缓存条目仍在（未因并发守卫被误删）');

  // 切回标签 1：并发守卫已把摘要归档回原页 A 的缓存条目 → 恢复即见，无需重总结
  env.onActivatedListeners[0]({ tabId: 1 });
  await new Promise((r) => setTimeout(r, 0));
  assert.notEqual(win.currentCapture, null, '切回 A 恢复抓取');
  assert.equal(win.currentSummary && win.currentSummary.fields.summary, 'NEW-SUMMARY', '切回即恢复原页摘要，无需重总结');
  assert.ok(win.document.getElementById('summaryFields').innerHTML.includes('NEW-SUMMARY'), '摘要字段已渲染');
});

test('已生成链接的 tab 切走再切回 → 恢复「打开/复制」按钮；复制文案不记忆、每次复位为「复制链接」', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);
  const url = 'https://w.test/s/abc123';

  markCaptured(win);      // 捕获内容落到 tab1
  win.showResult(url);    // 生成链接 → 底部栏切为「打开链接 + 复制链接」
  assert.equal(win.document.getElementById('resultLink').classList.contains('show'), true, '已显示链接按钮');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '顶部保存按钮保持可见（不再隐藏）');
  assert.equal(win.document.getElementById('copyLink').textContent, '复制链接', '生成时复制按钮为原始字样');
  assert.equal(win.currentShareUrl, url, '记录已生成链接，供切页缓存携带');

  win.document.getElementById('copyLink').textContent = '已复制链接'; // 模拟用户点过复制

  await fireActivated(env, 2); // 切走 → tab1 缓存条目携带 shareUrl
  await fireActivated(env, 1); // 切回 tab1

  assert.notEqual(win.currentCapture, null, '恢复抓取内容');
  assert.equal(win.document.getElementById('resultLink').classList.contains('show'), true, '切回恢复「打开/复制」按钮（而非「保存」）');
  assert.equal(win.document.getElementById('shareUrl').href, url, '恢复的链接与生成时一致');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '切回后保存按钮仍可见');
  assert.equal(win.document.getElementById('copyLink').textContent, '复制链接', '复制文案不记忆上次状态，切回即复位');
});
// ---- F39 摘要字段快捷选择 per-tab：勾选随 tabId 缓存携带，切走再切回恢复该 tab 自己的勾选；
// 无缓存 tab 重置为 null（下次抓取渲染时跟随设置页 enabled），不影响其它 tab。 ----
const F39_LLM_CFG = {
  apiBase: 'https://llm.test/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  fields: {
    summary: { label: '摘要', prompt: '总结 {{content}}', outputType: 'rich_text', enabled: true },
    outline: { label: '大纲', prompt: '大纲 {{content}}', outputType: 'outline', enabled: false },
  },
};

test('F39 字段勾选按 tabId 携带：切走再切回恢复该 tab 自己的勾选；无缓存 tab 重置回默认', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1, storage: { llm: F39_LLM_CFG } });
  const win = await bootSidepanel(env);

  // tab1：抓取 → 渲染字段按钮（默认勾选 = 设置页 enabled）→ 手动勾选大纲（默认未勾选）
  win.currentCapture = { title: 't', url: 'https://a.test/', text: 'x', html: '<p>x</p>' };
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0));
  let chips = win.document.querySelectorAll('.field-chip');
  assert.equal(chips.length, 2, 'tab1 渲染 2 个字段按钮');
  assert.deepEqual([...chips].map((b) => b.classList.contains('on')), [true, false], 'tab1 默认勾选 = 设置页 enabled');
  chips[1].click(); // outline → true
  assert.equal(win.currentFieldSel.outline, true, 'tab1 勾选大纲');

  // 切到 tab2（无缓存）→ 字段选择回默认（null）、快捷栏随摘要栏隐藏
  await fireActivated(env, 2);
  assert.equal(win.currentFieldSel, null, '无缓存 tab 字段选择重置（跟随设置页）');
  assert.equal(win.document.getElementById('fieldQuick').style.display, 'none', '快捷栏随摘要栏隐藏');

  // 切回 tab1 → 恢复 tab1 自己的勾选（大纲仍为选中态）
  await fireActivated(env, 1);
  assert.equal(win.currentFieldSel && win.currentFieldSel.outline, true, '切回恢复 tab1 大纲勾选');
  await new Promise((r) => setTimeout(r, 0)); // 等 restore 路径 renderFieldChips 异步渲染完成
  chips = win.document.querySelectorAll('.field-chip');
  assert.equal(chips.length, 2, '恢复后重新渲染字段按钮');
  assert.deepEqual([...chips].map((b) => b.classList.contains('on')), [true, true], '恢复后勾选态还原（大纲 .on）');
  assert.equal(win.document.getElementById('fieldQuick').style.display, 'block', '快捷栏随恢复显示');
});

test('折叠状态按 tabId 携带（2026-09-25 用户反馈）：切走再切回恢复该 tab 各自展开的卡片，不再总是网页抓取', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);

  // tab1：抓取（默认展开「网页抓取」）→ 再手动展开「AI 摘要」
  markCaptured(win);
  assert.equal(win.currentExpandedFrameId(), 'captureHeader', '抓取后默认展开网页抓取（既有行为）');
  win.setAccordion(win.document.getElementById('summaryHeader'), win.document.getElementById('summaryBody'), true);
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', 'tab1 手动展开摘要');

  // 切到 tab2（无缓存）→ 全收起（就绪态）
  await fireActivated(env, 2);
  assert.equal(win.currentExpandedFrameId(), null, '无缓存 tab → 全收起');

  // 切回 tab1 → 恢复的是「摘要」，而不是 showCapturedContent 默认展开的「网页抓取」
  await fireActivated(env, 1);
  assert.ok(win.document.getElementById('summaryBody').classList.contains('expanded'), '切回恢复 tab1 自己展开的摘要');
  assert.ok(!win.document.getElementById('captureBody').classList.contains('expanded'), '网页抓取不再被强行展开（用户反馈的根因）');
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '切回后展开项仍是摘要');

  // tab1 改成「全收起」→ 切走再切回也要记住全收起（不被 expandFrame(captureHeader) 覆盖）
  win.setAccordion(win.document.getElementById('summaryHeader'), win.document.getElementById('summaryBody'), false);
  assert.equal(win.currentExpandedFrameId(), null, 'tab1 手动全收起');
  await fireActivated(env, 2);
  await fireActivated(env, 1);
  assert.equal(win.currentExpandedFrameId(), null, '切回后仍是全收起（记忆的是「没有展开项」本身）');
});

test('折叠状态记忆不跨 tab 串（两个 tab 各自展开不同的卡）', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), activeTabId: 1 });
  const win = await bootSidepanel(env);

  // tab1：展开摘要
  markCaptured(win);
  win.setAccordion(win.document.getElementById('summaryHeader'), win.document.getElementById('summaryBody'), true);

  // tab2：抓取后展开问答（先造出一轮问答使问答 frame 可折叠）
  await fireActivated(env, 2);
  win.currentCapture = { html: '<p>y</p>', mode: 'main', title: 't2', url: 'https://b.test/', text: 'y', meta: {} };
  win.showCapturedContent();
  win.currentQa = { sceneCapture: win.currentCapture, conversations: [{ sessionId: 's', turns: [{ q: 'q', a: 'a' }] }], activeIndex: 0 };
  win.renderQaTurns();
  win.expandFrame(win.document.getElementById('qaHeader'));
  assert.equal(win.currentExpandedFrameId(), 'qaHeader', 'tab2 展开问答');

  // 来回切：各自记各自的
  await fireActivated(env, 1);
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', 'tab1 仍是摘要');
  await fireActivated(env, 2);
  assert.equal(win.currentExpandedFrameId(), 'qaHeader', 'tab2 仍是问答');
});

// ---- F58 摘要卡是「点击生成摘要」后的展开项（2026-10-10 用户反馈）----
// 用户报告：点「生成摘要」后面板仍停在「网页抓取」展开态；切到别的 tab 再切回，即使摘要已完成
// 也不会展开摘要卡。两条根因：①生成期间摘要卡还没有正文，「不展开空 body」的守卫把 expandFrame
// 拦下了（原来只在生成成功那一刻才切卡片）；②侧栏按 tab 记忆的展开项是离开那一刻的抓取卡。
test('F58 点击「生成摘要」后摘要卡是展开项：生成中/完成后切走再切回都保持（不画进别的 tab）', async () => {
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    activeTabId: 1, activeTabUrl: 'https://a.test/',
    storage: { serverUrl: 'https://w.test', authToken: 'T', authUsername: 'u', llm: SIDE_LLM_CFG },
  });
  let finishLLM;
  env.window.fetch = () => new Promise((resolve) => {
    finishLLM = () => resolve({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY-A' }) } }] }),
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY-A' }) } }] }),
    });
  });
  const win = await bootSidepanel(env);

  // tab1：抓取 → 点「生成摘要」（LLM 挂起 = 生成中）
  win.currentCapture = { html: '<p>a</p>', mode: 'main', title: 'A', url: 'https://a.test/', text: 'pageA text', ownerTabId: 1 };
  win.showCapturedContent();
  assert.equal(win.currentExpandedFrameId(), 'captureHeader', '抓取后默认展开网页抓取（既有行为）');
  const pending = win.generateSummary();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '点击「生成摘要」立刻切到摘要卡（用户报告的第一处症状）');
  assert.match(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, '正文区显示生成中占位');

  // tab2：给它一份自己的抓取（无摘要）——验证 A 的生成中占位与摘要不画进 B
  await fireActivated(env, 2);
  win.currentCapture = { html: '<p>b</p>', mode: 'main', title: 'B', url: 'https://b.test/', text: 'pageB text', ownerTabId: 2 };
  win.showCapturedContent();
  assert.equal(win.currentExpandedFrameId(), 'captureHeader', 'B 展开自己的抓取卡');
  assert.doesNotMatch(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, 'A 的生成中占位不画进 B');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), false, 'B 无摘要 → 摘要卡不可折叠');

  // 切回 A（仍在生成中）：摘要卡仍是展开项、占位恢复
  await fireActivated(env, 1);
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '生成中切回 A：展开的是摘要卡而不是抓取卡');
  assert.match(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, '切回 A 恢复生成中占位');

  // 再切到 B，摘要此刻在后台完成（并发守卫把结果归档回 A）
  await fireActivated(env, 2);
  finishLLM();
  await pending;
  assert.equal(win.currentSummary, null, 'A 的摘要不写进 B 的面板');
  assert.doesNotMatch(win.document.getElementById('summaryFields').innerHTML, /SUMMARY-A/, 'B 不显示 A 的摘要');

  // 切回 A：摘要卡是展开项且正文是生成的摘要（用户报告的第二处症状：完成后切回也不展开摘要）
  await fireActivated(env, 1);
  assert.equal(win.currentSummary && win.currentSummary.fields.summary, 'SUMMARY-A', '切回 A 恢复已完成的摘要');
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '已完成的摘要切回后展开的是摘要卡');
  assert.match(win.document.getElementById('summaryFields').innerHTML, /SUMMARY-A/, '正文显示摘要');
  assert.doesNotMatch(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, '占位已被摘要替换');
});
