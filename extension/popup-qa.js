/**
 * popup-qa.js — 网页问答（F37）：多对话、流式渲染、逐轮勾选上传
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
const QA_ERR_LABELS = { timeout: '回答超时：LLM 端点长时间无响应，请检查网络或更换更快的模型后重试', fallback: '问答失败' };

// 格式化辅助（进度区/状态条共用）

// 底部几何（2026-09-25 用户要求「固定在侧栏底部」）：问答输入坞改为容器 flex 列里的最后一个子项，
// 靠 CSS 的 `position:sticky; bottom:0` + `margin-top:auto` 自行贴死底边，**不需要任何 JS 留白计算**；
// 「打开链接/复制链接」结果按钮也已移到顶栏（#bottomBar 退化为空占位）——故这里不再有几何函数。

// 取（必要时建立）当前抓取对象的问答状态。场景令牌：重抓取 = 新对象 → 整组对话上下文已过期，从头开始；
// 侧栏切页恢复 = 缓存里的 qa.sceneCapture 与 currentCapture 同对象 → 原样取回多对话。
function ensureQa() {
  if (currentQa && currentQa.sceneCapture !== currentCapture) currentQa = null;
  if (!currentQa) {
    const qa = { conversations: [], activeIndex: 0 };
    // sceneCapture 持住可能达 48MB 的整页抓取对象：设为不可枚举，防止任何 JSON.stringify 误序列化（U-01 纵深防御）
    Object.defineProperty(qa, 'sceneCapture', {
      value: currentCapture,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    currentQa = qa;
  }
  return currentQa;
}

// 当前活动对话（提问进入的那一个）；一个都没有时先建第一个。
// 每个对话有各自的 sessionId（F38 opencode 会话头）与 turns → 上下文互不污染。
function activeConversation(qa) {
  if (!qa.conversations.length) {
    qa.conversations.push({ sessionId: LLMClient.newSessionId(), turns: [] });
    qa.activeIndex = 0;
  }
  if (!qa.conversations[qa.activeIndex]) qa.activeIndex = qa.conversations.length - 1;
  return qa.conversations[qa.activeIndex];
}

// 问答 system prompt：以网页内容为首要依据，网页未提及时允许另起一段标注「补充（非页面内容）」给出模型自身知识（不得与页面依据混淆）。
const QA_SYSTEM_PROMPT =
  'You are a Q&A assistant. Answer the user\'s questions about the webpage content provided in the conversation: ground the answer in that content first, and add outside knowledge only under the 「补充（非页面内容）」 label defined in rule 3. ' +
  'Strict rules:\n' +
  '1. Reply in Chinese unless the user explicitly asks otherwise.\n' +
  '2. Use Markdown formatting; be concise and to the point.\n' +
  '3. If the webpage content does not contain the answer, say plainly 「网页内容中未提及」 first; then, in a SEPARATE paragraph labelled 「补充（非页面内容）」, answer from your own general knowledge. ' +
  '   That marked paragraph is the ONLY place outside knowledge is allowed — clearly present it as not coming from the webpage, and never blend it into the page-based part or claim the page supports it.\n' +
  '4. This is a multi-turn conversation: you may refer to earlier questions and answers.';

const QA_WEB_SEARCH_RULE =
  '\n5. Web search is enabled for this request: when the webpage lacks up-to-date facts or background needed to answer the question, you may search the web, place those findings under a separate paragraph labelled 「补充（联网搜索）」 (instead of 「补充（非页面内容）」), and include source links when available.';

// 构造完整 messages：system + 页面 context（首条 user + 一条 assistant 确认）+ 每轮 q/a。
// 页面全文只随首条 user 发送一次，后续轮次增量追加——每问都带完整历史（多轮语义）。
// 末轮 a 为空（提问瞬间）时自然只追加 user，不产生空 assistant 消息。
function buildQaMessages(capture, turns, opts = {}) {
  const ctx = [
    '下面是抓取到的网页内容。请以它为主要依据回答用户后续的问题；网页未提及的部分按系统提示第 3 条处理。',
    '',
    '网页标题：' + (capture.title || '（无）'),
    '网页地址：' + (capture.url || '（无）'),
    '',
    '网页内容：',
    capture.text || '',
  ].join('\n');
  const sys = opts.webSearch ? (QA_SYSTEM_PROMPT + QA_WEB_SEARCH_RULE) : QA_SYSTEM_PROMPT;
  const msgs = [
    { role: 'system', content: sys },
    { role: 'user', content: ctx },
    { role: 'assistant', content: '好的，我已阅读网页内容，请提问。' },
  ];
  for (const t of turns) {
    if (!t.q) continue;
    msgs.push({ role: 'user', content: t.q });
    if (t.a) msgs.push({ role: 'assistant', content: t.a });
  }
  return msgs;
}

// 提问主流程：守卫 → 追加轮次 → 流式调 LLM → 流式渲染（节流）→ 场景守卫归档。
// F57：整轮问答（进度/状态/「取消」句柄/忙碌标记）归属发起时的 tab；流式 delta 已按场景令牌
// 拦截跨页写入，这里把其余进度与状态也按住归属写，不碰当前展示的别人面板。
async function askQa() {
  if (qaStreaming || isTabBusy('capture', panelTabId)) return;
  const q = (qaInput.value || '').trim();
  if (!q) return;
  const initTabId = panelTabId;
  if (currentCapture && !currentCapture.text) { showQaStatus('未能提取页面文本', 'error', initTabId); return; }
  const initialCapture = currentCapture;
  const llm = await LLMClient.loadConfig();
  const llmReady = typeof LLMClient.isConfigReady === 'function'
    ? LLMClient.isConfigReady(llm)
    : !!(llm.apiBase && llm.apiKey && llm.model);
  if (!llmReady) { showQaStatus('请先在设置页配置 LLM', 'error', initTabId); return; }
  // 读配置期间面板已换人（切 tab / 重抓取）→ 本次点击作废（否则会把轮次塞进别人的对话对象）
  if (!panelShows(initTabId) || (initialCapture && currentCapture !== initialCapture)) return;

  // 未抓取时自动按「主要内容」模式抓取（抓取失败/取消时保留输入框里已打的问题文字）
  if (!currentCapture) {
    showQaStatus('正在自动抓取主要内容…', 'loading', initTabId);
    const captured = await capturePage('main', { autoExpand: false });
    if (!captured) {
      const capErr = panelUiOf(initTabId).badges.capture && panelUiOf(initTabId).badges.capture.text;
      showQaStatus(capErr || '自动抓取失败，无法回答', 'error', initTabId);
      return;
    }
    if (!panelShows(initTabId)) {
      // 用户在自动抓取期间切走了 tab：抓取结果已归档回原 tab，问题草稿留在原 tab 槽位，不越权写别的面板
      clearStatusBar('qa', initTabId);
      return;
    }
  }
  if (!currentCapture.text) { showQaStatus('未能提取页面文本', 'error', initTabId); return; }
  const sceneCapture = currentCapture;
  const ownerTabId = captureOwnerTabId(sceneCapture);
  // 场景令牌兜底（showCapturedContent 已在换抓取对象时重置；此处防直改 window 状态的测试/异常路径）
  const qa = ensureQa();
  const conv = activeConversation(qa);
  if (conv.turns.length >= QA_MAX_TURNS) {
    showQaStatus(`本对话已达轮次上限（${QA_MAX_TURNS} 轮），请点「新对话」继续`, 'error', ownerTabId);
    return;
  }

  const sceneQa = qa; // 状态对象闭包引用：切 tab 后 window.currentQa 会被重置，归档须用发起时的对象
  const sceneConv = conv; // 本轮归属的对话（提问进入的那个；用户切走后答案仍写回它）
  const turn = { q, a: '', include: true };
  sceneConv.turns.push(turn);
  setQaDraft(ownerTabId, '');
  // U-08：流式落点与节流/冻结块状态存入 per-tab 槽位，避免多 tab 并发流式互相覆盖
  const streamRef = {
    conv: sceneConv,
    turn,
    el: null,
    frozenEl: null,
    tailEl: null,
    frozenEnd: 0,
    frozenCount: 0,
    lastFlushMs: 0,
    timerId: null,
    rafId: null,
  };
  panelUiOf(ownerTabId).qaStream = streamRef;
  setTabBusy('qa', ownerTabId, true);      // 禁用输入/发送（按 tab 归属）
  const abortCtrl = new AbortController();
  setTabAbort('qa', ownerTabId, abortCtrl);
  qaProg.begin(ownerTabId); // 记时基准 + 复原「取消」按钮（上一轮取消/完成曾禁用）
  setShareResult(ownerTabId, null); // 新增问答后此前生成的分享链接已过期（不含本轮），回「保存并生成链接」态
  renderQaTurns();
  // 新提问落地 → 自动展开历史（成为唯一展开项，其他 frame 收起）：用户手动收起后再提问，新轮次必须可见
  expandFrame(qaHeader);
  scrollQaTurnIntoView(); // 新轮次滚进视野（流式期间不跟随，避免与用户阅读抢滚动）
  const webSearchOn = effectiveQaWebSearch(ownerTabId);
  showQaProgress(webSearchOn ? '正在思考（联网）…' : '正在思考…', ownerTabId);
  try {
    const answer = await LLMClient.chat(llm, buildQaMessages(sceneCapture, sceneConv.turns, { webSearch: webSearchOn }), {
      timeoutMs: summaryTimeoutMs,
      signal: abortCtrl.signal, // 「取消」中断流
      // opencode 端点会话 id（F38）：同一对话的各轮共用，让厂商把整条对话路由/缓存到一处
      sessionId: sceneConv.sessionId,
      webSearch: webSearchOn,
      onWebSearchFallback: () => {
        showQaProgress('当前模型不支持联网搜索，已自动关闭联网并重试…', ownerTabId);
      },
      onDelta: (frag, full) => {
        turn.a = full; // 持续写入轮次对象（面板切走时闭包仍在积累，完成时归档）
        scheduleQaStreamRender(ownerTabId);
      },
      onFinishReason: (r) => { if (r === 'length') turn.truncated = true; },
    });
    turn.a = answer;
    if (currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      // 场景已切换（镜像摘要守卫）：结果归档回发起页的缓存，状态也只写回那个 tab。
      // 用 sceneQa（发起时的会话对象）——此刻全局 currentQa 可能已被切页重置为 null 或换成别的页的会话。
      const doneText = '回答完成 · 用时 ' + fmtMs(qaProg.elapsed(ownerTabId));
      finalizeQaProgress(doneText, {}, ownerTabId);
      showQaStatus(doneText, 'success', ownerTabId);
      if (typeof archiveQaToOrigin === 'function') archiveQaToOrigin(sceneCapture, sceneQa);
      return;
    }
    renderQaTurns();
    const doneText = '回答完成 · 用时 ' + fmtMs(qaProg.elapsed(ownerTabId));
    finalizeQaProgress(doneText, {}, ownerTabId);
    showQaStatus(doneText, 'success', ownerTabId);
  } catch (e) {
    // 失败/取消：从本轮所属对话移除未完成的轮次，问题文本退回输入框（不吞用户打过的字）
    const idx = sceneConv.turns.indexOf(turn);
    if (idx >= 0) sceneConv.turns.splice(idx, 1);
    if (currentCapture !== sceneCapture || !panelShows(ownerTabId)) { finalizeQaProgress('', {}, ownerTabId); return; } // 与本面板无关
    if (!(e && e.canceled)) setQaDraft(ownerTabId, q);
    renderQaTurns();
    const msg = llmErrorText(e, QA_ERR_LABELS);
    finalizeQaProgress(msg, { failed: true }, ownerTabId);
    showQaStatus(msg, 'error', ownerTabId);
  } finally {
    setTabBusy('qa', ownerTabId, false);
    setTabAbort('qa', ownerTabId, null);
    const ui = panelUiOf(ownerTabId);
    if (ui.qaStream && ui.qaStream.turn === turn) {
      cancelQaStreamSchedule(ui.qaStream);
      ui.qaStream = null;
    }
  }
}

// 全量渲染问答（首次渲染 / 完成后 / 切页恢复 / 切换活动对话）；流式期间仅增量更新流式那一轮（见 flushQaStreamRender）。
// 不在这里滚动：滚动发生在展开 frame 的内容体（#qaBody），消息区不再自建滚动条（2026-09-17 修「长回答被齐腰截断」）。
// 每个对话渲染成一个 .qa-conversation frame（单外框 + 轮间内部分隔线），活动对话加 .active 标记——
// 多轮读作「一个共享上下文的会话」，多个 frame 读作「多段互不干扰的对话」（2026-09-19 用户反馈）。
function renderQaTurns() {
  const qa = window.currentQa;
  const convs = (qa && qa.conversations) || [];
  const total = convs.reduce((n, c) => n + c.turns.length, 0);
  // 「合并」改造四轮（2026-09-20；2026-09-23 单开手风琴）：输入框并入卡片，网页问答卡片常显——零轮次 =
  // 标题「网页问答」+ 输入框（无历史 → 无可折叠内容：箭头隐藏 + body 收起，不产生空白 frame）；
  // 有历史 = 标题带计数 + 历史（可折叠）+ 输入框。卡片与上方摘要/预览同款（.section 默认样式）。
  // 历史自然增长，超出时由展开 frame 的内容体（#qaBody）自己滚（2026-09-17 截断修复不变）。
  setFrameCollapsible(qaHeader, total > 0); // 无可折叠内容 → 箭头隐藏 + 折叠体收起
  if (!total) {
    qaMessages.innerHTML = '';
    qaInfo.textContent = '';
    updateQaHint();
    return;
  }
  // 只渲染「有轮次」的对话 frame：零轮次的新对话（点「新对话」后尚未提问）不产生空白卡片
  qaMessages.innerHTML = convs.map((c, ci) => {
    if (!c.turns.length) return '';
    return '<div class="qa-conversation' + (ci === qa.activeIndex ? ' active' : '') + '" data-qa-conv="' + ci + '">' +
      c.turns.map((t, ti) => qaTurnHtml(t, ci, ti)).join('') +
    '</div>';
  }).join('');
  const shown = convs.filter((c) => c.turns.length > 0).length; // 计数只算会渲染成 frame 的对话（空对话不计）
  qaInfo.textContent = '· ' + total + ' 轮' + (shown > 1 ? ' · ' + shown + ' 个对话' : '');
  updateQaHint();
}

// 提问后把新轮次滚进视野。滚动容器是**展开 frame 的内容体**（#qaBody）——整个侧栏不再整体滚动（2026-09-23
// 二轮模型）；scrollIntoView 会顺带滚所有可滚祖先（含极端矮窗下容器的兑底滚动），无需再手算固定偏移。
function scrollQaTurnIntoView() {
  try {
    // 目标 = 活动对话的最末轮（而非 wrapper 或别的对话）——否则会滚到整个会话顶部/别人的对话
    const card = qaMessages.querySelector('.qa-conversation.active .qa-turn:last-child') ||
      qaMessages.querySelector('.qa-turn:last-child') || qaMessages.lastElementChild;
    if (!card || typeof card.scrollIntoView !== 'function') return;
    card.scrollIntoView({ block: 'start' });
  } catch (_) { /* 滚动失败不影响问答本身 */ }
}

