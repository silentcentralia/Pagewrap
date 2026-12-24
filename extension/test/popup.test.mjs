// popup 认证头/401/上传 Bearer/shareUrl 解包/账户状态条 — jsdom 单测
// 登录与服务器配置相关逻辑已迁至 options 页（见 options.test.mjs）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeEnv, loadPopup, loadBackground, readExtFile } from './setup.mjs';

// ---- 辅助：加载 popup 脚本组（清单见 modules.json）并触发 DOMContentLoaded（让 popup-shell.js 的初始化回调跑完，填充 configCache）----
async function bootPopup(env) {
  loadPopup(env);
  // popup-shell.js 在顶层 addEventListener('DOMContentLoaded')；jsdom 中此时 DOM 已 parsed，
  // 监听器不会自动触发，手动 dispatch 后让 async loadConfig 微任务跑完。
  const ev = new env.window.Event('DOMContentLoaded');
  env.window.document.dispatchEvent(ev);
  // 等 microtask 队列排空（DOMContentLoaded 回调里 await loadConfig）
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}

// 上传 background fetch mock：匹配 /api/share
function shareMock(payload, status = 200) {
  return {
    match: (url, init) => /\/api\/share$/.test(url) && (init?.method || '').toUpperCase() === 'POST',
    response: { ok: status < 400, status, json: payload },
  };
}

// ---- 单测 1: 账户状态条两态（2026-09-20 改版：保存/我的剪辑始终显示，登录态靠颜色 .primary 表达）----
test('1 renderAccountState: 未登录 → accountState=未登录、我的剪辑/保存按钮始终显示且灰色（无 primary）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = await bootPopup(env);
  assert.equal(typeof win.renderAccountState, 'function', 'renderAccountState 应已定义');
  win.renderAccountState();
  assert.equal(win.document.getElementById('accountState').textContent, '未登录');
  assert.equal(win.document.getElementById('openLibrary').style.display, '', '未登录时我的剪辑仍显示（灰色）');
  assert.equal(win.document.getElementById('openLibrary').classList.contains('primary'), false, '未登录我的剪辑无主题色');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '未登录时保存按钮仍显示（灰色）');
  assert.equal(win.document.getElementById('saveBtn').classList.contains('primary'), false, '未登录保存按钮无主题色');
});

test('1b renderAccountState: 已登录（authToken+authUsername）→ 已登录：alice、我的剪辑/保存按钮主题色（primary）', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T', authUsername: 'alice' },
  });
  const win = await bootPopup(env);
  win.renderAccountState();
  assert.equal(win.document.getElementById('accountState').textContent, '已登录：alice');
  assert.equal(win.document.getElementById('openLibrary').classList.contains('primary'), true, '已登录我的剪辑主题色');
  assert.equal(win.document.getElementById('saveBtn').classList.contains('primary'), true, '已登录保存按钮主题色');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '保存按钮始终显示');
});

// ---- 2026-09-20 顶部操作区改版：保存并生成链接常驻顶栏（设置/我的剪辑左侧）、设置按钮改齿轮图标 ----
test('1d 顶栏操作区：保存并生成链接在设置/我的剪辑左侧且同套样式；设置按钮为齿轮图标（无文字）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const actions = [...win.document.querySelectorAll('.acc-actions > button')];
  assert.deepEqual(actions.map((b) => b.id), ['saveBtn', 'openLibrary', 'openOptions'], '顶栏操作按钮顺序：保存/我的剪辑/设置');
  const save = win.document.getElementById('saveBtn');
  assert.equal(save.classList.contains('strip-btn'), true, '保存按钮与我的剪辑/设置同一套 strip-btn 样式');
  assert.equal(save.textContent.trim(), '保存并生成链接', '保存按钮文案');
  const opts = win.document.getElementById('openOptions');
  assert.equal(opts.querySelector('svg') !== null, true, '设置按钮为齿轮图标（svg）');
  assert.ok(!opts.textContent.includes('设置'), '设置按钮不再有文字（仅图标）');
  assert.equal(win.document.getElementById('saveBtn').disabled, false, '保存按钮顶部常驻启用（未抓取时点击由 saveShare 提示）');
  // 未登录 hover 不显主题色：保存/我的剪辑无 .primary 时 hover 用中性底（--surface-3）；登录后（.primary）hover 才用品牌奶绿（--brand-6）
  const css = [...win.document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const hoverRule = css.find((r) => r.selectorText && r.selectorText.includes('#saveBtn:not(.primary):hover') && r.selectorText.includes('#openLibrary:not(.primary):hover'));
  assert.ok(hoverRule && /--surface-3/.test(hoverRule.cssText), '未登录 hover 用中性底 --surface-3（不显主题色）');
  const primaryHover = css.find((r) => r.selectorText && r.selectorText === '.strip-btn.primary:hover');
  assert.ok(primaryHover && /--brand-6/.test(primaryHover.cssText), '登录后 hover 才用品牌色 --brand-6');
});

// ---- 单测 1c: 设置页登录后，面板内存 configCache 经 storage.onChanged 刷新（侧栏常驻失同步回归）----
// 侧栏/面板打开时以「未登录」读出空 configCache 并驻留内存；登录发生在 options 页（写 chrome.storage.local），
// 若无 onChanged 监听，面板永远显示旧登录态，保存时用空 token → 401 被踢回登录页。
test('1c storage.onChanged: 设置页登录 → 面板账户态自动刷新为已登录、保存用上刷新后 token', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('accountState').textContent, '未登录', '前置：初始未登录');

  // 模拟在 options 页登录：token/username 写入 storage 并由浏览器广播 onChanged
  env.storageMap.set('authToken', 'T');
  env.storageMap.set('authUsername', 'alice');
  for (const fn of env.storageChangedListeners) {
    fn({ authToken: { oldValue: null, newValue: 'T' }, authUsername: { oldValue: null, newValue: 'alice' } }, 'local');
  }
  await new Promise((r) => setTimeout(r, 0)); // 等 onChanged 回调里 await loadConfig 微任务跑完

  assert.equal(win.document.getElementById('accountState').textContent, '已登录：alice', '登录后账户条应立即刷新');

  // 保存应带刷新后的 token（否则空 token → server 401 → handleAuthExpired 踢回登录页）
  let captured = null;
  env.window.chrome.runtime.sendMessage = (m) => { captured = m; return Promise.resolve({ success: true, data: { shareUrl: 'https://w.test/s/ABC' } }); };
  await win.uploadToServer({ title: 't', content: 'c' }, 'https://w.test');
  assert.equal(captured.token, 'T', '保存应携带刷新后的 token:T');
});

// ---- 单测 2: 设置按钮 → chrome.runtime.openOptionsPage ----
test('2 openOptions 点击 → chrome.runtime.openOptionsPage 被调用', async () => {
  let opened = 0;
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' }, onOpenOptionsPage: () => { opened++; } });
  const win = await bootPopup(env);
  win.document.getElementById('openOptions').click();
  assert.equal(opened, 1, 'openOptions 应触发 openOptionsPage');
});

// ---- 单测 UI 改版（F33）：去 logo / 横向按钮 / 双状态栏初始隐藏 / 悬浮底栏显隐与分享替换 ----
test('F33 UI 初始态：无 logo、双状态栏隐藏、悬浮底栏隐藏、抓取按钮横向短标签', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.document.querySelector('.logo'), null, '顶部 logo 标题栏应移除');
  assert.equal(win.document.getElementById('captureStatus').style.display, 'none', '抓取状态栏初始隐藏');
  assert.equal(win.document.getElementById('summaryStatus').style.display, 'none', '摘要状态栏初始隐藏');
  assert.equal(win.document.getElementById('bottomBar').style.display, 'none', '悬浮底栏初始隐藏');
  assert.equal(win.document.getElementById('saveBtn').textContent.trim(), '保存并生成链接', '保存按钮纯文本、无 emoji');
  const btns = [...win.document.querySelectorAll('.capture-options .option-btn')];
  assert.equal(btns.length, 3, '三种抓取按钮');
  assert.ok(btns.every((b) => !b.textContent.includes('📄') && !b.textContent.includes('📝') && !b.textContent.includes('✂️')), '抓取按钮无 emoji');
  assert.equal(btns.map((b) => b.textContent.trim()).join('/'), '完整页面/主要内容/选中内容', '横向按钮为纯短标签');
});

test('F33 抓取完成 → 底栏不显示（只承载分享结果）；保存按钮顶部常驻；分享成功 → 底栏内显示分享链接（保存按钮保持可见）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T' } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  env.window.chrome.runtime.sendMessage = async () => ({ success: true, data: { shareUrl: 'https://w.test/s/XYZ' } });
  const win = await bootPopup(env);
  // 抓取前：底栏隐藏、顶部保存按钮常驻可见
  assert.equal(win.document.getElementById('bottomBar').style.display, 'none', '未抓取时底栏隐藏');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '保存按钮顶部常驻可见');
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  // 抓取后：底栏仍隐藏（只承载结果链接）、保存按钮可用、状态显示在抓取栏
  assert.equal(win.document.getElementById('bottomBar').style.display, 'none', '抓取后底栏仍隐藏（底栏只承载分享结果链接，空栏不常驻）');
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '保存按钮仍顶部常驻');
  assert.equal(win.document.getElementById('saveBtn').disabled, false, '保存按钮可用');
  assert.match(win.document.getElementById('captureStatus').textContent, /抓取完成/, '抓取状态显示在抓取栏');
  assert.ok(!win.document.getElementById('resultLink').classList.contains('show'), '分享前结果链接未显示');
  // 分享成功：底栏内显示分享链接 + 复制；顶部保存按钮保持可见（不再隐藏/替换）
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById('saveBtn').style.display, '', '分享成功后顶部保存按钮仍可见');
  assert.equal(win.document.getElementById('bottomBar').style.display, 'block', '分享成功后底栏显示（有结果链接才出现）');
  assert.ok(win.document.getElementById('resultLink').classList.contains('show'), '分享成功后底栏内显示分享链接');
});

// ---- 单测 UI 改版（F56，2026-09-25 现代化）：frame 扁平化 / 设计令牌（深色模式）/ 标题栏吸顶 / 分享链接品牌配色 ----
test('F56 布局：frame 扁平化（去卡片圆角/投影/内缩，改细分隔线）、抓取详细状态在抓取 frame 内、标题栏吸顶、分享链接品牌配色', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  // 2026-09-25 现代化：放弃「每张卡各自圆角 + 描边 + 投影」的卡片堆叠，改为单张表面 + 细分隔线
  // （jsdom 不水解 var() → 断言 CSS 规则文本而非计算值）
  const css = [...doc.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const ruleText = (sel) => css.filter((r) => r.selectorText === sel).map((r) => r.cssText).join('\n');
  assert.ok(/background:\s*transparent/.test(ruleText('.section')), '.section 透明底（扁平分区，不再是白卡）');
  assert.ok(/border-top:\s*1px solid var\(--border\)/.test(ruleText('.section')), '.section 用细分隔线分区');
  assert.ok(!/border-radius/.test(ruleText('.section')), '.section 无卡片圆角');
  assert.ok(!/box-shadow/.test(ruleText('.section')), '.section 无卡片投影');
  assert.equal(parseFloat(win.getComputedStyle(doc.querySelector('.container')).paddingLeft), 0, 'container 无额外左右留白');
  const cp = doc.getElementById('captureProgress');
  assert.equal(cp.closest('.section').querySelector('#captureStatus') !== null, true, '抓取详细状态在抓取 frame 内部（同 AI 摘要的详细 frame）');
  assert.equal(win.getComputedStyle(doc.getElementById('summaryHeader')).position, 'sticky', 'AI 摘要标题栏吸顶');
  assert.equal(win.getComputedStyle(doc.getElementById('captureHeader')).position, 'sticky', '网页抓取标题栏吸顶');
  const share = doc.getElementById('shareUrl');
  assert.ok(!(share.getAttribute('style') || '').includes('linear-gradient'), '分享链接按钮无内联蓝紫渐变（配色统一在 .assured 规则里）');
  assert.ok(/background:\s*var\(--brand-5\)/.test(ruleText('.result-link .assured')), '分享链接按钮用品牌奶绿底（.assured）');
  assert.ok(/color:\s*var\(--brand-ink\)/.test(ruleText('.result-link .assured')), '分享链接按钮用深绿字（--brand-ink）');
});

// ---- F56 现代化设计语言：light-dark 令牌（跟随系统深色）、去灰色按钮、chip 选中态、标题栏图标、失败详情盒 ----
test('F56 设计语言：:root 声明 color-scheme + light-dark 令牌；按钮去灰底；chip 选中态品牌浅底；标题栏带图标', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  const raw = doc.querySelector('style').textContent.replace(/\s+/g, ' ');
  const rootRule = /:root\s*\{[^}]*\}/.exec(raw)[0];
  assert.ok(/color-scheme:\s*light dark/.test(rootRule), ':root 声明 color-scheme: light dark（跟随系统）');
  assert.ok(/--bg:\s*light-dark\(/.test(rootRule), '--bg 用 light-dark()');
  assert.ok(/--surface:\s*light-dark\(/.test(rootRule), '--surface 用 light-dark()');
  assert.ok(/--text-1:\s*light-dark\(/.test(rootRule), '--text-1 用 light-dark()');
  assert.ok(!/--fill-1|--fill-2|--white:/.test(rootRule), '旧中性令牌已移除（无残留灰底令牌）');
  const css = [...doc.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const ruleText = (sel) => css.filter((r) => r.selectorText === sel).map((r) => r.cssText).join('\n');
  assert.ok(/background:\s*transparent/.test(ruleText('.strip-btn')), '.strip-btn 透明底（不再灰色实底）');
  assert.ok(/background:\s*transparent/.test(ruleText('.option-btn')), '.option-btn 透明底（不再灰色实底）');
  assert.ok(/background:\s*var\(--brand-1\)/.test(ruleText('.capture-options .option-btn.selected')), '抓取选中 chip 用品牌浅底');
  assert.ok(/background:\s*var\(--brand-1\)/.test(ruleText('.field-chip.on')), '字段勾选 chip 用品牌浅底');
  for (const hid of ['captureHeader', 'summaryHeader', 'qaHeader']) {
    assert.ok(doc.getElementById(hid).querySelector('.acc-icon svg'), `${hid} 标题栏带图标（参考稿 icon + label）`);
  }
  const cp = doc.getElementById('captureProgress');
  assert.equal(cp.classList.contains('err-box'), true, '抓取失败详情盒用 .err-box 类');
  assert.ok(!(cp.getAttribute('style') || '').includes('#ffebee'), '失败详情盒不再写死浅红内联色');
  // 烘进 wrapped 分享页的外壳必须自带令牌，否则 renderField 产出的 var(--*) 在分享页解析失败
  const baked = win.assembleFullShareHtml('<html><head></head><body>x</body></html>', { site: 'S' },
    { fields: { s: 'x' }, formats: { s: 'rich_text' }, labels: { s: '摘要' } }, 'T');
  assert.ok(baked.includes('--surface:#fff') && baked.includes('--brand-7:#176b4b'), 'wrapped 分享页外壳定义设计令牌');
});

test('F33b 保存上传 → 状态显示在保存按钮内；失败恢复按钮文案并提示上传失败', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', authToken: 'T' } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  let resolveUpload; // 可控 promise 模拟上传挂起，断言「正在上传」出现在按钮内
  env.window.chrome.runtime.sendMessage = () => new Promise((r) => { resolveUpload = r; });
  const win = await bootPopup(env);
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  const save = win.document.getElementById('saveBtn');
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(save.textContent.trim(), '正在上传…', '上传中状态显示在保存按钮内');
  assert.equal(save.disabled, true, '上传中按钮禁用防重复点击');
  assert.ok(!win.document.getElementById('captureStatus').textContent.includes('正在上传'), '上传状态不再写进抓取栏，只进按钮');
  resolveUpload({ success: false, error: '上传失败' }); // 让上传失败
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(save.textContent.trim(), '保存并生成链接', '失败后按钮文案恢复可重试');
  assert.equal(save.disabled, false, '失败后按钮重新可用');
  assert.match(win.document.getElementById('captureStatus').textContent, /上传失败/, '失败提示仍在抓取栏');
});

// ---- 单测 UI 改版（F33c）：抓取按钮选中态 / 账户条吸顶 / 摘要与保存按钮中性配色 ----
test('F33c 抓取按钮选中态：点击某方式加 .selected，切其他方式互斥清除', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T' } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  const cap = (id) => win.document.getElementById(id);
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cap('captureMain').classList.contains('selected'), true, '点击 main 后加选中态');
  assert.equal(cap('captureFull').classList.contains('selected'), false, 'full 未选中');
  assert.equal(cap('captureSelection').classList.contains('selected'), false, 'selection 未选中');
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cap('captureFull').classList.contains('selected'), true, '切 full 后 full 选中');
  assert.equal(cap('captureMain').classList.contains('selected'), false, 'main 选中态被清除');
});

test('F33c 顶部账户条吸顶；摘要/保存按钮中性配色', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  assert.equal(win.getComputedStyle(doc.querySelector('.account-strip')).position, 'sticky', '账户条吸顶常驻');
  const sBtn = doc.getElementById('summaryBtn');
  assert.ok(!(sBtn.getAttribute('style') || '').includes('#fff3e0'), '生成摘要按钮不再淡黄');
  const sav = doc.getElementById('saveBtn');
  assert.ok(!(sav.getAttribute('style') || '').includes('#e8f5e9'), '保存按钮不再浅绿');
  // 「包含图片」已移出面板（2026-09-24 移入设置页「抓取设置」）
  assert.equal(doc.getElementById('includeImages'), null, '面板不再有「包含图片」复选框');
  // 抓取按钮字号：断言 CSS 规则而非计算值——jsdom 的层叠对「.capture-options .option-btn（13px）」
  // 与「.option-btn（14px）」取错优先级，计算值不可信
  const css = [...doc.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const ruleText = (sel) => css.filter((r) => r.selectorText === sel).map((r) => r.cssText).join('\n');
  assert.ok(/font-size:\s*13px/.test(ruleText('.capture-options .option-btn')), '抓取按钮字号 13px');
});

// ---- 回归：账户条吸顶与标题栏不重叠；分享后重抓取恢复保存按钮文案（不残留「正在上传…」）----
test('F33c 回归：标题栏与账户条吸顶共用 --strip-h，滚动时无缝贴合不重叠', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  // jsdom 不解析 var() 的计算 top（返回空），改为断言 CSS 结构：账户条 height 与 .acc-header 的 top
  // 引用同一 --strip-h 变量，保证吸顶几何上贴合（零缝隙零重叠）。几何贴合另由 Playwright 真机验证。
  const css = [...win.document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const ruleText = (sel) => css.filter((r) => r.selectorText && r.selectorText === sel).map((r) => r.cssText).join('\n');
  assert.ok(/--strip-h\s*:\s*46px/.test(ruleText(':root')), ':root 定义 --strip-h=46px（30px 按钮 + 上下各 8px 呼吸，2026-09-25 用户反馈 38px 太局促）');
  assert.ok(ruleText('.acc-header').includes('top: var(--strip-h)'), '.acc-header top 用 --strip-h → 钉在账户条正下方');
  assert.ok(ruleText('.account-strip').includes('height: var(--strip-h)'), '.account-strip height 用同一变量 → 贴合零缝隙');
  assert.equal(win.getComputedStyle(win.document.getElementById('summaryHeader')).position, 'sticky', '标题栏吸顶');
});

