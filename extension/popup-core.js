/**
 * popup-core.js — 面板共享底座：模块级状态 + 服务器/隐私配置 + DOM 元素引用 + 进度机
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
// 配置缓存
var configCache = null;

// 状态
// 用 var 而非 let：jsdom 测试通过 window.currentCapture/currentSummary 读写（window.eval 下 let 不会挂到 window）

// 状态
// 用 var 而非 let：jsdom 测试通过 window.currentCapture/currentSummary 读写（window.eval 下 let 不会挂到 window）
var currentCapture = null;   // 最近一次抓取响应 data（html/title/url/text/meta/...）

var currentSummary = null;   // { fields, formats, labels }
// F39 字段快捷选择（per-tab）：null = 跟随设置页 enabled；{key:bool} = 当前页的勾选覆盖。
// 侧栏按 tabId 缓存携带（切页恢复各自勾选），popup 每次打开为 null（默认 = 设置页）。

// F39 字段快捷选择（per-tab）：null = 跟随设置页 enabled；{key:bool} = 当前页的勾选覆盖。
// 侧栏按 tabId 缓存携带（切页恢复各自勾选），popup 每次打开为 null（默认 = 设置页）。
var currentFieldSel = null;
// LLM 调用超时（ms）：LLM 配置错误/端点挂起时避免无限"正在生成摘要..."（测试可覆盖此值）。
// 直接传给 LLMClient.summarize（默认 120s，此处放宽到 150s 容忍慢端点单次合并生成）。

// LLM 调用超时（ms）：LLM 配置错误/端点挂起时避免无限"正在生成摘要..."（测试可覆盖此值）。
// 直接传给 LLMClient.summarize（默认 120s，此处放宽到 150s 容忍慢端点单次合并生成）。
var summaryTimeoutMs = 150000;
// 总结过程诊断状态（见 handleSummaryStage/llmErrorText）

// 总结过程诊断状态（见 handleSummaryStage/llmErrorText）
var summaryAbortCtrl = null;  // 用户「取消」按钮：外部 AbortController（传给 LLMClient.summarize 的 opts.signal）

var summaryLlmMs = 0;         // 最近一次 LLM 用时（客户端 done 阶段上报，失败/取消时为 0）
// 抓取过程诊断状态

// 抓取过程诊断状态
var currentCaptureTabId = null;    // 本次抓取所在 tab（「取消」向它发 captureAbort）

// 网页问答状态（F37，镜像 currentSummary 模式挂 window，sidepanel 切页缓存读写）

// 网页问答状态（F37，镜像 currentSummary 模式挂 window，sidepanel 切页缓存读写）
var currentQa = null;         // { sceneCapture, conversations: [{ sessionId, turns: [{q,a,include,truncated?}] }], activeIndex }；sceneCapture 是抓取对象（场景令牌），每个对话各自一份上下文

var qaAbortCtrl = null;       // 用户「取消」：外部 AbortController（传给 LLMClient.chat 的 opts.signal，中断流）

var qaStreaming = false;      // 一轮问答进行中（提问/流式接收，期间输入与发送禁用）
// 轮次上限（2026-09-16 用户裁定）：多轮每问都带全文历史，token 随轮次线性涨，封顶防失控

// 轮次上限（2026-09-16 用户裁定）：多轮每问都带全文历史，token 随轮次线性涨，封顶防失控
const QA_MAX_TURNS = 20;

// 生产账户域地址（F50）：安装默认值 + 隐私政策链接回退 + 运行时回退（存储里为空也仍开箱可用）。
// 注意是**账户域**（登录/API/我的剪辑）；分享链接落在内容域 share.example.com（F43 隔离）。
// 与 background.js / options.js 的同名字面量同源（跨文件守卫测试盯着）。

// 生产账户域地址（F50）：安装默认值 + 隐私政策链接回退 + 运行时回退（存储里为空也仍开箱可用）。
// 注意是**账户域**（登录/API/我的剪辑）；分享链接落在内容域 share.example.com（F43 隔离）。
// 与 background.js / options.js 的同名字面量同源（跨文件守卫测试盯着）。
const DEFAULT_SERVER_URL = 'https://account.example.com';

/** 实际使用的分享服务器地址：用户配置优先，未配置则回落生产默认值 */