// 单轮 HTML：首行 = [勾选框]（逐轮控制是否随分享上传）+ 问题文本（esc 纯文本）；次行 = 回答（renderMarkdown 白名单渲染）。
// 不再显示「第 N 轮」——用户要的是问题本身，勾选框直接标在问题左侧。
function qaTurnHtml(t, ci, ti) {
  const body = t.a
    ? renderMarkdown(t.a) + (t.truncated ? '<div style="color:#a94442;font-size:11px;margin-top:2px">（回答被长度上限截断）</div>' : '')
    : '<div style="color:var(--text-3)">等待回答…</div>';
  return '<div class="qa-turn">' +
    '<div class="qa-q">' +
      '<input type="checkbox" data-qa-conv="' + ci + '" data-qa-turn="' + ti + '"' +
        (t.include !== false ? ' checked' : '') + ' title="勾选则随分享上传">' +
      '<span class="qa-q-text">' + esc(t.q) + '</span>' +
    '</div>' +
    '<div class="qa-a">' + body + '</div>' +
  '</div>';
}

const QA_STREAM_INTERVAL_MS = 80;

function cancelQaStreamSchedule(ref) {
  if (!ref) return;
  if (ref.timerId != null) { clearTimeout(ref.timerId); ref.timerId = null; }
  if (ref.rafId != null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ref.rafId);
    ref.rafId = null;
  }
}