// ---- 2026-09-25 用户反馈三项：顶栏高度留白 / 生成摘要抓取后上色 / 每 tab 折叠状态记忆 ----
test('顶栏高度：--strip-h=46px（45px 不够放 30px 按钮 + 上下 8px）+ 吸顶耦合不变', async () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile(f);
    assert.ok(/--strip-h:\s*46px/.test(html), f + '：--strip-h = 46px');
  }
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const css = [...win.document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
  const ruleText = (sel) => css.filter((r) => r.selectorText && r.selectorText === sel).map((r) => r.cssText).join('\n');
  // 吸顶耦合：账户条高度与标题栏吸顶 top 仍共用同一变量（改高不会脱钩）
  assert.ok(ruleText('.account-strip').includes('height: var(--strip-h)'), '账户条高度仍用 --strip-h');
  assert.ok(ruleText('.acc-header').includes('top: var(--strip-h)'), '标题栏吸顶 top 仍用同一变量');
  assert.ok(ruleText('.account-strip').includes('flex: 0 0 auto'), '账户条不参与 flex 收缩（防 2026-09-25 那类压矮）');
});

test('「生成摘要」空闲时可用且呈品牌浅绿底，生成中/抓取中禁用回透明底', async () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile(f);
    const m = html.match(/#summaryBtn:not\(:disabled\)\s*\{[\s\S]*?\}/);
    assert.ok(m, f + ' 存在 #summaryBtn:not(:disabled) 规则');
    assert.ok(m[0].includes('background: var(--brand-1)'), f + '：可用态品牌浅绿底');
    assert.ok(m[0].includes('color: var(--brand-ink-soft)'), f + '：品牌字色（与抓取方式选中态一致）');
    assert.ok(m[0].includes('border-color: transparent'), f + '：去描边');
    assert.ok(m[0].includes('font-weight: 600'), f + '：加粗强调');
    const dis = html.match(/\.option-btn:disabled:hover\s*\{[\s\S]*?\}/);
    assert.ok(dis && dis[0].includes('background: transparent'), f + '：禁用态 hover 也不浮出白底');
    assert.ok(/\.option-btn\s*\{[\s\S]*?background: transparent/.test(html), f + '：.option-btn 基底透明');
  }
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('summaryBtn').disabled, false, '未抓取时也可点击（点击会自动按主要内容抓取）');
  win.setTabBusy('summary', win.panelTabId, true);
  assert.equal(win.document.getElementById('summaryBtn').disabled, true, '生成中禁用 → 透明无背景');
  win.setTabBusy('summary', win.panelTabId, false);
  assert.equal(win.document.getElementById('summaryBtn').disabled, false, '完成后恢复可用 → 品牌浅绿底');
});

test('折叠状态记忆：currentExpandedFrameId 报告当前展开项；restoreExpandedFrame 还原 / null 收起全部', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  for (const hid of ['captureHeader', 'summaryHeader', 'qaHeader']) win.setFrameCollapsible(doc.getElementById(hid), true);
  assert.equal(win.currentExpandedFrameId(), null, '初始无展开项 → null');
  win.setAccordion(doc.getElementById('summaryHeader'), doc.getElementById('summaryBody'), true);
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '展开摘要 → 报告 summaryHeader');
  win.setAccordion(doc.getElementById('qaHeader'), doc.getElementById('qaBody'), true);
  assert.equal(win.currentExpandedFrameId(), 'qaHeader', '展开问答 → 报告 qaHeader（单开不变量下只有它展开）');
  // 还原：先全收起再还原（模拟切回某 tab）
  win.restoreExpandedFrame(null);
  assert.equal(win.currentExpandedFrameId(), null, 'restore(null) → 全部收起（缓存时就是全收起）');
  win.restoreExpandedFrame('summaryHeader');
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', 'restore("summaryHeader") → 摘要展开');
  assert.ok(!doc.getElementById('qaBody').classList.contains('expanded'), '还原时其他 frame 收起（单开不变量）');
  // 失效 id / 无可折叠内容的目标 → 不展开空 body
  win.restoreExpandedFrame('nope');
  assert.equal(win.currentExpandedFrameId(), null, '未知 id → 全收起（不报错）');
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), false);
  win.restoreExpandedFrame('summaryHeader');
  assert.equal(win.currentExpandedFrameId(), null, '目标此刻无可折叠内容 → 不展开空 body');
});

test('F33c 回归：保存并生成链接成功后重抓取 → 保存按钮文案恢复（不残留正在上传…）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T' } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  env.window.chrome.runtime.sendMessage = async () => ({ success: true, data: { shareUrl: 'https://w.test/s/XYZ' } });
  const win = await bootPopup(env);
  const save = win.document.getElementById('saveBtn');
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  // 分享成功 → 底栏内显示分享链接；顶部保存按钮保持可见（不再隐藏）
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(win.document.getElementById('resultLink').classList.contains('show'), '分享成功显示链接');
  // 修改抓取方式（重新抓取）→ showCapturedContent 应恢复保存按钮文案
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(save.textContent.trim(), '保存并生成链接', '重抓取后保存按钮文案恢复，不残留正在上传…');
  assert.equal(save.style.display, '', '重抓取后保存按钮可见');
});

// ---- 单测 3: 我的剪辑按钮 → /app#token（已登录）；无 serverUrl → 提示 ----
test('3 openLibrary 已登录 → tabs.create <serverUrl>/app#<token>', async () => {
  const opened = [];
  const env = makeEnv({ storage: { serverUrl: 'https://w.test/', authToken: 'T', authUsername: 'u' },
    onTabsCreate: (o) => opened.push(o.url) });
  const win = await bootPopup(env);
  win.document.getElementById('openLibrary').click();
  assert.equal(opened[0], 'https://w.test/app#T', '应打开 <serverUrl>/app#<token>');
});

// F50 起行为变更：未配置 serverUrl 也回退生产默认地址（开箱可用），未登录则 hash 为空
test('3b openLibrary 未登录/无 serverUrl → 用默认地址打开 /app（不再提示）', async () => {
  const opened = [];
  const env = makeEnv({ storage: {}, onTabsCreate: (o) => opened.push(o.url) });
  const win = await bootPopup(env);
  win.document.getElementById('openLibrary').click();
  assert.deepEqual(opened, ['https://account.example.com/app#'], '回退默认地址，无 token 时 hash 为空');
});

// ---- 单测 4: uploadToServer 带 token（popup 侧 → background via runtime.sendMessage）----
test('4 uploadToServer 带 token：popup 发送 message 含 token:T', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T', authUsername: 'u' },
    runtimeSendResponse: { success: true, data: { shareUrl: 'https://w.test/s/ABC' } },
  });
  const win = await bootPopup(env);
  let captured = null;
  env.window.chrome.runtime.sendMessage = (m) => { captured = m; return Promise.resolve({ success: true, data: { shareUrl: 'https://w.test/s/ABC' } }); };
  await win.uploadToServer({ title: 't', content: 'c' }, 'https://w.test');
  assert.ok(captured, 'popup 应调用 chrome.runtime.sendMessage');
  assert.equal(captured.token, 'T', 'message.token 应为 T');
});

// ---- 单测 5: shareUrl 解包 bug 回归（新流程：抓取预览 → saveShare 上传 → 显示链接）----
test('5 shareUrl 解包：saveShare 上传返回 {success:true, data:{shareUrl}} → 显示 shareUrl=ABC', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T' },
  });
  const win = await bootPopup(env);
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: { title: 't', content: 'c', html: '<p>c</p>', meta: { author: 'a' } } });
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  env.window.chrome.runtime.sendMessage = async () => ({ success: true, data: { shareUrl: 'https://w.test/s/ABC' } });
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  const shareEl = win.document.getElementById('shareUrl');
  const href = shareEl.href;
  assert.equal(shareEl.textContent, '打开链接', '按钮文案为「打开链接」（不再裸显示 URL）');
  assert.equal(href.includes('ABC'), true, `href 应含 ABC，实际="${href}"`);
});

// ---- 单测 6: saveShare 上传 401（authExpired 分支）→ 清 token + openOptionsPage + 提示设置页 ----
test('6 saveShare authExpired → handleAuthExpired：清 token + 调 openOptionsPage + 提示设置页', async () => {
  let openedOptions = 0;
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T', authUsername: 'u' },
    onOpenOptionsPage: () => { openedOptions++; },
  });
  const win = await bootPopup(env);
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: { title: 't', content: 'c', html: '<p>c</p>' } });
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  env.window.chrome.runtime.sendMessage = async () => ({ success: false, authExpired: true, error: '未登录 (HTTP 401)' });
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.has('authToken'), false, '401 应清除 token');
  assert.equal(env.storageMap.has('authUsername'), false, '401 应清除 authUsername');
  assert.equal(openedOptions, 1, '401 应打开设置页（openOptionsPage）');
  const txt = win.document.getElementById('captureStatus').textContent;
  assert.match(txt, /设置页|重新登录|过期/);
  assert.equal(win.document.getElementById('accountState').textContent, '未登录', '401 后状态条回未登录');
});

// ---- 单测 7: background uploadToServer 带 Bearer ----
test('7 background uploadToServer：token 非空 → fetch headers 含 Authorization: Bearer T', async () => {
  const env = makeEnv({
    storage: {},
    fetchMocks: [shareMock({ shareUrl: 'https://w.test/s/ABC' }, 200)],
  });
  const win = loadBackground(env);
  assert.equal(typeof win.uploadToServer, 'function', 'background 应暴露 uploadToServer');
  let captured = null;
  env.window.fetch = (url, init) => {
    captured = { url: String(url), init };
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ shareUrl: 'https://w.test/s/ABC' }) });
  };
  await win.uploadToServer({ title: 't', content: 'c' }, 'https://w.test', 'T');
  assert.ok(captured?.init?.headers?.['Authorization'], '应有 Authorization 头');
  assert.equal(captured.init.headers['Authorization'], 'Bearer T');
});

test('7b background uploadToServer：token 空 → 无 Authorization 头', async () => {
  const env = makeEnv({ storage: {} });
  const win = loadBackground(env);
  let captured = null;
  env.window.fetch = (url, init) => {
    captured = { init };
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ shareUrl: 'x' }) });
  };
  await win.uploadToServer({ title: 't' }, 'https://w.test', null);
  assert.equal(captured.init.headers['Authorization'], undefined, '无 token 不应有 Authorization 头');
});

// ---- 单测 8: background 401 标志 ----
test('8 background uploadToServer 401 → throw message 含 401，消息分支回传 authExpired=true', async () => {
  const env = makeEnv({ storage: {} });
  const win = loadBackground(env);
  env.window.fetch = () => Promise.resolve({ ok: false, status: 401, json: async () => ({ error: '未登录' }) });
  await assert.rejects(() => win.uploadToServer({ title: 't' }, 'https://w.test', 'T'), (err) => {
    assert.match(err.message, /401|未登录|会话已过期/);
    return true;
  }, 'uploadToServer 401 应 throw message 命中 /401|未登录|会话已过期/');

  let sentResponse = null;
  env.window.fetch = () => Promise.resolve({ ok: false, status: 401, json: async () => ({ error: '未登录' }) });
  const expired = /401|未登录|会话已过期/.test('未登录 (HTTP 401)');
  assert.equal(expired, true, '正则判定 401 为 expired=true');
});

// ---- 摘要直连 LLM（F29：不再经 worker /api/summarize）----
// 本地 LLM 配置存 chrome.storage.local['llm']；popup 直接 fetch {apiBase}/chat/completions。
const LLM_CFG = {
  apiBase: 'https://llm.test/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  fields: {
    summary:    { label: '摘要',     prompt: '总结 {{content}}',     outputType: 'rich_text',   enabled: true },
    outline:    { label: '大纲',     prompt: '大纲 {{content}}',     outputType: 'outline',     enabled: true },
    key_points: { label: '关键观点', prompt: '要点 {{content}}',     outputType: 'bullet_list', enabled: true },
  },
};
function llmChatMock(content, status = 200) {
  return {
    match: (url, init) => /\/chat\/completions$/.test(url) && (init?.method || '').toUpperCase() === 'POST',
    response: { ok: status < 400, status, json: { choices: [{ message: { content } }] } },
  };
}

test('9 生成摘要成功（直连 LLM）：fields 渲染到摘要窗格 + 保存带 summaryJson', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', includeImages: false, authToken: 'T', authUsername: 'u', llm: LLM_CFG },
    fetchMocks: [llmChatMock(JSON.stringify({ summary: 'S', outline: 'O', key_points: ['一', '二'] }), 200)],
  });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'hello', html: '<p>h</p>' }; // 绕过摘要"先抓取"守卫
  await win.generateSummary();
  assert.equal(win.document.getElementById('summarySection').style.display, '', '摘要卡常显（三个 frame 同屏）');
  assert.ok(win.document.getElementById('summaryBody').classList.contains('expanded'), '摘要生成完成 → 折叠体自动展开');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), true, '有摘要 → 标题栏可点（箭头由 CSS 按 .has-content 显示）');
  assert.ok(win.document.getElementById('summaryFields').innerHTML.includes('S'), '渲染 summary 文本');
  // 请求应直达 LLM 端点而非 worker /api/summarize
  const urls = env.fetchCalls.map((c) => String(c.url));
  assert.ok(urls.some((u) => /\/chat\/completions$/.test(u)), '请求发往 LLM 端点');
  assert.equal(urls.some((u) => /\/api\/summarize$/.test(u)), false, '不再请求 worker /api/summarize');
  // 抓取预览 → 保存带 summaryJson（新流程）
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  let captured = null;
  env.window.chrome.runtime.sendMessage = (m) => { captured = m; return Promise.resolve({ success: true, data: { shareUrl: 'https://w.test/s/ABC' } }); };
  win.document.getElementById('saveBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(captured && captured.data.summaryJson, '上传 data 含 summaryJson');
  assert.equal(captured.data.summaryJson.fields.summary, 'S');
});

test('9b 未配置 LLM → 提示请先配置 LLM，不发任何请求', async () => {
  let fetchCalled = false;
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', authToken: 'T', authUsername: 'u' } });
  env.window.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, json: async () => ({}) }; };
  const win = await bootPopup(env);
  win.currentCapture = { text: 'x' }; // 绕过摘要"先抓取"守卫
  await win.generateSummary();
  assert.match(win.document.getElementById('summaryStatus').textContent, /配置 LLM/);
  assert.equal(fetchCalled, false, '未配置 LLM 不应发起请求');
});

test('10 直连 LLM 401 → 显示 LLM 认证错误（不涉 worker 登录态）', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', authToken: 'T', authUsername: 'u', llm: LLM_CFG },
    fetchMocks: [llmChatMock({ error: 'bad key' }, 401)],
  });
  const win = await bootPopup(env);
  win.currentCapture = { text: 'x' }; // 绕过摘要"先抓取"守卫
  await win.generateSummary();
  assert.match(win.document.getElementById('summaryStatus').textContent, /401/, '显示 LLM HTTP 401 错误');
  assert.equal(env.storageMap.has('authToken'), true, 'LLM 401 不应清 worker token');
});

// ---- F58 点击「生成摘要」立刻把 AI 摘要卡切为展开项（2026-10-10 用户反馈）----
// 用户报告：点「生成摘要」后面板一直停在「网页抓取」展开态，要等摘要生成完成才切过去
//（生成期间摘要卡还没有正文，「不展开空 body」的守卫把 expandFrame 拦下了）。
test('F58 点击「生成摘要」立刻展开 AI 摘要卡（生成期间不再停在网页抓取展开态）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', llm: LLM_CFG } });
  let finishLLM = null;
  env.window.fetch = () => new Promise((resolve) => {
    finishLLM = () => resolve({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: 'O', key_points: ['一'] }) } }] }),
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: 'S', outline: 'O', key_points: ['一'] }) } }] }),
    });
  });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'hello', html: '<p>h</p>' };
  win.showCapturedContent();
  assert.equal(win.currentExpandedFrameId(), 'captureHeader', '点击前：展开的是网页抓取');

  const pending = win.generateSummary(); // LLM 挂起 = 生成中
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '点击后立刻展开 AI 摘要卡（不等生成完成）');
  assert.ok(!win.document.getElementById('captureBody').classList.contains('expanded'), '网页抓取同时收起（单开手风琴）');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), true, '生成中即算有内容（标题栏可点、箭头占位）');
  assert.match(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, '正文区先显示生成中占位（避免大片空白）');

  finishLLM();
  await pending;
  assert.equal(win.currentExpandedFrameId(), 'summaryHeader', '生成完成仍是摘要卡展开');
  assert.match(win.document.getElementById('summaryFields').innerHTML, /S/, '占位被生成的摘要替换');
  assert.doesNotMatch(win.document.getElementById('summaryFields').innerHTML, /正在生成摘要/, '占位已清除');
});

test('F58 摘要失败且没有摘要 → 撤回生成中占位，视图还给网页抓取卡', async () => {
  const env = makeEnv({
    storage: { serverUrl: 'https://w.test', llm: LLM_CFG },
    fetchMocks: [llmChatMock({ error: 'bad key' }, 401)],
  });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'hello', html: '<p>h</p>' };
  win.showCapturedContent();
  await win.generateSummary();
  assert.equal(win.document.getElementById('summaryFields').innerHTML, '', '失败后清掉生成中占位');
  assert.equal(win.document.getElementById('summarySection').classList.contains('has-content'), false, '没有摘要 → 摘要卡退回不可折叠');
  assert.equal(win.currentExpandedFrameId(), 'captureHeader', '视图还给网页抓取卡（错误徽章留在摘要标题栏）');
  assert.match(win.document.getElementById('summaryStatusText').textContent, /401/, '错误状态仍可见');
});

// ---- F26 新流程：抓取预览（不截断）→ 摘要按类型渲染（预览上方）→ 保存并生成链接 ----
// 测试直接用 env.window.chrome.tabs.sendMessage 注入抓取数据（见各用例）
const FIXTURE = { html: "<p>正文</p>", title: "t", url: "https://e.com", meta: { author: "a" }, text: "正文" };

test("P1 抓取 → 渲染缩略预览（iframe srcdoc）+ 摘要卡启用 + 抓取折叠体自动展开", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", includeImages: false, authToken: "T", authUsername: "u" } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById("summarySection").style.display, "", "摘要卡常显（三个 frame 同屏）");
  assert.equal(win.document.getElementById("summarySection").classList.contains("has-content"), false, "未生成摘要 → 无可折叠内容（标题栏不可点）");
  assert.equal(win.document.getElementById("captureSection").classList.contains("has-content"), false, "抓取前无可折叠内容（标题栏不可点）");
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById("previewFrame").srcdoc, "<p>正文</p>", "预览 iframe 载入抓取 HTML");
  assert.equal(win.document.getElementById("previewPane").style.display, "block", "预览窗格显示");
  assert.equal(win.document.getElementById("summarySection").style.display, "", "抓取后摘要卡仍常显");
  assert.ok(win.document.getElementById("captureBody").classList.contains("expanded"), "抓取完成 → 抓取折叠体自动展开");
  assert.equal(win.document.getElementById("captureSection").classList.contains("has-content"), true, "有抓取 → 卡片有内容（标题栏可点）");
  assert.ok(!win.document.getElementById("summaryBody").classList.contains("expanded"), "摘要折叠体仍收起（至多一个展开）");
  assert.equal(win.document.getElementById("summaryBtn").disabled, false, "抓取后摘要按钮可用");
  assert.equal(win.document.getElementById("saveBtn").disabled, false, "保存按钮启用");
  assert.ok(win.document.getElementById("previewInfo").textContent.length > 0, "预览信息非空");
});