function effectiveServerUrl() {
  const cfg = configCache || {};
  return String(cfg.serverUrl || '').trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
}

function privacyPolicyUrl() {
  return effectiveServerUrl() + '/privacy';
}

async function initPrivacyNotice() {
  const notice = privacyNoticeEl;
  if (!notice) return;
  if (privacyPolicyLinkEl) privacyPolicyLinkEl.href = privacyPolicyUrl();

  let acked = false;
  try {
    const stored = await chrome.storage.local.get('privacyNoticeAck');
    acked = stored && stored.privacyNoticeAck === true;
  } catch { /* 读存储失败按未确认处理（宁可多披露一次） */ }
  if (acked) { notice.hidden = true; return; }

  notice.hidden = false;
  const btn = privacyAckBtnEl;
  if (btn) {
    btn.addEventListener('click', async () => {
      notice.hidden = true;
      try { await chrome.storage.local.set({ privacyNoticeAck: true }); } catch { /* 写失败下次再提示 */ }
    });
  }
}

// DOM 元素
var captureStatus = document.getElementById('captureStatus');

var captureStatusText = document.getElementById('captureStatusText');

var captureHeader = document.getElementById('captureHeader');

var captureBody = document.getElementById('captureBody');

var summaryHeader = document.getElementById('summaryHeader');

var summaryBody = document.getElementById('summaryBody');

var summaryStatus = document.getElementById('summaryStatus');

var summaryStatusText = document.getElementById('summaryStatusText');
// 首次披露层（F46）：与其余 DOM 常量一样在脚本加载时取好——initPrivacyNotice 是 async，
// await 之后再调 document.getElementById 会在页面/DOM 已销毁时抛错（options.js 同款坑）

// 首次披露层（F46）：与其余 DOM 常量一样在脚本加载时取好——initPrivacyNotice 是 async，
// await 之后再调 document.getElementById 会在页面/DOM 已销毁时抛错（options.js 同款坑）
var privacyNoticeEl = document.getElementById('privacyNotice');

var privacyPolicyLinkEl = document.getElementById('privacyPolicyLink');

var privacyAckBtnEl = document.getElementById('privacyAckBtn');

var bottomBar = document.getElementById('bottomBar');

var resultLink = document.getElementById('resultLink');

var shareUrlEl = document.getElementById('shareUrl');

// 按钮元素

// 按钮元素
var captureFullBtn = document.getElementById('captureFull');

var captureMainBtn = document.getElementById('captureMain');

var captureSelectionBtn = document.getElementById('captureSelection');

// 预览与保存元素

// 预览与保存元素
var previewFrame = document.getElementById('previewFrame');

var previewScaler = document.getElementById('previewScaler');

var previewWrap = document.getElementById('previewWrap');

var previewInfo = document.getElementById('previewInfo');

var previewPane = document.getElementById('previewPane');

// 侧栏惰性预览（U-04）：切到非预览卡的 tab 时延后赋值 previewFrame.srcdoc，待展开 #captureBody 再渲染
var pendingPreviewCapture = null;

var saveBtn = document.getElementById('saveBtn');

var copyLink = document.getElementById('copyLink');

// 摘要元素

// 摘要元素
var summaryBtn = document.getElementById('summaryBtn');

var summarySection = document.getElementById('summarySection');

var summaryFields = document.getElementById('summaryFields');

var summaryProgress = document.getElementById('summaryProgress');

var summaryHistory = document.getElementById('summaryHistory');

var summaryCancelBtn = document.getElementById('summaryCancelBtn');

// 抓取进度元素（完整页抓取由 content script 分阶段上报，见 handleCaptureProgress）

// 抓取进度元素（完整页抓取由 content script 分阶段上报，见 handleCaptureProgress）
var captureProgress = document.getElementById('captureProgress');

var captureCancelBtn = document.getElementById('captureCancelBtn');

var captureHistory = document.getElementById('captureProgressHistory');

// 网页问答元素（F37）

// 网页问答元素（F37）
var qaSection = document.getElementById('qaSection');

var qaMessages = document.getElementById('qaMessages');

var qaStatus = document.getElementById('qaStatus');

var qaStatusText = document.getElementById('qaStatusText');

var qaCancelBtn = document.getElementById('qaCancelBtn');

var qaInput = document.getElementById('qaInput');

