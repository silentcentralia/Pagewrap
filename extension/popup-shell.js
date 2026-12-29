/**
 * popup-shell.js — 页面装配：折叠面板、事件接线、初始化（唯一有顶层副作用的模块）
 *
 * 由 popup.js 按域拆出（F51 模块拆分，2026-09-22）。popup.html / sidepanel.html 共用同一套脚本
 * （sidepanel.js 复用本组的状态与渲染函数），加载顺序见 extension/modules.json。
 *
 * 跨文件约定（见 test/module-boundary.test.mjs 的 R1/R2 守卫）：
 *   - 跨文件共享的状态与 DOM 引用一律用 var（popup-core.js 统一声明，其它模块只读/只写状态字段）；
 *   - 跨文件共享的行为一律是 function；
 *   - 顶层 const 只在本文件内使用，不跨文件（间接 eval 下 const 不跨文件；浏览器里重名还会整块 SyntaxError）。
 *
 * 副作用纪律：只有 popup-shell.js 有顶层副作用（addEventListener / wireFrame / DOMContentLoaded），
 * 其它模块必须是「声明即全部」——这样加载顺序不会变成隐藏依赖。
 */
// 初始化 - 加载保存的设置并缓存
document.addEventListener('DOMContentLoaded', async () => {
  configCache = await loadConfig();
  // 「包含图片」自 2026-09-24 起只在设置页「抓取设置」里（面板不再有该复选框）——
  // 抓取时由 capturePage 直接读 configCache.includeImages（缺键回落 false）。
  renderAccountState();
  await initPrivacyNotice();
  await refreshPanelLlmUi();
});

// 监听账户/服务器配置变更（设置页登录/退出/换服务器），使内存缓存失效并立即重渲染账户态。
// 侧栏是窗口级常驻页面、popup 打开后也驻留内存：登录发生在 options 页（写 chrome.storage.local），
// 面板的 configCache 不会自动感知，不重读就永远显示旧登录态——账户条"未登录"+ 保存时空 token → 401 被踢回登录页。
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.serverUrl || changes.includeImages || changes.extractionMethod || changes.authToken) {
    try {
      configCache = null;               // 失效缓存，下次读取重拉（含 saveShare/uploadToServer 用的真实 token）
      configCache = await loadConfig();
      renderAccountState();
      if (typeof syncPrivacyPolicyLink === 'function') syncPrivacyPolicyLink();
    } catch (error) {
      console.error('Refresh config on change error:', error);
    }
  }
  if (changes.llm) {
    await refreshPanelLlmUi();
  }
});

// 事件监听
captureFullBtn.addEventListener('click', () => capturePage('full'));
captureMainBtn.addEventListener('click', () => capturePage('main'));
captureSelectionBtn.addEventListener('click', () => capturePage('selection'));
// 「取消」：向当前抓取所在 tab 的 content script 发 captureAbort（content.js 置标志短路新任务并抛「已取消」）。
// 立即给确认反馈（禁用+改"取消中…"）——长抓取/URL 挂起时 content 可能迟几拍才停在阶段检查点，
// 若按钮毫无反馈用户会误以为"取消没反应"。
captureCancelBtn.addEventListener('click', () => {
  if (currentCaptureTabId != null) {
    setCancelBusy('capture', true); // 立即给确认反馈（禁用+改"取消中…"，按 tab 归属）
    chrome.tabs.sendMessage(currentCaptureTabId, { action: 'captureAbort' }).catch(() => {});
  }
});

// 接收 content script 分阶段上报的抓取进度（完整页内嵌图/样式表等长耗操作）——
// 镜像 F30 的「进度区 + 已等待计时 + 历史展开 + 取消」（内容 script 各阶段经
// chrome.runtime.sendMessage({action:'captureProgress'}) 广播，此处监听更新状态区）。
// F57：进度归属发送者 tab（sender.tab.id）——切走后到达的进度只写它自己的槽位，不碰当前面板。
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request && request.action === 'captureProgress') {
    const senderTabId = sender && sender.tab && sender.tab.id != null ? panelSlotTabId(sender.tab.id) : panelTabId;
    handleCaptureProgress(request.stage, request.detail || {}, senderTabId);
  }
  // 不回响应：关闭消息通道（返回 undefined/false 即关闭）
});
saveBtn.addEventListener('click', saveShare);