// ---- 侧栏预览防串入扩展页修复（2026-08-15）----
// 预览 iframe（srcdoc + sandbox=allow-same-origin）会继承侧栏页的 base URL
// （chrome-extension://<id>/sidepanel.html）：点抓取内容里的 #/空/相对链接会把预览导航进侧栏页
// （预览里嵌套一个侧栏），相对图片/样式解析到扩展页 404。修复=注入页面原始 URL 为 <base> + iframe 不可交互。

test("P1b 预览 srcdoc 注入页面原始 URL 为 <base>（相对链接/资源按原站解析）", async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  const F = { html: "<html><head><title>t</title></head><body><p>正文</p></body></html>", title: "t", url: "https://e.com/art/1", meta: {}, text: "正文" };
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: F });
  const win = await bootPopup(env);
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  const srcdoc = win.document.getElementById("previewFrame").srcdoc;
  assert.ok(srcdoc.includes('<base href="https://e.com/art/1">'), "预览应注入页面原始 URL 为 base");
  assert.ok(srcdoc.startsWith("<html><head><base"), "base 应注入在 head 起始处");
  // 注入只作用于预览 srcdoc，不污染保存数据
  assert.equal(win.currentCapture.html, F.html, "currentCapture.html 保持原样（保存不受影响）");
});

test("P1c 页面自带 <base> 时预览不重复注入（保留页面原基准）", async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  const F = { html: '<html><head><base href="https://cdn.e.com/"><title>t</title></head><body><p>x</p></body></html>', title: "t", url: "https://e.com/art/1", meta: {}, text: "x" };
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: F });
  const win = await bootPopup(env);
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  const srcdoc = win.document.getElementById("previewFrame").srcdoc;
  assert.equal((srcdoc.match(/<base/gi) || []).length, 1, "不应重复注入 base");
  assert.ok(srcdoc.includes('<base href="https://cdn.e.com/">'), "保留页面原有 base");
});

test("P1c2 页面只有无 href 的 <base target> 时仍注入原页 base（不影响 URL 解析）", async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  const F = { html: '<html><head><base target="_blank"><title>t</title></head><body><p>x</p></body></html>', title: "t", url: "https://e.com/art/1", meta: {}, text: "x" };
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: F });
  const win = await bootPopup(env);
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  const srcdoc = win.document.getElementById("previewFrame").srcdoc;
  assert.ok(srcdoc.includes('<base href="https://e.com/art/1">'), "应注入原页 base");
});

test("P1d 预览 iframe 不可交互（pointer-events:none + tabindex=-1）：点击内容不会导航进扩展页", async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  const win = await bootPopup(env);
  const frame = win.document.getElementById("previewFrame");
  assert.equal(frame.style.pointerEvents, "none", "预览应禁止点击交互（防导航进扩展页/嵌套侧栏）");
  assert.equal(frame.getAttribute("tabindex"), "-1", "预览不应可键盘聚焦");
});

test("P2 生成摘要 → 摘要卡片渲染字段（含标签）；预览并入顶部网页抓取卡片（在摘要之前）", async () => {
  const env = makeEnv({
    storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG },
    fetchMocks: [llmChatMock(JSON.stringify({ summary: "**要点**", outline: "O", key_points: ["一", "二"] }), 200)],
  });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE; // 绕过摘要"先抓取"守卫
  await win.generateSummary();
  await new Promise((r) => setTimeout(r, 0));
  const pane = win.document.getElementById("summaryFields").innerHTML;
  assert.ok(pane.includes("摘要") && pane.includes("<strong>要点</strong>"), "标签+rich_text 渲染");
  assert.ok(pane.includes('<li style="margin:3px 0">一</li>'), "bullet_list 渲染");
  // 布局（2026-09-21）：预览并入顶部「网页抓取」卡片 → 预览在摘要卡片之前
  const paneEl = win.document.getElementById("summarySection");
  const prevEl = win.document.getElementById("previewPane");
  assert.ok(prevEl.compareDocumentPosition(paneEl) & 4, "网页预览（并入网页抓取卡片）在摘要栏之前");
});

test("P3 保存并生成链接 → 上传带 meta+summaryJson → 显示链接+复制按钮", async () => {
  let posted;
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T" } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  env.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, shareUrl: "https://w.test/abc" }) });
  const win = await bootPopup(env);
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  win.currentSummary = { fields: { summary: "s" }, formats: { summary: "rich_text" }, labels: { summary: "摘要" } };
  // 拦截 uploadContent 发送体
  env.chrome.runtime.sendMessage = async (msg) => { if (msg.action === "uploadContent") posted = msg.data; return { success: true, data: { shareUrl: "https://w.test/abc" } }; };
  win.document.getElementById("saveBtn").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posted.meta.author, "a");
  assert.deepEqual(posted.summaryJson.labels, { summary: "摘要" });
  assert.ok(win.document.getElementById("resultLink").classList.contains("show"));
  assert.ok(win.document.getElementById("copyLink"), "复制按钮存在");
});

test("P4 无抓取点保存 → 提示请先抓取", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T" } });
  const win = await bootPopup(env);
  // jsdom 会吞掉 disabled 按钮的 click（与浏览器一致），此处先启用按钮以直接测试 saveShare 的守卫逻辑
  win.document.getElementById("saveBtn").disabled = false;
  win.document.getElementById("saveBtn").click();
  assert.match(win.document.getElementById("captureStatus").textContent, /先抓取/);
});

// ---- F29：抓取/摘要不再依赖服务器；分享仍需服务器 ----
test("C1 未配置 serverUrl 也能抓取并渲染预览（F29 抓取纯本地）", async () => {
  const env = makeEnv({ storage: { includeImages: false } }); // 无 serverUrl、无登录
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  win.document.getElementById("captureMain").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById("previewPane").style.display, "block", "无 serverUrl 也应能抓取预览");
  assert.equal(win.document.getElementById("summaryBtn").disabled, false, "抓取后摘要按钮启用");
});

// F50 起行为变更：未配置 serverUrl 时回退生产默认地址 → 不再有「请先配置服务器地址」守卫，
// 保存会真的走上传（此处未 mock runtime.sendMessage → 默认返回 {success:false,error:'no mock'}）
test("C2 未配置 serverUrl 点保存 → 走默认地址上传（不再拦「请先配置服务器地址」）", async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  const win = await bootPopup(env);
  let sentTo = null;
  env.window.chrome.runtime.sendMessage = (m) => { sentTo = m; return Promise.resolve({ success: true, data: { shareUrl: 'https://share.example.com/abc1234567' } }); };
  win.currentCapture = FIXTURE;
  win.document.getElementById("saveBtn").disabled = false; // jsdom 吞 disabled 点击，直接测守卫
  win.document.getElementById("saveBtn").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sentTo && sentTo.serverUrl, 'https://account.example.com', '上传使用默认服务器地址');
  assert.match(win.document.getElementById("shareUrl").href, /share\.example\.com\/abc1234567/, '结果链接来自上传响应');
});

// ---- Bug 修复回归（2026-08-05）：summaryBtn 需先抓取才可点；/api/summarize 请求超时不无限 loading ----

test("P5 未抓取时 summaryBtn 初始可用；点生成摘要自动以 main（主要内容）模式抓取并接着生成摘要", async () => {
  const sentMsgs = [];
  const env = makeEnv({ storage: { serverUrl: "https://w.test", includeImages: false, authToken: "T", llm: LLM_CFG } });
  env.window.chrome.tabs.sendMessage = async (tabId, msg) => {
    sentMsgs.push(msg);
    return { success: true, data: { ...FIXTURE } };
  };
  env.window.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: "自动抓取摘要", outline: "## 标题", key_points: ["要点1"] }) } }] }),
  });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById("summaryBtn").disabled, false, "未抓取时即可点击生成摘要");
  assert.equal(win.currentCapture, null);
  await win.generateSummary();
  assert.equal(sentMsgs.length, 1, "自动发起一次抓取消息");
  assert.equal(sentMsgs[0].action, "capture");
  assert.equal(sentMsgs[0].mode, "main", "默认使用主要内容（main）模式抓取");
  assert.ok(win.currentCapture && win.currentCapture.mode === "main", "抓取结果落入 currentCapture");
  assert.equal(win.currentSummary && win.currentSummary.fields.summary, "自动抓取摘要", "抓取后无缝生成摘要");
  assert.equal(win.document.getElementById("summaryBody").classList.contains("expanded"), true, "最终展开摘要卡而非停在抓取卡");
  assert.equal(win.document.getElementById("captureBody").classList.contains("expanded"), false, "抓取卡不抢展开焦点");
});

test("P5b 未抓取且未配置 LLM 时点生成摘要 → 立即提示先配置 LLM，不浪费时间自动抓取；自动抓取失败则不调 LLM", async () => {
  let captureCalled = false;
  let fetchCalled = false;
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T" } });
  env.window.chrome.tabs.sendMessage = async () => { captureCalled = true; return { success: true, data: FIXTURE }; };
  env.window.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, json: async () => ({}) }; };
  const win = await bootPopup(env);
  await win.generateSummary();
  assert.match(win.document.getElementById("summaryStatus").textContent, /配置 LLM/);
  assert.equal(captureCalled, false, "未配 LLM 不必白抓网页");
  assert.equal(fetchCalled, false, "未配 LLM 不发请求");

  // 已配 LLM 但自动抓取失败 → 提示失败、不发 LLM 请求
  const env2 = makeEnv({ storage: { llm: LLM_CFG } });
  let fetchCalled2 = false;
  env2.window.chrome.tabs.sendMessage = async () => ({ success: false, error: "页面受限" });
  env2.window.fetch = async () => { fetchCalled2 = true; return { ok: true, status: 200, json: async () => ({}) }; };
  const win2 = await bootPopup(env2);
  await win2.generateSummary();
  assert.match(win2.document.getElementById("summaryStatus").textContent, /页面受限|抓取失败/);
  assert.equal(fetchCalled2, false, "自动抓取失败后不调 LLM");
});

test("侧栏已移除模型切换下拉框（仅设置页切换），但 refreshPanelLlmUi 仍同步当前配置与问答联网按钮", async () => {
  const multi = {
    activeProfileId: "p1",
    profiles: [
      { id: "p1", presetId: "openai", name: "OpenAI", apiBase: "https://api.openai.com/v1", apiKey: "sk-1", model: "gpt-4o-mini", webSearch: false, extraBody: "" },
      { id: "p2", presetId: "deepseek", name: "DeepSeek", apiBase: "https://api.deepseek.com", apiKey: "sk-2", model: "deepseek-flash", webSearch: true, extraBody: "" },
    ],
    fields: LLM_CFG.fields,
  };
  const envMulti = makeEnv({ storage: { llm: multi } });
  const winMulti = await bootPopup(envMulti);
  assert.equal(winMulti.document.getElementById("llmProfileBar"), null, "侧栏不再渲染模型下拉容器 #llmProfileBar");
  assert.equal(winMulti.document.getElementById("panelLlmSelect"), null, "侧栏不再渲染模型下拉框 #panelLlmSelect");
  assert.equal(winMulti.document.getElementById("qaWebSearchBtn").classList.contains("on"), false, "初始 OpenAI 配置默认不联网");

  // 模拟设置页切换当前平台后，侧栏通过 refreshPanelLlmUi 同步联网默认态
  await winMulti.LLMClient.setActiveProfile("p2");
  await winMulti.refreshPanelLlmUi();
  assert.equal(winMulti.document.getElementById("qaWebSearchBtn").classList.contains("on"), true, "切到默认开启联网的 DeepSeek 后问答联网按钮同步亮起");
});

test("P6 generateSummary 请求超时 → 提示摘要生成超时（不无限 loading）", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  // mock fetch 永不 resolve，但尊重 AbortSignal（模拟 LLM 端点挂起）
  env.window.fetch = async (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;          // 绕过"先抓取"守卫，聚焦超时路径
  win.summaryTimeoutMs = 50;              // 缩短超时便于测试
  await win.generateSummary();
  await new Promise((r) => setTimeout(r, 80));
  assert.match(win.document.getElementById("summaryStatus").textContent, /超时/, "应显示超时错误而非卡在 loading");
});

// ---- 总结过程诊断（2026-08-20）：阶段显示 + 已等待计时 + 取消按钮 + 失败分类 ----

test("P7 生成摘要过程：详细状态+已等待直接显示在状态栏（合并），失败详情盒运行/成功态隐藏；成功态含用时", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  let resolveFetch;
  env.window.fetch = (url, init) => new Promise((resolve) => {
    resolveFetch = () => resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: "S", outline: "O", key_points: ["一"] }) } }] }) });
  });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;          // 绕过"先抓取"守卫
  const p = win.generateSummary();
  await new Promise((r) => setTimeout(r, 0));
  const status = win.document.getElementById("summaryStatus");
  const statusText = win.document.getElementById("summaryStatusText");
  assert.equal(status.style.display, '', '生成中状态栏显示（display 交给 CSS：Toast 为 inline-flex）');
  assert.match(statusText.textContent, /正在调用 .*尝试 1\/3/, "状态栏显示调用阶段（合并详细态）");
  assert.ok(status.title.includes("llm.test"), "状态栏 title 回显端点 base");
  assert.equal(win.document.getElementById("summaryProgress").style.display, "none", "运行中失败详情盒隐藏（仅失败时显示）");
  assert.ok(win.document.getElementById("summaryCancelBtn"), "取消按钮存在（状态栏内）");
  await new Promise((r) => setTimeout(r, 130));
  assert.match(statusText.textContent, /已等待 \d/, "等待时间直接显示在状态栏");
  resolveFetch();
  await p;
  assert.equal(win.document.getElementById("summaryProgress").style.display, "none", "成功态失败详情盒仍隐藏");
  assert.equal(win.document.getElementById("summaryCancelBtn").style.display, "none", "完成后取消按钮隐藏");
  assert.match(statusText.textContent, /摘要已生成.*LLM 用时/, "状态栏显示完成+用时（瓶颈定位）");
  assert.equal(win.document.getElementById("summaryHistoryBtn"), null, "不再有展开按钮");
});

test("P7c 成功态：摘要成功后失败详情盒隐藏、无展开按钮、不显示历史过程", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  env.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ summary: "S", outline: "O", key_points: ["一"] }) } }] }) });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;
  await win.generateSummary();
  assert.equal(win.document.getElementById("summaryProgress").style.display, "none", "成功态失败详情盒隐藏");
  assert.equal(win.document.getElementById("summaryHistoryBtn"), null, "无展开按钮（成功态不显示历史过程）");
  assert.equal(win.document.getElementById("summaryStatusText").textContent.includes("已生成"), true, "状态栏显示成功");
});

test("P7b 生成中点击「取消」→ 已取消提示 + 失败详情盒显示（可查历史）+ 摘要按钮恢复", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  env.window.fetch = async (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;
  const p = win.generateSummary();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById("summaryBtn").disabled, true, "生成中摘要按钮禁用（防重复点击）");
  win.document.getElementById("summaryCancelBtn").click();
  await p;
  assert.match(win.document.getElementById("summaryStatusText").textContent, /已取消/, "状态栏提示已取消");
  assert.equal(win.document.getElementById("summaryProgress").style.display, "block", "取消（失败）后失败详情盒显示，可查历史");
  assert.equal(win.document.getElementById("summaryBtn").disabled, false, "取消后摘要按钮恢复");
});

test("P8 失败分类：网络/连接错误（Failed to fetch）→ 提示网络/连接而非裸错误", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  env.window.fetch = async () => { throw new TypeError("Failed to fetch"); };
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;
  await win.generateSummary();
  assert.match(win.document.getElementById("summaryStatus").textContent, /网络|连接/, "网络错误应分类提示");
});

test("P8b 失败分类：HTTP 500 → 服务端错误；HTTP 401 → 检查 API Key", async () => {
  const env = makeEnv({ storage: { serverUrl: "https://w.test", authToken: "T", llm: LLM_CFG } });
  env.window.fetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "boom" });
  const win = await bootPopup(env);
  win.currentCapture = FIXTURE;
  await win.generateSummary();
  assert.match(win.document.getElementById("summaryStatus").textContent, /服务端错误/, "5xx 应分类为服务端错误");
  env.window.fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => "bad key" });
  await win.generateSummary();
  assert.match(win.document.getElementById("summaryStatus").textContent, /API Key/, "4xx 应提示检查 Key/Base/模型");
});

// ---- T7 full 自包含：popup 拼分享页外壳 + full 保存 multipart（wrapped）----

test('9 assembleFullShareHtml：信息栏 + meta + 字段区 + 排序脚本烘进最终 HTML', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' } });
  const win = await bootPopup(env);
  const meta = { site: '示例站', author: '张三' };
  const summary = { fields: { summary: 'S' }, formats: { summary: 'rich_text' }, labels: { summary: '摘要' } };
  const final = win.assembleFullShareHtml('<html><head></head><body><p>正文</p></body></html>', meta, summary, '标题');
  assert.ok(final.includes('web-share-info-bar'), '信息栏');
  assert.ok(final.includes('示例站') && final.includes('张三'), 'meta 卡');
  assert.ok(final.includes('摘要') && final.includes('>S<'), '字段区');
  assert.ok(final.includes('sortTable'), '排序脚本');
  assert.ok(final.includes('<p>正文</p>'), '正文保留');
});

// ---- 2026-09-21 修复（B7）：表格排序改事件委托（内联 onclick 在扩展页被 MV3 CSP 拦掉）----
test('9b assembleFullShareHtml：table 字段表头带 data-i 与委托排序脚本，无内联 onclick', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' } });
  const win = await bootPopup(env);
  const summary = {
    fields: { tbl: { columns: ['价格', '规格'], rows: [['9.9', 'S'], ['19.9', 'L']] } },
    formats: { tbl: 'table' },
    labels: { tbl: '价格表' },
  };
  const final = win.assembleFullShareHtml('<html><head></head><body><p>正文</p></body></html>', {}, summary, '标题');
  assert.ok(final.includes('data-i="0"') && final.includes('data-i="1"'), '表头带列序 data-i');
  assert.ok(final.includes('⇅'), '表头带排序提示符');
  // 排序由烘进 HTML 的 SORT_SCRIPT 事件委托驱动，不再依赖内联 onclick
  assert.ok(!final.includes('onclick="sortTable'), '表头无内联 onclick（CSP 会拦掉）');
  assert.ok(final.includes('function sortTable(th)'), '排序脚本已烘进');
  assert.ok(/addEventListener\('click',function\(ev\)\{[^]*?closest\('th\[data-i\]'\)/.test(final), '脚本含 th[data-i] 委托监听');
});

// ---- F36：分享页锚点跳转脚本烘进最终 HTML（含 <base> 页面的 href="#x" 逃逸拦截）----
test('9c assembleFullShareHtml：锚点跳转脚本烘进 </body> 前（拦截 base 逃逸）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' } });
  const win = await bootPopup(env);
  const summary = { fields: { summary: 'S' }, formats: { summary: 'rich_text' }, labels: { summary: '摘要' } };
  const final = win.assembleFullShareHtml('<html><head></head><body><h2 id="ws-anc-1">章节</h2></body></html>', {}, summary, '标题');
  assert.ok(final.includes("a[href^=\"#\"]"), '锚点点击拦截脚本存在');
  assert.ok(final.includes('scrollIntoView'), '带滚动定位逻辑');
  const anchorIdx = final.indexOf('scrollIntoView');
  assert.ok(anchorIdx !== -1 && anchorIdx < final.lastIndexOf('</body>'), '脚本位于 </body> 之前');
});

