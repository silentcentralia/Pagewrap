/**
 * popup-capture.js — 抓取流程与预览：三模式抓取、进度上报、缩略预览、live 锚点跳转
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
// 抓取页面内容（抓取 + 预览，不再自动上传；保存走 saveShare）
// 抓取是纯本地提取，不依赖服务器/登录配置（F29 起不再检测 serverUrl）。
// F57：本次抓取（及其进度、状态、结果）归属于**发起时面板展示的 tab**（ownerTabId）——
// 用户中途切走后，结果归档回那个 tab，绝不写进当前展示的别人面板。
async function capturePage(mode, opts = {}) {
  const config = configCache || await loadConfig();
  const ownerTabId = panelTabId; // 单 tab 模式（popup）恒为 null：不做归属判断
  if (isTabBusy('capture', ownerTabId)) return null;

  setTabBusy('capture', ownerTabId, true);
  showCaptureStatus('正在抓取页面...', 'loading', ownerTabId);
  setShareResult(ownerTabId, null); // 重新抓取：收起旧结果（底栏只在有分享结果时显示）
  applyCaptureSelection(mode, ownerTabId); // 点击即显示该抓取方式的选中态
  startCaptureProgress(mode, ownerTabId); // 重置并显示抓取进度区（内容 script 会分阶段上报）

  let progressPort = null;
  try {
    // 向 content script 发送消息
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab) {
      const msg = '抓取失败：无法获取当前标签页';
      appendCaptureHistory(msg, ownerTabId);
      finalizeCaptureProgress(msg, { failed: true }, ownerTabId);
      showCaptureStatus(msg, 'error', ownerTabId);
      return null;
    }
    setCaptureTabId(ownerTabId, tab.id); // 「取消」向这个 tab 的 content script 发 captureAbort（按 tab 归属）

    // X-02：优先建立单次 captureProgress Port 接收进度，避免每张图片经 runtime.sendMessage 广播唤醒后台 SW
    const slotTabId = ownerTabId != null ? ownerTabId : panelSlotTabId(tab.id);
    if (typeof chrome.tabs.connect === 'function') {
      try {
        progressPort = chrome.tabs.connect(tab.id, { name: 'captureProgress' });
        if (progressPort && progressPort.onMessage && typeof progressPort.onMessage.addListener === 'function') {
          progressPort.onMessage.addListener((msg) => {
            if (msg && msg.action === 'captureProgress') {
              handleCaptureProgress(msg.stage, msg.detail || {}, slotTabId);
            }
          });
        }
      } catch (_) {
        progressPort = null;
      }
    }

    // 发送抓取请求
    // includeImages：full 模式恒 true（自包含必须内嵌图片）；main/selection 跟随设置页「抓取设置 → 包含图片」
    // 的存储值（2026-09-24 从面板复选框移入设置页）；缺键回落 false（避免图片直入 5MB JSON 路径）。
    // method：主内容提取算法（readability 默认 / custom 自研），content.js 据此选路径。
    const response = await chrome.tabs.sendMessage(tab.id, {
      action: 'capture',
      mode: mode,
      includeImages: mode === 'full' ? true : (config.includeImages === true),
      method: (mode === 'main') ? (config.extractionMethod || 'readability') : undefined
    });

    if (!response || !response.success) {
      const msg = captureErrorText({ message: response?.error });
      appendCaptureHistory(msg, ownerTabId);
      finalizeCaptureProgress(msg, { failed: true }, ownerTabId);
      showCaptureStatus(msg, 'error', ownerTabId);
      setCaptureTabId(ownerTabId, null);
      return null;
    }

    // 抓取完成：先落「消息/进度/取消」的归属，再决定渲染还是归档——
    // response.data 带上 ownerTabId 章，后续摘要/问答/保存都以它为准判定归属。
    const data = response.data;
    data.ownerTabId = ownerTabId;
    data.mode = mode; // 供 saveShare 判断 full 模式走"拼外壳 + wrapped"，归档路径同样保留
    setCaptureTabId(ownerTabId, null);
    const doneText = '抓取完成 · 用时 ' + fmtMs(captureProg.elapsed(ownerTabId));
    appendCaptureHistory(doneText, ownerTabId);
    finalizeCaptureProgress(doneText, {}, ownerTabId);
    showCaptureStatus(doneText, 'success', ownerTabId);

    if (!panelShows(ownerTabId)) {
      // 用户已切到别的 tab：结果归回发起页的内容槽位（切回时由 sidepanel 恢复渲染），
      // 不碰当前面板的 currentCapture / 预览 / 按钮。
      if (typeof archiveCaptureToOrigin === 'function') archiveCaptureToOrigin(ownerTabId, data, doneText);
      return data;
    }

    // 填充渲染缩略预览（整体缩放，见 fitPreview）并启用保存与摘要
    // 视图渲染统一走 showCapturedContent（sidepanel 切页恢复也复用它，避免重复渲染逻辑）
    currentCapture = data; // 已含 ownerTabId 与 mode 章
    showCapturedContent({ autoExpand: opts.autoExpand !== false });
    return data;
  } catch (error) {
    console.error('Capture error:', error);
    const msg = captureErrorText(error);
    appendCaptureHistory(msg, ownerTabId);
    finalizeCaptureProgress(msg, { failed: true }, ownerTabId);
    showCaptureStatus(msg, 'error', ownerTabId);
    setCaptureTabId(ownerTabId, null);
    return null;
  } finally {
    if (progressPort) {
      try { progressPort.disconnect(); } catch (_) { /* tab 可能已关闭或内容脚本已断开 */ }
      progressPort = null;
    }
    setTabBusy('capture', ownerTabId, false);
  }
}