var qaSendBtn = document.getElementById('qaSendBtn');

var qaWebSearchBtn = document.getElementById('qaWebSearchBtn');

var qaNewBtn = document.getElementById('qaNewBtn');

var qaHint = document.getElementById('qaHint');

var qaInfo = document.getElementById('qaInfo');

var qaHeader = document.getElementById('qaHeader');

var qaBody = document.getElementById('qaBody');
// 折叠箭头不在这里缓存：可折叠内容的显隐由 popup-shell.js setFrameCollapsible(header, bool) 统一管理
// （三个 frame 同一套规则：无可折叠内容 → 隐藏箭头 + 标题栏点击不展开空 body）。

// ---- 状态提示（2026-09-25 三轮统一）----
// 抓取 / AI 摘要 / 网页问答三套状态**全部**常驻显示在各自标题栏右侧的状态徽章里（.acc-status）：
// 不再占卡片垂直高度；不再 3 秒后自动消失（用户要求「完成后一直显示在标题栏，不论是否折叠或展开」）；
// 也不再绝对定位居中悬浮（那样一常驻就永久盖住卡片名，只剩图标能辨认是哪张卡）。
// 「取消」按钮由徽章内部搬到标题栏最右一列（.acc-cancel）：原先它是徽章里的 inline 元素，
// 位置随状态文案长短移动，几乎点不准；现在右对齐且宽度只由「取消」二字决定，位置恒定。
// 三套共用同一基础类名，三种色调由 .success/.error/.loading 决定。
// var：popup-share.js 的 setStatusBar 与本文件 createProgress 都要用（跨文件共享符号纪律）。
var STATUS_BASE_CLASS = 'acc-status';

// ============================================================================================
// per-tab 面板状态容器（F57，2026-09-28）
//
// 侧栏（Chrome sidePanel / Firefox sidebar_action）是**每窗口单实例**：切标签页复用同一个面板 DOM。
// 「共享 DOM」不等于「共享状态」——面板上每一处可见内容都归属于某个 tab：状态徽章文案与色调、
// 进行中的进度与「已等待 Ns」计时、失败详情历史、「取消」按钮及其目标 tab、抓取方式选中态、
// 问答输入草稿、按钮禁用态、分享结果链接。这些此前是窗口级的模块变量与 DOM 内联样式，
// 于是 tab A 还在跑的抓取/摘要/上传/问答会把进度与结果写进 tab B 的面板。
//
// 模型：面板 DOM 只有一份（「屏幕」），状态按 tabId 分开存（「槽位」）。
//   - panelTabId = 面板此刻展示的 tab。popup 恒为 null = 单 tab 模式（不做归属判断，一切写进隐式槽位 0）。
//   - 写入分两种：**状态槽位一定写**（切回来才谈得上恢复），**DOM 只在 panelShows(owner) 时写**。
//   - 切 tab 时：停掉旧 tab 的计时器 → 换 panelTabId → 内容按 tabCache 恢复/清空 → applyPanelUiState()
//     把新 tab 自己的徽章/进度/草稿/选中态/禁用态铺回 DOM。计时器只在展示中的 tab 上跑，
//     切回来按槽位里的 startMs 继续算「已等待」。
//   - 窗口级配置（serverUrl / 登录态 / LLM 配置与字段）**不**进这个容器：设置的语义就是全局共享。
// ============================================================================================

/** 面板此刻展示的 tab（null = 单 tab 模式 / 尚未确定，全部写进隐式槽位 0） */
var panelTabId = null;

/** per-tab 面板 UI 状态槽位：tabId → state。体积极小（徽章文案/草稿/若干布尔），
 *  与 sidepanel.js 的内容缓存（tabCache，按字节 LRU）分开存——UI 状态不该被大 HTML 的字节预算挤掉。 */
var panelUiTabs = new Map();

const PANEL_UI_MAX_TABS = 20; // 兜底防泄漏（正常清理由 sidepanel 的 tabs.onRemoved 负责）

function newProgressState() {
  return { startMs: 0, liveText: '', running: false, history: [], timerId: null, cancelVisible: false, cancelDisabled: false, cancelText: '取消' };
}