// U-08：将未冻结的 Markdown 文本按「围栏代码块（``` / ~~~）外的顶层空行」切分为已完成块与活动尾块。
// 返回 { frozen: string[], tail: string, consumedLen: number }，其中 text.slice(consumedLen) === tail。
function splitMarkdownBlocks(text) {
  if (!text) return { frozen: [], tail: '', consumedLen: 0 };
  const frozen = [];
  let fenceChar = '';
  let fenceLen = 0;
  let blockStart = -1;
  let blockEnd = 0;
  let consumedLen = 0;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const nextPos = nl === -1 ? len : nl + 1;
    const rawLine = text.slice(pos, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/;
      const cm = closeRe.exec(line);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      blockEnd = lineEnd;
    } else if (!line.trim()) {
      // 只有真正以换行结束的空行才构成块边界（防止末尾缩进空白误切多级列表）
      if (nl !== -1) {
        if (blockStart !== -1) {
          frozen.push(text.slice(blockStart, blockEnd));
          blockStart = -1;
        }
        consumedLen = nextPos;
      }
    } else {
      if (blockStart === -1) blockStart = pos;
      blockEnd = lineEnd;
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
      }
    }
    pos = nextPos;
  }

  return { frozen, tail: text.slice(consumedLen), consumedLen };
}