// 设置按钮 → 打开 options 页
document.getElementById('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
// 我的剪辑按钮 → 直接打开 <serverUrl>/app（Cookie 独立登录，不再透传 #<token>）
document.getElementById('openLibrary').addEventListener('click', () => {
  const base = effectiveServerUrl();
  if (!base) {
    showCaptureStatus('请先在设置页填写分享服务地址', 'error');
    chrome.runtime.openOptionsPage();
    return;
  }
  chrome.tabs.create({ url: base + '/app' });
});

// 链接点击打开新标签；复制走 copyLink 按钮
shareUrlEl.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: shareUrlEl.href });
});
copyLink.addEventListener('click', async () => {
  const url = shareUrlEl.href;
  if (!url) return;
  // 复制成功：按钮文案就地变为「已复制链接」。此状态只属于当前 tab 的结果视图——
  // popup 每次为新 tab 独立实例；侧栏窗口级常驻靠 hideResult 收起时复位隔离不同 tab，绝不跨 tab 共享。
  if (await copyToClipboard(url)) {
    copyLink.textContent = '已复制链接';
  }
});

summaryBtn.addEventListener('click', generateSummary);
// 取消按钮：中止**当前展示 tab** 正在进行的那次摘要（句柄按 tab 归属，不会误中止别人的）
summaryCancelBtn.addEventListener('click', () => {
  const ctrl = tabAbort('summary');
  if (ctrl) ctrl.abort();
});

// （已并入 llmErrorText：此处只留调用点用的标签常量 QA_ERR_LABELS）

// 事件：发送 / 取消 / 新对话 / Enter 发送（Shift+Enter 换行；IME 组词态的 Enter 不发送——中文输入法回车是选字）
qaSendBtn.addEventListener('click', askQa);
if (qaWebSearchBtn) {
  qaWebSearchBtn.addEventListener('click', () => {
    panelUiOf(panelTabId).qaWebSearch = !effectiveQaWebSearch(panelTabId);
    syncQaWebSearchBtn(panelTabId);
  });
}
qaCancelBtn.addEventListener('click', () => { const ctrl = tabAbort('qa'); if (ctrl) ctrl.abort(); });
qaNewBtn.addEventListener('click', startNewConversation);
qaInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    askQa();
  }
});
// 点任一对话 frame = 设为活动对话（后续提问接到它上面，各自一份上下文）；点勾选框不触发切换
qaMessages.addEventListener('click', (ev) => {
  const target = ev.target;
  if (!target || target.tagName === 'INPUT' || typeof target.closest !== 'function') return;
  const convEl = target.closest('.qa-conversation');
  if (!convEl) return;
  switchConversation(Number(convEl.dataset.qaConv));
});
// 逐轮勾选（事件委托）：写回「对话 → 轮次」对象，buildQaJson 上传时过滤
qaMessages.addEventListener('change', (ev) => {
  const input = ev.target;
  if (!input || input.tagName !== 'INPUT' || input.type !== 'checkbox') return;
  const ci = Number(input.dataset.qaConv);
  const ti = Number(input.dataset.qaTurn);
  const qa = window.currentQa;
  const conv = qa && qa.conversations && qa.conversations[ci];
  if (!conv || !conv.turns[ti]) return;
  conv.turns[ti].include = input.checked;
  updateQaHint();
});