const CAPTURE_MODE_LABEL = { full: '完整页面', main: '主内容', selection: '选中内容' };

// 抓取按钮选中态（F33c）与它的按 tab 归属实现在 popup-core.js（applyCaptureSelection）。

// 清空预览 iframe，释放旧 tab 的 DOM 与解码图片（U-04）
function clearPreviewFrame() {
  pendingPreviewCapture = null;
  if (!previewFrame) return;
  previewFrame.onload = null;
  previewFrame.removeAttribute('srcdoc');
}

// 立即渲染预览 iframe（注入原站 base 防侧栏 base 污染）
function renderPreviewFrame(c) {
  pendingPreviewCapture = null;
  const html = injectPreviewBase(c.html, c.url) || '';
  previewPane.style.display = 'block';
  if (html) {
    previewInfo.textContent = '渲染中…';
    previewFrame.onload = fitPreview;
    previewFrame.srcdoc = html;
  } else {
    previewFrame.onload = null;
    previewFrame.removeAttribute('srcdoc');
    previewInfo.textContent = '（无 HTML 内容）';
  }
}

// 惰性预览落地（U-04）：由展开 #captureBody 触发，仅在仍有未渲染的当前抓取时写入 previewFrame.srcdoc
function hydratePendingPreview() {
  if (!pendingPreviewCapture || pendingPreviewCapture !== window.currentCapture) {
    pendingPreviewCapture = null;
    return false;
  }
  renderPreviewFrame(pendingPreviewCapture);
  return true;
}

