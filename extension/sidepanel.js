/**
 * Side Panel Script - 侧栏粘合层（Chrome sidePanel / Firefox sidebar_action 共用）
 *
 * 侧栏复用面板脚本组的全部抓取/摘要/保存/渲染逻辑（sidepanel.html 先加载 popup-core/render/capture/share/summary/qa/shell，
 * 再加载本文件；清单见 extension/modules.json）。
 * 该组里顶层 `function` 声明（showCaptureStatus/showSummaryStatus/hideResult/renderAccountState/...）与 `var`
 * 状态（currentCapture/currentSummary）都挂在 window 上，本文件直接读写作同一份状态。
 *
 * 侧栏是窗口级常驻页面（Firefox sidebar_action 无 per-tab，Chrome sidePanel 这里也统一用窗口级单实例），
 * 所以必须监听 tab 切换（onActivated），把侧栏内容同步到当前标签页。
 *
 * 状态归属（F57，2026-09-28）：侧栏只有一个面板 DOM，但**状态按 tab 分开存**——
 *   ① 内容（抓取/摘要/问答/字段勾选/展开的卡片）：本文件的 tabCache（会话内存级，LRU ≤10 / 40MB 双预算），
 *      切走再切回按 tabId 恢复；「黏滞」——内容随捕获时刻定格，页面在该 tab 内后续导航不自动清空；
 *   ② UI 状态（状态徽章/进度计时/取消归属/抓取方式选中态/输入草稿/按钮禁用态/结果链接）：
 *      popup-core.js 的 panelUiTabs（体积极小，与内容缓存分开，不被字节预算挤掉）；
 *   ③ 切换时先 stash 旧 tab、切完 panelTabId 后把新 tab 的状态铺回 DOM（applyPanelUiState）。
 * 于是「tab A 的抓取/摘要/上传还在跑」时切到 tab B，进度与结果也只会落到 A 的槽位，不会写进 B 的面板。
 * 关闭标签页即丢弃该 tab 的全部状态（onRemoved）；侧栏关闭也一并清空（不持久化大文件）。
 */

// 侧栏当前展示的标签页 id 与所属窗口 id。加载时初始化为活动 tab，后续 onActivated 据此判断是否切换。
// 同步更新 lastTabId 后再做切换逻辑，避免快速切 tab 时读到旧值。
let lastTabId = null;
let myWindowId = null;

// per-tab 会话内存缓存：tabId → { url, capture, summary, qa, fieldSel, accordion }。LRU，上限淘汰最旧。
const tabCache = new Map();
const CACHE_MAX_TABS = 10;
// 缓存总字节预算：完整页抓取（含 base64 内嵌图）单条可达 ~48MB，若只按条数(LRU)无脑缓存 10 条，
// 会让「常驻窗口级」侧栏在会话里长期持有数百 MB 整页抓取 → 浏览器整体内存压力拖慢全部页面。
// 故按【条数上限 + 字节预算】双重逐出最旧；字节预算是近似信号（base64/HTML 多为 ASCII，length≈字节）。
const CACHE_MAX_BYTES = 40 * 1024 * 1024;

// 已被关闭的 tab：其异步任务（抓取/摘要/上传）迟到时不再为它建缓存条目（否则关了 tab 还在占内存）
const closedTabIds = new Set();
const CLOSED_TAB_IDS_MAX = 500;

// 近似字节：抓取 HTML/文本 + 摘要 JSON + 问答各轮文本长度（U-01：绝不 JSON.stringify(e.qa)，
// 否则会把 qa.sceneCapture 里的 48MB 抓取对象再序列化一遍造成卡顿与双倍计量）
function entryBytes(e) {
  const capLen = e.capture ? (e.capture.html || '').length + (e.capture.text || '').length : 0;
  let qaLen = 0;
  if (e.qa && Array.isArray(e.qa.conversations)) {
    for (const conv of e.qa.conversations) {
      if (!conv || !Array.isArray(conv.turns)) continue;
      for (const t of conv.turns) {
        if (!t) continue;
        qaLen += (t.q ? t.q.length : 0) + (t.a ? t.a.length : 0);
      }
    }
  }
  return capLen
    + (e.summary ? JSON.stringify(e.summary).length : 0)
    + qaLen
    + (e.fieldSel ? JSON.stringify(e.fieldSel).length : 0) // F39 字段快捷选择（per-tab，体积可忽略）
    + (e.accordion ? e.accordion.length : 0); // 该 tab 上次展开的是哪张卡（F53 折叠状态，几个字节）
}