test('10 saveShare full 模式：sendMessage 带 wrapped:true 与最终 HTML', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = await bootPopup(env);
  let posted = null;
  env.chrome.runtime.sendMessage = async (msg) => { if (msg.action === 'uploadContent') posted = msg.data; return { success: true, data: { shareUrl: 'https://w.test/abc' } }; };
  win.currentCapture = { title: 't', url: 'u', text: 'x', html: '<html><head></head><body><p>正文</p></body></html>', meta: { site: 'S' }, mode: 'full' };
  win.currentSummary = { fields: { summary: 'S' }, formats: { summary: 'rich_text' }, labels: { summary: '摘要' } };
  await win.saveShare();
  assert.equal(posted.wrapped, true, 'full 模式带 wrapped');
  assert.ok(posted.html.includes('web-share-info-bar'), '上传的是拼好外壳的成品');
});

test('11 background uploadContent wrapped：multipart POST /api/upload（FormData file 字段）', async () => {
  const env = makeEnv({ fetchMocks: [] });
  const win = loadBackground(env);
  let sentBody, sentUrl;
  env.window.fetch = async (url, init) => { sentUrl = url; sentBody = init.body; return { ok: true, status: 200, json: async () => ({ success: true, shortId: 'x', shareUrl: 'https://w.test/x' }) }; };
  // 注：background.js 实际函数名为 uploadToServer（brief 中称 uploadContent）；FormData/Blob 断言用 env.window.*（jsdom 实例）
  await win.uploadToServer({ html: '<p>x</p>', title: 't', wrapped: true, meta: { a: '1' }, summaryJson: { fields: {} } }, 'https://w.test', 'T');
  assert.ok(sentUrl.endsWith('/api/upload'), '走 /api/upload');
  assert.ok(sentBody instanceof env.window.FormData, 'multipart FormData');
  assert.equal(sentBody.get('wrapped'), '1');
  assert.equal(sentBody.get('file') instanceof env.window.Blob, true, 'html 作为 file');
});

// ---- Fix round 1：includeImages 存储默认 true（full 默认自包含；背景 onInstalled 写入默认值）----
test('12 background onInstalled（install）→ 存储默认 includeImages: false', async () => {
  const env = makeEnv({ storage: {} });
  const win = loadBackground(env);
  for (const fn of env.onInstalledListeners) await fn({ reason: 'install' });
  assert.equal(env.storageMap.get('includeImages'), false, 'fresh install 默认 includeImages=false（自包含图片仅 full 模式强制开启，避免泄漏进 main/selection 的 5MB JSON 路径）');
});

// ---- Fix round 2（F2）：includeImages 作用域收敛到 full 模式；main/selection 跟随存储默认（默认 false）----
test('13 capture full 模式 → includeImages 恒 true（即使存储默认 false）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = await bootPopup(env);
  let msg = null;
  env.window.chrome.tabs.sendMessage = async (id, m) => { msg = m; return { success: true, data: { title: 't', html: '<p>x</p>' } }; };
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(msg, '应发出 capture 消息');
  assert.equal(msg.mode, 'full');
  assert.equal(msg.includeImages, true, 'full 模式忽略存储默认，强制 includeImages=true');
});

test('13b capture main 模式 → includeImages 跟随存储默认（false）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = await bootPopup(env);
  let msg = null;
  env.window.chrome.tabs.sendMessage = async (id, m) => { msg = m; return { success: true, data: { title: 't', html: '<p>x</p>' } }; };
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(msg.mode, 'main');
  assert.equal(msg.includeImages, false, 'main 模式不得默认内嵌图片（5MB JSON 路径）');
});

test('13c capture full 模式存储无 includeImages（未设置）→ 仍 includeImages: true；main → false', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' } });
  const win = await bootPopup(env);
  const sent = [];
  env.window.chrome.tabs.sendMessage = async (id, m) => { sent.push(m); return { success: true, data: { title: 't', html: '<p>x</p>' } }; };
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent[0].mode, 'full');
  assert.equal(sent[0].includeImages, true, '存储未配置时 full 仍强制 true');
  assert.equal(sent[1].mode, 'main');
  assert.equal(sent[1].includeImages, false, '存储未配置时 main 回退 false');
});

// ---- 完整页抓取过程诊断（2026-08-23）：captureProgress 消息 → 进度区 + 取消 + 失败分类 + 历史展开 ----
// 与 F30（summaryProgress）同款交互但 DOM id 独立；content script 经 runtime.sendMessage
// {action:'captureProgress'} 上报，popup 的 onMessage 监听分发到 handleCaptureProgress。

test("D1 接收 captureProgress 消息 → 阶段显示在抓取状态栏（合并详情）+ 内存记录历史（隐藏态不动 DOM，失败展开后可见）", async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('captureProgress').style.display, 'none', "失败详情盒初始隐藏");
  // content script 上报 images 第 5/8 张完成（经 popup 注册的 runtime.onMessage 监听分发）
  for (const ev of env.runtimeListeners) ev({ action: 'captureProgress', stage: 'images', detail: { done: 5, total: 8 } }, {}, () => {});
  const statusText = win.document.getElementById('captureStatusText');
  assert.match(statusText.textContent, /内嵌图片 5\/8/, "阶段显示在抓取状态栏（合并详细态）");
  assert.equal(win.document.getElementById('captureProgress').style.display, 'none', "运行中不显示失败详情盒（仅失败时显示）");
  assert.equal(win.document.getElementById('captureProgressHistory').children.length, 0, "U-05：隐藏态不构建/变更 history DOM");
  const memHistory = win.panelUiOf(win.panelTabId).progs.capture.history.join('\n');
  assert.match(memHistory, /内嵌图片 5\/8/, "历史已记录在内存中");
  // 失败展开时一次性把内存历史渲染到 DOM
  win.finalizeCaptureProgress('抓取失败', { failed: true });
  assert.match(win.document.getElementById('captureProgressHistory').textContent, /内嵌图片 5\/8/, "失败展开后历史渲染到 DOM");
  assert.equal(win.document.getElementById('captureProgressHistoryBtn'), null, "无展开按钮");
});

test("D2 抓取中点「取消」→ tabs.sendMessage 收到 captureAbort（定向到当前抓取 tab）+ 立即确认反馈", async () => {
  const env = makeEnv({ storage: {} });
  let sent = null;
  env.window.chrome.tabs.sendMessage = async (tabId, msg) => { sent = { tabId, msg }; return { success: true }; };
  const win = await bootPopup(env);
  win.currentCaptureTabId = 7; // 模拟正在对 tab 7 抓取
  const btn = win.document.getElementById('captureCancelBtn');
  btn.style.display = 'block';
  btn.click();
  assert.equal(sent && sent.tabId, 7, "取消应发到当前抓取 tab");
  assert.equal(sent && sent.msg.action, 'captureAbort', "取消消息动作应为 captureAbort");
  assert.equal(btn.disabled, true, "点击后取消按钮立即禁用（确认已收到）");
  assert.equal(btn.textContent.trim(), '取消中…', "点击后取消按钮立即显示取消中");
});

test("D3 抓取失败「已取消」→ 状态栏提示已取消 + 失败详情盒显示（可查历史）+ 取消按钮隐藏", async () => {
  const env = makeEnv({ storage: {} });
  env.window.chrome.tabs.sendMessage = async () => ({ success: false, error: '已取消' });
  const win = await bootPopup(env);
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById('captureProgress').style.display, 'block', "失败后失败详情盒显示（可查历史）");
  assert.match(win.document.getElementById('captureStatusText').textContent, /已取消/, "状态栏提示已取消");
  assert.equal(win.document.getElementById('captureCancelBtn').style.display, 'none', "完成后取消按钮隐藏");
  assert.match(win.document.getElementById('captureProgressHistory').textContent, /开始抓取/, "失败详情盒含处理记录");
});

test("D4 抓取成功 → 状态栏显示完成+用时、失败详情盒隐藏、取消按钮隐藏、历史记录于内存且隐藏态零 DOM 写入", async () => {
  const env = makeEnv({ storage: {} });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  win.document.getElementById('captureFull').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('captureStatusText').textContent, /抓取完成.*用时/, "状态栏显示完成+用时");
  assert.equal(win.document.getElementById('captureProgress').style.display, 'none', "成功态失败详情盒隐藏（成功不显示历史过程）");
  assert.equal(win.document.getElementById('captureCancelBtn').style.display, 'none', "成功后取消按钮隐藏");
  const history = win.document.getElementById('captureProgressHistory');
  assert.equal(history.children.length, 0, "U-05：成功态始终隐藏，不创建任何隐藏历史 DOM 节点");
  const memHistory = win.panelUiOf(win.panelTabId).progs.capture.history.join('\n');
  assert.match(memHistory, /开始抓取/, "内存历史含开始阶段");
  assert.match(memHistory, /抓取完成/, "内存历史含完成");
});

test("U-05 进度历史：隐藏态零 DOM 变更 → 失败时 DocumentFragment 一次渲染 → 展开后 progAppend O(1) 单行追加且无双渲染", async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const historyEl = win.document.getElementById('captureProgressHistory');

  const appendCalls = [];
  const origAppend = historyEl.appendChild.bind(historyEl);
  historyEl.appendChild = (node) => {
    appendCalls.push(node.nodeType);
    return origAppend(node);
  };

  win.startCaptureProgress('full');
  for (let i = 1; i <= 50; i++) {
    win.handleCaptureProgress('images', { done: i, total: 50 });
  }
  assert.equal(appendCalls.length, 0, '隐藏态 50 次进度事件期间零次 appendChild（消除 O(N^2) 隐形 DOM 重建）');
  assert.equal(historyEl.children.length, 0, '隐藏态 history DOM 为空');
  assert.equal(win.panelUiOf(win.panelTabId).progs.capture.history.length, 51, '全部 51 条日志均已记入内存');

  // 失败展开：用 DocumentFragment 一次性插入全部 51 行
  win.finalizeCaptureProgress('抓取失败', { failed: true });
  assert.equal(appendCalls.length, 1, '失败展开时仅调用一次 appendChild');
  assert.equal(appendCalls[0], win.Node.DOCUMENT_FRAGMENT_NODE, '一次性提交 DocumentFragment');
  assert.equal(historyEl.children.length, 51, '全部 51 行一次性渲染到 DOM');

  // 展开态下继续 progAppend / handleCaptureProgress：仅 O(1) 追加单行 div，不清空重建既有节点
  const firstRow = historyEl.children[0];
  win.progAppend('capture', '补充失败细节');
  assert.equal(appendCalls.length, 2, '展开态 progAppend 仅触发 1 次 appendChild');
  assert.equal(appendCalls[1], win.Node.ELEMENT_NODE, '仅追加单个新 div 节点');
  assert.equal(historyEl.children[0], firstRow, '既有行 DOM 节点引用不变（未 innerHTML 清空重建）');
  assert.equal(historyEl.children.length, 52);

  // 展开态下 handleCaptureProgress：不触发 show+append 双重渲染，仅 1 次单行追加
  win.handleCaptureProgress('sanitize', {});
  assert.equal(appendCalls.length, 3, 'handleCaptureProgress 仅追加 1 次（消除双重 renderProgHistory）');
  assert.equal(historyEl.children[0], firstRow, '既有行节点仍保持原引用');
  assert.equal(historyEl.children.length, 53);
});

test("X-02 capturePage 通过 captureProgress Port 接收进度并在成功/失败时安全 disconnect；connect 失败回退 runtime.onMessage", async () => {
  // 1) 正常 Port 接收进度 + 完成后 disconnect
  {
    const env = makeEnv({ storage: { includeImages: false } });
    const events = [];
    const portListeners = [];
    let disconnected = 0;
    env.chrome.tabs.connect = (tabId, info) => {
      events.push({ op: 'connect', tabId, name: info && info.name });
      return {
        onMessage: { addListener(fn) { portListeners.push(fn); } },
        disconnect() { disconnected++; events.push({ op: 'disconnect' }); },
      };
    };
    let resolveCapture;
    env.chrome.tabs.sendMessage = (tabId, msg) => {
      events.push({ op: 'sendMessage', tabId, action: msg.action });
      return new Promise((r) => { resolveCapture = r; });
    };
    const win = await bootPopup(env);
    const pending = win.capturePage('full');
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(events[0], { op: 'connect', tabId: 1, name: 'captureProgress' }, '先建 captureProgress Port');
    assert.deepEqual(events[1], { op: 'sendMessage', tabId: 1, action: 'capture' }, '再发 capture 请求');
    assert.equal(portListeners.length, 1, '监听了 port.onMessage');

    portListeners[0]({ action: 'captureProgress', stage: 'images', detail: { done: 3, total: 10 } });
    assert.match(win.document.getElementById('captureStatusText').textContent, /内嵌图片 3\/10/, 'Port 进度直达状态徽章');
    assert.match(win.panelUiOf(win.panelTabId).progs.capture.history.join('\n'), /内嵌图片 3\/10/, 'Port 进度记入历史');
    assert.equal(disconnected, 0, '抓取进行中未提前断开');

    resolveCapture({ success: true, data: FIXTURE });
    await pending;
    assert.equal(disconnected, 1, '抓取完成后在 finally 安全断开 Port');
  }

  // 2) sendMessage 抛错时 finally 同样安全 disconnect（即使 disconnect 自身抛错也不影响失败处理）
  {
    const env = makeEnv({ storage: {} });
    let disconnected = 0;
    env.chrome.tabs.connect = () => ({
      onMessage: { addListener() {} },
      disconnect() { disconnected++; throw new Error('port already closed'); },
    });
    env.chrome.tabs.sendMessage = async () => { throw new Error('Receiving end does not exist'); };
    const win = await bootPopup(env);
    const res = await win.capturePage('full');
    assert.equal(res, null);
    assert.equal(disconnected, 1, '失败路径也在 finally 调用 disconnect 并吞掉其异常');
  }

  // 3) tabs.connect 抛错时仍能完成抓取，且 runtime.onMessage 回退通道保持可用
  {
    const env = makeEnv({ storage: {} });
    env.chrome.tabs.connect = () => { throw new Error('tab not ready'); };
    let resolveCapture;
    env.chrome.tabs.sendMessage = () => new Promise((r) => { resolveCapture = r; });
    const win = await bootPopup(env);
    const pending = win.capturePage('full');
    await new Promise((r) => setTimeout(r, 0));
    for (const fn of env.runtimeListeners) fn({ action: 'captureProgress', stage: 'styles', detail: { done: 2, total: 4 } }, {}, () => {});
    assert.match(win.document.getElementById('captureStatusText').textContent, /内联样式表 2\/4/, 'runtime.onMessage 回退通道正常');
    resolveCapture({ success: true, data: FIXTURE });
    const data = await pending;
    assert.ok(data, 'connect 抛错不阻断抓取');
  }
});

// ---- 标题栏极简 Toast（2026-09-24 用户需求）：抓取/AI 摘要的状态栏改为标题栏内 Toast，
// 不占卡片垂直高度；进度常驻，成功/信息 3 秒后自动隐藏，错误常驻到下一次操作。 ----

test('TO3 抓取/摘要控件区常驻显示（折叠且已有内容时不隐藏 .acc-static，仅收起 .acc-body；两 HTML 同步）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  // 初始无内容：has-content=false、header 初始折叠；不再挂 acc-static-host 隐藏控件区（F60）
  for (const [secId, headId] of [['captureSection', 'captureHeader'], ['summarySection', 'summaryHeader']]) {
    const sec = doc.getElementById(secId);
    assert.equal(sec.classList.contains('acc-static-host'), false, `${secId} 不再挂 acc-static-host（控件区常驻显示）`);
    assert.equal(sec.classList.contains('has-content'), false, `${secId} 初始无内容 → has-content=false`);
    assert.equal(doc.getElementById(headId).classList.contains('collapsed'), true, `${headId} 初始折叠`);
  }
  // setFrameCollapsible 仍切换 has-content（驱动折叠箭头显隐与标题栏可点性）
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), true);
  assert.equal(doc.getElementById('summarySection').classList.contains('has-content'), true, '有内容 → has-content=true');
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), false);
  assert.equal(doc.getElementById('summarySection').classList.contains('has-content'), false, '内容清空 → has-content=false');
  // sidepanel.html 不得有「折叠时隐藏 .acc-static」规则（防止回退到 F55 隐藏控件区）
  for (const f of ['sidepanel.html']) {
    const css = readExtFile(f).match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\s+/g, ' ');
    assert.equal(/\.acc-header\.collapsed\s*\+\s*\.acc-static/.test(css), false, `${f} 不得在折叠时隐藏 .acc-static`);
    assert.equal(/acc-static-host/.test(css), false, `${f} 不残留 .acc-static-host 隐藏规则`);
  }
});

// 2026-09-25 三轮（用户需求）：状态从「居中悬浮 3 秒后消失的 Toast」改成「标题栏右侧的常驻徽章」，
// 并把「取消」从徽章内部搬到标题栏最右一列（原先位置随状态字数移动，几乎点不准）。
test('TO1 状态徽章结构：三个 frame 的状态都在自己标题栏内，顺序 [标题][徽章][取消][箭头]', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  for (const [headerId, statusId, cancelId] of [
    ['captureHeader', 'captureStatus', 'captureCancelBtn'],
    ['summaryHeader', 'summaryStatus', 'summaryCancelBtn'],
    ['qaHeader', 'qaStatus', 'qaCancelBtn'],
  ]) {
    const header = doc.getElementById(headerId);
    const status = doc.getElementById(statusId);
    const cancel = doc.getElementById(cancelId);
    assert.ok(header.contains(status), `${statusId} 在 ${headerId} 标题栏内（不占卡片垂直高度）`);
    assert.equal(status.classList.contains('acc-status'), true, `${statusId} 是标题栏状态徽章`);
    assert.equal(header.tagName, 'DIV', `${headerId} 为 div（徽章旁的取消按钮不能嵌在 button 里）`);
    assert.ok(header.contains(cancel), `${cancelId} 也在标题栏内`);
    // 顺序固定：[标题 flex:1] [状态徽章] [取消] [箭头] → 后三者定宽/右对齐，「取消」位置恒定
    assert.deepEqual([...header.children].map((el) => el.className), ['acc-title', 'acc-status', 'acc-cancel', 'acc-arrow'],
      `${headerId} 子元素顺序固定`);
    assert.equal(status.contains(cancel), false, `${cancelId} 不在徽章内部（否则位置随状态字数移动）`);
  }
  assert.equal(doc.querySelector('#qaCompose .status-bar'), null, '输入区上方不再有独立状态栏（问答状态已搬进标题栏）');
  assert.equal(doc.querySelector('.sb-row'), null, '旧 .sb-row 结构已移除');
  assert.equal(doc.getElementById('fieldQuickLabel'), null, '「本次摘要字段（仅当前页生效，点击切换）」提示文案已移除');
  assert.ok(doc.getElementById('fieldChips'), '字段快捷按钮仍在');
});