// 渲染 currentCapture 到面板：填预览 svg/doc（注入原站 base 防侧栏 base 污染）、开保存/摘要按钮、
// 显示摘要栏并渲染 currentSummary（若有）。capturePage 成功与 sidepanel 切页恢复共用，保证两条路径渲染一致。
function showCapturedContent(opts = {}) {
  if (!window.currentCapture) return;
  const c = window.currentCapture;
  if (c.mode) applyCaptureSelection(c.mode); // 恢复对应抓取按钮的选中态（正常抓取与侧栏切页恢复共用）
  // srcdoc iframe 的 base URL 继承侧栏页（chrome-extension://<id>/sidepanel.html）：抓取内容里的
  // 相对链接/资源会被解析到扩展页——点 #/空/相对链接会导航进侧栏页（预览里嵌套一个侧栏），
  // 相对图片/样式解析到扩展页 404。预览前注入页面原始 URL 为 <base>，相对资源按原站解析。
  // U-04：切回已展开摘要/问答卡的 tab 时（opts.deferPreview=true）延后赋值 previewFrame.srcdoc，
  // 等用户真正展开「网页抓取」再渲染（并立即清空旧 tab 的 iframe 释放内存）。
  if (opts.deferPreview) {
    clearPreviewFrame();
    pendingPreviewCapture = c;
    previewPane.style.display = 'block';
    previewInfo.textContent = c.html ? '' : '（无 HTML 内容）';
  } else {
    renderPreviewFrame(c);
  }
  // 「保存并生成链接」顶部常驻（2026-09-20 改版）：不再随抓取才出现/禁用，点击守卫在 saveShare 内。
  // 按钮文案/禁用态与摘要/提问按钮的状态由 applyBusyDom（本 tab 的忙标记 + 有无抓取）统一推得——
  // 这样切页恢复与「上传中切走再切回」都能拿到正确态，不残留「正在上传…」。
  applyBusyDom(panelTabId);
  // 回结果前的 DOM 视图（结果链接按 tab 归属存在 UI 槽位里，切页恢复时由 applyPanelUiState 重新铺回）。
  // #bottomBar 自 2026-09-25 起只剩空占位（打开/复制链接已移入顶栏、问答输入坞在容器 flex 流里沉底），
  // 故这里不再需要任何底部留白补偿。
  window.currentShareUrl = null;
  resultLink.classList.remove('show');
  bottomBar.style.display = 'none';
  // 摘要卡稳态（F58）：已有摘要 → 可折叠并渲染摘要正文；这份抓取的摘要在生成中 → 保持可折叠 +
  // 正文区生成中占位（否则切回本 tab 时展开项会因「空 body」守卫丢掉）；两者都没有 → 清空正文、
  // 退回不可折叠（顺带清掉别的 tab 遗留的摘要/占位节点）。
  renderSummaryFrame();
  renderFieldChips(); // F39 字段快捷选择：抓取后渲染设置页字段按钮（异步加载 LLM 配置，失败自动隐藏）
  // 网页问答（F37）：问答属于当前抓取对象（场景令牌）。重抓取 = 新对象 → 开新会话（旧对话上下文已过期）；
  // 侧栏切页恢复 = 缓存里的 qa.sceneCapture 与 currentCapture 同对象 → 恢复对话。popup 单页场景恒走前者。
  // 问答卡片显隐由 renderQaTurns 统一控制（「合并」改造四轮：输入框并入卡片，抓取后常显）
  if (window.currentQa && window.currentQa.sceneCapture === c) {
    renderQaTurns();
  } else {
    window.currentQa = null;
    renderQaTurns();
  }
  // 抓取完成 → 「抓取的网页」可折叠（箭头出现）并自动展开为唯一展开项（其他 frame 收起）。
  // 放在末尾：本函数前面的 renderQaTurns 可能（切页恢复有历史时）展开问答，最终以抓取 frame 为准。
  setFrameCollapsible(captureHeader, true);
  if (opts.autoExpand !== false) expandFrame(captureHeader);
}

// 抓取开始：清空上轮历史、启动"已等待 Ns"计时、显示「取消」按钮（在状态栏内）；失败详情盒默认隐藏
function startCaptureProgress(mode, tabId = panelTabId) {
  captureProg.begin(tabId);
  captureProg.append('开始抓取 · ' + (CAPTURE_MODE_LABEL[mode] || mode) + '', tabId);
  captureProg.show('正在序列化页面…', tabId);
}