function emptyTabEntry(url = null) {
  return { url, capture: null, summary: null, qa: null, fieldSel: null, accordion: null, _bytes: 0 };
}

// 写入（或新建）某 tab 的缓存条目并按 MRU 排序 + 双重逐出（超条数 或 超字节预算 → 删头 = 最旧）
// U-01：单条超大抓取（>40MB）且 tabCache.size === 1 时绝不自我逐出刚刚写入的条目。
function storeTabEntry(tabId, entry) {
  if (closedTabIds.has(tabId)) return; // 已关闭的 tab：不留条目
  entry._bytes = entryBytes(entry);
  if (tabCache.has(tabId)) tabCache.delete(tabId);
  tabCache.set(tabId, entry);
  let total = 0;
  for (const e of tabCache.values()) total += e._bytes;
  while (tabCache.size > CACHE_MAX_TABS || (total > CACHE_MAX_BYTES && tabCache.size > 1)) {
    const oldestKey = tabCache.keys().next().value;
    total -= tabCache.get(oldestKey)._bytes;
    tabCache.delete(oldestKey);
    // 内容被逐出 = 该 tab 的会话状态被回收：它的 UI 烟雾（徽章/进度）也一并丢掉，
    // 否则切回去会看到「抓取完成」却没有预览（面板与实际内容不自洽）
    dropPanelUiState(oldestKey);
  }
}

// 把当前面板的抓取+摘要+问答存进指定 tab 的缓存（离开该 tab 时调用）。url 存捕获时刻值作元数据。
function cacheTab(tabId, url) {
  const entry = emptyTabEntry(url);
  entry.capture = window.currentCapture;
  entry.summary = window.currentSummary;
  // 该 tab 的问答状态（F37）：{ sceneCapture, conversations:[{sessionId,turns}], activeIndex }，切回时恢复
  entry.qa = window.currentQa || null;
  // F39 该 tab 的字段快捷选择（null = 跟随设置页 enabled），切回时恢复
  entry.fieldSel = window.currentFieldSel || null;
  // 该 tab 上次展开的是哪一张卡（标题栏 id；null = 当时全收起）。切回时原样恢复，
  // 不再被 showCapturedContent 里的 expandFrame(captureHeader) 重置成「总是网页抓取」（2026-09-25 用户反馈）。
  entry.accordion = typeof window.currentExpandedFrameId === 'function' ? window.currentExpandedFrameId() : null;
  storeTabEntry(tabId, entry);
}

// 抓取完成时面板已切走（F57）：结果归档回发起 tab 的内容槽位（没有条目就新建），
// 切回该 tab 时由下面的恢复分支渲染。statusText 已由 capturePage 写进该 tab 的 UI 槽位。
function archiveCaptureToOrigin(tabId, capture, statusText) {
  if (closedTabIds.has(tabId)) return false;
  const entry = tabCache.get(tabId) || emptyTabEntry(capture ? capture.url || null : null);
  entry.capture = capture;
  entry.url = (capture && capture.url) || entry.url;
  // 抓取结果是新的场景令牌：旧摘要/问答的上下文已过期（与新抓取落地时的语义一致）
  entry.summary = null;
  entry.qa = null;
  entry.accordion = 'captureHeader';
  storeTabEntry(tabId, entry);
  return true;
}

/** 测试/诊断用：某 tab 的缓存条目（不改动 LRU） */
function tabCacheEntry(tabId) { return tabCache.get(tabId) || null; }

// 摘要并发守卫（popup-summary.js 委托）：异步 LLM 结果返回时若发现「场景已切换」（面板不再展示发起摘要那一页），
// 不能把结果写进当前全局 currentSummary（会串到别人的页面上、原页摘要丢失），而要归档回「发起页」持有的缓存条目。
// 按 capture 对象身份匹配：cacheTab 存储的 capture 与 currentCapture 是同一对象引用，可稳定命中。
// 命中则补写 summary 并按 entryBytes 同口径重算 _bytes（该条快照时 summary 可能还是 null）；
// 未命中（页面已导航 / 缓存被逐出 / tab 已关闭）→ 丢弃随时间失效的结果。
function archiveSummaryToOrigin(capture, summary) {
  for (const [tabId, e] of tabCache) {
    if (e.capture === capture) {
      e.summary = summary;
      storeTabEntry(tabId, e); // 重新排序 + 重算字节（保留原 key 的其余字段）
      return true;
    }
  }
  return false;
}