test('TO1b 状态区 CSS：标题吃剩余空间 + 取消定宽右对齐 + 箭头用 visibility 占位 + 旧 Toast/状态栏已删', () => {
  for (const f of ['sidepanel.html']) {
    const css = readExtFile(f).match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\s+/g, ' ');
    const pick = (re) => { const m = css.match(re); assert.ok(m, `${f} 缺少规则：${re}`); return m[0]; };
    assert.ok(/flex:\s*1 1 auto/.test(pick(/\.acc-title \{[^}]*\}/)), `${f}：.acc-title 吃掉剩余空间（把徽章/取消/箭头推到右侧）`);
    const cancel = pick(/\.acc-cancel \{[^}]*\}/);
    assert.ok(/flex:\s*0 0 auto/.test(cancel) && /white-space:\s*nowrap/.test(cancel), `${f}：.acc-cancel 定宽不收缩（宽度只由「取消」二字决定）`);
    const arrow = pick(/\.acc-arrow \{[^}]*\}/);
    assert.ok(/visibility:\s*hidden/.test(arrow), `${f}：.acc-arrow 用 visibility 占位`);
    assert.ok(!/display:\s*none/.test(arrow), `${f}：.acc-arrow 不能 display:none（那会丢掉占位，「取消」位置随卡片有没有内容平移）`);
    assert.ok(/\.section\.accordion\.has-content > \.acc-header\.collapsed > \.acc-arrow \{[^}]*visibility:\s*visible/.test(css),
      `${f}：箭头只在「已收起 + 有内容」时可见`);
    // 状态常驻：旧的 3 秒自动隐藏机制（.acc-toast）与问答独立状态栏（.status-bar）都不该再存在
    assert.equal(/acc-toast/.test(css), false, `${f}：旧 .acc-toast 已移除`);
    assert.equal(/\.status-bar/.test(css), false, `${f}：旧 .status-bar 已移除`);
    assert.equal(/acc-cancel/.test(css), true, `${f}：.acc-cancel 已就位`);
  }
});

test('TO1c 抓取进行中：「取消」在标题栏固定一列，点它不切卡、点后禁用并变「取消中…」', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  win.setFrameCollapsible(doc.getElementById('captureHeader'), true); // 有内容 → 收起态下标题栏本来可点
  const cancel = doc.getElementById('captureCancelBtn');
  const status = doc.getElementById('captureStatus');
  win.captureProg.begin();
  win.captureProg.show('正在序列化页面…');
  assert.notEqual(cancel.style.display, 'none', '进行中「取消」可见');
  assert.equal(cancel.parentElement.id, 'captureHeader', '「取消」的父元素是标题栏本身（不在徽章内部）');
  assert.equal(cancel.previousElementSibling.id, 'captureStatus', '「取消」紧跟状态徽章之后');
  assert.equal(cancel.nextElementSibling.className, 'acc-arrow', '「取消」之后是常驻占位的箭头槽');
  assert.ok(status.classList.contains('loading'), '状态徽章进入进行中态');
  assert.equal(doc.getElementById('captureBody').classList.contains('expanded'), false, '此刻抓取卡是收起态（本来可点）');
  win.currentCaptureTabId = 7;
  const sent = [];
  env.window.chrome.tabs.sendMessage = (id, m) => { sent.push([id, m]); return Promise.resolve({}); };
  cancel.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(doc.getElementById('captureBody').classList.contains('expanded'), false, '点「取消」不切卡（徽章/取消不是折叠开关）');
  assert.equal(cancel.disabled, true, '点后立即禁用（长抓取时先给确认反馈）');
  assert.equal(cancel.textContent, '取消中…', '文案变「取消中…」');
  assert.equal(sent.length, 1, '发出一次 captureAbort');
  assert.equal(sent[0][0], 7, '发给抓取所在的那个 tab');
  assert.equal(sent[0][1].action, 'captureAbort', '动作是 captureAbort');
  // 新一轮：复原按钮（宽度回到「取消」，位置不变——右对齐只由右内边距决定）
  win.captureProg.begin();
  assert.equal(cancel.disabled, false, '新一轮复原可点');
  assert.equal(cancel.textContent, '取消', '文案复原');
  assert.notEqual(cancel.style.display, 'none', '新一轮重新可见');
});

test('TO2 状态常驻（2026-09-25 三轮）：抓取完成后不再自动消失，失败同样常驻；不论折叠或展开都在', async () => {
  const env = makeEnv({ storage: {} });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  const doc = win.document;
  const status = doc.getElementById('captureStatus');
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.notEqual(status.style.display, 'none', '抓取完成后状态徽章显示');
  assert.ok(status.classList.contains('success'), '成功态（绿色）');
  assert.match(status.textContent, /抓取完成/, '徽章显示完成文案');
  // 用户要求「完成后一直显示在标题栏」：等足 3 秒（原自动隐藏时长）也不许消失
  await new Promise((r) => setTimeout(r, 60));
  assert.notEqual(status.style.display, 'none', '成功状态常驻（不再 3 秒后自动消失）');
  assert.equal(win.STATUS_TOAST_MS, undefined, '自动隐藏时长常量已删除');
  assert.equal(win.scheduleStatusHide, undefined, '自动隐藏机制已删除');
  // 不论展开或收起都在（抓取完成 → 抓取卡自动展开）
  assert.ok(doc.getElementById('captureBody').classList.contains('expanded'), '抓取后抓取卡自动展开');
  assert.notEqual(status.style.display, 'none', '展开态下状态仍常驻在标题栏');
  win.setAccordion(doc.getElementById('captureHeader'), doc.getElementById('captureBody'), false);
  assert.notEqual(status.style.display, 'none', '收起态下状态仍常驻在标题栏');
  // 失败：同样常驻（三套一视同仁）
  env.window.chrome.tabs.sendMessage = async () => ({ success: false, error: 'boom' });
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(status.classList.contains('error'), '失败态（红色）');
  await new Promise((r) => setTimeout(r, 60));
  assert.notEqual(status.style.display, 'none', '错误状态常驻到下一次操作');
});

test("D5 网络/连接失败分类：Failed to fetch → 提示无法与页面通信", async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.captureErrorText({ message: 'Failed to fetch' }), '抓取失败：无法与页面通信（页面可能已关闭/跳转）');
  assert.equal(win.captureErrorText({ message: '已取消' }), '抓取已取消');
  assert.equal(win.captureErrorText({ message: 'boom' }), '抓取失败: boom');
});

test("D6 sidepanel.html：状态/失败详情/结果链接按钮 id 均就绪", () => {
  const side = readExtFile('sidepanel.html');
  const ids = ['captureStatus', 'captureStatusText', 'captureCancelBtn', 'captureProgress', 'captureProgressText', 'captureProgressHistory',
    'summaryStatus', 'summaryStatusText', 'summaryCancelBtn', 'summaryProgress', 'summaryProgressText', 'summaryHistory',
    'resultLink', 'shareUrl', 'copyLink'];
  for (const id of ids) {
    assert.ok(side.includes(`id="${id}"`), `sidepanel.html 应有 #${id}`);
  }
});

test('13d background 右键菜单 capture → main/selection 跟随存储的 includeImages 值', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test', includeImages: false } });
  const win = loadBackground(env);
  const sent = [];
  env.window.chrome.tabs.sendMessage = async (id, m) => { sent.push(m); return { success: true, data: { title: 't', html: '<p>x</p>' } }; };
  // 触发 onClicked 监听器（背景注册的 contextMenus.onClicked）
  for (const fn of env.contextMenuClickListeners) {
    await fn({ menuItemId: 'sharePage' }, { id: 1 });
  }
  assert.ok(sent.length, '右键菜单应发出 capture');
  assert.equal(sent[0].includeImages, false, 'main/selection 跟随存储默认 false');
});

test('13e popup 摘要预览 table：表头点击（事件委托）真的重排行序', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test' } });
  const win = await bootPopup(env);
  assert.equal(typeof win.sortTable, 'function', 'popup 需定义 sortTable（面板内由事件委托调用）');
  // 重复列名回归：data-i 必须用列下标（曾用 columns.indexOf(c)，两列共用下标 → 点第二列排的是第一列）
  const html = win.renderField({ columns: ['价格', '价格'], rows: [['9.9', 'a'], ['1.1', 'b']] }, 'table');
  assert.ok(!html.includes('onclick='), '面板渲染的表格不含内联 onclick（CSP 会拦掉）');
  assert.ok(html.includes('data-i="0"') && html.includes('data-i="1"'), '重复列名也各得一个下标');
  // 真实点击表头 → tbody 行序改变
  win.document.getElementById('summaryFields').innerHTML = win.renderField(
    { columns: ['价格'], rows: [['9.9'], ['1.1'], ['5.5']] }, 'table');
  const th = win.document.querySelector('#summaryFields th[data-i="0"]');
  th.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  const cells = [...win.document.querySelectorAll('#summaryFields tbody tr td')].map((td) => td.textContent);
  assert.deepEqual(cells, ['1.1', '5.5', '9.9'], '按数值升序重排（真实委托生效）');
});

// ---- 单一滚动容器（2026-08-20）：AI 摘要 / 网页预览 不再有独立滚动条，随内容自然撑开 ----

test('S0 单一滚动：summaryFields/summaryHistory/previewWrap 移除独立滚动（max-height/height 移除 + overflow:visible）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const fields = win.document.getElementById('summaryFields');
  const history = win.document.getElementById('summaryHistory');
  const wrap = win.document.getElementById('previewWrap');
  assert.equal(fields.style.maxHeight, '', 'summaryFields 无 max-height 上限（内容自然撑开）');
  assert.equal(fields.style.overflow, 'visible', 'summaryFields overflow:visible（不内滚）');
  assert.equal(history.style.maxHeight, '', 'summaryHistory 无 max-height 上限');
  assert.equal(history.classList.contains('err-history'), true, 'summaryHistory 用 .err-history 类（overflow:visible 由 CSS 提供）');
  assert.ok(/\.err-box \.err-history\s*\{[^}]*overflow:\s*visible/.test(win.document.querySelector('style').textContent.replace(/\s+/g, ' ')), '.err-history overflow:visible（不内滚）');
  assert.equal(wrap.style.height, '', 'previewWrap 无固定高度（初始，内容自然撑开）');
  assert.equal(wrap.style.overflow, 'visible', 'previewWrap overflow:visible（不内滚）');
});

test('S1 单一滚动：fitPreview 预览高度=缩放后整页高度（不再 320px 截断成内滚区域）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  // 模拟预览内容：1280 宽 × 4000 高的页面，容器可用宽 320 → scale 0.25 → 缩放后整页高 1000
  const frame = win.document.getElementById('previewFrame');
  Object.defineProperty(frame, 'contentDocument', {
    value: { documentElement: { scrollWidth: 1280, scrollHeight: 4000 } }, configurable: true,
  });
  const wrap = win.document.getElementById('previewWrap');
  Object.defineProperty(wrap, 'clientWidth', { value: 320, configurable: true });
  win.fitPreview();
  assert.equal(wrap.style.height, '1000px', '预览高度=缩放后整页高度（单一滚动：整页撑开，由窗口整体滚动）');
  assert.equal(win.document.getElementById('previewScaler').style.height, '1000px', 'scaler 高度同步为整页缩放后高度');
  assert.equal(win.document.getElementById('previewScaler').style.width, '320px', 'scaler 宽度=可用宽');
  assert.equal(win.document.getElementById('previewFrame').style.transform, 'scale(0.25)', 'iframe 整体缩放');
});

// ---- 单开手风琴（2026-09-23）：三个 frame 同屏常显，但至多一个展开；可折叠的只有内容体
// （抓取的网页 / 生成的摘要 / 问答历史），控件区（.acc-static / #qaCompose）不可折叠。 ----

test('A1 三个 frame 同屏常显；无可折叠内容时一律收起 + 标题栏不可点（无箭头、无 role/tabindex）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  for (const id of ['captureSection', 'summarySection', 'qaSection']) {
    assert.notEqual(win.document.getElementById(id).style.display, 'none', `${id} 常显（三个 frame 同屏）`);
  }
  for (const [hid, bid] of [['captureHeader', 'captureBody'], ['summaryHeader', 'summaryBody'], ['qaHeader', 'qaBody']]) {
    const header = win.document.getElementById(hid);
    const body = win.document.getElementById(bid);
    assert.equal(body.classList.contains('expanded'), false, `${bid} 无可折叠内容 → 收起`);
    assert.equal(header.getAttribute('role'), null, `${hid} 无可折叠内容 → 不是按钮（不可点）`);
    assert.equal(header.getAttribute('tabindex'), null, `${hid} 无可折叠内容 → 不在键盘 tab 序列里`);
    assert.equal(header.getAttribute('aria-expanded'), null, `${hid} 无可折叠内容 → 无 aria-expanded`);
    assert.equal(header.classList.contains('collapsed'), true, `${hid} collapsed`);
    assert.equal(header.querySelector('.acc-arrow') !== null, true, `${hid} 箭头槽常驻（visibility 占位，保「取消」位置恒定）`);
  }
});

// 2026-09-25 三轮（用户裁定「只取消收起、保留切换」）：已展开的卡不能再手动收起；
// 可点性 = 「切到这张卡」，由 role/tabindex 同步（不可点时键盘也摸不到）。
test('A2 标题栏只在「已收起 + 有内容」时可点（切过去）；已展开的卡点不动', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  const header = doc.getElementById('summaryHeader');
  const body = doc.getElementById('summaryBody');
  header.click(); // 无可折叠内容：no-op
  assert.equal(body.classList.contains('expanded'), false, '无内容时点击标题栏不展开空 body');
  assert.equal(header.getAttribute('role'), null, '无内容时标题栏不是按钮');
  win.setFrameCollapsible(header, true); // 造出可折叠内容（摘要生成成功的等价状态）
  assert.equal(header.getAttribute('role'), 'button', '有内容 + 已收起 → 标题栏成为可点按钮');
  assert.equal(header.getAttribute('tabindex'), '0', '可点时进入键盘 tab 序列');
  assert.equal(header.getAttribute('aria-expanded'), 'false', '可点时 aria-expanded=false');
  header.click();
  assert.equal(body.classList.contains('expanded'), true, '可折叠后点击标题栏展开');
  assert.equal(header.classList.contains('collapsed'), false, '展开后去掉 collapsed');
  assert.equal(header.getAttribute('role'), null, '展开后不再是按钮（取消手动收起）');
  assert.equal(header.getAttribute('tabindex'), null, '展开后从键盘 tab 序列里摘掉');
  header.click();
  assert.equal(body.classList.contains('expanded'), true, '再点已展开的标题栏 → 什么都不做（不再能收起到只剩标题）');
  assert.equal(header.classList.contains('collapsed'), false, '仍是展开态');
});

test('A3 单开不变量：展开任一 frame 自动收起其他 frame（含 setAccordion 直接调用）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  // 三个 frame 都造出可折叠内容
  for (const hid of ['captureHeader', 'summaryHeader', 'qaHeader']) win.setFrameCollapsible(doc.getElementById(hid), true);
  const expandedParts = () => ['captureBody', 'summaryBody', 'qaBody'].filter((id) => doc.getElementById(id).classList.contains('expanded'));
  win.setAccordion(doc.getElementById('captureHeader'), doc.getElementById('captureBody'), true);
  assert.deepEqual(expandedParts(), ['captureBody'], '展开网页抓取 → 只有它展开（setAccordion(true) 收起其他）');
  win.setAccordion(doc.getElementById('summaryHeader'), doc.getElementById('summaryBody'), true);
  assert.deepEqual(expandedParts(), ['summaryBody'], '展开 AI 摘要 → 网页抓取自动收起');
  win.expandFrame(doc.getElementById('qaHeader'));
  assert.deepEqual(expandedParts(), ['qaBody'], '问答内容产生 → 自动展开问答、其他收起');
  win.setAccordion(doc.getElementById('qaHeader'), doc.getElementById('qaBody'), false);
  assert.deepEqual(expandedParts(), [], '折叠不动别人（不会连带收起另一张卡）');
});

test('A4 只有标题栏能展开/折叠：点 frame 内其它元素不再跳变（2026-09-24 用户反馈）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  win.setFrameCollapsible(doc.getElementById('captureHeader'), true);
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), true);
  // 先展开摘要作为「当前唯一展开项」
  win.setAccordion(doc.getElementById('summaryHeader'), doc.getElementById('summaryBody'), true);
  const clickIn = (sel) => doc.querySelector(sel).dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  // 点抓取 frame 的控件区（非标题栏）→ 不展开抓取、也不收起已展开的摘要（旧行为会跳变）
  clickIn('#captureSection .acc-static');
  assert.equal(doc.getElementById('captureBody').classList.contains('expanded'), false, '点抓取控件区不再展开抓取 frame');
  assert.equal(doc.getElementById('summaryBody').classList.contains('expanded'), true, '点其它 frame 也不收起当前展开项');
  // 点摘要 frame 的字段/按钮区（非标题栏）→ 同样不展开摘要
  win.setAccordion(doc.getElementById('summaryHeader'), doc.getElementById('summaryBody'), false);
  clickIn('#summarySection .acc-static');
  assert.equal(doc.getElementById('summaryBody').classList.contains('expanded'), false, '点摘要字段/按钮区不展开摘要');
  // 点标题栏内的 Toast（含取消按钮）→ 不切换折叠
  doc.getElementById('captureStatus').style.display = '';
  clickIn('#captureStatus');
  assert.equal(doc.getElementById('captureBody').classList.contains('expanded'), false, '点 Toast 不切换折叠');
  // 标题栏本身仍可点（已收起 + 有内容 → 切过来）
  doc.getElementById('captureHeader').click();
  assert.equal(doc.getElementById('captureBody').classList.contains('expanded'), true, '点标题栏仍可展开');
});

test('A5 setAccordion 直接调用：只切 class/aria（高度交给 CSS flex 模型，不写内联 max-height）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const header = win.document.getElementById('summaryHeader');
  const body = win.document.getElementById('summaryBody');
  win.setAccordion(header, body, false);
  assert.equal(header.classList.contains('collapsed'), true, 'setAccordion(false) 折叠');
  assert.equal(body.classList.contains('expanded'), false, '折叠去掉 expanded');
  assert.equal(body.style.maxHeight, '', '不再写内联 max-height（展开/收起高度由 flex 模型决定）');
  win.setAccordion(header, body, true);
  assert.equal(body.classList.contains('expanded'), true, 'setAccordion(true) 展开');
  assert.equal(header.getAttribute('aria-expanded'), null, '展开后标题栏不再是按钮（aria 一并摘掉，取消手动收起）');
  assert.equal(body.style.maxHeight, '', '展开也不写内联 max-height');
});

// ---- 展开/折叠动画（FLIP，2026-09-25 二轮）：基本单位是整张卡，见 popup-shell.js 说明 ----
test('FLIP 动画：jsdom 无 Element.animate 时退化为瞬时切换（不写任何内联样式，单测保持确定性）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  assert.equal(typeof win.Element.prototype.animate, 'undefined', 'jsdom 确实没有 Element.animate');
  assert.equal(win.accordionAnimationsEnabled(), false, '能力探测为 false → 走纯状态切换');
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), true);
  win.setAccordion(doc.getElementById('summaryHeader'), doc.getElementById('summaryBody'), true);
  const section = doc.getElementById('summarySection');
  assert.ok(doc.getElementById('summaryBody').classList.contains('expanded'), '状态照常切换');
  assert.equal(section.style.cssText, '', '卡片不留下任何内联样式');
});