// ---- Accordion（单开手风琴，2026-09-23）：三个 frame 同屏常显，但至多一个展开 ----
// 每张卡 = 标题栏（.acc-header）+ 不可折叠区（.acc-static：抓取方式 / 摘要字段+生成按钮 / 问答输入区）
//          + 可折叠体（.acc-body：抓取的网页预览 / 生成的摘要 / 问答历史）。
// 规则：①可折叠体没内容 → 不可点、不展开空 body；②标题栏**只在「已收起 + 有内容」时可点**——
//       2026-09-25 三轮取消了「手动收起」（用户裁定）：已展开的卡再点标题栏什么都不做（收起后只剩一个
//       空标题，既无意义、又容易让人以为内容丢了），所以可点性 = 「切到这张卡」而不是「开关这张卡」；
//       ③任何展开都先把其他 frame 收起（不变量在 setAccordionState 里统一保证）；
//         程序化收起（单开不变量 / 切 tab 复位）仍走 setAccordion(..., false)，不受②影响；
//       ④点 frame 内其它元素不再展开/收起（2026-09-24 用户反馈）。
// 尺寸/滚动（2026-09-23 二轮，全部在 CSS 里）：`.container` 是竖向 flex 列——账户条与收起态 frame
//       flex:0 0 auto（自然高度、永不收缩 → 其他 frame 永远完整可见），展开态 frame flex:1 1 auto
//       （吃掉剩余空间），它的内容体（flex:1 + min-height:0 + overflow-y:auto）才是滚动容器；
//       整个侧栏不再整体滚动，只有极端矮窗时容器才出现兜底滚动。
// 故这里只切 class（+ aria），**不再测高度/写 max-height 过渡**：那种动画会与 flex 算出的高度打架，
// 且会让展开瞬间的滚动条位置抽动。淡入交给 CSS opacity 过渡。
// 状态记在 header 的 collapsed class（箭头 -90° 旋转）与 body 的 expanded class，aria-expanded 同步。

// 已登记的 frame（wireFrame 填充，顺序 = DOM 顺序）：{ header, body, arrow, collapsible }
const accordionFrames = [];

function findFrame(header) {
  return accordionFrames.find((f) => f.header === header) || null;
}

// ---- 展开/折叠动画（2026-09-25 二轮，用户要求「利落的动画」）----
// 动画的基本单位是**整张卡（section）**：三个 frame 是 .container（flex 列）的子项，「谁吃剩余空间」
// 由 flex 分配决定（展开项 flex:1 1 auto、收起项 flex:0 0 auto），卡片高度因此**不是可插值的 CSS 属性**
// （flex-grow 不可动画、flex-basis 的 auto 不可插值）；实测把内容体做成 grid 轨道 0fr↔1fr 也无效
// （容器高度本身就由 flex 给，换 class 那一刻轨道即跳终值，只剩 padding 在动）。
// 故用 FLIP：量出各卡片切换前后的真实高度，用 WAAPI 把差异补成一段 height 过渡。
// 过渡期间把卡片临时摘出 flex 分配（内联 flex:0 0 auto + min-height:0），高度完全由动画决定。
// 裁切用 clip-path:inset(0)（内联）而**不用 overflow:hidden**：后者会把卡片变成滚动容器，
// 使 .acc-header 的 sticky top:var(--strip-h) 改为相对卡片定位、标题栏被永久下推一个账户条高度（F54 的坑）。
// 收起方向额外把内容体暂留展开（否则内容先消失、只剩空盒在缩）；
// 收尾时复位，全在同一帧内完成，不会出现中间态闪烁。
// jsdom（无 Element.animate）与用户开启「减少动态效果」时直接跳过 → 退化为瞬时切换，语义零变化。
const ACC_ANIM_MS = 260;
const ACC_ANIM_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
let accordionAnimBusy = false;   // 重入标记：展开会递归收起其他 frame，避免内层重复冒快照
let accordionAnimCleanups = []; // 未收尾的动画（连点时先强制收尾，防内联样式叠着残留）

function accordionAnimationsEnabled() {
  if (typeof Element === 'undefined' || typeof Element.prototype.animate !== 'function') return false; // jsdom
  try { return !window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return true; }
}

// 切换前快照：各卡片高度 + 其内容体是否展开（动画只跑在状态真的变了的卡片上）
function snapshotSections() {
  return accordionFrames.map((f) => ({
    frame: f,
    height: f.section.getBoundingClientRect().height,
    expanded: f.body.classList.contains('expanded'),
  }));
}

// 强制收尾所有在途动画（用户连点标题栏时）：回到纯 class 决定的稳态，不留下任何内联样式
function flushAccordionAnimations() {
  // 复制一份再遍历：done() 会把自己从列表里摘掉。
  // 另：anim.cancel() 触发的 cancel 事件是**异步**派发的（oncancel 稍后才跑），
  // 所以 done() 必须幂等且能自注销——否则上一次动画的收尾会在下一次动画起跑后才执行，
  // 把新动画刚写下的内联 flex/min-height 清掉（实测：收起动画被 min-height 地板钉在 300px、
  // 以及刚展开的内容体被上一轮的 remove('expanded') 又收回去）。
  for (const item of accordionAnimCleanups.slice()) {
    if (item.anim) item.anim.cancel();
    item.done();
  }
  accordionAnimCleanups = [];
}