// 问答并发守卫（popup-qa.js askQa 委托，F37）：流式回答完成时场景已切换 → 整个会话对象归档回发起页的
// 缓存条目（qa 对象里 sceneCapture === capture 的条目）。按 capture 对象身份匹配，未命中 → 丢弃。
function archiveQaToOrigin(capture, qa) {
  for (const [tabId, e] of tabCache) {
    if (e.capture === capture) {
      e.qa = qa;
      storeTabEntry(tabId, e);
      return true;
    }
  }
  return false;
}

// 只读访问器（测试断言 LRU 淘汰用）：返回当前缓存条数。
function tabCacheSize() { return tabCache.size; }

// 清空面板 DOM 与状态（回到「就绪」态）。仅操作 DOM 与 window 上面板脚本组暴露的状态（popup-core.js 的 DOM/状态引用）。
// 切到"无缓存"的 tab 时调用（防串页误存——每个 tab 的槽位只放它自己的内容）。
// F57：这里**不动该 tab 的 UI 槽位**（徽章/草稿/选中态是它自己的，切回来要原样复现）；
// 只在它从未有过抓取状态时给一句通用提示。
function resetPanelForNewTab() {
  window.currentCapture = null;
  window.currentSummary = null;
  window.currentQa = null; // 每个 tab 只有自己的对话（F37）：无缓存 tab 一并清问答
  window.currentFieldSel = null; // F39 无缓存 tab 字段选择回默认（下次抓取渲染时跟随设置页 enabled）

  const setDisplay = (id, v) => { const el = document.getElementById(id); if (el) el.style.display = v; };
  setDisplay('previewPane', 'none');
  // U-04：清空 previewFrame 的 onload 与 srcdoc，让未抓取/已关闭 tab 立即释放旧 iframe DOM 与解码图片
  if (typeof window.clearPreviewFrame === 'function') {
    window.clearPreviewFrame();
  } else {
    const pf = document.getElementById('previewFrame');
    if (pf) { pf.onload = null; pf.removeAttribute('srcdoc'); }
  }
  setDisplay('fieldQuick', 'none'); // F39 字段快捷选择随摘要一并隐藏
  // 保存/摘要/提问按钮在未抓取态均保持可点击（摘要/提问会自动按主要内容抓取；禁用态统一由 applyBusyDom 决定）

  const summaryFields = document.getElementById('summaryFields');
  if (summaryFields) summaryFields.innerHTML = '';
  const fieldChips = document.getElementById('fieldChips');
  if (fieldChips) fieldChips.innerHTML = ''; // 字段按钮随内容清掉（否则旧 tab 的按钮会隐性留在隐藏容器里）
  const qaMessages = document.getElementById('qaMessages');
  if (qaMessages) qaMessages.innerHTML = '';
  const qaInfoEl = document.getElementById('qaInfo');
  if (qaInfoEl) qaInfoEl.textContent = '';
  // 三个 frame 同屏常显（2026-09-23）：切到无缓存 tab 只清「内容」并收起折叠体，不隐藏整张卡片——
  // 控件区（.acc-static）本就不可折叠，标题栏 + 控件留在原地，箭头回到隐藏态（无可折叠内容）。
  if (typeof window.setFrameCollapsible === 'function') {
    for (const id of ['captureHeader', 'summaryHeader', 'qaHeader']) {
      const el = document.getElementById(id);
      if (el) window.setFrameCollapsible(el, false, { animate: false });
    }
  }

  if (typeof window.hideResult === 'function') window.hideResult();
  // 只有从来没抓取过（没有自己的状态徽章）才提示「页面已切换」——否则显示它自己的最后一次状态更准
  if (!panelUiOf(panelTabId).badges.capture) showCaptureStatus('页面已切换，请重新抓取当前页面');
}