// U-08 流式渲染节流：以 requestAnimationFrame 合并帧更新并限频 ~80ms（无 rAF 环境回退 setTimeout）
function scheduleQaStreamRender(tabId = panelTabId) {
  if (!panelShows(tabId)) return;
  const ref = panelUiOf(tabId).qaStream;
  if (!ref || ref.timerId != null || ref.rafId != null) return;
  const elapsed = Date.now() - (ref.lastFlushMs || 0);
  const wait = elapsed >= QA_STREAM_INTERVAL_MS ? 0 : (QA_STREAM_INTERVAL_MS - elapsed);

  if (typeof requestAnimationFrame === 'function') {
    const queueRaf = () => {
      ref.timerId = null;
      ref.rafId = requestAnimationFrame(() => {
        ref.rafId = null;
        flushQaStreamRender(false, tabId);
      });
    };
    if (wait > 0) ref.timerId = setTimeout(queueRaf, wait);
    else queueRaf();
  } else {
    ref.timerId = setTimeout(() => {
      ref.timerId = null;
      flushQaStreamRender(false, tabId);
    }, wait > 0 ? wait : QA_STREAM_INTERVAL_MS);
  }
}

function flushQaStreamRender(force, tabId = panelTabId) {
  const ui = panelUiOf(tabId);
  const ref = ui.qaStream;
  if (ref) {
    if (ref.timerId != null || ref.rafId != null) {
      if (!force) return;
      cancelQaStreamSchedule(ref);
    }
    ref.lastFlushMs = Date.now();
  }
  if (!panelShows(tabId)) return;
  const qa = window.currentQa;
  if (!qa || !qa.conversations) return;
  // 场景已切换：不写当前面板（turn 对象仍在闭包里积累，完成时归档回原页）
  if (qa.sceneCapture !== currentCapture) return;
  // 定位流式那一轮所属的对话与下标（用户可能已切到别的对话，答案仍要落在发起它的那个对话里）
  const ci = ref ? qa.conversations.indexOf(ref.conv) : -1;
  const ti = ref && ci >= 0 ? ref.conv.turns.indexOf(ref.turn) : -1;
  if (ci < 0 || ti < 0) {
    if (ref) renderQaTurns();
    return;
  }
  const el = qaMessages.querySelector('.qa-conversation[data-qa-conv="' + ci + '"] .qa-turn:nth-child(' + (ti + 1) + ') .qa-a');
  if (!el) { renderQaTurns(); return; }

  const text = ref.turn.a || '';
  // 最终强制对齐：用 renderMarkdown(fullAnswer) 全文渲染，确保与非流式输出 100% 一致
  if (force) {
    el.innerHTML = text
      ? renderMarkdown(text) + (ref.turn.truncated ? '<div style="color:#a94442;font-size:11px;margin-top:2px">（回答被长度上限截断）</div>' : '')
      : '<div style="color:var(--text-3)">等待回答…</div>';
    ref.el = null;
    ref.frozenEl = null;
    ref.tailEl = null;
    ref.frozenEnd = 0;
    ref.frozenCount = 0;
    return;
  }

  if (!text) {
    el.innerHTML = '<div style="color:var(--text-3)">等待回答…</div>';
    ref.el = null;
    ref.frozenEl = null;
    ref.tailEl = null;
    ref.frozenEnd = 0;
    ref.frozenCount = 0;
    return;
  }

  // U-08 冻结块增量渲染：已完成段落写入 .qa-a-frozen 后不再重解析/替换（保留用户划词选区），
  // 每次帧刷新仅重解析尾部活动块 .qa-a-tail（O(L)）
  if (ref.el !== el || !ref.frozenEl || !ref.tailEl || ref.frozenEl.parentNode !== el || ref.tailEl.parentNode !== el || text.length < ref.frozenEnd) {
    el.textContent = '';
    const frozenEl = document.createElement('div');
    frozenEl.className = 'qa-a-frozen';
    const tailEl = document.createElement('div');
    tailEl.className = 'qa-a-tail';
    el.appendChild(frozenEl);
    el.appendChild(tailEl);
    ref.el = el;
    ref.frozenEl = frozenEl;
    ref.tailEl = tailEl;
    ref.frozenEnd = 0;
    ref.frozenCount = 0;
  }

  const unparsed = text.slice(ref.frozenEnd);
  const { frozen, tail, consumedLen } = splitMarkdownBlocks(unparsed);
  if (frozen.length) {
    const frag = document.createDocumentFragment();
    for (const block of frozen) {
      const holder = document.createElement('div');
      holder.innerHTML = renderMarkdown(block);
      while (holder.firstChild) frag.appendChild(holder.firstChild);
    }
    ref.frozenEl.appendChild(frag);
    ref.frozenEnd += consumedLen;
    ref.frozenCount += frozen.length;
  } else if (consumedLen > 0) {
    ref.frozenEnd += consumedLen;
  }
  ref.tailEl.innerHTML = tail ? renderMarkdown(tail) : '';
}

