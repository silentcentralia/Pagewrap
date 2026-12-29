/**
 * popup-share.js — 保存与结果：上传分享、状态栏、结果链接、复制、账户态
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
// 保存并生成链接：全模式统一拼装成品单 HTML 后按白名单字段上传到 POST /api/upload（不携带 headings/paragraphs）
// 分享部分需自建服务器地址 + 管理员登录（F29 起抓取/摘要已不依赖服务器）。
async function saveShare() {
  if (!currentCapture) {
    showCaptureStatus('请先抓取内容', 'error');
    return;
  }
  const ownerTabId = captureOwnerTabId(currentCapture);
  if (isTabBusy('upload', ownerTabId)) return;
  await loadConfig();
  const serverUrl = effectiveServerUrl();
  if (!serverUrl) {
    showCaptureStatus('请先在设置页填写分享服务地址', 'error', ownerTabId);
    chrome.runtime.openOptionsPage();
    return;
  }
  setTabBusy('upload', ownerTabId, true);
  let uploadResult;
  try {
    const qaJson = buildQaJson();
    const wrappedHtml = assembleFullShareHtml(
      currentCapture.html,
      currentCapture.meta,
      currentSummary,
      currentCapture.title,
      qaJson
    );
    const data = {
      title: currentCapture.title,
      url: currentCapture.url,
      meta: currentCapture.meta,
      summaryJson: currentSummary,
      wrapped: true,
      html: wrappedHtml
    };
    uploadResult = await uploadToServer(data, serverUrl);
  } finally {
    setTabBusy('upload', ownerTabId, false);
  }
  if (!uploadResult || !uploadResult.success) {
    if (uploadResult && uploadResult.authExpired) {
      await handleAuthExpired(ownerTabId);
      return;
    }
    showCaptureStatus((uploadResult && uploadResult.error) || '上传失败', 'error', ownerTabId);
    return;
  }
  if (!uploadResult.data || !uploadResult.data.shareUrl) {
    showCaptureStatus('上传失败：服务端未返回分享链接', 'error', ownerTabId);
    return;
  }
  setShareResult(ownerTabId, uploadResult.data.shareUrl);
}

// 上传到服务器 - 通过 background 处理
async function uploadToServer(data, serverUrl) {
  try {
    const config = configCache || await loadConfig();
    const response = await chrome.runtime.sendMessage({
      action: 'uploadContent',
      data: data,
      serverUrl: serverUrl,
      token: config.authToken || null
    });
    return response || { success: false, error: '无响应' };
  } catch (error) {
    console.error('Upload error:', error);
    return { success: false, error: error.message };
  }
}

// 状态提示：三套（抓取 / AI 摘要 / 网页问答）统一写入各自标题栏右侧的状态徽章（.acc-status）。
// 2026-09-25 三轮：**常驻**——成功 / 失败都不再自动消失，完成后一直留在标题栏（用户需求）。
// 2026-09-28 F57：徽章按 tab 归属——状态写进 panelUiTabs 槽位，只有该 tab 正在展示时才同步 DOM
//（消息与色调都不得从别的 tab 串过来；tabId 缺省 = 面板当前展示的 tab）。
function showCaptureStatus(message, type = '', tabId = panelTabId) { setStatusBar('capture', message, type, tabId); }

function showSummaryStatus(message, type = '', tabId = panelTabId) { setStatusBar('summary', message, type, tabId); }

// 显示结果（悬浮底栏内）：顶部常驻「保存并生成链接」按钮保持可见，结果链接在悬浮底栏展示。
// 不弹任何成功提示（只在失败时由抓取状态栏报错）。新链接尚未复制，复制按钮回到基准文案。
// F57：链接按 tab 归属，写入入口是 popup-core.js 的 setShareResult(tabId, url)（这里只负责 DOM）。
function showResult(url) {
  window.currentShareUrl = url; // 记录「本 tab 已生成链接」——侧栏切页缓存据此恢复该 tab 的链接按钮
  panelUiOf(panelTabId).shareUrl = url; // 状态槽位同步（直接调 showResult 的路径与 setShareResult 一致）
  shareUrlEl.href = url;
  if (bottomBar) bottomBar.style.display = 'block';
  resultLink.classList.add('show');
  copyLink.textContent = '复制链接';
}

// 隐藏结果（悬浮底栏内收起「打开链接 + 复制链接」）。
// 收起结果视图即复位复制按钮文案——切 tab / 重抓 / 面板复位时，不让某 tab 留下的
// 「已复制链接」串到别的 tab 的按钮上。「已复制」状态按 tab 各自独立。
function hideResult() {
  window.currentShareUrl = null; // 收起结果视图：清「已生成链接」标记（重抓/切 tab 时不该沿用到别处）
  panelUiOf(panelTabId).shareUrl = null;
  resultLink.classList.remove('show');
  if (bottomBar) bottomBar.style.display = 'none'; // 无结果可展示 → 空底栏一并隐藏（它只承载「打开链接/复制链接」）
  copyLink.textContent = '复制链接';
  saveBtn.textContent = '保存并生成链接'; // 复原文案防残留（顶部常驻按钮不被隐藏/禁用）
}

// 复制链接到剪贴板：成功返回 true / 失败返回 false。成功提示不再走状态栏——
// 就地由复制按钮文案变为「已复制链接」；失败则按钮保持「复制链接」可重试。
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    return false;
  }
}

// 账户状态条渲染（登录/服务器配置已迁至 options 页，popup 只显示状态与入口）
// 2026-09-20 改版：保存并生成链接 / 我的剪辑按钮**始终显示**——未登录灰色、登录后主题色（.primary），
// 靠颜色表达登录态（不再隐藏未登录的我的剪辑）；设置按钮恒为齿轮图标。
function renderAccountState() {
  const loggedIn = !!(configCache && configCache.authToken);
  const state = document.getElementById('accountState');
  state.textContent = loggedIn ? '已登录' : '未登录';
  document.getElementById('openLibrary').classList.toggle('primary', loggedIn);
  saveBtn.classList.toggle('primary', loggedIn);
}

// 认证过期处理（401）：清 token 后引导打开设置页重新登录
async function handleAuthExpired(tabId = panelTabId) {
  const hadToken = !!(configCache && configCache.authToken);
  await chrome.storage.local.remove(['authToken', 'authUsername']);
  if (configCache) { delete configCache.authToken; delete configCache.authUsername; }
  renderAccountState();
  showCaptureStatus(hadToken ? '登录已过期，请到设置页重新登录' : '请先在设置页登录后再保存分享', 'error', tabId);
  chrome.runtime.openOptionsPage();
}