function newPanelUiState() {
  return {
    captureMode: null,   // 抓取方式选中态（full/main/selection）
    qaDraft: '',         // 问答输入草稿
    shareUrl: null,      // 该 tab 已生成的分享链接（结果按钮归属）
    captureTabId: null,  // 该 tab 抓取所在 tab（「取消」与该 tab 的锚点跳转发往这里）
    badges: { capture: null, summary: null, qa: null }, // {text,type,title}
    progs: { capture: newProgressState(), summary: newProgressState(), qa: newProgressState() },
    detailsVisible: { capture: false, summary: false, qa: false },
    busy: {},            // {summary|qa|upload: true} 进行中的异步任务
    aborts: {},          // {summary: AbortController, qa: AbortController} 进行中任务的「取消」句柄
    summaryLlmMs: 0,     // 该 tab 最近一次摘要的 LLM 用时（并发生成时不能共享一个全局值）
    summaryPendingCapture: null, // 正在生成摘要的那份抓取对象（场景令牌）：摘要卡在生成期间也按「可展开」处理（F58）
    qaWebSearch: null,   // 该 tab 的联网搜索覆盖态：null = 跟随当前 LLM 配置默认，boolean = 本页覆盖
    qaStream: null,      // U-08 per-tab 问答流式状态（{conv,turn,el,frozenEl,tailEl,frozenEnd,frozenCount,lastFlushMs,timerId,rafId}）
  };
}

var activeLlmProfileMeta = { webSearch: false, wsSupported: false, wsHint: '', providerName: '' };

function effectiveQaWebSearch(tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  return typeof ui.qaWebSearch === 'boolean' ? ui.qaWebSearch : !!activeLlmProfileMeta.webSearch;
}

function syncQaWebSearchBtn(tabId = panelTabId) {
  if (!qaWebSearchBtn || !panelShows(tabId)) return;
  const on = effectiveQaWebSearch(tabId);
  qaWebSearchBtn.classList.toggle('on', on);
  qaWebSearchBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  const suffix = activeLlmProfileMeta.wsHint ? `（${activeLlmProfileMeta.wsHint}）` : '';
  qaWebSearchBtn.title = (on ? '已开启问答联网搜索' : '开启问答联网搜索') + suffix;
}

async function refreshPanelLlmUi() {
  if (!window.LLMClient || typeof LLMClient.loadConfig !== 'function') return;
  try {
    const llm = await LLMClient.loadConfig();
    const profiles = llm.profiles || [];
    const ws = typeof LLMClient.webSearchPayloadFor === 'function'
      ? LLMClient.webSearchPayloadFor(llm)
      : { supported: false, hint: '' };
    const active = profiles.find((p) => p.id === llm.activeProfileId) || profiles[0];
    activeLlmProfileMeta = {
      webSearch: !!llm.webSearch,
      wsSupported: !!ws.supported,
      wsHint: ws.hint || '',
      providerName: (active && active.name) || '',
    };
    syncQaWebSearchBtn(panelTabId);
  } catch (_) { /* 读取配置失败不阻塞面板 */ }
}

function panelUiKey(tabId) { return tabId == null ? 0 : tabId; }

/** 取（必要时建立）某个 tab 的 UI 状态槽位 */
function panelUiOf(tabId) {
  const key = panelUiKey(tabId);
  let st = panelUiTabs.get(key);
  if (!st) {
    st = newPanelUiState();
    panelUiTabs.set(key, st);
    while (panelUiTabs.size > PANEL_UI_MAX_TABS) {
      const oldest = panelUiTabs.keys().next().value;
      if (oldest === key) break; // 永不逐出刚建立的（否则递归重建）
      panelUiTabs.delete(oldest);
    }
  }
  return st;
}

/** 取消某个槽位在途的问答流式渲染定时器/rAF（切 tab 或关闭 tab 时调用） */
function cancelQaStreamTimers(ui) {
  const ref = ui && ui.qaStream;
  if (!ref) return;
  if (ref.timerId != null) { clearTimeout(ref.timerId); ref.timerId = null; }
  if (ref.rafId != null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ref.rafId);
    ref.rafId = null;
  }
}

/** 停掉某个 tab 槽位的全部计时器（逐出/关闭前先停，否则还在跑的 ticker 会把槽位重新建回来） */
function stopProgTickersFor(tabId) {
  const ui = panelUiTabs.get(panelUiKey(tabId));
  if (!ui) return;
  for (const kind of PROG_KINDS) {
    const st = ui.progs[kind];
    if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
  }
  cancelQaStreamTimers(ui);
}