// 阶段分发：content script 经 runtime.onMessage 的 captureProgress 上报。
// tabId 由调用方从 sender.tab.id 取（并已归一成槽位键）：进度只写它自己的 tab。
function handleCaptureProgress(stage, detail = {}, tabId = panelTabId) {
  switch (stage) {
    case 'serialize':
      showCaptureProgress('序列化页面 DOM…', tabId);
      appendCaptureHistory('序列化页面 DOM…', tabId);
      break;
    case 'styles':
      if (detail.total > 0) {
        showCaptureProgress(`内联样式表 ${detail.done}/${detail.total}`, tabId);
        appendCaptureHistory(`内联样式表 ${detail.done}/${detail.total}`, tabId);
      }
      break;
    case 'images':
      if (detail.total > 0) {
        showCaptureProgress(`内嵌图片 ${detail.done}/${detail.total}`, tabId);
        appendCaptureHistory(`内嵌图片 ${detail.done}/${detail.total}`, tabId);
      }
      break;
    case 'postprocess':
      showCaptureProgress('剥脚本/修正布局…', tabId);
      appendCaptureHistory('剥脚本/修正布局…', tabId);
      break;
    case 'sanitize':
      showCaptureProgress('消毒 HTML…', tabId);
      appendCaptureHistory('消毒 HTML…', tabId);
      break;
    case 'done':
      appendCaptureHistory('抓取完成', tabId);
      break;
  }
}

// 详细状态 + 等待时间直接写进抓取状态栏（与状态栏合并，不再单独显示进度盒）；计时器只在首次调用起一次
// （实现在 popup-core.js 的 progress 段）
function showCaptureProgress(text, tabId = panelTabId) { captureProg.show(text, tabId); }

function appendCaptureHistory(text, tabId = panelTabId) { captureProg.append(text, tabId); }

// 抓取结束：停计时、隐藏「取消」；成功态隐藏失败详情盒，失败态（opts.failed）展示（阶段日志）
function finalizeCaptureProgress(finalText, opts = {}, tabId = panelTabId) { captureProg.finalize(opts, tabId); }

// 抓取失败分类：取消 / 通信失败 / 其余

// 抓取失败分类：取消 / 通信失败 / 其余
function captureErrorText(e) {
  const m = (e && (e.message || e)) || '';
  if (/已取消/.test(m)) return '抓取已取消';
  if (/Failed to fetch|fetch failed|Load failed|NetworkError|net::ERR|network|Receiving end does not exist/i.test(m)) return '抓取失败：无法与页面通信（页面可能已关闭/跳转）';
  return '抓取失败: ' + m;
}

// 预览 base 修正：srcdoc iframe 的 base URL 继承侧栏页（chrome-extension://<id>/sidepanel.html），
// 抓取内容里的相对链接/资源会被错误解析到扩展页（点 #/空链接导航进侧栏页 → 预览嵌套侧栏；
// 相对图片/样式解析到扩展页 404 → 奇怪渲染）。注入页面原始 URL 为 <base>，相对资源按原站解析。
// 页面自带 <base>（如 CDN 基准）时保留原样不覆盖。只作用于预览 srcdoc，不影响保存用的 currentCapture.html。
function injectPreviewBase(html, pageUrl) {
  if (!html || !pageUrl) return html;
  // U-04 快路径：仅扫描文档头部（至多前 64KB，若有 </head> 则截到 </head> 之前），
  // 避免对 48MB 内嵌图整页 HTML 做全文正则扫描。
  const headChunk = html.slice(0, 65536);
  const headClose = /<\/head\s*>/i.exec(headChunk);
  const headPart = headClose ? headChunk.slice(0, headClose.index) : headChunk;
  // 页面已有带 href 的 <base>（可能是比页面 URL 更准的 CDN 基准）→ 保留原样不覆盖；
  // 无 href 的 <base target=...> 不影响 URL 解析，仍注入我们的 base。
  if (/<base\b[^>]*\bhref\s*=/i.test(headPart)) return html;
  const headOpen = /<head(?:\s[^>]*)?>/i.exec(headPart);
  if (!headOpen) return html;
  const insertAt = headOpen.index + headOpen[0].length;
  return html.slice(0, insertAt) + `<base href="${esc(pageUrl)}">` + html.slice(insertAt);
}