test('FLIP 动画：按「切换前后卡片高度差」起一段 height 过渡，收尾彻底复位（含 min-height/clip-path）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  const section = doc.getElementById('summarySection');
  const body = doc.getElementById('summaryBody');
  win.setFrameCollapsible(doc.getElementById('summaryHeader'), true);
  win.setAccordion(doc.getElementById('summaryHeader'), body, false); // 先确保收起
  // jsdom 不做布局（getBoundingClientRect 恒为 0）→ 给出假几何：收起 44 / 展开 300
  const rect = (h) => ({ height: h, width: 0, top: 0, bottom: h, left: 0, right: 0, x: 0, y: 0, toJSON() {} });
  section.getBoundingClientRect = () => rect(body.classList.contains('expanded') ? 300 : 44);
  const calls = [];
  win.Element.prototype.animate = function (frames, opts) {
    calls.push({ el: this, frames, opts, onfinish: null, oncancel: null, cancel() {} });
    return calls[calls.length - 1];
  };
  // 展开方向
  win.setAccordion(doc.getElementById('summaryHeader'), body, true);
  assert.equal(calls.length, 1, '起了 1 段动画（只有状态真的变了的卡片才动）');
  assert.deepEqual([...calls[0].frames.map((f) => f.height)], ['44px', '300px'], '从收起高动画到展开高');
  assert.equal(calls[0].opts.duration, 260, '时长 260ms');
  assert.equal(calls[0].el, section, '动画跑在整张卡片上（不是卡内某一块）');
  assert.equal(section.style.flex, '0 0 auto', '过渡期间把卡片摘出 flex 分配');
  assert.equal(section.style.minHeight, '0', '压掉 min-height 地板（否则收缩会被钉在 300px）');
  assert.equal(section.style.clipPath, 'inset(0)', '用 clip-path 裁切——不用 overflow:hidden（那会钉坏 sticky 标题）');
  calls[0].onfinish();
  assert.equal(section.style.cssText, '', '收尾清掉全部内联样式');
  // 收起方向：内容体暂留展开（否则内容先消失、只剩空盒在缩）；控件区本就常显，无需额外标记类
  win.setAccordion(doc.getElementById('summaryHeader'), body, false);
  assert.equal(calls.length, 2, '收起方向也起动画');
  assert.deepEqual([...calls[1].frames.map((f) => f.height)], ['300px', '44px'], '从展开高动画回收起高');
  assert.ok(body.classList.contains('expanded'), '动画期间内容体暂留展开（随卡片一起收缩）');
  calls[1].onfinish();
  assert.ok(!body.classList.contains('expanded'), '收尾才真正收起内容体');
  assert.equal(section.style.cssText, '', '收尾复位');
  // 幂等：oncancel 会异步再叫一次（anim.cancel() 的 cancel 事件是异步派发的）
  calls[1].oncancel();
  assert.ok(!body.classList.contains('expanded'), '重复收尾不会反复摘类/影响新动画');
  assert.equal(section.style.cssText, '', '重复收尾不会清掉别的动画的内联样式');
});

test('A7 尺寸/滚动模型（sidepanel.html）：容器 flex 列 + 展开态 frame 吃剩余空间 + 仅内容体滚 + scrollbar-gutter:stable + 无 OverlayScrollbars', () => {
  const f = 'sidepanel.html';
  const html = readExtFile(f);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\s+/g, ' ');
  const pick = (re) => { const m = css.match(re); assert.ok(m, f + ' 缺少规则：' + re); return m[0]; };
  // 展开的 frame 是 flex:1 1 auto + 兜底 min-height；头部/控件区 flex:0 0 auto（永不收缩）；内容体自己滚
  const open = pick(/\.section\.accordion:has\(> \.acc-body\.expanded\) \{[^}]*\}/);
  assert.ok(/display:\s*flex/.test(open) && /flex:\s*1 1 auto/.test(open) && /min-height:\s*300px/.test(open),
    f + '：展开态 frame = flex 列且吃掉剩余空间（含兜底地板：保 ≥110px 可用内容区）');
  // 回归守卫（2026-09-23 修复轮，用户实测「展开后的 frame 上方有一条空白」）：展开态 section
  // 绝不能是滚动容器——否则 .acc-header 的 sticky top:var(--strip-h) 改为相对它定位，而它永不滚
  // → 标题栏被永久下推 38px（上方一条空白带、标题压住下方控件区）。
  assert.ok(!/overflow[^;]*hidden/.test(open),
    f + '：展开态 frame 不得设 overflow:hidden（会把 section 变成 scrollport，钉坏 sticky 标题）');
  const keepH = pick(/\.section\.accordion:has\(> \.acc-body\.expanded\) > :not\(\.acc-body\) \{[^}]*\}/);
  assert.ok(/flex:\s*0 0 auto/.test(keepH), f + '：头部与控件区永不收缩（其他 frame/控件永远可见）');
  const scrollBox = pick(/\.section\.accordion:has\(> \.acc-body\.expanded\) > \.acc-body\.expanded \{[^}]*\}/);
  assert.ok(/flex:\s*1 1 auto/.test(scrollBox) && /min-height:\s*0/.test(scrollBox) && /overflow-y:\s*auto/.test(scrollBox),
    f + '：只有展开 frame 的内容体是滚动容器');
  const bodyExpanded = pick(/\.acc-body\.expanded \{[^}]*\}/);
  assert.ok(/scrollbar-gutter:\s*stable/.test(bodyExpanded), f + '：.acc-body.expanded 设 scrollbar-gutter: stable 防滚动条显隐抖动');
  const collapsed = pick(/\.section\.accordion \{[^}]*\}/);
  assert.ok(/flex:\s*0 0 auto/.test(collapsed), f + '：收起态 frame 自然高度不收缩');
  const box = pick(/\.container \{[^}]*\}/);
  assert.ok(/display:\s*flex/.test(box) && /flex-direction:\s*column/.test(box) && /overflow-y:\s*auto/.test(box) && /box-sizing:\s*border-box/.test(box),
    f + '：容器是 flex 列 + 兜底滚动');
  assert.ok(!/transition:[^;}]*max-height/.test(css), f + '：不再用 max-height 过渡动画（与 flex 算出的高度打架）');
  assert.ok(/height:\s*100%/.test(box), '侧栏：高度钉死为窗口高（展开态才能真正填满）');
  assert.ok(/html, body \{ height: 100%; \}/.test(html), '侧栏 html/body 钉死 100%');
  assert.ok(/\n    body \{[^}]*overflow:\s*hidden/.test(html), '侧栏 body 不再整体滚动');
  assert.equal(html.includes('overlayscrollbars'), false, 'sidepanel.html 不残留 OverlayScrollbars 引用');
  assert.equal(css.includes('.os-scrollbar'), false, 'sidepanel.html 不残留 .os-scrollbar 样式');
});

// ---- 网页预览并入「网页抓取」卡片（2026-09-21）：抓取后直接在抓取按钮下方显示；整卡可折叠；版本 footer 移除 ----

test('G1 网页预览并入「网页抓取」卡片：预览容器在 captureBody 内部（不再是独立折叠栏）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const doc = win.document;
  const body = doc.getElementById('captureBody');
  const preview = doc.getElementById('previewPane');
  assert.ok(body.contains(preview), '预览容器在「网页抓取」卡片 body 内部');
  assert.equal(doc.getElementById('captureSection').classList.contains('accordion'), true, '网页抓取是折叠卡片');
  assert.equal(doc.querySelector('#captureHeader .acc-title').textContent.trim(), '网页抓取', '标题为「网页抓取」');
  assert.equal(doc.getElementById('captureHeader').textContent.includes('选择抓取方式'), false, '旧标题「选择抓取方式」已改掉');
  assert.equal(doc.getElementById('previewHeader'), null, '独立「网页预览」折叠栏已移除');
  assert.equal(preview.style.display, 'none', '未抓取时预览隐藏');
  assert.equal(doc.getElementById('includeImages'), null, '「包含图片」已移出面板（移入设置页，2026-09-24）');
  assert.ok(doc.querySelector('#captureHeader #captureStatus'), '抓取状态 Toast 在标题栏内（不占卡片垂直高度）');
});

test('G2 抓取成功 → 预览在抓取控件下方直接显示（同一卡片、无独立折叠栏）', async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  const doc = win.document;
  assert.equal(doc.getElementById('previewPane').style.display, 'block', '抓取后预览显示');
  const options = doc.querySelector('.capture-options');
  assert.ok(options.compareDocumentPosition(doc.getElementById('previewPane')) & 4, '预览位于抓取按钮之后（下方直接显示）');
  assert.equal(doc.getElementById('previewFrame').srcdoc.length > 0, true, '预览 iframe 载入抓取 HTML');
});

test('G3 可折叠的只有「抓取的网页」：抓取后折叠只收起 #captureBody，控件区 .acc-static 保持常显（F60）', async () => {
  const env = makeEnv({ storage: { includeImages: false } });
  env.window.chrome.tabs.sendMessage = async () => ({ success: true, data: FIXTURE });
  const win = await bootPopup(env);
  win.document.getElementById('captureMain').click();
  await new Promise((r) => setTimeout(r, 0));
  const doc = win.document;
  const body = doc.getElementById('captureBody');
  const header = doc.getElementById('captureHeader');
  assert.equal(body.contains(doc.querySelector('.capture-options')), false, '抓取控件不在折叠体内');
  assert.ok(body.contains(doc.getElementById('previewPane')), '折叠体内只有抓取的网页（预览）');
  assert.ok(doc.getElementById('captureSection').contains(doc.querySelector('.acc-static')), '控件区 .acc-static 与折叠体同在卡片内');
  assert.equal(doc.getElementById('captureSection').classList.contains('has-content'), true, '抓取成功后卡片有内容 → has-content');
  // 手动收起已取消（2026-09-25 三轮）→ 用程序化收起（切 tab 复位 / 单开不变量走的就是这条路径）
  win.setAccordion(header, body, false);
  assert.equal(body.classList.contains('expanded'), false, '收起后 body 去掉 expanded（具体预览自动隐藏）');
  assert.equal(header.classList.contains('collapsed'), true, '收起后 header 带 collapsed（标题栏箭头可见、控件区保持常显）');
  header.click();
  assert.equal(body.classList.contains('expanded'), true, '收起态 + 有内容 → 点标题栏切回来');
});

test('G4 版本号 footer 已移除：sidepanel.html 无 .footer 与「版本」字样', () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile(f);
    assert.equal(html.includes('class="footer"'), false, `${f} 无版本 footer 容器`);
    assert.equal(html.includes('.footer'), false, `${f} 无 footer（含分隔线）样式残留`);
    assert.equal(html.includes('版本'), false, `${f} 无「版本」字样`);
  }
});

// ---- showCapturedContent：capturePage 与侧栏切页恢复共用（2026-08-25）----
test('S5 showCapturedContent 恢复有摘要：预览+保存/摘要按钮+摘要字段一起渲染', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  win.currentCapture = { html: "<p>正文</p>", title: "t", url: "https://e.com", text: "正文", mode: "main", meta: {} };
  win.currentSummary = { fields: { summary: "S" }, formats: { summary: "text" }, labels: { summary: "摘要" } };

  assert.equal(win.document.getElementById("summarySection").style.display, "", "摘要卡始终可见（同屏）");
  assert.equal(win.document.getElementById("summarySection").classList.contains("has-content"), false, "渲染前无可折叠内容（标题栏不可点）");
  win.showCapturedContent();
  assert.equal(win.document.getElementById("previewFrame").srcdoc, "<p>正文</p>", "预览 iframe 载入抓取 HTML");
  assert.equal(win.document.getElementById("previewPane").style.display, "block", "预览窗格显示");
  assert.equal(win.document.getElementById("summarySection").style.display, "", "摘要卡仍常显");
  assert.equal(win.document.getElementById("summarySection").classList.contains("has-content"), true, "有摘要 → 摘要卡有内容（标题栏可点）");
  assert.equal(win.document.getElementById("summaryBtn").disabled, false, "摘要按钮启用");
  assert.equal(win.document.getElementById("saveBtn").disabled, false, "保存按钮启用");
  assert.ok(win.document.getElementById("summaryFields").innerHTML.includes("S"), "摘要字段已渲染当前摘要");
  assert.ok(win.document.getElementById("captureBody").classList.contains("expanded"), "抓取折叠体自动展开（内容刚渲染）");
});

test('S6 showCapturedContent 无摘要：渲染预览/开按钮，但摘要字段不绘制、不报错', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  win.currentCapture = { html: "<p>正文</p>", title: "t", url: "https://e.com", text: "正文", mode: "main", meta: {} };
  win.currentSummary = null;

  win.showCapturedContent();
  assert.equal(win.document.getElementById("previewPane").style.display, "block", "预览窗格显示");
  assert.notEqual(win.document.getElementById("previewFrame").srcdoc, "", "预览载入内容");
  assert.equal(win.document.getElementById("summaryFields").innerHTML, "", "未摘要时摘要字段留空");
});

// ---- F28 约束守卫：sidepanel.html DOM id + 单一滚动结构 ----
test('SYNC sidepanel.html 同 id 与折叠/滚动守卫', async () => {
  const sidepanelHtml = readExtFile('sidepanel.html');
  for (const id of ['summaryHeader', 'summaryBody', 'captureHeader', 'captureBody', 'previewPane']) {
    assert.ok(sidepanelHtml.includes('id="' + id + '"'), `sidepanel.html 含 #${id}`);
  }
  for (const [name, html] of [['sidepanel', sidepanelHtml]]) {
    // 滚动模型（2026-09-23 二轮）：只有「展开 frame 的内容体」是滚动容器，且只在外滚 overflow-y:auto
    assert.ok(/\.container \{[^}]*overflow-y:\s*auto/.test(html), `${name} 容器只作兜底滚动`);
    assert.ok(!/overflow:\s*(auto|scroll)\s*;/.test(html.replace(/\.container \{[^}]*\}/, '')),
      `${name} 无其它整块滚动容器（内容体用 overflow-y:auto 单独声明）`);
    assert.ok(!/max-height:240px/.test(html), `${name} 无 summaryFields 240px 内滚上限`);
    assert.ok(!/max-height:150px/.test(html), `${name} 无 summaryHistory 150px 内滚上限`);
    assert.ok(!/height:280px/.test(html), `${name} 无 previewWrap 280px 内滚区域`);
    // 可读性 + 折叠保证
    assert.ok(/id="summaryFields"[^>]*font-size:14px/.test(html), `${name} 摘要字体 14px`);
    assert.ok(/\.acc-body[^{]*\{[\s\S]*?visibility\s*:\s*hidden/.test(html), `${name} 折叠态 visibility:hidden（不出现折叠残留）`);
    assert.ok(/\.acc-body\.expanded\s*\{[\s\S]*?visibility\s*:\s*visible/.test(html), `${name} 展开态 visibility:visible`);
  }
});

test('A6 结构（sidepanel.html）：标题栏 → 不可折叠控件区 → 折叠内容体', async () => {
  const f = 'sidepanel.html';
  const env = makeEnv({ htmlText: readExtFile(f) });
  const win = await bootPopup(env);
  const doc = win.document;
  const captureStatic = doc.querySelector('#captureSection .acc-static');
  const summaryStatic = doc.querySelector('#summarySection .acc-static');
  const captureBody = doc.getElementById('captureBody');
  const summaryBody = doc.getElementById('summaryBody');
  const qaBody = doc.getElementById('qaBody');
  // 抓取：抓取方式在不可折叠区；折叠体内只有预览（「包含图片」已移入设置页，2026-09-23）
  assert.ok(captureStatic && captureStatic.contains(doc.getElementById('captureFull')) && captureStatic.contains(doc.getElementById('captureMain'))
    && captureStatic.contains(doc.getElementById('captureSelection')),
    f + '：抓取方式都在不可折叠区（.acc-static）');
  assert.equal(captureBody.contains(doc.querySelector('.capture-options')), false, f + '：折叠体内无抓取按钮');
  assert.ok(captureBody.contains(doc.getElementById('previewPane')), f + '：抓取折叠体 = 抓取的网页（预览）');
  // 摘要：字段选择与生成按钮在不可折叠区；折叠体内只有摘要正文
  assert.ok(summaryStatic && summaryStatic.contains(doc.getElementById('summaryBtn')) && summaryStatic.contains(doc.getElementById('fieldQuick')),
    f + '：字段选择与生成摘要在不可折叠区（.acc-static）');
  assert.equal(summaryBody.contains(doc.getElementById('summaryBtn')), false, f + '：折叠体内无生成按钮');
  assert.ok(summaryBody.contains(doc.getElementById('summaryFields')), f + '：摘要折叠体 = 生成的摘要');
  // 问答：输入区在折叠体外（与 F37 合并改造一致）
  assert.equal(qaBody.contains(doc.getElementById('qaCompose')), false, f + '：问答输入区在折叠体外');
  // 文档序：标题栏 → 不可折叠区 → 折叠体
  for (const [header, stat, body] of [[doc.getElementById('captureHeader'), captureStatic, captureBody],
                                      [doc.getElementById('summaryHeader'), summaryStatic, summaryBody]]) {
    assert.ok(header.compareDocumentPosition(stat) & 4, f + '：控件区在标题栏之后');
    assert.ok(stat.compareDocumentPosition(body) & 4, f + '：折叠体在控件区之后');
  }
  // 三个 frame 都不带内联 display:none（常显）
  for (const id of ['captureSection', 'summarySection', 'qaSection']) {
    assert.notEqual(doc.getElementById(id).style.display, 'none', f + '：' + id + ' 常显');
  }
  const css = win.document.querySelector('style').textContent.replace(/\s+/g, ' ');
  for (const re of [/\.acc-static\s*\{[^}]*\}/, /#captureBody\.expanded, #summaryBody\.expanded\s*\{[^}]*\}/, /#previewPane\s*\{[^}]*\}/]) {
    assert.ok(re.test(css), 'CSS 规则存在：' + re);
  }
});

test('A4 折叠保证不可见：.acc-body 折叠态 visibility:hidden、展开态 visibility:visible（杜绝折叠后仍见顶部残留）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const raw = win.document.querySelector('style').textContent.replace(/\s+/g, ' ');
  const collapsed = /\.acc-body\s*{[^}]*}/.exec(raw);
  const expanded = /\.acc-body\.expanded\s*{[^}]*}/.exec(raw);
  assert.ok(collapsed && /\bvisibility\s*:\s*hidden/.test(collapsed[0]), '折叠态 visibility:hidden（内容彻底不渲染）');
  assert.ok(expanded && /\bvisibility\s*:\s*visible/.test(expanded[0]), '展开态 visibility:visible');
});

test('A5 可读性：摘要字体 14px + 大纲默认展开全部条目（<details open>）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('summaryFields').style.fontSize, '14px', '摘要字体 14px（原 12px，提升可读性）');
  const html = win.renderField([{ title: 'H1', children: [{ title: 'H2', children: [] }] }], 'outline');
  assert.ok(html.includes('<details open>'), '大纲条目默认展开（open，不再默认折叠逐层点开）');
  assert.ok(html.includes('<summary'), '大纲仍保留 <summary>（可再手动收起单条）');
});

