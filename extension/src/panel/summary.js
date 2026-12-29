/**
 * panel/summary.js — AI 摘要：字段快捷勾选、生成、阶段进度与错误分类
 */

import { LLMClient } from '../llm/index.js';
import { renderFields } from '../shared/render.js';
import {
  state, dom, hooks, panelUiOf, panelShows, captureOwnerTabId,
  isTabBusy, setTabBusy, setTabAbort, setSummaryLlmMs, getSummaryLlmMs,
  showSummaryStatus, setStatusTitle, setShareResult, summaryProg,
  fmtBytes, fmtMs, modeText, llmErrorText,
} from './state.js';
import { capturePage } from './capture.js';

const SUMMARY_PENDING_HTML = '<div class="summary-pending">正在生成摘要…</div>';
const SUMMARY_ERR_LABELS = {
  timeout: '摘要生成超时：LLM 端点长时间无响应，请检查网络或更换更快的模型后重试',
  fallback: '摘要失败',
};

export async function renderFieldChips() {
  const doc = dom.doc || document;
  const quick = doc.getElementById('fieldQuick');
  const chips = doc.getElementById('fieldChips');
  if (!quick || !chips) return;

  const sceneCapture = state.currentCapture;
  const sceneTabId = state.panelTabId;
  let llm;
  try {
    llm = await LLMClient.loadConfig();
  } catch {
    quick.style.display = 'none';
    return;
  }
  if (state.currentCapture !== sceneCapture || state.panelTabId !== sceneTabId) return;
  const fields = llm.fields || {};
  const keys = Object.keys(fields);
  if (!keys.length) { quick.style.display = 'none'; return; }

  const next = {};
  for (const k of keys) {
    next[k] = state.currentFieldSel && k in state.currentFieldSel
      ? !!state.currentFieldSel[k]
      : fields[k].enabled !== false;
  }
  state.currentFieldSel = next;
  quick.style.display = 'block';
  chips.innerHTML = '';
  for (const k of keys) {
    const label = fields[k].label || k;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'field-chip' + (state.currentFieldSel[k] ? ' on' : '');
    btn.textContent = label;
    btn.title = `${label}：${state.currentFieldSel[k] ? '已启用' : '未启用'}（本次摘要字段，仅当前页生效）`;
    btn.addEventListener('click', () => {
      state.currentFieldSel[k] = !state.currentFieldSel[k];
      btn.classList.toggle('on', state.currentFieldSel[k]);
      btn.title = `${label}：${state.currentFieldSel[k] ? '已启用' : '未启用'}（本次摘要字段，仅当前页生效）`;
    });
    chips.appendChild(btn);
  }
}

export function summaryFramePending() {
  return !!state.currentCapture && panelUiOf(state.panelTabId).summaryPendingCapture === state.currentCapture;
}

export function renderSummaryFrame() {
  const pending = summaryFramePending();
  hooks.setFrameCollapsible?.(dom.summaryHeader, !!state.currentSummary || pending);
  if (!dom.summaryFields) return;
  if (state.currentSummary) dom.summaryFields.innerHTML = renderFields(state.currentSummary);
  else dom.summaryFields.innerHTML = pending ? SUMMARY_PENDING_HTML : '';
}

function beginSummaryFrame(capture, tabId = state.panelTabId) {
  panelUiOf(tabId).summaryPendingCapture = capture || null;
  if (!panelShows(tabId)) return;
  renderSummaryFrame();
  hooks.expandFrame?.(dom.summaryHeader);
}

function endSummaryFrame(tabId = state.panelTabId, ok = false) {
  panelUiOf(tabId).summaryPendingCapture = null;
  if (!panelShows(tabId)) return;
  renderSummaryFrame();
  if (ok || state.currentSummary) hooks.expandFrame?.(dom.summaryHeader);
  else hooks.expandFrame?.(dom.captureHeader);
}

export function handleSummaryStage(stage, detail = {}, tabId = state.panelTabId) {
  switch (stage) {
    case 'pack':
      summaryProg.show(`打包页面文本 ${fmtBytes(detail.bytes)} · ${detail.fields} 个字段`, tabId);
      summaryProg.append(`打包页面文本 ${fmtBytes(detail.bytes)} · ${detail.fields} 个字段`, tabId);
      break;
    case 'llm':
      setSummaryLlmMs(tabId, 0);
      summaryProg.show(`正在调用 ${detail.model}（尝试 ${detail.attempt}/${detail.total} · ${modeText(detail.mode)}）`, tabId);
      summaryProg.append(`正在调用 ${detail.model}（尝试 ${detail.attempt}/${detail.total} · ${modeText(detail.mode)}）`, tabId);
      setStatusTitle('summary', detail.base || '', tabId);
      break;
    case 'retry':
      summaryProg.show(`降级：${modeText(detail.from)} 被拒 → 改用 ${modeText(detail.to)}，重试…`, tabId);
      summaryProg.append(`降级：${modeText(detail.from)} 被拒 → 改用 ${modeText(detail.to)}`, tabId);
      break;
    case 'parse':
      summaryProg.show('解析并渲染响应…', tabId);
      summaryProg.append('解析并渲染响应…', tabId);
      break;
    case 'done':
      setSummaryLlmMs(tabId, detail.llmMs || 0);
      break;
  }
}