// 渲染预览 —— 桌面宽结构视图（popup 阶段形式，2026-08-21 折返）。
// iframe 视口恒为 1280 桌面宽，抓取页按真实桌面布局渲染（html/body 铺满 1280，
// 各栏按原设计分布），再整体等比缩放铺满预览宽。目的看**结构与完整性**，不要求读字。
// 不用 reflow 到预览宽——窄视口下字体/结构失真，且整页变超高。
// 只作用于渲染层（改 iframe 内文档，不改 srcdoc 字符串/保存内容）：
//   ① 抵消 min-height:100vh / height:100% —— 否则页面高度随 iframe 高度疯涨 → 预览结尾大段空白
//   ② 去掉 Next.js fill 图 absolutely+height:100%+width:100% 签名 —— 剥脚本后不再巨幅上下拉伸
//   ③ 两段视口：先 1280 量内容自身宽(body 宽)，若比 1280 窄（如 buildArticleHtml 的 max-width:800
//      文章）收窄视口 → 内容铺满，不再左右大段空白。
// 结构：previewWrap > previewScaler(缩放后视觉尺寸) > iframe(内容尺寸 + transform scale)。
function fitPreview() {
  try {
    const doc = previewFrame.contentDocument;
    if (!doc || !doc.documentElement) { previewInfo.textContent = '预览不可用'; return; }
    const availW = Math.max(previewWrap.clientWidth, 1);

    // ① 抵消 min-height:100vh（仅渲染层；幂等按 id 判定）
    if (doc.head && typeof doc.createElement === 'function' && !doc.getElementById('wsPreviewNeutralize')) {
      const st = doc.createElement('style');
      st.id = 'wsPreviewNeutralize';
      st.textContent = 'html,body{min-height:0!important;height:auto!important}';
      doc.head.appendChild(st);
    }
    // ② fill 图去拉伸（与 content.js deFillImages 同效果，保留 width:100% 防脱流）
    if (typeof doc.querySelectorAll === 'function') {
      for (const img of Array.from(doc.querySelectorAll('img'))) {
        const style = img.getAttribute('style') || '';
        if (!/position:\s*absolute/i.test(style) || !/height:\s*100%/i.test(style)) continue;
        const kept = style.split(';').map(s => s.trim()).filter(Boolean)
          .filter(p => !/^(position|left|top|right|bottom|height)\s*:/.test(p));
        if (kept.length) img.setAttribute('style', kept.join(';')); else img.removeAttribute('style');
      }
    }
    // ④ 主内容去内层栏宽留白（knowable 类）：站点 inline `max-width:…;margin:0 auto` 容器让正文在
    //    body 内居中成窄列 → 左右大段空白。仅主内容（清理解析的正文，无站点侧栏/导航需保留真实布局），
    //    全页结构视图不受影响。文本块强制铺满 body，媒体/表格/代码保持居中。
    if (currentCapture && currentCapture.mode === 'main' && typeof doc.createElement === 'function' && !doc.getElementById('wsPreviewFullWidth')) {
      const sty = doc.createElement('style');
      sty.id = 'wsPreviewFullWidth';
      sty.textContent =
        'div,section,article,main,p,ul,ol,li,blockquote,figure,h1,h2,h3,h4,h5{' +
        'max-width:none!important;margin-left:0!important;margin-right:0!important}' +
        'img,video,svg,canvas,iframe{display:block;margin-left:auto!important;margin-right:auto!important}';
      doc.head.appendChild(sty);
    }

    // ③ 两段视口：先按 1280 量内容自身宽，收窄到内容宽 → 内容铺满（节约左右空白）
    // 先归零 iframe 高度再量：scrollHeight 恒 ≥ 视口高，若沿用上次的 height 会虚高（结尾大段空白）
    previewFrame.style.height = '0px';
    previewFrame.style.width = '1280px';
    let bodyW = 1280;
    if (doc.body && typeof doc.body.getBoundingClientRect === 'function') {
      const r = doc.body.getBoundingClientRect();
      if (r && r.width > 0) bodyW = r.width;
    }
    previewFrame.style.width = bodyW + 'px';
    const pageW = Math.max(doc.documentElement.scrollWidth, 1);
    const pageH = Math.max(doc.documentElement.scrollHeight, 1);
    const scale = availW / pageW;
    const sw = Math.round(pageW * scale), sh = Math.round(pageH * scale);
    previewScaler.style.width = sw + 'px';
    previewScaler.style.height = sh + 'px';
    previewFrame.style.width = pageW + 'px';
    previewFrame.style.height = pageH + 'px';
    previewFrame.style.transform = 'scale(' + scale + ')';
    previewWrap.style.height = sh + 'px';
    previewInfo.textContent = '缩放 ' + Math.round(scale * 100) + '% · ' + pageW + '×' + pageH + 'px';
  } catch (e) {
    previewInfo.textContent = '预览渲染失败';
  }
}