function runAccordionAnimation(snap) {
  // 第一轮：把**所有**目标高度先量完（此刻布局已完全是「切换后」的形态）。
  // 顺序很关键：第二轮会给卡片写内联高度/裁切，先动谁就改掉了别人的可用空间——
  // 实测先起第一张卡的动画会让第二张只量到 min-height 地板 300（真实终值 597），收尾时明显下跳。
  const jobs = [];
  for (const s of snap) {
    const now = s.frame.body.classList.contains('expanded');
    if (now === s.expanded) continue;                                   // 状态没变
    const to = s.frame.section.getBoundingClientRect().height;
    if (!to || Math.abs(s.height - to) < 1) continue;                   // 高度没变 → 不动（免无谓抖动）
    jobs.push({ frame: s.frame, from: s.height, to, collapsing: !now });
  }
  for (const j of jobs) {
    const section = j.frame.section;
    if (j.collapsing) {
      j.frame.body.classList.add('expanded');   // 暂留展开：内容随卡片高度一起收缩，而不是先消失
    }
    section.style.flex = '0 0 auto';
    section.style.minHeight = '0';
    section.style.clipPath = 'inset(0)';
    const anim = section.animate([{ height: j.from + 'px' }, { height: j.to + 'px' }],
      { duration: ACC_ANIM_MS, easing: ACC_ANIM_EASE });
    const entry = { anim, settled: false, done: null };
    entry.done = () => {
      if (entry.settled) return;          // 幂等：oncancel 会异步再叫一次（见 flushAccordionAnimations）
      entry.settled = true;
      const i = accordionAnimCleanups.indexOf(entry);
      if (i >= 0) accordionAnimCleanups.splice(i, 1);
      if (j.collapsing) {
        j.frame.body.classList.remove('expanded');
      }
      section.style.flex = '';
      section.style.minHeight = '';
      section.style.clipPath = '';
      section.style.height = '';
    };
    anim.onfinish = entry.done;
    anim.oncancel = entry.done;
    accordionAnimCleanups.push(entry);
  }
}

// 标题栏可点性（2026-09-25 三轮）：只有「已收起 + 有内容」的卡可点（点 = 切过来看它的内容）。
// 用 role/tabindex 同步而不只靠 CSS：不可点时它从键盘 tab 序列里摸不到，读屏也不会报一个按不动的按钮；
// .acc-header[role="button"] 的指针/悬停样式（见 HTML）随之生效。
function syncFrameInteractivity(frame) {
  const clickable = frame.collapsible && !frame.body.classList.contains('expanded');
  const attrs = clickable ? [['role', 'button'], ['tabindex', '0'], ['aria-expanded', 'false']] : [['role', null], ['tabindex', null], ['aria-expanded', null]];
  for (const [k, v] of attrs) { if (v === null) frame.header.removeAttribute(k); else frame.header.setAttribute(k, v); }
}

// 纯状态切换（不动画）：单开不变量 + class/aria 同步。递归调自己（展开时收起其他 frame），
// 不再回到 setAccordion 以免重复冒快照。
function setAccordionState(header, body, expanded) {
  // 单开不变量：任何展开都先把其他 frame 收起（折叠分支不动别人，否则会连带收起另一张卡）
  if (expanded) {
    const self = findFrame(header);
    for (const f of accordionFrames) {
      if (f !== self && f.body.classList.contains('expanded')) setAccordionState(f.header, f.body, false);
    }
  }
  header.classList.toggle('collapsed', !expanded);
  body.classList.toggle('expanded', expanded);
  // U-04 惰性预览：展开「网页抓取」卡片时，若存在延后未渲染的 previewFrame.srcdoc，此时再写入 iframe
  if (expanded && header === captureHeader && typeof hydratePendingPreview === 'function') {
    hydratePendingPreview();
  }
  // 展开/收起会同时改变两张卡的可点性（本卡变不可点、被收起的那张变可点）→ 统一重算
  for (const f of accordionFrames) syncFrameInteractivity(f);
}