// 「新对话」：追加一个新对话并设为活动——旧对话保留在页面上（点任一个即可切回继续追问），
// 各对话上下文互不影响。不取消在途提问：它属于发起时那个对话，正常收尾写回自己的轮次即可。
function startNewConversation() {
  const qa = ensureQa();
  qa.conversations.push({ sessionId: LLMClient.newSessionId(), turns: [] });
  qa.activeIndex = qa.conversations.length - 1;
  clearStatusBar('qa'); // 新对话：清掉本 tab 的问答状态徽章（隐藏态）
  renderQaTurns(); // 新对话此刻还没有轮次，先渲染出活动标记（旧对话 frame 保持不变）
}

// 切换活动对话（U-08）：直接 O(1) 切换旧/新 .qa-conversation 的 .active 类，仅目标节点缺失时回退全量渲染。
function switchConversation(ci) {
  const qa = window.currentQa;
  if (!qa || !qa.conversations || !qa.conversations[ci]) return;
  if (qa.activeIndex === ci) return;
  const prevIndex = qa.activeIndex;
  qa.activeIndex = ci;
  const nextEl = qaMessages.querySelector('.qa-conversation[data-qa-conv="' + ci + '"]');
  if (!nextEl) {
    renderQaTurns();
    return;
  }
  const prevEl = qaMessages.querySelector('.qa-conversation[data-qa-conv="' + prevIndex + '"]');
  if (prevEl) {
    prevEl.classList.remove('active');
  } else {
    const stale = qaMessages.querySelector('.qa-conversation.active');
    if (stale && stale !== nextEl) stale.classList.remove('active');
  }
  nextEl.classList.add('active');
}