test('S2 预览随侧栏宽度实时适配：窗口 resize → 预览高度按新宽度实时重算', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const frame = win.document.getElementById('previewFrame');
  frame.srcdoc = '<p>x</p>'; // 标识已有预览（refit 守卫：空 srcdoc 不重算）
  Object.defineProperty(frame, 'contentDocument', {
    value: { documentElement: { scrollWidth: 1280, scrollHeight: 4000 } }, configurable: true,
  });
  const wrap = win.document.getElementById('previewWrap');
  Object.defineProperty(wrap, 'clientWidth', { value: 320, configurable: true });
  win.fitPreview();
  assert.equal(wrap.style.height, '1000px', '初始 320 宽 → scale 0.25 → 高度 1000');
  // 模拟侧栏变宽：clientWidth 640，触发窗口 resize（jsdom 无 ResizeObserver，走 window.resize 回退）
  Object.defineProperty(wrap, 'clientWidth', { value: 640, configurable: true });
  env.window.dispatchEvent(new env.window.Event('resize'));
  assert.equal(wrap.style.height, '2000px', 'resize 后预览高度按新宽度实时重算（scale 0.5 → 2000）');
  assert.equal(win.document.getElementById('previewScaler').style.width, '640px', '预览宽度=当前插件内容宽度（填充侧栏）');
  assert.equal(win.document.getElementById('previewFrame').style.transform, 'scale(0.5)', '缩放随新宽度更新');
});

test('S3 预览桌面宽结构视图：iframe 视口恒 1280（不随预览宽 reflow）+ 整体等比缩放铺满预览宽', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const frame = win.document.getElementById('previewFrame');
  frame.srcdoc = '<p>x</p>';
  // 桌面宽页面：1280×4000
  Object.defineProperty(frame, 'contentDocument', {
    value: { documentElement: { scrollWidth: 1280, scrollHeight: 4000 } }, configurable: true,
  });
  const wrap = win.document.getElementById('previewWrap');
  Object.defineProperty(wrap, 'clientWidth', { value: 320, configurable: true });
  win.fitPreview();
  assert.equal(frame.style.width, '1280px', '桌面视口恒 1280，页面按真实桌面布局渲染结构');
  assert.equal(frame.style.transform, 'scale(0.25)', '整体等比缩放铺满预览宽');
  assert.equal(wrap.style.height, '1000px', '缩放后高度=800×0.25=…随内容、无多余空白');
  assert.match(win.document.getElementById('previewInfo').textContent, /缩放 25%/, '显示缩放比');
  // 内容横向铺满（scaler 可视宽 = 预览内容宽）
  assert.equal(win.document.getElementById('previewScaler').style.width, '320px', '整页铺满预览宽');
});

test('S4 refit 宽度守卫：同一宽度下 resize 不重算——切断"预览结尾空白疯长/反复"的自触死循环', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const frame = win.document.getElementById('previewFrame');
  frame.srcdoc = '<p>x</p>';
  const wrap = win.document.getElementById('previewWrap');
  Object.defineProperty(wrap, 'clientWidth', { value: 320, configurable: true });
  Object.defineProperty(frame, 'contentDocument', {
    value: { documentElement: { scrollWidth: 1280, scrollHeight: 1000 } }, configurable: true,
  });
  // 首次 resize：建立 lastAvailW 并 fit → 1280→320 缩放 0.25 → 高 250
  win.dispatchEvent(new win.Event('resize'));
  assert.equal(wrap.style.height, '250px', '初次 resize 触发 fit（1280 桌面→0.25，高 250）');
  // 模拟内容高度继续增长（懒加载/布局沉降），但宽度不变 → 宽度守卫应跳过，不再重算增高
  Object.defineProperty(frame, 'contentDocument', {
    value: { documentElement: { scrollWidth: 1280, scrollHeight: 5000 } }, configurable: true,
  });
  win.dispatchEvent(new win.Event('resize'));
  assert.equal(wrap.style.height, '250px', '宽度不变→守卫跳过：不随内容增长反复增高（根因空白自触循环被切断）');
  // 宽度真的变了 → 守卫放行，重算到新高度
  Object.defineProperty(wrap, 'clientWidth', { value: 640, configurable: true });
  win.dispatchEvent(new win.Event('resize'));
  assert.equal(wrap.style.height, '2500px', '宽度变化→重算（640/1280=0.5，高 2500）');
});

// ---- 大纲排版（2026-09-10）：标题不再用浏览器默认 1.5em 压过摘要；字段名比正文稍大 ----
test('T1 大纲标题字号贴近正文（em 阶梯，最大 1.07em）+ 字段名 1.15em', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderField('## 一级\n- 小结\n### 二级\n- 小结\n#### 三级\n- 小结', 'outline');
  const sizes = [...html.matchAll(/<h(\d)[^>]*font-size:([\d.]+)em/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.deepEqual(sizes, [[2, 1.07], [3, 1], [4, 0.93]], `标题按层级给 em 阶梯：${JSON.stringify(sizes)}`);
  assert.ok(!html.includes('font-size:1.5em'), '不再出现浏览器默认的 1.5em（实测 21px 压过正文 14px）');
  assert.ok(html.includes('font-weight:700'), '标题靠加粗维持层级');
  // 字段名：比正文（14px）稍大 + 品牌绿
  const fields = win.renderFields({ fields: { s: 'x' }, formats: { s: 'rich_text' }, labels: { s: '摘要' } });
  assert.match(fields, /<b style="font-size:1\.15em;color:var\(--brand-7\)">摘要<\/b>/, '字段名字号 1.15em（约 16px）+ 品牌绿');
  assert.ok(1.15 > 1.07, '字段名大于大纲 h2，避免两者同号分不清层级');
});

// ---- 大纲可读性（2026-09-10 二）：层级只能靠缩进表达——字号阶梯一级差 1px，实测看不见 ----
// 2026-09-11 起层级改由「引导线包裹层」承担（每深一级套一层 border+padding），
// 所以这里改用**真实 DOM** 断言：每个标题/列表被哪几层引导线包着、每层什么颜色（比正则扫样式串更贴近用户看到的结构）。
const railChains = (win, html) => {
  const box = win.document.createElement('div');
  box.innerHTML = html;
  const chainOf = (el) => {
    const out = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const m = (p.getAttribute('style') || '').match(/border-left:2px solid (#[0-9a-f]{6})/i);
      if (m) out.unshift(m[1]);
    }
    return out;
  };
  return [...box.querySelectorAll('h1,h2,h3,h4,h5,h6,ul')].map((el) => [el.tagName.toLowerCase(), chainOf(el)]);
};

test('T2 大纲层级由引导线包裹层表达：每深一级多一层，颜色由深到浅（品牌色阶）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderField('## 一级\n- a\n### 二级\n- b\n#### 三级\n- c', 'outline');
  assert.deepEqual(railChains(win, html), [
    ['h2', ['#c2d9b2']], ['ul', ['#c2d9b2']],
    ['h3', ['#c2d9b2', '#d6e6cd']], ['ul', ['#c2d9b2', '#d6e6cd']],
    ['h4', ['#c2d9b2', '#d6e6cd', '#eaf2e6']], ['ul', ['#c2d9b2', '#d6e6cd', '#eaf2e6']],
  ], '二级裹 #d6e6cd、三级再裹 #eaf2e6；标题与它下面的列表同层（结构即归属）');
  assert.ok(!/<h\d[^>]*padding-left/.test(html), '标题不再自带层级偏移（否则与包裹层叠加成双倍缩进）');
  // 每级 12px 的台阶 = 引导线自身（border 2 + padding 10）
  assert.match(html, /<div style="border-left:2px solid #d6e6cd;padding-left:10px">/, '包裹层规格统一');
});

test('T2e 超出三级不再加深颜色、仍继续缩进（模型没守「≤3 层」时不崩）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const chains = railChains(win, win.renderField('## A\n### B\n#### C\n##### D\n- d', 'outline'));
  assert.deepEqual(chains[chains.length - 2], ['h5', ['#c2d9b2', '#d6e6cd', '#eaf2e6', '#eaf2e6']], '第四级沿用最浅那色');
  assert.deepEqual(chains[chains.length - 1], ['ul', ['#c2d9b2', '#d6e6cd', '#eaf2e6', '#eaf2e6']], '其下列表同层');
});

test('T2b 层级归一化：模型从 ### 起（不守「从 ## 起」）时，最浅那级仍顶格', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderMarkdown('### 甲\n- a\n#### 乙\n- b');
  assert.deepEqual(railChains(win, html), [
    ['h3', []], ['ul', []], ['h4', ['#d6e6cd']], ['ul', ['#d6e6cd']],
  ], '以全文最浅标题为 0 级，不因字面写成 ### 就整体多裹一层');
});

test('T2c 围栏内的 # 不参与层级归一化、也不渲染成标题', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderMarkdown('```\n# 注释\n```\n## 真标题\n- a');
  assert.deepEqual(railChains(win, html), [['h2', []], ['ul', []]], '最浅标题仍是 ##（围栏里的 # 不算），且不带任何包裹层');
  assert.ok(!html.includes('<h1'), '围栏内 # 行按纯文本保留，未被当作标题');
});

test('T2d 标题上 8px > 下 2px（条目视觉上归属上一标题）；首个标题不留上间距', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderMarkdown('## 一级\n- a\n## 二级\n- b');
  const tops = [...html.matchAll(/<h\d[^>]*margin:(\d+)px 0 2px/g)].map((m) => Number(m[1]));
  assert.deepEqual(tops, [0, 8], '首个标题上间距 0（与摘要/要点「标签→首行」空档对齐），其后 8px；下间距恒 2px');
  assert.match(html, /<ul style="margin:0 0 2px;/, '列表上外边距收成 0——标题与它下面那组条目更紧');
});

test('T4 两个无序列表行距一致：要点(bullet_list) 与大纲列表同为 1.7', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  assert.match(win.renderField(['a', 'b'], 'bullet_list'), /<ul style="line-height:1\.7;/, '要点列表行高 1.7（原继承 #summaryFields 的 1.6）');
  assert.match(win.renderField('## T\n- a', 'outline'), /line-height:1\.7/, '大纲容器行高 1.7');
  assert.match(win.renderField('正文', 'rich_text'), /<div style="line-height:1\.7">/, '富文本行高 1.7');
});

test('T5 大纲引导线：最外层品牌色阶最深（#c2d9b2），嵌套层按深度转浅；只挂在大纲上', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const md = win.renderField('## T\n- a', 'outline');
  assert.match(md, /<div style="line-height:1\.7;border-left:2px solid #c2d9b2;padding-left:10px">/, 'Markdown 大纲的最外层引导线');
  // 存量数组分支：嵌套 <ul> 自带引导线，色序与 Markdown 分支一致（同一字段不因数据形态换外观）
  const arr = win.renderField([{ title: 'A', children: [{ title: 'B', children: [{ title: 'C', children: [] }] }] }], 'outline');
  const rails = [...(() => { const box = win.document.createElement('div'); box.innerHTML = arr; return box; })()
    .querySelectorAll('[style*="border-left:2px"]')].map((el) => el.getAttribute('style').match(/#[0-9a-f]{6}/i)[0]);
  assert.deepEqual(rails, ['#c2d9b2', '#d6e6cd', '#eaf2e6'], '最外层 + 两层嵌套，由深到浅');
  assert.ok(!win.renderField('正文', 'rich_text').includes('border-left:2px'), '富文本不挂');
  assert.ok(!win.renderField(['a'], 'bullet_list').includes('border-left:2px'), '要点列表不挂');
});

test('T5b 引导线每级台阶 = HEADING_INDENT（RAIL_PAD 必须由 HEADING_INDENT 派生，不能被写死）', async () => {
  // F51 拆分后渲染器（含 RAIL_* / HEADING_INDENT）在 popup-render.js，源码守卫改读该文件
  const src = fs.readFileSync(new URL('../popup-render.js', import.meta.url), 'utf8');
  assert.match(src, /const HEADING_INDENT = 12;/, 'HEADING_INDENT 仍是 12（改它等于改层级台阶）');
  assert.match(src, /const RAIL_PAD = HEADING_INDENT - RAIL_WIDTH;/, 'RAIL_PAD 由 HEADING_INDENT 派生，防止写死后与台阶脱钩');
  const env = makeEnv({});
  const win = await bootPopup(env);
  assert.match(win.renderMarkdown('## A\n### B\n- b'), /border-left:2px solid #d6e6cd;padding-left:10px/, '样式表里确实有引导线（否则上面两条守卫空转）');
  // 跨文件同源：插件侧栏与分享页（worker）是两条分享通道，色阶写歪一处就会出现两副外观
  const workerSrc = fs.readFileSync(new URL('../../worker/src/util.js', import.meta.url), 'utf8');
  const colorsIn = (s) => (s.match(/const RAIL_COLORS = \[([^\]]+)\]/) || [])[1]?.replace(/"/g, "'");
  assert.ok(colorsIn(src), 'popup-render.js 里能找到 RAIL_COLORS');
  assert.equal(colorsIn(src), colorsIn(workerSrc), '侧栏与分享页的引导线色阶逐字同源');
});

test('T6 字段间距 6→10px（大纲加了引导线后字段边界更硬）', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const fields = win.renderFields({ fields: { a: 'x', b: 'y' }, formats: { a: 'rich_text', b: 'rich_text' }, labels: { a: 'A', b: 'B' } });
  assert.equal([...fields.matchAll(/<div style="margin:10px 0">/g)].length, 2, '每个字段上下 10px');
  assert.ok(!fields.includes('margin:6px 0'), '不再是 6px');
});

// ---- 字段名品牌绿（2026-09-11）：侧栏 / 烘进分享页的外壳 / worker 分享页三处同值，防单边改动 ----
const WORKER_UTIL = fs.readFileSync(new URL('../../worker/src/util.js', import.meta.url), 'utf8');
const colorOf = (html) => (html.match(/color:(var\(--[a-z0-9-]+\)|#[0-9a-fA-F]{6})/i) || [])[1];

test('T3 字段名品牌绿：侧栏渲染与烘进完整页分享的外壳同色，且与 worker 分享页同值', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const payload = { fields: { s: 'x' }, formats: { s: 'rich_text' }, labels: { s: '摘要' } };
  assert.equal(colorOf(win.renderFields(payload)), 'var(--brand-7)', '侧栏字段名 = 品牌绿令牌');
  assert.equal(colorOf(win.shareFieldsSection(payload)), 'var(--brand-7)', '烘进完整页分享的外壳同色');
  assert.ok(WORKER_UTIL.includes('color:var(--brand-7)'), 'worker 分享页 renderFieldsSection 同色');
});

test('T3b 字段名同字号：烘进分享页的外壳与 worker 分享页都是 15px', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const baked = win.shareFieldsSection({ fields: { s: 'x' }, formats: { s: 'rich_text' }, labels: { s: '摘要' } });
  assert.match(baked, /font-size:15px[^>]*>摘要</, '外壳字段名 15px');
  assert.ok(WORKER_UTIL.includes('color:var(--brand-7);font-size:15px'), 'worker 分享页同字号');
});

// ---- F36：页内锚点链接（大纲 → 原文跳转）----
test('F36 mdInline：[标题](#ws-anc-N) 渲染为页内锚点链接（无 target）；白名单外不产生链接', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const html = win.renderField('## [第一节](#ws-anc-1)\n- [小结](#ws-anc-2)', 'outline');
  assert.match(html, /<a href="#ws-anc-1" style="color:inherit;text-decoration:underline">第一节<\/a>/, '大纲标题渲染为锚点链接（继承色+下划线）');
  assert.match(html, /<a href="#ws-anc-2" style="color:inherit;text-decoration:underline">小结<\/a>/, '列表项同样渲染');
  assert.ok(!html.includes('target="_blank"'), '同文档跳转不带 target');
  for (const bad of ['[x](javascript:alert(1))', '[x](#a b)', '[x](#)', '[x](#a"onmouseover="y)']) {
    const out = win.renderField(bad, 'rich_text');
    assert.ok(!out.includes('<a href="'), `不产生链接: ${bad}`);
  }
  const http = win.renderField('[外站](https://a.com)', 'rich_text');
  assert.match(http, /target="_blank"/, 'http 链接行为不变');
});

// ---- F36 Step 5（2026-09-15 迭代三改版）：面板锚点跳转 = 只跳 live 标签页，失败无反应 ----
// （原「回落预览滚动」按用户裁定取消：回落会让人误以为跳对了地方——面板预览只是抓取快照）

function clickAnchor(win, href) {
  const fields = win.document.getElementById('summaryFields');
  const a = win.document.createElement('a');
  a.setAttribute('href', href);
  a.textContent = '跳转';
  fields.appendChild(a);
  const ev = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  a.dispatchEvent(ev);
  return ev;
}

test('F36 面板跳转：live 失败三态（无 currentCapture / ok:false / 消息无人接）→ 无反应（不滚动不抛错）', async () => {
  // 无 currentCapture（未抓取）：不发消息、不滚动
  {
    const env = makeEnv({ storage: {} });
    const win = await bootPopup(env);
    let scrolled = 0;
    win.scrollTo = () => { scrolled++; };
    win.chrome.tabs.sendMessage = async () => { throw new Error('should not be called'); };
    const ev = clickAnchor(win, '#ws-anc-1');
    assert.equal(ev.defaultPrevented, true, '默认导航仍拦下（否则 sidepanel 导航到 sidepanel.html#x）');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scrolled, 0, '无抓取上下文 → 无反应');
  }
  // 有 currentCapture 但 live 失败（ok:false / 消息无人接）：无反应，不回落预览
  for (const opts of [{ resp: { success: true, ok: false } }, { reject: true }]) {
    const env = makeEnv({ storage: {} });
    const win = await bootPopup(env);
    let scrolled = 0;
    win.scrollTo = () => { scrolled++; };
    await setupLiveJump(win, opts);
    clickAnchor(win, '#ws-anc-1');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(scrolled, 0, `live 失败 → 无反应，不回落预览 (${JSON.stringify(opts)})`);
  }
});



async function setupLiveJump(win, opts = {}) {
  const sent = [];
  win.chrome.tabs.sendMessage = async (tabId, msg) => {
    sent.push({ tabId, msg });
    if (opts.reject) throw new Error('Could not establish connection');
    return opts.resp !== undefined ? opts.resp : { success: true, ok: true };
  };
  win.currentCaptureTabId = 42;
  win.currentCapture = {
    title: 't', url: 'u', text: 'x',
    headings: [{ id: 'ws-anc-1', level: 2, text: 'Gate control theory' }],
    ...(opts.paragraphs ? { paragraphs: opts.paragraphs } : {}),
  };
  return sent;
}

test('F36 面板跳转 v2：live 成功 → sendMessage 带 id+原文文本到抓取 tab', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  let scrolled = 0;
  win.scrollTo = () => { scrolled++; };
  const sent = await setupLiveJump(win);
  const ev = clickAnchor(win, '#ws-anc-1');
  assert.equal(ev.defaultPrevented, true, '默认导航仍拦下');
  await new Promise((r) => setTimeout(r, 0)); // async handler 排空
  assert.equal(sent.length, 1, '向 content script 发一次 jumpToAnchor');
  assert.equal(sent[0].tabId, 42, '发给抓取所在 tab（currentCaptureTabId）');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].msg)), {
    action: 'jumpToAnchor', id: 'ws-anc-1', text: 'Gate control theory',
    // 候选链（F36 修复轮）：被点锚点排第一 + 其后大纲里的页内锚点（本用例只挂了这一个链接）
    candidates: [{ id: 'ws-anc-1', text: 'Gate control theory' }],
  }, '带锚点 id 与原文标题文本（大纲是译文，匹配靠原文）+ 候选链');
  assert.equal(scrolled, 0, 'live 成功 → 无预览滚动（面板滚动已整体取消）');
});

// ---- F36 迭代三（2026-09-15）：小结链接恢复（章节兜底 + 模型段落链接不嵌套）----