// 切到某个 tab（onActivated）。顺序：stash 旧 tab（DOM-only 的两项 + 内容入缓存）→ 停计时器 →
// 换 panelTabId → 恢复该 tab 的内容（或空白就绪态）→ 铺回该 tab 自己的 UI 状态。
function activatePanelTab(tabId) {
  const prev = lastTabId;
  lastTabId = tabId; // 同步更新：快速切 tab 时后续事件读到最新 lastTabId
  if (prev !== null && prev === tabId) return; // 同 tab，无切换

  // 离开旧 tab：把只活在 DOM 里的两项（输入草稿 / 抓取方式选中态）落进它的槽位，
  // 再把面板内容存进它自己的缓存（按 tabId 归属，供切回恢复）。url 存捕获时刻值作元数据。
  if (prev !== null) {
    stashPanelUi(prev);
    if (window.currentCapture) cacheTab(prev, window.currentCapture.url || null);
  }
  // 旧 tab 的「已等待 Ns」计时停掉：时间留在它槽位的 startMs 里，切回时接着算
  stopAllProgTickers();
  panelTabId = tabId;

  // 目标 tab：按 tabId 恢复该标签页自己的抓取+摘要+问答。「黏滞」——不因页面在该 tab 内导航而清空；
  // 页面已变时是否重抓/重总结由用户决定。无缓存（或缓存里没有内容）→ 回到空白就绪态。
  const entry = tabCache.get(tabId);
  if (entry && entry.capture) {
    window.currentCapture = entry.capture;
    window.currentSummary = entry.summary;
    window.currentQa = entry.qa || null; // 恢复该 tab 自己的问答对话（F37）——showCapturedContent 内按场景令牌重渲染
    window.currentFieldSel = entry.fieldSel || null; // F39 恢复该 tab 自己的字段勾选（showCapturedContent → renderFieldChips 渲染）
    // U-04：若该 tab 上次展开的不是「网页抓取」，延后渲染 previewFrame.srcdoc（展开抓取卡时再填）；
    // 同时 autoExpand:false + restoreExpandedFrame(animate:false) 避免切 tab 触发两次 FLIP 动画。
    const deferPreview = entry.accordion !== 'captureHeader';
    if (typeof window.showCapturedContent === 'function') {
      window.showCapturedContent({ autoExpand: false, deferPreview });
    }
    if (typeof window.restoreExpandedFrame === 'function') {
      window.restoreExpandedFrame(entry.accordion, { animate: false });
    }
    // 该 tab 离开时没有留下任何抓取状态徽章（例如内容由直接改状态的路径写入）→ 给一句恢复提示。
    // 有自己徽章的（「抓取完成 · 用时 …」等）保持它自己的文案不被覆盖。
    if (!panelUiOf(tabId).badges.capture) showCaptureStatus('已恢复此页上次的抓取与摘要', 'success', tabId);
  } else {
    resetPanelForNewTab();
  }
  // 该 tab 自己的徽章 / 进度与计时 / 取消按钮 / 抓取方式选中态 / 输入草稿 / 按钮禁用态 / 结果链接 / 取消目标。
  // 必须放在内容渲染之后：内容渲染会改动按钮与折叠状态。
  applyPanelUiState(tabId);
}

// 监听 tab 切换，把侧栏内容同步到当前标签页；切回某 tab 时恢复它自己的内容与 UI 状态。
async function initTabSync() {
  // 初始化 lastTabId / panelTabId / myWindowId 为当前窗口的活动 tab，确保「首次加载后切走再切回」也能正确判断，
  // 且只响应本窗口内的标签切换（U-04：忽略其他窗口的 onActivated）。
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      lastTabId = tab.id;
      panelTabId = tab.id;
      if (tab.windowId != null) myWindowId = tab.windowId;
    }
    if (myWindowId == null && chrome.windows && typeof chrome.windows.getCurrent === 'function') {
      const win = await chrome.windows.getCurrent();
      if (win && win.id != null) myWindowId = win.id;
    }
  } catch (_) { /* 查询失败静默：onActivated 兜底会在下次切换时重置 */ }

  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener((info) => {
      if (!info) return;
      if (myWindowId != null && info.windowId != null && info.windowId !== myWindowId) return;
      activatePanelTab(info.tabId);
    });
  }
  // 关闭标签页即丢弃它的内容缓存与 UI 状态（会话内存级；也避免它迟到的异步结果重新建条目）
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      closedTabIds.add(tabId);
      while (closedTabIds.size > CLOSED_TAB_IDS_MAX) {
        closedTabIds.delete(closedTabIds.values().next().value);
      }
      tabCache.delete(tabId);
      dropPanelUiState(tabId);
      if (lastTabId === tabId) lastTabId = null; // 避免下次切 tab 时把已关闭的 tab 当「旧 tab」缓存回去
    });
  }
  // 不再监听 onUpdated：不响应活动页导航自动重置。捕获内容黏滞在捕获时刻；用户导航后自行决定是否重抓。
}

initTabSync();