// 上传轮次上限：与 worker sanitizeQa 的 QA_MAX_TURNS 一致——超出部分服务端会静默丢弃，
// 故客户端先截断并在提示行明说（多对话累积很容易超过 20 轮）。
const QA_MAX_UPLOAD_TURNS = 20;

// 勾选且有回答的轮次计数（跨全部对话；驱动提示行的「已勾选 N 轮」与超限警告）

// 勾选且有回答的轮次计数（跨全部对话；驱动提示行的「已勾选 N 轮」与超限警告）
function countSelectedQaTurns() {
  const qa = window.currentQa;
  if (!qa || !qa.conversations) return 0;
  let n = 0;
  for (const c of qa.conversations) for (const t of c.turns) if (t.include !== false && t.q && t.a) n++;
  return n;
}

// 提示行动态文案：勾选数 + 超出上限时转红提示（worker 只保留前 20 轮——明说，不静默丢）
function updateQaHint() {
  if (!qaHint) return;
  const n = countSelectedQaTurns();
  const over = n > QA_MAX_UPLOAD_TURNS;
  qaHint.textContent = over
    ? '已勾选 ' + n + ' 轮，分享页只保留前 ' + QA_MAX_UPLOAD_TURNS + ' 轮'
    : (n > 0 ? '已勾选 ' + n + ' 轮随分享上传' : '勾选的问答将随分享上传');
  qaHint.classList.toggle('qa-hint-warn', over);
}

