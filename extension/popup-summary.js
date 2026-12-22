/**
 * popup-summary.js — AI 摘要：字段快捷勾选、生成、阶段进度与错误分类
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
// ---- 字段快捷选择（F39）：生成摘要按钮上方，把设置页全部字段渲染成可点击的圆角按钮 ----
// 仅显示字段名称（label），默认勾选 = 设置页 enabled；点击切换，只影响本次摘要、不改设置页存储。
// currentFieldSel = null 表示「未覆盖」（跟随设置页）；首次渲染时按设置页 enabled 初始化成 {key:bool}。
async function renderFieldChips() {
  const quick = document.getElementById('fieldQuick');
  const chips = document.getElementById('fieldChips');
  if (!quick || !chips) return;
  // F57 场景令牌：读 LLM 配置是异步的，await 期间用户可能切了 tab——那这次的字段按钮属于旧 tab，
  // 绝不能画进新 tab 的空白面板（否则「切走不残留」就漏了一条路径）。
  const sceneCapture = window.currentCapture;
  const sceneTabId = panelTabId;
  let llm;
  try {
    llm = await LLMClient.loadConfig();
  } catch (e) {
    quick.style.display = 'none';
    return;
  }
  if (window.currentCapture !== sceneCapture || panelTabId !== sceneTabId) return; // 面板已换人：丢弃
  const fields = llm.fields || {};
  const keys = Object.keys(fields);
  if (!keys.length) { quick.style.display = 'none'; return; }
  // 与设置页字段集合对齐：设置页新增的字段补上（默认取设置页 enabled），已删除的裁掉
  const next = {};
  for (const k of keys) {
    next[k] = currentFieldSel && k in currentFieldSel ? !!currentFieldSel[k] : fields[k].enabled !== false;
  }
  currentFieldSel = next;
  quick.style.display = 'block';
  chips.innerHTML = '';
  for (const k of keys) {
    const label = fields[k].label || k;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'field-chip' + (currentFieldSel[k] ? ' on' : '');
    btn.textContent = label;
    btn.title = `${label}：${currentFieldSel[k] ? '已启用' : '未启用'}（本次摘要字段，仅当前页生效）`;
    btn.addEventListener('click', () => {
      currentFieldSel[k] = !currentFieldSel[k];
      btn.classList.toggle('on', currentFieldSel[k]);
      btn.title = `${label}：${currentFieldSel[k] ? '已启用' : '未启用'}（本次摘要字段，仅当前页生效）`;
    });
    chips.appendChild(btn);
  }
}

// ---- 摘要卡「生成中」状态（F58，2026-10-10 用户反馈）----
// 用户报告：点「生成摘要」后面板一直停在「网页抓取」展开态，要等生成完成才切过去；切到别的 tab
// 再切回来，即使摘要已完成也不会展开摘要卡。原因是摘要卡在生成期间还没有正文，而 expandFrame 有
// 「不展开空 body」的守卫（原来只在生成成功那一刻才调它）。接法：生成期间把卡片按「有内容」处理
// （正文区放一行生成中占位），点击即切卡片；失败/取消且没产出摘要就撤回，视图还给抓取卡。
// 归属与切页：占位状态不存「布尔」，而存【本次摘要归属的那份抓取对象】（场景令牌）——侧栏切到
// 别的 tab 时 currentCapture 换了人，令牌自然不匹配（不把 A 的生成中占位画进 B）；切回 A 时
// showCapturedContent 又算得 pending=true，于是占位重新渲染、摘要卡仍是展开项（F57 的 per-tab 纪律）。
const SUMMARY_PENDING_HTML = '<div class="summary-pending">正在生成摘要…</div>';

// 面板当前展示的这份抓取，是否有摘要正在生成
function summaryFramePending() {
  return !!window.currentCapture && panelUiOf(panelTabId).summaryPendingCapture === window.currentCapture;
}

// 摘要卡稳态（showCapturedContent / 生成开始 / 生成结束共用同一口径）：可折叠 = 已有摘要 or 正在生成；
// 正文 = 生成的摘要 / 生成中占位 / 空（后两者互斥：有摘要就不再显示占位）。
function renderSummaryFrame() {
  const pending = summaryFramePending();
  setFrameCollapsible(summaryHeader, !!window.currentSummary || pending);
  if (window.currentSummary) summaryFields.innerHTML = renderFields(window.currentSummary);
  else summaryFields.innerHTML = pending ? SUMMARY_PENDING_HTML : '';
}

// 生成开始：记令牌并把 AI 摘要卡切为当前展开项（点击即切，不等生成完成）；面板展示的是别的 tab 时只记状态
function beginSummaryFrame(capture, tabId = panelTabId) {
  panelUiOf(tabId).summaryPendingCapture = capture || null;
  if (!panelShows(tabId)) return;
  renderSummaryFrame();
  expandFrame(summaryHeader);
}

// 生成结束：清令牌。成功时展开摘要卡（正文已在调用方写入 currentSummary）；
// 失败/取消且没有产出摘要时撤回生成中占位、退回不可折叠，并把视图还给网页抓取卡。
function endSummaryFrame(tabId = panelTabId, ok = false) {
  panelUiOf(tabId).summaryPendingCapture = null;
  if (!panelShows(tabId)) return;
  renderSummaryFrame();
  if (ok || window.currentSummary) expandFrame(summaryHeader);
  else expandFrame(captureHeader);
}

// 生成摘要：基于已抓取内容（currentCapture.text = 主内容纯文本/选中文本）调 LLMClient.summarize
// （扩展直接 fetch 用户配置的 OpenAI 兼容端点，不再经 worker /api/summarize 转发），
// 按 {fields,formats,labels} 渲染到摘要窗格。总结部分不依赖服务器地址/登录。
// 生成期间通过 LLMClient.onStage 回调分阶段显示进度（打包文本/调用 LLM/降级/解析），
// 等待秒数 + 尝试计数 + 端点/模型回显 + 取消按钮，让"正在等 LLM"可感知、可中止。
async function generateSummary() {
  if (isTabBusy('summary', panelTabId) || isTabBusy('capture', panelTabId)) return;
  const initTabId = panelTabId;
  if (currentCapture && !currentCapture.text) { showSummaryStatus('未能提取页面文本', 'error', initTabId); return; }
  const llm = await LLMClient.loadConfig();
  const llmReady = typeof LLMClient.isConfigReady === 'function'
    ? LLMClient.isConfigReady(llm)
    : !!(llm.apiBase && llm.apiKey && llm.model);
  if (!llmReady) { showSummaryStatus('请先在设置页配置 LLM', 'error', initTabId); return; }

  // 未抓取时自动按「主要内容」模式抓取（不先展开抓取卡，避免随后的摘要展开造成闪动）
  let targetCapture = currentCapture;
  if (!targetCapture) {
    showSummaryStatus('正在自动抓取主要内容…', 'loading', initTabId);
    const captured = await capturePage('main', { autoExpand: false });
    if (!captured) {
      const capErr = panelUiOf(initTabId).badges.capture && panelUiOf(initTabId).badges.capture.text;
      showSummaryStatus(capErr || '自动抓取失败，无法生成摘要', 'error', initTabId);
      return;
    }
    targetCapture = (panelShows(initTabId) && currentCapture) ? currentCapture : captured;
  }
  if (!targetCapture.text) { showSummaryStatus('未能提取页面文本', 'error', captureOwnerTabId(targetCapture)); return; }
  // F57 归属：本次摘要（进度/状态/结果/取消）属于这份抓取所在的 tab。
  // 生成期间用户切走：结果归档回原 tab，进度与错误绝不写进当前展示的别人面板。
  const ownerTabId = captureOwnerTabId(targetCapture);
  // F39 字段快捷选择（per-tab）：以设置页字段为底，把本页勾选态覆盖到 enabled——只影响本次摘要，
  // 不改设置页存储（llm 是 loadConfig 新对象，改 fields 不落 storage）。全部未勾选时由
  // LLMClient.summarize 抛「没有启用的摘要字段」，走下方 catch 分类提示。
  if (window.currentFieldSel && panelShows(ownerTabId)) {
    const nextFields = {};
    for (const [k, f] of Object.entries(llm.fields)) {
      nextFields[k] = { ...f, enabled: k in currentFieldSel ? !!currentFieldSel[k] : f.enabled !== false };
    }
    llm.fields = nextFields;
  }
  const abortCtrl = new AbortController();
  setTabAbort('summary', ownerTabId, abortCtrl);
  setSummaryLlmMs(ownerTabId, 0);
  setTabBusy('summary', ownerTabId, true); // 生成中禁用，防重复点击（按 tab 归属）
  // 场景令牌（并发守卫）：记录本次摘要归属的抓取对象。LLM 调用是异步的（数秒~数十秒），
  // await 期间用户可能切走标签页 / 重抓取 / 侧栏缓存恢复到其它页——此时 currentCapture 会指向
  // 新的对象（或为 null）。结果返回后若面板主人已换人，不能把结果写进当前全局 currentSummary
  // 去「串页」，而归档回发起页（切回该页时由 sidepanel 恢复，无需重总结）。
  const sceneCapture = targetCapture;
  beginSummaryFrame(sceneCapture, ownerTabId); // F58：点击「生成摘要」立即切到摘要卡（正文区先放生成中占位）
  // 新任务：重置本次历史记录、恢复取消按钮（状态栏内）；失败详情盒默认隐藏
  summaryProg.begin(ownerTabId);
  appendSummaryHistory('开始生成摘要', ownerTabId);
  showSummaryProgress('正在准备…', ownerTabId); // 详细状态+等待时间直接写进摘要状态栏（不再单独进度盒/重复"正在生成摘要…"）
  setShareResult(ownerTabId, null);
  try {
    // 超时中止：LLM 配置错误/端点挂起时给出明确错误而非无限 loading（LLMClient 内部 AbortController）
    const result = await LLMClient.summarize(llm, sceneCapture.text, {
      timeoutMs: summaryTimeoutMs,
      signal: abortCtrl.signal,  // 用户「取消」按钮中止（按 tab 归属的那一个）
      headings: sceneCapture.headings,    // 标题锚点清单（F36）：注入大纲 {{headings}} 占位符
      paragraphs: sceneCapture.paragraphs, // 段落锚点清单（F36 迭代三）：注入 {{paragraphs}} 占位符
      onStage: (stage, detail) => handleSummaryStage(stage, detail, ownerTabId),
    });
    if (currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      // 场景已切换：结果属于发起摘要那一页。进度/状态也只写回那个 tab（当前面板不受影响），
      // 结果归档回持有该 capture 的标签页缓存——用户切回该页时由 sidepanel 恢复，无需重总结。
      const doneText = '摘要已生成 · LLM 用时 ' + fmtMs(getSummaryLlmMs(ownerTabId));
      appendSummaryHistory(doneText, ownerTabId);
      finalizeSummaryProgress(doneText, {}, ownerTabId);
      showSummaryStatus(doneText, 'success', ownerTabId);
      endSummaryFrame(ownerTabId, true); // 只清生成中标记（面板展示的是别的 tab，不碰它的 DOM）
      if (typeof archiveSummaryToOrigin === 'function') archiveSummaryToOrigin(sceneCapture, result);
      return;
    }
    currentSummary = result;
    // 摘要生成完成 → 「生成的摘要」可折叠（箭头出现）并自动展开为唯一展开项（其他 frame 收起）；
    // 正文从生成中占位换成生成的摘要（同一口径的稳态渲染）
    endSummaryFrame(ownerTabId, true);
    const doneText = '摘要已生成 · LLM 用时 ' + fmtMs(getSummaryLlmMs(ownerTabId));
    finalizeSummaryProgress(doneText, {}, ownerTabId);
    appendSummaryHistory(doneText, ownerTabId);
    showSummaryStatus(doneText, 'success', ownerTabId);
  } catch (e) {
    // 场景已切换时失败/取消与当前面板无关：只收掉发起页的忙碌 UI，不往别人页面写错误文本。
    if (currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      finalizeSummaryProgress('', {}, ownerTabId);
      endSummaryFrame(ownerTabId, false); // 只清生成中标记（不碰别人面板）
      return;
    }
    const msg = llmErrorText(e, SUMMARY_ERR_LABELS);
    finalizeSummaryProgress(msg, { failed: true }, ownerTabId);
    appendSummaryHistory(msg, ownerTabId);
    showSummaryStatus(msg, 'error', ownerTabId);
    endSummaryFrame(ownerTabId, false); // 失败/取消且无摘要 → 撤回占位、退回不可折叠，视图还给抓取卡
  } finally {
    setTabBusy('summary', ownerTabId, false);
    setTabAbort('summary', ownerTabId, null);
  }
}

// 阶段回调：LLMClient.summarize 在 pack/llm/retry/parse/done 各阶段调用，更新进度区文本
// 并追加一行到本次任务历史记录（含时间戳，供展开查看全部进度/降级/错误）。
// F57：tabId = 本次摘要归属的 tab（进度/状态/端点回显都只写它，不写当前展示的别人面板）。
function handleSummaryStage(stage, detail = {}, tabId = panelTabId) {
  switch (stage) {
    case 'pack':
      showSummaryProgress(`打包页面文本 ${fmtBytes(detail.bytes)} · ${detail.fields} 个字段`, tabId);
      appendSummaryHistory(`打包页面文本 ${fmtBytes(detail.bytes)} · ${detail.fields} 个字段`, tabId);
      break;
    case 'llm':
      setSummaryLlmMs(tabId, 0); // 每次尝试从零记（done 阶段再由客户端上报总用时）
      showSummaryProgress(`正在调用 ${detail.model}（尝试 ${detail.attempt}/${detail.total} · ${modeText(detail.mode)}）`, tabId);
      appendSummaryHistory(`正在调用 ${detail.model}（尝试 ${detail.attempt}/${detail.total} · ${modeText(detail.mode)}）`, tabId);
      setStatusTitle('summary', detail.base || '', tabId); // 端点回显（悬停可见）
      break;
    case 'retry':
      showSummaryProgress(`降级：${modeText(detail.from)} 被拒 → 改用 ${modeText(detail.to)}，重试…`, tabId);
      appendSummaryHistory(`降级：${modeText(detail.from)} 被拒 → 改用 ${modeText(detail.to)}`, tabId);
      break;
    case 'parse':
      showSummaryProgress('解析并渲染响应…', tabId);
      appendSummaryHistory('解析并渲染响应…', tabId);
      break;
    case 'done':
      setSummaryLlmMs(tabId, detail.llmMs || 0);
      break;
  }
}

// 详细状态 + 等待时间直接写进摘要状态栏（与状态栏合并，不再单独显示进度盒）；计时器只起一次
// （实现在 popup-core.js 的 progress 段）
function showSummaryProgress(text, tabId = panelTabId) { summaryProg.show(text, tabId); }

function appendSummaryHistory(text, tabId = panelTabId) { summaryProg.append(text, tabId); }

// 任务结束：停计时、隐藏取消按钮；成功态隐藏失败详情盒，失败态（opts.failed）展示（阶段日志）
function finalizeSummaryProgress(finalText, opts = {}, tabId = panelTabId) { summaryProg.finalize(opts, tabId); }

// 失败分类：把 LLMClient 抛出的错误归到用户可行动的类别（取消/超时/网络/HTTP 4xx/5xx/其它）。
// 摘要与问答共用一份（只有「超时」「兜底」两句措辞不同，由调用方传 labels 决定）。

// 失败分类：把 LLMClient 抛出的错误归到用户可行动的类别（取消/超时/网络/HTTP 4xx/5xx/其它）。
// 摘要与问答共用一份（只有「超时」「兜底」两句措辞不同，由调用方传 labels 决定）。
function llmErrorText(e, labels) {
  if (e && e.canceled) return '已取消';
  if (e?.name === 'AbortError' || /请求超时/.test(e.message)) return labels.timeout;
  if (/Failed to fetch|fetch failed|Load failed|NetworkError|net::ERR|network/i.test(e.message)) return '网络/连接失败：无法连接 LLM 端点（检查网络、CORS，或 apiBase 填错）';
  const m = /LLM HTTP (\d{3})/.exec(e.message);
  if (m) {
    const code = +m[1];
    // 429 是限流/额度而非配置问题——与「检查 Key」区分开，否则用户会白折腾配置
    if (code === 429) return 'LLM 限流（HTTP 429）：端点请求过于频繁或额度用尽，稍后重试或检查账户额度';
    if (code >= 500) return `LLM 服务端错误（HTTP ${code}）：端点内部出错，可稍后重试`;
    return `LLM 拒绝请求（HTTP ${code}）：检查 API Key / Base URL / 模型名是否正确`;
  }
  return labels.fallback + ': ' + (e?.message || e);
}

// 两处措辞差异（保持既有用户可见文案逐字不变）
const SUMMARY_ERR_LABELS = { timeout: '摘要生成超时：LLM 端点长时间无响应，请检查网络或更换更快的模型后重试', fallback: '摘要失败' };

// 格式化辅助（进度区/状态条共用）
function fmtBytes(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB';
}

function fmtMs(ms) {
  return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms) + 'ms';
}

function modeText(m) {
  return ({ json_schema: '结构化', json_object: 'JSON', plain: '纯文本' })[m] || m;
}