function setAccordion(header, body, expanded, opts = {}) {
  if (opts.animate === false || accordionAnimBusy || !accordionAnimationsEnabled()) {
    if (opts.animate === false) flushAccordionAnimations();
    setAccordionState(header, body, expanded);
    return;
  }
  accordionAnimBusy = true;
  flushAccordionAnimations();          // 连点：先把上一次动画收尾，快照才是干净的稳态
  const snap = snapshotSections();
  setAccordionState(header, body, expanded);
  accordionAnimBusy = false;
  runAccordionAnimation(snap);
}

// 可折叠体是否有内容：驱动箭头显隐与标题栏可点性。内容产生（抓取成功 / 摘要生成成功 / 有问答轮次）置 true，
// 内容清空（切到无缓存 tab）置 false。箭头显隐完全在 CSS（.has-content + .collapsed，用 visibility 占位）；
// 控件区（.acc-static）常驻显示，不随折叠收起（F60，2026-11-24）。
function setFrameCollapsible(header, collapsible, opts = {}) {
  const frame = findFrame(header);
  if (!frame) return;
  frame.collapsible = !!collapsible;
  if (frame.section) frame.section.classList.toggle('has-content', !!collapsible);
  syncFrameInteractivity(frame);
  if (!frame.collapsible && frame.body.classList.contains('expanded')) setAccordion(header, frame.body, false, opts);
}

// 内容产生时自动展开对应 frame（成为唯一展开项）：抓取完成 → 网页抓取，摘要完成 → AI 摘要，新提问 → 网页问答。
// 无可折叠内容（箭头未显示）时不展开——与用户点标题栏同一套守卫。
function expandFrame(header, opts = {}) {
  const frame = findFrame(header);
  if (!frame || !frame.collapsible) return;
  if (frame.body.classList.contains('expanded')) {
    if (header === captureHeader && typeof hydratePendingPreview === 'function') hydratePendingPreview();
    return;
  }
  setAccordion(header, frame.body, true, opts);
}

// 当前展开的是哪一张卡（返回标题栏 id；无展开项 → null）。
// 侧栏切页缓存（sidepanel.js）据此记住「每个 tab 各自在看哪张卡」，切回时原样恢复——
// 否则每次切回来 showCapturedContent 的 expandFrame(captureHeader) 都会把展开项重置成「网页抓取」。
// 注：手动收起虽已取消（2026-09-25 三轮），这份记忆仍必要——它记的是「该 tab 当时在看哪张卡的内容」，
// 不是用户的手动偏好（例：tab 里有摘要，切回来就该还在摘要上，而不是被重置到抓取卡）。
function currentExpandedFrameId() {
  const f = accordionFrames.find((x) => x.body.classList.contains('expanded'));
  return f ? f.header.id : null;
}

// 恢复某 tab 上次的展开项（侧栏切回时调用，必须在 showCapturedContent **之后**——那里会把抓取 frame 置为展开）。
// 记的是「全收起」或目标已失效/此刻无可折叠内容 → 保持全收起（不展开空 body，与缓存时的视图一致）。
// opts.animate=false：侧栏切 tab 恢复时瞬时切换，不做 FLIP 动画（U-04）。
function restoreExpandedFrame(id, opts = {}) {
  const header = id ? document.getElementById(id) : null;
  const frame = header ? findFrame(header) : null;
  if (!frame || !frame.collapsible) {
    for (const f of accordionFrames) {
      if (f.body.classList.contains('expanded')) setAccordion(f.header, f.body, false, opts);
    }
    return;
  }
  setAccordion(frame.header, frame.body, true, opts);
}