/** 丢弃某个 tab 的 UI 状态槽位（关闭标签页/内容被逐出时调用）
 *  注：若该 tab 的异步任务随后还会迟到写状态（如已关闭 tab 的抓取完成），槽位会被重建；
 *  这由 PANEL_UI_MAX_TABS 兑底限制，且它永不会被渲染（panelShows 为假）。 */
function dropPanelUiState(tabId) {
  stopProgTickersFor(tabId);
  const ui = panelUiTabs.get(panelUiKey(tabId));
  if (ui) ui.qaStream = null;
  panelUiTabs.delete(panelUiKey(tabId));
}

/** 诊断/测试用：当前持有的 UI 状态槽位数 */
function panelUiStateCount() { return panelUiTabs.size; }

/** 把外部传入的 tab id 归一到槽位键：单 tab 模式（popup）下所有归属都落到隐式槽位 0 */
function panelSlotTabId(tabId) { return panelTabId == null ? null : tabId; }

/** 该槽位是否就是面板此刻展示的槽位（严格相等：只写了状态没写 DOM 的 tab，DOM 绝不能被它碰） */
function panelShows(tabId) { return tabId === panelTabId; }

/** 抓取对象归属的 tab（capturePage 给每个 capture 盖 ownerTabId 章）；无章的旧对象/测试对象回落到面板当前 tab */
function captureOwnerTabId(capture) {
  if (capture && capture.ownerTabId != null) return panelSlotTabId(capture.ownerTabId);
  return panelTabId;
}

// ---- 状态徽章（.acc-status）与进度机：三套（抓取/摘要/问答）共用同一套语义，按 tab 分开存 ----
// 徽章文案与色调由 badges[kind] 决定；进度机的 startMs/liveText/history/running 由 progs[kind] 决定；
// 只有 panelShows(tabId) 为真时才动 DOM。

/** kind → 面板上的 DOM 节点（.acc-status 徽章 / 文本 / 失败详情盒 / 历史列表 / 取消按钮） */
var PROG_DOM = {
  capture: { bar: captureStatus, text: captureStatusText, detail: captureProgress, history: captureHistory, cancel: captureCancelBtn },
  summary: { bar: summaryStatus, text: summaryStatusText, detail: summaryProgress, history: summaryHistory, cancel: summaryCancelBtn },
  qa: { bar: qaStatus, text: qaStatusText, detail: null, history: null, cancel: qaCancelBtn },
};
const PROG_KINDS = ['capture', 'summary', 'qa'];

function renderBadgeDom(kind, tabId) {
  const dom = PROG_DOM[kind];
  const b = panelUiOf(tabId).badges[kind];
  if (!b) { // 该 tab 从未有过这类状态 → 徽章隐藏（与 HTML 初始态一致）
    dom.bar.style.display = 'none';
    dom.bar.className = STATUS_BASE_CLASS;
    dom.bar.title = '';
    dom.text.textContent = '';
    return;
  }
  dom.bar.style.display = ''; // 走 CSS：.acc-status 是 inline-flex（写 block 会破掉内部对齐）
  dom.bar.className = STATUS_BASE_CLASS + (b.type ? ' ' + b.type : '');
  dom.bar.title = b.title || '';
  dom.text.textContent = b.text;
}

function renderProgCancelDom(kind, tabId) {
  const dom = PROG_DOM[kind];
  if (!dom.cancel) return;
  const st = panelUiOf(tabId).progs[kind];
  dom.cancel.style.display = st.cancelVisible ? '' : 'none';
  dom.cancel.disabled = st.cancelDisabled;
  dom.cancel.textContent = st.cancelText;
}

function renderProgHistory(kind, tabId) {
  const dom = PROG_DOM[kind];
  if (!dom.history) return;
  const ui = panelUiOf(tabId);
  // U-05：失败详情盒隐藏时绝不构建或改动 history DOM，仅在 detailsVisible[kind] 为 true 时用 DocumentFragment 一次性渲染
  if (!ui.detailsVisible[kind]) return;
  const frag = document.createDocumentFragment();
  for (const line of ui.progs[kind].history) {
    const div = document.createElement('div');
    div.textContent = line;
    frag.appendChild(div);
  }
  dom.history.textContent = '';
  dom.history.appendChild(frag);
  dom.history.scrollTop = dom.history.scrollHeight;
}