// 跳浏览器当前标签页正文（F36 用户实测反馈：要跳的是正在读的页面）。
// 发 {action:'jumpToAnchor', id, text, candidates} 给抓取所在 tab 的 content script——按抓取时的**原文
// 文本**在 live DOM 匹配（大纲标题/小结是译文，不用于匹配；ws-par- 段落锚点匹配段落块），源页自带 id
// 的锚点则直接按 id 命中（见 resolveLiveAnchor）。
// candidates = 候选链：被点的那个锚点排第一，其后是它在面板大纲里的后继页内锚点——被点目标解析不到时
// 落到该死小节里第一个能解析的锚点（与分享页 ANCHOR_SCRIPT 的向后兜底同语义）；此前清单外 id 直接
// 不发消息 → 点了毫无反应（用户实测的诉求）。
// 任何失败（内容脚本版本旧没有 handler、tab 已关闭/导航、整条链都匹配不到）→ 返回 false，
// 调用方不做事（2026-09-15 用户裁定取消预览回落）。
async function jumpLiveTabToAnchor(id, candidates) {
  try {
    if (!currentCapture) return false;
    // 清单 = 标题锚点 + 段落锚点（F36 迭代三）：大纲小结链的是段落锚点，一样走 live 匹配
    const list = (currentCapture.headings || []).concat(currentCapture.paragraphs || []);
    const hd = list.find((x) => x.id === id);
    const chain = (Array.isArray(candidates) && candidates.length) ? candidates : (hd ? [{ id: hd.id, text: hd.text }] : []);
    if (!chain.length) return false; // 清单外 id 且拿不到候选链：live 匹配无依据
    let tabId = currentCaptureTabId;
    if (tabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab && tab.id;
    }
    if (tabId == null) return false;
    const resp = await chrome.tabs.sendMessage(tabId, {
      action: 'jumpToAnchor', id, text: hd ? hd.text : undefined, candidates: chain,
    });
    return !!(resp && resp.ok);
  } catch (_) {
    return false; // 无 tabs 权限环境（测试）/消息无人接收（lastError）等一律按失败处理（无反应）
  }
}

// 面板锚点候选链（F36 修复轮）：从被点链接开始、按大纲文档序收集页内锚点（去重、上限 12 条），
// 每条尽量带上抓取清单里的原文文本（清单外 id 没有文本 → 只能让 content script 试 id 命中）。
// 为什么需要：模型偶尔给出清单外/不存在的锚点 id，或页面改版后文本匹配不上——此前这类锚点点了
// 完全没反应，而分享页早已有「向后找第一个可解析锚点」兜底（两侧行为向同一个语义对齐）。
function collectAnchorCandidates(startAnchor, limit) {
  const out = [];
  const total = limit || 12;
  const list = (window.currentCapture && (window.currentCapture.headings || []).concat(window.currentCapture.paragraphs || [])) || [];
  const seen = new Set();
  let started = false;
  for (const a of summaryFields.querySelectorAll('a[href^="#"]')) {
    if (!started) {
      if (a !== startAnchor) continue;
      started = true;
    }
    let id;
    try { id = decodeURIComponent((a.getAttribute('href') || '').slice(1)); } catch (_) { continue; }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const hd = list.find((x) => x.id === id);
    out.push(hd ? { id, text: hd.text } : { id });
    if (out.length >= total) break;
  }
  return out;
}