function wireFrame(sectionId, headerId, bodyId) {
  const section = document.getElementById(sectionId);
  const header = document.getElementById(headerId);
  const body = document.getElementById(bodyId);
  if (!section || !header || !body) return;
  // 初始都没有可折叠内容；frame 不再持 arrow 引用（箭头显隐由 CSS 按 .has-content 决定）
  const frame = { section, header, body, collapsible: false };
  accordionFrames.push(frame);
  // 标题栏唯一的作用是「切到这张卡」（2026-09-25 三轮用户裁定：取消手动收起）——
  // 已展开 → 什么都不做；无可折叠内容 → 不展开空 body。
  // 展开的另外三个显式入口 = 内容就绪时由 popup-capture/summary/qa 调 expandFrame。
  // 抓取成功 → 网页抓取，摘要生成成功 → AI 摘要，提问 → 网页问答。
  const toggle = () => {
    if (frame.body.classList.contains('expanded')) return; // 已展开：不再能手动收起
    if (!frame.collapsible) return;                        // 无可折叠内容：不展开空 body
    setAccordion(header, body, true);
  };
  section.addEventListener('click', (ev) => {
    // 状态徽章与「取消」按钮不是折叠开关：忽略，避免点取消时连带切到这张卡
    if (ev.target && typeof ev.target.closest === 'function' && ev.target.closest('.acc-status, .acc-cancel')) return;
    if (header === ev.target || header.contains(ev.target)) toggle();
  });
  // 标题栏是 div[role=button]（状态徽章旁要放「取消」按钮，button 不能嵌 button）：补键盘可达。
  // 不可点时 role/tabindex 被摘掉（syncFrameInteractivity），键盘根本不会聚焦到这里。
  header.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    toggle();
  });
  syncFrameInteractivity(frame);
}

// 三个 frame 同屏（顺序 = 页面从上到下）：点击任一 frame 的元素都把它变成唯一展开项。
// 初始都收起（HTML 侧 body 无 expanded、箭头 display:none）——内容由 setFrameCollapsible 置为可折叠后展开。
wireFrame('captureSection', 'captureHeader', 'captureBody');
wireFrame('summarySection', 'summaryHeader', 'summaryBody');
wireFrame('qaSection', 'qaHeader', 'qaBody');

// ---- 面板锚点跳转（F36）：摘要大纲链接 → 浏览器当前标签页正文 ----
// 摘要区渲染在面板自身 DOM，点 <a href="#x"> 默认会把整个 sidepanel 导航到 sidepanel.html#x
// （嵌套一个侧栏），必须 preventDefault。跳转目标只有 live 标签页一种（2026-09-15 用户裁定：
// 失败回落预览滚动会让人误以为跳对了地方——宁可无反应）；跳不了 = 什么都不发生。
summaryFields.addEventListener('click', async (ev) => {
  // 表格排序（事件委托）：面板 CSP 不允许内联 onclick，改在这里统一接管 th[data-i] 点击
  const th = ev.target && ev.target.closest ? ev.target.closest('th[data-i]') : null;
  if (th) { sortTable(th); return; }
  const a = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null;
  if (!a) return;
  ev.preventDefault(); // 命中与否都拦下：默认导航会污染 sidepanel 自身地址
  const id = decodeURIComponent((a.getAttribute('href') || '').slice(1));
  // 候选链（F36 修复轮）：被点锚点解析不到时落到该死小节里第一个能解析的锚点（镜像分享页兜底）
  await jumpLiveTabToAnchor(id, collectAnchorCandidates(a));
});

// ---- 预览随侧栏宽度实时适配（2026-08-20，v2 折返）----
// ResizeObserver 监听 #previewWrap，但用"宽度是否真的变了"作守卫：fitPreview 会写入
// previewWrap 的 **height**，RO 对任何尺寸变化（含 height）都触发——若不守卫会自触成
// 死循环（高度反复增减/疯长→用户看到"预览结尾大段空白一直增长/时而反复"）。
// 守卫：仅当 clientWidth 真正变化才重算；自身 height 写入不会改宽，故不触发。
(function () {
  let lastAvailW = null;
  const refit = () => {
    const w = previewWrap ? previewWrap.clientWidth : null;
    if (w != null && w !== lastAvailW && previewFrame && previewFrame.srcdoc) {
      lastAvailW = w;
      fitPreview();
    }
  };
  if (typeof ResizeObserver !== 'undefined') {
    try { new ResizeObserver(refit).observe(previewWrap); return; }
    catch (_) { /* RO 构造失败（测试环境等）走下方 window 回退 */ }
  }
  window.addEventListener('resize', refit);
})();