function renderProgDom(kind, tabId) {
  const dom = PROG_DOM[kind];
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  renderProgCancelDom(kind, tabId); // 「取消」固定在标题栏最右一列，只在任务进行中显示
  if (dom.detail) dom.detail.style.display = ui.detailsVisible[kind] ? 'block' : 'none';
  if (ui.detailsVisible[kind]) renderProgHistory(kind, tabId);
  if (st.running) { dom.text.textContent = st.liveText; startProgTicker(kind, tabId); }
}

function writeProgTick(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (!panelShows(tabId)) return; // 不展示的 tab：只留状态，绝不写 DOM
  PROG_DOM[kind].text.textContent = st.liveText + ' · 已等待 ' + ((Date.now() - st.startMs) / 1000).toFixed(1) + 's';
}

function startProgTicker(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (!panelShows(tabId) || st.timerId != null) return; // 不展示的 tab 不起计时器（切回来按 startMs 续算）
  st.timerId = setInterval(() => writeProgTick(kind, tabId), 100);
}

function stopProgTicker(kind, tabId) {
  const st = panelUiOf(tabId).progs[kind];
  if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
}

/** 停掉所有槽位的计时器（切 tab 时调用：旧 tab 的时间留在它的 startMs 里） */
function stopAllProgTickers() {
  for (const ui of panelUiTabs.values()) {
    for (const kind of PROG_KINDS) {
      const st = ui.progs[kind];
      if (st.timerId != null) { clearInterval(st.timerId); st.timerId = null; }
    }
    cancelQaStreamTimers(ui);
  }
}

/** 状态徽章写入（按 tab 归属；不展示的 tab 只更新槽位） */
function setStatusBar(kind, message, type = '', tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  ui.badges[kind] = { text: message, type: type || '', title: ui.badges[kind] ? ui.badges[kind].title : '' };
  if (panelShows(tabId)) renderBadgeDom(kind, tabId);
}

/** 徽章上的端点回显（悬停可见；只用于摘要） */
function setStatusTitle(kind, title, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  if (!ui.badges[kind]) return;
  ui.badges[kind].title = title || '';
  if (panelShows(tabId)) PROG_DOM[kind].bar.title = title || '';
}

// ---- 进度机（抓取 / 摘要 / 问答三套共用；语义与 2026-09-25 三轮一致，只是状态按 tab 存）----
// 新一轮开始：记时基准 + 清空历史 + 复原取消按钮 + 隐藏失败详情盒。
function progBegin(kind, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.startMs = Date.now();
  st.liveText = '';
  st.running = false;
  st.history = [];
  st.cancelVisible = true; // 与旧实现一致：新一轮开始即把「取消」置为可见（随后 show 里继续显示）
  st.cancelDisabled = false;
  st.cancelText = '取消';
  ui.detailsVisible[kind] = false;
  if (panelShows(tabId)) {
    renderProgCancelDom(kind, tabId);
    const dom = PROG_DOM[kind];
    if (dom.detail) dom.detail.style.display = 'none';
  }
}

/** 详细状态 + 等待时间直接写进状态徽章（不再单独进度盒）；计时器只在展示中的 tab 上起一次 */
function progShow(kind, text, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.liveText = text;
  st.running = true;
  st.cancelVisible = true;
  ui.badges[kind] = { text, type: 'loading', title: ui.badges[kind] ? ui.badges[kind].title : '' };
  if (!panelShows(tabId)) return;
  renderBadgeDom(kind, tabId);
  renderProgCancelDom(kind, tabId);
  PROG_DOM[kind].text.textContent = st.liveText;
  startProgTicker(kind, tabId); // 仅更新状态/取消/计时，不触碰 history DOM（U-05）
}

/** 追加一行到本次任务历史（含时间戳），自动滚到底部（仅失败详情盒展示时才增量写入 DOM） */
function progAppend(kind, text, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  const line = '[' + new Date().toLocaleTimeString() + '] ' + text;
  ui.progs[kind].history.push(line);
  // U-05：隐藏态不操作 DOM；已展开态只 O(1) 追加单行 div，避免清空重建整表
  if (!panelShows(tabId) || !ui.detailsVisible[kind]) return;
  const dom = PROG_DOM[kind];
  if (!dom.history) return;
  const div = document.createElement('div');
  div.textContent = line;
  dom.history.appendChild(div);
  dom.history.scrollTop = dom.history.scrollHeight;
}