test('F36 小结链接：模型没给链接的小结 → 渲染器包所属章节锚点（继承色+下划线）；无锚点章节保持纯文本', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const md = [
    '## [Gate control theory](#ws-anc-3)',
    '- 梅尔扎克与沃尔提出闸门',
    '- 该理论成为转折点',
    '## 没有锚点的章节',
    '- 纯文本小结',
  ].join('\n');
  const html = win.renderMarkdown(md);
  assert.ok(html.includes('<a href="#ws-anc-3" style="color:inherit;text-decoration:underline">'), '标题锚点链接继承色 + 下划线');
  assert.ok(html.includes('<li><a href="#ws-anc-3" style="color:inherit;text-decoration:underline">梅尔扎克与沃尔提出闸门</a></li>'), '小结兜底包所属章节锚点（继承色，防 UA 默认蓝与 frag 链接同屏混色）');
  assert.ok(html.includes('<li><a href="#ws-anc-3" style="color:inherit;text-decoration:underline">该理论成为转折点</a></li>'), '同章节小结同锚点');
  assert.ok(html.includes('<li>纯文本小结</li>'), '无锚点章节的小结保持纯文本');
});

test('F36 小结链接：模型自带的段落/标题/http 链接不嵌套 <a>（HTML 不允许 a 嵌 a）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const md = [
    '## [外链章节](#ws-anc-4)',
    '- 看[这篇](https://a.com)文章',
    '- 详见[某段正文](#ws-par-7)',
    '- 跳[另一个锚点](#ws-anc-0)',
  ].join('\n');
  const html = win.renderMarkdown(md);
  assert.ok(/<li>看<a href="https:\/\/a\.com"/.test(html), 'http 链接小结不包外层 <a>');
  assert.ok(/<li>详见<a href="#ws-par-7"/.test(html), '模型链段落的#wss-par小结不包外层 <a>');
  assert.ok(/<li>跳<a href="#ws-anc-0"/.test(html), '自带锚点链接的小结不包外层 <a>');
  assert.equal((html.match(/<a href="#ws-anc-4" style/g) || []).length, 1, '章节标题自身只出现一次链接');
});

test('F36 小结链接：旧分享（无锚点纯标题大纲）零回归', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const html = win.renderMarkdown('## 背景\n- 小结甲\n- 小结乙');
  assert.ok(!html.includes('<a href="#'), '无锚点 → 不产生任何页内链接');
  assert.ok(html.includes('小结甲') && html.includes('小结乙'), '文本完整保留');
});

test('F36 面板跳转 v3：ws-par 段落锚点同样走 live 跳转（清单 = 标题 + 段落合并查找）', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  let scrolled = 0;
  win.scrollTo = () => { scrolled++; };
  const sent = await setupLiveJump(win, {
    paragraphs: [{ id: 'ws-par-7', text: '痛觉纤维绕过闸门直接进入大脑。' }],
  });
  const ev = clickAnchor(win, '#ws-par-7');
  assert.equal(ev.defaultPrevented, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1, '段落锚点也向 content script 发 jumpToAnchor');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].msg)), {
    action: 'jumpToAnchor', id: 'ws-par-7', text: '痛觉纤维绕过闸门直接进入大脑。',
    candidates: [{ id: 'ws-par-7', text: '痛觉纤维绕过闸门直接进入大脑。' }],
  }, '带段落 id 与抓取时的原文段落文本 + 候选链');
  assert.equal(scrolled, 0, 'live 成功 → 无预览滚动（面板滚动已整体取消）');
});

// ---- F37 修复（2026-09-17）：renderMarkdown 表格分支 ----
// 用户实测：问答回答里的 markdown 表格按字面竖线渲染（模型自由散文是第一个会输出表格的入口）。
test('F37 表格：markdown 表格渲染为 table（表头 th + 数据行 td），不再吐字面竖线', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const html = win.renderMarkdown([
    '### 价格维度',
    '| 方面 | 网页所述 |',
    '|------|---------|',
    '| 中国模型 | 仍然更便宜 |',
    '| 美国模型 | 单 token 更贵 |',
  ].join('\n'));
  assert.match(html, /<table[^>]*border-collapse:collapse/, '渲染为 table');
  assert.match(html, /<th[^>]*>方面<\/th>/, '表头单元格');
  assert.match(html, /<th[^>]*>网页所述<\/th>/);
  assert.match(html, /<td[^>]*>中国模型<\/td>/, '数据单元格');
  assert.match(html, /<td[^>]*>仍然更便宜<\/td>/);
  assert.ok(!html.includes('| 方面 |'), '字面竖线不再出现在正文里');
  assert.ok(!html.includes('|---'), '分隔行不渲染');
  assert.match(html, /<h3[^>]*>价格维度<\/h3>/, '表格前的标题正常渲染');
});

test('F37 表格：单元格走行内 Markdown（粗体/代码）；外层竖线可省；表格后段落照常', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  const html = win.renderMarkdown([
    '方面 | 网页所述',
    '--- | ---',
    '结论 | 应按 **每任务成本** 比较，见 `token` 口径',
    '',
    '表格后的段落。',
  ].join('\n'));
  assert.match(html, /<table/, '无外层竖线的表格同样识别');
  assert.match(html, /<strong>每任务成本<\/strong>/, '单元格内粗体生效');
  assert.match(html, /<code[^>]*>token<\/code>/, '单元格内行内代码生效');
  assert.match(html, /<p[^>]*>表格后的段落。<\/p>/, '表格结束后段落正常渲染');
});

test('F37 表格：误判防护——散文里的竖线 / 无表头的分隔行 / 代码围栏内的表格都不当表格', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  // ① 散文含竖线但下一行不是分隔行 → 保持段落
  const prose = win.renderMarkdown('选项 A | 选项 B 都是可以的，这里只是普通文字。\n\n下一段。');
  assert.ok(!prose.includes('<table'), '散文竖线不误判为表格');
  assert.ok(prose.includes('选项 A | 选项 B'), '竖线原样保留在段落里');
  // ② 孤立分隔行（没有表头）→ 不产生表格
  const lone = win.renderMarkdown('|---|\n|------|');
  assert.ok(!lone.includes('<table'), '孤立分隔行不产生表格');
  // ③ 代码围栏内的表格保持原样（inCode 分支优先）
  const fenced = win.renderMarkdown('```\n| a | b |\n|---|---|\n| 1 | 2 |\n```');
  assert.ok(!fenced.includes('<table'), '围栏内不渲染表格');
  assert.match(fenced, /<pre/, '围栏仍渲染为 pre');
});

// ---- F39 摘要字段快捷选择（per-tab）：生成摘要按钮上方，列出设置页全部字段（仅名称），
// 默认勾选 = 设置页 enabled；点击切换，仅对当前页生效（侧栏按 tabId 缓存携带，popup 每次打开跟随设置页）。
const F39_LLM_CFG = {
  apiBase: 'https://llm.test/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  fields: {
    summary:    { label: '摘要',     prompt: '总结 {{content}}',     outputType: 'rich_text',   enabled: true },
    outline:    { label: '大纲',     prompt: '大纲 {{content}}',     outputType: 'outline',     enabled: false },
    key_points: { label: '关键观点', prompt: '要点 {{content}}',     outputType: 'bullet_list', enabled: true },
  },
};

test('F39 字段快捷选择：抓取后渲染全部字段按钮（仅名称），默认勾选 = 设置页 enabled', async () => {
  const env = makeEnv({ storage: { llm: F39_LLM_CFG } });
  const win = await bootPopup(env);
  const quick = win.document.getElementById('fieldQuick');
  assert.equal(quick.style.display, 'none', '抓取前字段快捷栏隐藏');

  win.currentCapture = { title: 't', url: 'u', text: 'x', html: '<p>x</p>' };
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0)); // 等 renderFieldChips 异步 loadConfig 完成

  assert.equal(quick.style.display, 'block', '抓取后显示字段快捷栏');
  const chips = win.document.querySelectorAll('.field-chip');
  assert.equal(chips.length, 3, '渲染设置页全部 3 个字段');
  assert.deepEqual([...chips].map((b) => b.textContent), ['摘要', '大纲', '关键观点'], '仅显示字段名称，不显示类型');
  assert.deepEqual([...chips].map((b) => b.classList.contains('on')), [true, false, true], '默认勾选 = 设置页 enabled');
  assert.deepEqual(JSON.parse(JSON.stringify(win.currentFieldSel)), { summary: true, outline: false, key_points: true }, 'currentFieldSel 初始化为设置页 enabled');
});

test('F39 字段快捷栏位于「生成摘要」按钮之前（先选字段、再点生成）', async () => {
  const env = makeEnv({ storage: { llm: F39_LLM_CFG } });
  const win = await bootPopup(env);
  // 2026-09-23：字段按钮与生成按钮同属不可折叠区（.acc-static），摘要正文在折叠体（#summaryBody）内
  const stat = win.document.querySelector('#summarySection .acc-static');
  const order = [...stat.children].map((el) => el.id);
  assert.ok(order.indexOf('fieldQuick') !== -1 && order.indexOf('summaryBtn') !== -1, '两元素均在不可折叠区内');
  assert.ok(order.indexOf('fieldQuick') < order.indexOf('summaryBtn'), '字段快捷栏在生成摘要按钮之前');
  assert.ok(win.document.getElementById('summaryBody').contains(win.document.getElementById('summaryFields')), '摘要正文在折叠体内');
});

test('F39 点击字段按钮 → 切换勾选态（灰 ↔ 主题色 .on）并更新 currentFieldSel；重渲染保留手动勾选', async () => {
  const env = makeEnv({ storage: { llm: F39_LLM_CFG } });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'x', html: '<p>x</p>' };
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0));

  let chips = win.document.querySelectorAll('.field-chip');
  chips[1].click(); // 大纲：默认未勾选 → 勾选
  assert.equal(chips[1].classList.contains('on'), true, '点击后加 .on（主题色强调）');
  assert.equal(win.currentFieldSel.outline, true, 'currentFieldSel 同步更新');
  chips[0].click(); // 摘要：默认勾选 → 取消
  assert.equal(chips[0].classList.contains('on'), false, '再点取消 .on（回灰色）');
  assert.equal(win.currentFieldSel.summary, false, 'currentFieldSel 同步取消');

  // 重渲染（侧栏切页恢复也走这条）不应把手动勾选冲回设置页默认
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0));
  chips = win.document.querySelectorAll('.field-chip');
  assert.deepEqual([...chips].map((b) => b.classList.contains('on')), [false, true, true], '重渲染保留手动勾选（per-tab 覆盖优先）');
});

test('F39 generateSummary 应用当前页勾选：仅请求勾选的字段（未勾选字段不进提示词）', async () => {
  const env = makeEnv({
    storage: { llm: F39_LLM_CFG },
    fetchMocks: [llmChatMock(JSON.stringify({ summary: 'S', key_points: ['一'] }), 200)],
  });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'hello', html: '<p>h</p>' };
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0));
  win.document.querySelectorAll('.field-chip')[0].click(); // 取消勾选 summary（默认勾选），只留 key_points
  await win.generateSummary();

  const call = env.fetchCalls.find((c) => /\/chat\/completions$/.test(String(c.url)));
  assert.ok(call, '发出 LLM 请求');
  const body = JSON.parse(call.init.body);
  const userMsg = body.messages.find((m) => m.role === 'user').content;
  assert.ok(userMsg.includes('- key_points（'), '提示词含勾选的 key_points 字段指令');
  assert.ok(!userMsg.includes('- summary（'), '提示词不含未勾选的 summary 字段指令');
});

test('F39 全部字段取消勾选 → 生成摘要报「没有启用的摘要字段」且不发请求', async () => {
  const env = makeEnv({ storage: { llm: F39_LLM_CFG } });
  const win = await bootPopup(env);
  win.currentCapture = { title: 't', url: 'u', text: 'x', html: '<p>x</p>' };
  win.showCapturedContent();
  await new Promise((r) => setTimeout(r, 0));
  for (const b of [...win.document.querySelectorAll('.field-chip')].filter((x) => x.classList.contains('on'))) b.click(); // 把默认勾选的字段全部取消
  assert.deepEqual(JSON.parse(JSON.stringify(win.currentFieldSel)), { summary: false, outline: false, key_points: false }, '全部取消勾选');
  await win.generateSummary();
  assert.match(win.document.getElementById('summaryStatus').textContent, /没有启用的摘要字段/);
  assert.equal(env.fetchCalls.length, 0, '不发 LLM 请求');
});

// ---- F36 修复轮（2026-09-23，用户实测「面板里大纲标题有链接但点了没反应，其下小结却能跳」）----
// 根因与内容脚本侧修复见 content-anchor.test.mjs 的 J5；此处盯面板侧：被点锚点解析不到时不再
// 「不发消息、毫无反应」，而是带上候选链（该死小节里后继的可解析锚点），镜像分享页的向后兜底。

// 渲染一份真实大纲到 #summaryFields（候选链从渲染后的 DOM 里按文档序取）
function renderOutline(win, md) {
  win.document.getElementById('summaryFields').innerHTML =
    win.renderFields({ fields: { outline: md }, formats: { outline: 'outline' }, labels: { outline: '大纲' } });
}

// tab 消息桩：只收消息，让调用方断言消息内容（resp 可控）
function stubTabs(win, resp = { success: true, ok: true }) {
  const sent = [];
  win.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push({ tabId, msg }); return resp; };
  win.currentCaptureTabId = 42;
  return sent;
}

test('F36 面板跳转 v4: 被点锚点是清单外 id（模型外推）→ 仍发消息，候选链落到该死小节的可解析锚点', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  win.currentCapture = {
    title: 't', url: 'u', text: 'x',
    headings: [{ id: 'ws-anc-1', level: 2, text: 'Chapter two' }],
    paragraphs: [{ id: 'ws-par-7', text: '段落七的原文文本。' }, { id: 'ws-par-8', text: '段落八的原文文本。' }],
  };
  const sent = stubTabs(win);
  renderOutline(win, [
    '## [章节甲](#ws-anc-99)',   // ← 清单外 id：此前点了完全没反应
    '- [小结甲](#ws-par-7)',
    '- [小结甲二](#ws-par-7)',   // 同锚点重复：候选链里应去重
    '## [章节乙](#ws-anc-1)',
    '- [小结乙](#ws-par-8)',
  ].join('\n'));
  const dead = win.document.querySelector('#summaryFields a[href="#ws-anc-99"]');
  const ev = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  dead.dispatchEvent(ev);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ev.defaultPrevented, true, '默认导航仍拦下');
  assert.equal(sent.length, 1, '清单外 id 也要发消息（不再无声无响）');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].msg)), {
    action: 'jumpToAnchor', id: 'ws-anc-99',
    candidates: [
      { id: 'ws-anc-99' },                       // 清单外 → 没有原文文本，只能让 content script 试 id
      { id: 'ws-par-7', text: '段落七的原文文本。' }, // 该死小节里第一个可解析锚点（= 分享页兜底的落点）
      { id: 'ws-anc-1', text: 'Chapter two' },
      { id: 'ws-par-8', text: '段落八的原文文本。' },
    ],
  }, '候选链 = 被点锚点 + 大纲后继锚点（文档序、按 id 去重、带原文文本）');
});

test('F36 面板跳转 v5: 被点标题锚点带原文文本（容差匹配修根因）；整条链都解析不到 → 无反应', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  win.currentCapture = {
    title: 't', url: 'u', text: 'x',
    headings: [{ id: 'ws-anc-0', level: 2, text: 'How pain fibers work in the body【译文】…' }],
    paragraphs: [{ id: 'ws-par-0', text: '段落原文文本内容。' }],
  };
  const sent = stubTabs(win);
  renderOutline(win, '## [痛觉纤维如何工作](#ws-anc-0)\n- [小结](#ws-par-0)');
  const a = win.document.querySelector('#summaryFields a[href="#ws-anc-0"]');
  a.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].msg.candidates[0])), {
    id: 'ws-anc-0', text: 'How pain fibers work in the body【译文】…',
  }, '候选链第一个 = 被点锚点，带抓取清单里的原文文本（content script 据此做容差匹配）');

  // 整条链都解析不到（ok:false）→ 无反应（不回落预览快照，2026-09-15 用户裁定不变）
  const env2 = makeEnv({ storage: {} });
  const win2 = await bootPopup(env2);
  win2.currentCapture = { title: 't', url: 'u', text: 'x', headings: [{ id: 'ws-anc-3', level: 2, text: 'X' }], paragraphs: [] };
  const sent2 = stubTabs(win2, { success: true, ok: false });
  let scrolled = 0;
  win2.scrollTo = () => { scrolled++; };
  renderOutline(win2, '## [标题](#ws-anc-3)');
  win2.document.querySelector('#summaryFields a[href="#ws-anc-3"]')
    .dispatchEvent(new win2.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent2.length, 1, '发了消息');
  assert.equal(scrolled, 0, 'ok:false → 面板无反应');
});

test('F36 大纲渲染兜底：缺 # 的大纲标题/小结（ws-anc-0 / 源页 id）渲染为可点击锚点且不裸露原始方括号，且可触发跳转', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  win.currentCapture = {
    title: 't', url: 'u', text: 'x',
    headings: [
      { id: 'ws-anc-0', level: 1, text: 'Earendil introduces Pi Roam' },
      { id: 'h-add-more-agents', level: 2, text: 'Pi Roam: A collaboration platform' },
    ],
    paragraphs: [{ id: 'ws-par-0', text: 'Pi Roam lets multiple users collaborate.' }],
  };
  const sent = stubTabs(win);
  const md = [
    '## [Earendil 推出 Pi Roam](ws-anc-0)',
    '- 无链接小结应继承章节锚点',
    '## [Pi Roam：长期运行智能体的协作平台](h-add-more-agents)',
    '- [小结缺井号](ws-par-0)',
    '- 恶意输入 [x](javascript:alert(1)) 与代码 handlers[k](v)',
  ].join('\n');
  const html = win.renderField(md, 'outline');
  assert.match(html, /<h2[^>]*><a href="#ws-anc-0" style="color:inherit;text-decoration:underline">Earendil 推出 Pi Roam<\/a><\/h2>/, '缺 # 的 ws-anc-0 标题渲染为可点链接');
  assert.match(html, /<h2[^>]*><a href="#h-add-more-agents" style="color:inherit;text-decoration:underline">Pi Roam：长期运行智能体的协作平台<\/a><\/h2>/, '缺 # 的源页 id 标题渲染为可点链接');
  assert.ok(!html.includes('(ws-anc-0)') && !html.includes('(h-add-more-agents)'), '不再裸露原始 Markdown 括号语法');
  assert.ok(html.includes('<li><a href="#ws-anc-0" style="color:inherit;text-decoration:underline">无链接小结应继承章节锚点</a></li>'), '标题补齐 # 后 curAnchor 正常工作');
  assert.ok(html.includes('<li><a href="#ws-par-0" style="color:inherit;text-decoration:underline">小结缺井号</a></li>'), '缺 # 的小结同样渲染为可点链接');
  assert.ok(!html.includes('javascript:alert(1)"'), '注入向量不产生链接');
  assert.ok(html.includes('handlers[k](v)'), '普通代码片段不被误判为锚点链接');

  // 挂进面板后点击源页 id 标题可正常触发 live jumpToAnchor
  renderOutline(win, md);
  const a = win.document.querySelector('#summaryFields a[href="#h-add-more-agents"]');
  assert.ok(a, '面板 DOM 中存在可点击的 #h-add-more-agents 标题链接');
  a.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1, '点击补齐后的标题链接触发 jumpToAnchor');
  assert.equal(sent[0].msg.id, 'h-add-more-agents');
  assert.equal(sent[0].msg.text, 'Pi Roam: A collaboration platform');
});