export async function generateSummary() {
  if (isTabBusy('summary', state.panelTabId) || isTabBusy('capture', state.panelTabId)) return;
  const initTabId = state.panelTabId;
  if (state.currentCapture && !state.currentCapture.text) {
    showSummaryStatus('未能提取页面文本', 'error', initTabId);
    return;
  }
  const llm = await LLMClient.loadConfig();
  if (!LLMClient.isConfigReady(llm)) {
    showSummaryStatus('请先在设置页配置 LLM', 'error', initTabId);
    return;
  }

  let targetCapture = state.currentCapture;
  if (!targetCapture) {
    showSummaryStatus('正在自动抓取主要内容…', 'loading', initTabId);
    const captured = await capturePage('main', { autoExpand: false });
    if (!captured) {
      const capErr = panelUiOf(initTabId).badges.capture && panelUiOf(initTabId).badges.capture.text;
      showSummaryStatus(capErr || '自动抓取失败，无法生成摘要', 'error', initTabId);
      return;
    }
    targetCapture = (panelShows(initTabId) && state.currentCapture) ? state.currentCapture : captured;
  }

  if (!targetCapture.text) {
    showSummaryStatus('未能提取页面文本', 'error', captureOwnerTabId(targetCapture));
    return;
  }

  const ownerTabId = captureOwnerTabId(targetCapture);
  if (state.currentFieldSel && panelShows(ownerTabId)) {
    const nextFields = {};
    for (const [k, f] of Object.entries(llm.fields)) {
      nextFields[k] = { ...f, enabled: k in state.currentFieldSel ? !!state.currentFieldSel[k] : f.enabled !== false };
    }
    llm.fields = nextFields;
  }

  const abortCtrl = new AbortController();
  setTabAbort('summary', ownerTabId, abortCtrl);
  setSummaryLlmMs(ownerTabId, 0);
  setTabBusy('summary', ownerTabId, true);

  const sceneCapture = targetCapture;
  beginSummaryFrame(sceneCapture, ownerTabId);
  summaryProg.begin(ownerTabId);
  summaryProg.append('开始生成摘要', ownerTabId);
  summaryProg.show('正在准备…', ownerTabId);
  setShareResult(ownerTabId, null);

  try {
    const result = await LLMClient.summarize(llm, sceneCapture.text, {
      timeoutMs: state.summaryTimeoutMs,
      signal: abortCtrl.signal,
      headings: sceneCapture.headings,
      paragraphs: sceneCapture.paragraphs,
      onStage: (stage, detail) => handleSummaryStage(stage, detail, ownerTabId),
    });

    if (state.currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      const doneText = '摘要已生成 · LLM 用时 ' + fmtMs(getSummaryLlmMs(ownerTabId));
      summaryProg.append(doneText, ownerTabId);
      summaryProg.finalize({}, ownerTabId);
      showSummaryStatus(doneText, 'success', ownerTabId);
      endSummaryFrame(ownerTabId, true);
      hooks.archiveSummaryToOrigin?.(sceneCapture, result);
      return;
    }

    state.currentSummary = result;
    endSummaryFrame(ownerTabId, true);
    const doneText = '摘要已生成 · LLM 用时 ' + fmtMs(getSummaryLlmMs(ownerTabId));
    summaryProg.finalize({}, ownerTabId);
    summaryProg.append(doneText, ownerTabId);
    showSummaryStatus(doneText, 'success', ownerTabId);
  } catch (e) {
    if (state.currentCapture !== sceneCapture || !panelShows(ownerTabId)) {
      summaryProg.finalize({}, ownerTabId);
      endSummaryFrame(ownerTabId, false);
      return;
    }
    const msg = llmErrorText(e, SUMMARY_ERR_LABELS);
    summaryProg.finalize({ failed: true }, ownerTabId);
    summaryProg.append(msg, ownerTabId);
    showSummaryStatus(msg, 'error', ownerTabId);
    endSummaryFrame(ownerTabId, false);
  } finally {
    setTabBusy('summary', ownerTabId, false);
    setTabAbort('summary', ownerTabId, null);
  }
}

hooks.renderSummaryFrame = renderSummaryFrame;
hooks.renderFieldChips = renderFieldChips;