/** 任务结束：停计时、隐藏取消；成功态隐藏失败详情盒，失败态（opts.failed）展示（阶段日志） */
function progFinalize(kind, opts = {}, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  const st = ui.progs[kind];
  st.running = false;
  stopProgTicker(kind, tabId);
  st.cancelVisible = false;
  ui.detailsVisible[kind] = !!opts.failed;
  if (panelShows(tabId)) renderProgDom(kind, tabId);
}

/** 距本轮开始的毫秒数（状态栏的「用时」文案用） */
function progElapsed(kind, tabId = panelTabId) {
  const st = panelUiOf(tabId).progs[kind];
  return st.startMs ? Date.now() - st.startMs : 0;
}

/** 「取消」按钮的就地反馈（点了就把按钮置灰改字：长抓取/URL 挂起时 content 可能迟几拍才停在检查点） */
function setCancelBusy(kind, busy, tabId = panelTabId) {
  const st = panelUiOf(tabId).progs[kind];
  st.cancelDisabled = !!busy;
  st.cancelText = busy ? '取消中…' : '取消';
  if (panelShows(tabId)) renderProgCancelDom(kind, tabId);
}

/** 进行中任务的忙标记（驱动按钮禁用态；切 tab 时不互相污染） */
function setTabBusy(kind, tabId, busy) {
  const ui = panelUiOf(tabId);
  if (busy) ui.busy[kind] = true; else delete ui.busy[kind];
  if (panelShows(tabId)) applyBusyDom(tabId);
}

function isTabBusy(kind, tabId = panelTabId) { return !!panelUiOf(tabId).busy[kind]; }

/** 由「该 tab 的忙标记」推导出的控件态（未抓取时摘要/提问也可点，点击会自动按主要内容抓取） */
function applyBusyDom(tabId) {
  const ui = panelUiOf(tabId);
  summaryBtn.disabled = !!ui.busy.summary || !!ui.busy.capture;
  qaStreaming = !!ui.busy.qa; // 全局镜像 = 当前展示 tab 的忙标记（旧代码直接读写这个变量）
  qaInput.disabled = !!ui.busy.qa;
  qaSendBtn.disabled = !!ui.busy.qa || !!ui.busy.capture;
  saveBtn.disabled = !!ui.busy.upload;
  saveBtn.textContent = ui.busy.upload ? '正在上传…' : '保存并生成链接';
}

/** 进行中任务的「取消」句柄（按 tab 归属；全局 summaryAbortCtrl/qaAbortCtrl 只是当前展示 tab 的镜像） */
function setTabAbort(kind, tabId, ctrl) {
  const ui = panelUiOf(tabId);
  if (ctrl) ui.aborts[kind] = ctrl; else delete ui.aborts[kind];
  if (!panelShows(tabId)) return;
  if (kind === 'summary') summaryAbortCtrl = ctrl || null; else qaAbortCtrl = ctrl || null;
}

/** 取当前展示 tab 的「取消」句柄（取消按钮的事件处理器用） */
function tabAbort(kind, tabId = panelTabId) { return panelUiOf(tabId).aborts[kind] || null; }

/** 该 tab 最近一次摘要的 LLM 用时（并发摘要时不能共用一个全局值） */
function setSummaryLlmMs(tabId, ms) {
  panelUiOf(tabId).summaryLlmMs = ms || 0;
  if (panelShows(tabId)) summaryLlmMs = ms || 0;
}

function getSummaryLlmMs(tabId = panelTabId) { return panelUiOf(tabId).summaryLlmMs || 0; }

/** 问答输入草稿（按 tab 归属）：切 tab 时不把 A 打的字留在 B 的输入框里 */
function setQaDraft(tabId, text) {
  const v = text || '';
  panelUiOf(tabId).qaDraft = v;
  if (panelShows(tabId) && qaInput) qaInput.value = v;
}

