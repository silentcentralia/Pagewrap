/**
 * panel/qa.js — 网页问答（纯本地多对话 + 流式增量渲染，不随分享/导出上传）
 */

import { LLMClient } from '../llm/index.js';
import { esc, renderMarkdown } from '../shared/render.js';
import {
  state, dom, hooks, QA_MAX_TURNS, panelUiOf, panelShows, captureOwnerTabId,
  isTabBusy, setTabBusy, setTabAbort, setQaDraft, showQaStatus, clearStatusBar,
  effectiveQaWebSearch, qaProg, fmtMs, llmErrorText,
} from './state.js';
import { capturePage } from './capture.js';

const QA_ERR_LABELS = {
  timeout: '回答超时：LLM 端点长时间无响应，请检查网络或更换更快的模型后重试',
  fallback: '问答失败',
};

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

const QA_STREAM_INTERVAL_MS = 80;

export function ensureQa() {
  if (state.currentQa && state.currentQa.sceneCapture !== state.currentCapture) {
    state.currentQa = null;
  }
  if (!state.currentQa) {
    const qa = { conversations: [], activeIndex: 0 };
    Object.defineProperty(qa, 'sceneCapture', {
      value: state.currentCapture,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    state.currentQa = qa;
  }
  return state.currentQa;
}

export function activeConversation(qa) {
  if (!qa.conversations.length) {
    qa.conversations.push({ sessionId: LLMClient.newSessionId(), turns: [] });
    qa.activeIndex = 0;
  }
  if (!qa.conversations[qa.activeIndex]) qa.activeIndex = qa.conversations.length - 1;
  return qa.conversations[qa.activeIndex];
}

export function buildQaMessages(capture, turns, opts = {}) {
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

export function qaTurnHtml(t) {
  const body = t.a
    ? renderMarkdown(t.a) + (t.truncated ? '<div style="color:#a94442;font-size:11px;margin-top:2px">（回答被长度上限截断）</div>' : '')
    : '<div style="color:var(--text-3)">等待回答…</div>';
  return '<div class="qa-turn">' +
    '<div class="qa-q"><span class="qa-q-text">' + esc(t.q) + '</span></div>' +
    '<div class="qa-a">' + body + '</div>' +
  '</div>';
}

export function renderQaTurns() {
  const qa = state.currentQa;
  const convs = (qa && qa.conversations) || [];
  const total = convs.reduce((n, c) => n + c.turns.length, 0);
  hooks.setFrameCollapsible?.(dom.qaHeader, total > 0);
  if (!dom.qaMessages || !dom.qaInfo) return;
  if (!total) {
    dom.qaMessages.innerHTML = '';
    dom.qaInfo.textContent = '';
    return;
  }
  dom.qaMessages.innerHTML = convs.map((c, ci) => {
    if (!c.turns.length) return '';
    return '<div class="qa-conversation' + (ci === qa.activeIndex ? ' active' : '') + '" data-qa-conv="' + ci + '">' +
      c.turns.map((t) => qaTurnHtml(t)).join('') +
    '</div>';
  }).join('');
  const shown = convs.filter((c) => c.turns.length > 0).length;
  dom.qaInfo.textContent = '· ' + total + ' 轮' + (shown > 1 ? ' · ' + shown + ' 个对话' : '');
}

function scrollQaTurnIntoView() {
  try {
    const card = dom.qaMessages.querySelector('.qa-conversation.active .qa-turn:last-child') ||
      dom.qaMessages.querySelector('.qa-turn:last-child') || dom.qaMessages.lastElementChild;
    if (!card || typeof card.scrollIntoView !== 'function') return;
    card.scrollIntoView({ block: 'start' });
  } catch { /* ignore */ }
}

function cancelQaStreamSchedule(ref) {
  if (!ref) return;
  if (ref.timerId != null) { clearTimeout(ref.timerId); ref.timerId = null; }
  if (ref.rafId != null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ref.rafId);
    ref.rafId = null;
  }
}

export function splitMarkdownBlocks(text) {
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

function scheduleQaStreamRender(tabId = state.panelTabId) {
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

export function flushQaStreamRender(force, tabId = state.panelTabId) {
  const ui = panelUiOf(tabId);
  const ref = ui.qaStream;
  if (ref) {
    if (ref.timerId != null || ref.rafId != null) {
      if (!force) return;
      cancelQaStreamSchedule(ref);
    }
    ref.lastFlushMs = Date.now();
  }
  if (!panelShows(tabId) || !dom.qaMessages || !dom.doc) return;
  const qa = state.currentQa;
  if (!qa || !qa.conversations || qa.sceneCapture !== state.currentCapture) return;

  const ci = ref ? qa.conversations.indexOf(ref.conv) : -1;
  const ti = ref && ci >= 0 ? ref.conv.turns.indexOf(ref.turn) : -1;
  if (ci < 0 || ti < 0) {
    if (ref) renderQaTurns();
    return;
  }
  const el = dom.qaMessages.querySelector('.qa-conversation[data-qa-conv="' + ci + '"] .qa-turn:nth-child(' + (ti + 1) + ') .qa-a');
  if (!el) { renderQaTurns(); return; }

  const text = ref.turn.a || '';
  if (force || !text) {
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

  if (ref.el !== el || !ref.frozenEl || !ref.tailEl || ref.frozenEl.parentNode !== el || ref.tailEl.parentNode !== el || text.length < ref.frozenEnd) {
    el.textContent = '';
    const frozenEl = dom.doc.createElement('div');
    frozenEl.className = 'qa-a-frozen';
    const tailEl = dom.doc.createElement('div');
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
    const frag = dom.doc.createDocumentFragment();
    for (const block of frozen) {
      const holder = dom.doc.createElement('div');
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

export async function askQa() {
  if (state.qaStreaming || isTabBusy('capture', state.panelTabId)) return;
  const q = (dom.qaInput && dom.qaInput.value ? dom.qaInput.value : '').trim();
  if (!q) return;
  const initTabId = state.panelTabId;
  if (state.currentCapture && !state.currentCapture.text) {
    showQaStatus('未能提取页面文本', 'error', initTabId);
    return;
  }
  const initialCapture = state.currentCapture;
  const llm = await LLMClient.loadConfig();
  if (!LLMClient.isConfigReady(llm)) {
    showQaStatus('请先在设置页配置 LLM', 'error', initTabId);
    return;
  }
  if (!panelShows(initTabId) || (initialCapture && state.currentCapture !== initialCapture)) return;

  if (!state.currentCapture) {
    showQaStatus('正在自动抓取主要内容…', 'loading', initTabId);
    const captured = await capturePage('main', { autoExpand: false });
    if (!captured) {
      const capErr = panelUiOf(initTabId).badges.capture && panelUiOf(initTabId).badges.capture.text;
      showQaStatus(capErr || '自动抓取失败，无法回答', 'error', initTabId);
      return;
    }
    if (!panelShows(initTabId)) {
      clearStatusBar('qa', initTabId);
      return;
    }
  }
  if (!state.currentCapture.text) {
    showQaStatus('未能提取页面文本', 'error', initTabId);
    return;
  }

  const sceneCapture = state.currentCapture;
  const ownerTabId = captureOwnerTabId(sceneCapture);
  const qa = ensureQa();
  const conv = activeConversation(qa);
  if (conv.turns.length >= QA_MAX_TURNS) {
    showQaStatus(`本对话已达轮次上限（${QA_MAX_TURNS} 轮），请点「新对话」继续`, 'error', ownerTabId);
    return;
  }

  const sceneQa = qa;
  const sceneConv = conv;
  const turn = { q, a: '' };
  sceneConv.turns.push(turn);
  setQaDraft(ownerTabId, '');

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
  setTabBusy('qa', ownerTabId, true);
  const abortCtrl = new AbortController();
  setTabAbort('qa', ownerTabId, abortCtrl);
  qaProg.begin(ownerTabId);

  renderQaTurns();
  hooks.expandFrame?.(dom.qaHeader);
  scrollQaTurnIntoView();

  const webSearchOn = effectiveQaWebSearch(ownerTabId);
  qaProg.show(webSearchOn ? '正在思考（联网）…' : '正在思考…', ownerTabId);

  try {
    const answer = await LLMClient.chat(llm, buildQaMessages(sceneCapture, sceneConv.turns, { webSearch: webSearchOn }), {
      timeoutMs: state.summaryTimeoutMs,
      signal: abortCtrl.signal,
      sessionId: sceneConv.sessionId,
      webSearch: webSearchOn,
      onWebSearchFallback: () => {
        qaProg.show('当前模型不支持联网搜索，已自动关闭联网并重试…', ownerTabId);
      },
      onDelta: (_frag, full) => {
        turn.a = full;
        scheduleQaStreamRender(ownerTabId);
      },
      onFinishReason: (r) => { if (r === 'length') turn.truncated = true; },
    });

    turn.a = answer;
    if (state.currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      const doneText = '回答完成 · 用时 ' + fmtMs(qaProg.elapsed(ownerTabId));
      qaProg.finalize({}, ownerTabId);
      showQaStatus(doneText, 'success', ownerTabId);
      hooks.archiveQaToOrigin?.(sceneCapture, sceneQa);
      return;
    }

    renderQaTurns();
    const doneText = '回答完成 · 用时 ' + fmtMs(qaProg.elapsed(ownerTabId));
    qaProg.finalize({}, ownerTabId);
    showQaStatus(doneText, 'success', ownerTabId);
  } catch (e) {
    const idx = sceneConv.turns.indexOf(turn);
    if (idx >= 0) sceneConv.turns.splice(idx, 1);
    if (state.currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      qaProg.finalize({}, ownerTabId);
      return;
    }
    if (!(e && e.canceled)) setQaDraft(ownerTabId, q);
    renderQaTurns();
    const msg = llmErrorText(e, QA_ERR_LABELS);
    qaProg.finalize({ failed: true }, ownerTabId);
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

export function startNewConversation() {
  const qa = ensureQa();
  qa.conversations.push({ sessionId: LLMClient.newSessionId(), turns: [] });
  qa.activeIndex = qa.conversations.length - 1;
  clearStatusBar('qa');
  renderQaTurns();
}

export function switchConversation(ci) {
  const qa = state.currentQa;
  if (!qa || !qa.conversations || !qa.conversations[ci]) return;
  if (qa.activeIndex === ci) return;
  const prevIndex = qa.activeIndex;
  qa.activeIndex = ci;
  const nextEl = dom.qaMessages.querySelector('.qa-conversation[data-qa-conv="' + ci + '"]');
  if (!nextEl) {
    renderQaTurns();
    return;
  }
  const prevEl = dom.qaMessages.querySelector('.qa-conversation[data-qa-conv="' + prevIndex + '"]');
  if (prevEl) prevEl.classList.remove('active');
  else {
    const stale = dom.qaMessages.querySelector('.qa-conversation.active');
    if (stale && stale !== nextEl) stale.classList.remove('active');
  }
  nextEl.classList.add('active');
}

hooks.renderQaTurns = renderQaTurns;