// 构造随分享上传的问答 JSON（F37）：拍平**全部对话**中「勾选（include !== false）且已有回答」的轮次，
// 按显示序（对话序 → 轮次序）；截断到 QA_MAX_UPLOAD_TURNS（与 worker 上限一致，避免服务端静默丢弃）；无则 null。
function buildQaJson() {
  const qa = window.currentQa;
  if (!qa || qa.sceneCapture !== currentCapture || !qa.conversations) return null;
  const turns = [];
  for (const c of qa.conversations) {
    for (const t of c.turns) {
      if (t.include === false || !t.q || !t.a) continue;
      if (turns.length >= QA_MAX_UPLOAD_TURNS) break;
      turns.push({ q: t.q, a: t.a });
    }
    if (turns.length >= QA_MAX_UPLOAD_TURNS) break;
  }
  return turns.length ? { version: 1, turns } : null;
}

// 问答状态栏（镜像 summary 三件套；按 tab 归属）
function showQaStatus(message, type = '', tabId = panelTabId) { setStatusBar('qa', message, type, tabId); }
// 问答进度（镜像摘要/抓取，共用 progress 状态机；问答无失败详情盒与历史列表）
function showQaProgress(text, tabId = panelTabId) { qaProg.show(text, tabId); }

function finalizeQaProgress(finalText, opts = {}, tabId = panelTabId) { qaProg.finalize(opts, tabId); }