/** 清掉某类状态徽章（回到「从未有过状态」的隐藏态） */
function clearStatusBar(kind, tabId = panelTabId) {
  panelUiOf(tabId).badges[kind] = null;
  if (panelShows(tabId)) renderBadgeDom(kind, tabId);
}

/** 分享结果链接（按 tab 归属）：槽位记「这个 tab 生成过什么链接」，DOM 只在展示时写。 */
function setShareResult(tabId, url) {
  panelUiOf(tabId).shareUrl = url || null;
  if (!panelShows(tabId)) return;
  if (url) showResult(url); else hideResult();
}

/** 抓取所在 tab（「取消」目标）：按 tab 归属，全局 currentCaptureTabId 只是当前展示 tab 的镜像 */
function setCaptureTabId(tabId, captureTabId) {
  panelUiOf(tabId).captureTabId = captureTabId == null ? null : captureTabId;
  if (panelShows(tabId)) currentCaptureTabId = panelUiOf(tabId).captureTabId;
}

/** 抓取方式选中态（click 与切页恢复共用；按 tab 归属） */
function applyCaptureSelection(mode, tabId = panelTabId) {
  panelUiOf(tabId).captureMode = mode || null;
  if (!panelShows(tabId)) return;
  const map = { full: captureFullBtn, main: captureMainBtn, selection: captureSelectionBtn };
  for (const [m, btn] of Object.entries(map)) {
    if (btn) btn.classList.toggle('selected', m === panelUiOf(tabId).captureMode);
  }
}

/** 切 tab 前把只活在 DOM 里的两项（输入草稿、抓取方式选中态）落进该 tab 的槽位 */
function stashPanelUi(tabId) {
  const ui = panelUiOf(tabId);
  ui.qaDraft = qaInput ? (qaInput.value || '') : '';
  ui.captureMode = currentSelectedCaptureMode();
}

function currentSelectedCaptureMode() {
  for (const [mode, btn] of [['full', captureFullBtn], ['main', captureMainBtn], ['selection', captureSelectionBtn]]) {
    if (btn && btn.classList.contains('selected')) return mode;
  }
  return null;
}

/** 把某个 tab 自己的面板状态铺回 DOM（切 tab 时调用，必须在内容恢复之后——内容渲染会动徽章/按钮） */
function applyPanelUiState(tabId) {
  const ui = panelUiOf(tabId);
  currentCaptureTabId = ui.captureTabId;   // 「取消」/锚点跳转的目标 = 这个 tab 自己那次抓取的 tab
  summaryAbortCtrl = ui.aborts.summary || null; // 全局镜像一并换人（否则会拿着别的 tab 的 controller 去 abort）
  qaAbortCtrl = ui.aborts.qa || null;
  summaryLlmMs = ui.summaryLlmMs;
  applyCaptureSelection(ui.captureMode, tabId);
  if (qaInput) qaInput.value = ui.qaDraft || '';
  if (ui.shareUrl) showResult(ui.shareUrl); else hideResult();
  applyBusyDom(tabId);
  syncQaWebSearchBtn(tabId);
  for (const kind of PROG_KINDS) {
    renderBadgeDom(kind, tabId);
    renderProgDom(kind, tabId); // 取消按钮 / 失败详情盒 / 历史 / 运行中计时器（须晚于徽章文案）
  }
}

// 三个进度机的门面（保持既有调用点签名：begin/show/append/finalize/elapsed；owner 缺省 = 面板当前 tab）
function makeProgFacade(kind) {
  return {
    begin(tabId = panelTabId) { progBegin(kind, tabId); },
    show(text, tabId = panelTabId) { progShow(kind, text, tabId); },
    append(text, tabId = panelTabId) { progAppend(kind, text, tabId); },
    finalize(opts = {}, tabId = panelTabId) { progFinalize(kind, opts, tabId); },
    elapsed(tabId = panelTabId) { return progElapsed(kind, tabId); },
  };
}

var captureProg = makeProgFacade('capture');

var summaryProg = makeProgFacade('summary');

var qaProg = makeProgFacade('qa');

// 加载配置
async function loadConfig() {
  if (configCache) return configCache;
  try {
    const result = await chrome.storage.local.get(['serverUrl', 'includeImages', 'extractionMethod', 'authToken', 'authUsername']);
    return result;
  } catch (error) {
    console.error('Load config error:', error);
    return {};
  }
}
