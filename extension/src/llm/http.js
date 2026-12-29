/**
 * llm/http.js — LLM HTTP 调用层（OpenAI 兼容 chat/completions，非流式 + 流式 SSE）
 */

import { DEFAULT_LLM_TIMEOUT_MS, endpointKey, rememberJsonSchemaRejected } from './config.js';

export function buildChatUrl(base) {
  const b = String(base || '').replace(/\/+$/, '');
  return /\/chat\/completions$/.test(b) ? b : `${b}/chat/completions`;
}

export const OPENCODE_AI_HOST = /(^|\.)opencode\.ai$/i;

export function isOpencodeEndpoint(base) {
  try {
    return OPENCODE_AI_HOST.test(new URL(String(base)).hostname);
  } catch {
    return false;
  }
}

export function newSessionId() {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return 'ws-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function chatHeaders(base, key, sessionId) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (isOpencodeEndpoint(base)) headers['x-opencode-session'] = sessionId || newSessionId();
  return headers;
}

export async function callLLM(base, key, model, messages, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const ctrl = new AbortController();
  const external = opts.signal;
  const onExternalAbort = () => ctrl.abort();
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const payload = { ...(opts.extraBody || {}), model, messages };
    if (opts.responseFormat) payload.response_format = opts.responseFormat;
    const res = await fetch(buildChatUrl(base), {
      method: 'POST',
      headers: chatHeaders(base, key, opts.sessionId),
      signal: ctrl.signal,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`LLM HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}`);
      err.status = res.status;
      if (text) err.body = text.slice(0, 2000);
      throw err;
    }
    const data = await res.json();
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') throw new Error('LLM 响应缺少 content');
    opts.onFinishReason?.(choice.finish_reason);
    return content;
  } catch (e) {
    if (external && external.aborted) {
      const err = new Error('已取消');
      err.canceled = true;
      throw err;
    }
    if (e?.name === 'AbortError') throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

const NON_SCHEMA_4XX_RE = new RegExp(
  [
    'context[_\\s-]?length',
    'maximum\\s+context',
    'too\\s+many\\s+tokens',
    'token\\s+limit',
    'max[_\\s-]?tokens',
    'payload\\s+too\\s+large',
    'request\\s+too\\s+large',
    'context\\s+window',
    'content[_\\s-]?filter',
    'content[_\\s-]?policy',
    '\\bsafety\\b',
    '\\bmoderation\\b',
    '\\bpolicy\\b',
    'invalid[_\\s-]?api[_\\s-]?key',
    'insufficient[_\\s-]?(?:quota|balance|credit|funds)',
    '\\bquota\\b',
    '\\bbilling\\b',
    'rate[_\\s-]?limit',
    'too\\s+many\\s+requests',
    'model[_\\s-]?not[_\\s-]?found',
    'does\\s+not\\s+exist',
    'unknown\\s+model',
    'invalid\\s+model',
    'missing[_\\s-]?session',
  ].join('|'),
  'i'
);

export function isNonSchemaError(err) {
  const detail = `${err?.message || ''}\n${err?.body || ''}`;
  return NON_SCHEMA_4XX_RE.test(detail);
}

export async function callStructured(base, key, model, messages, schema, hardMessages, timeoutMs, opts = {}) {
  const { onStage, caps, onFinishReason } = opts;
  const skipSchema = !!(caps && caps[endpointKey(base, model)]);
  const attempts = skipSchema
    ? [
        { mode: 'json_object', msgs: hardMessages, fmt: { type: 'json_object' } },
        { mode: 'plain', msgs: hardMessages, fmt: null },
      ]
    : [
        { mode: 'json_schema', msgs: messages, fmt: { type: 'json_schema', json_schema: { name: 'combined_extract', strict: true, schema } } },
        { mode: 'json_object', msgs: hardMessages, fmt: { type: 'json_object' } },
        { mode: 'plain', msgs: hardMessages, fmt: null },
      ];
  let lastErr;
  for (let i = 0; i < attempts.length; i++) {
    const { mode, msgs, fmt } = attempts[i];
    onStage?.('llm', { attempt: i + 1, total: attempts.length, mode, base, model });
    try {
      return await callLLM(base, key, model, msgs, {
        responseFormat: fmt,
        timeoutMs,
        signal: opts.signal,
        onFinishReason,
        sessionId: opts.sessionId,
        extraBody: opts.extraBody,
      });
    } catch (e) {
      lastErr = e;
      const status = e?.status ?? Number((/^LLM HTTP (\d{3})/.exec(e?.message || '') || [])[1]);
      if (!hardMessages || !(status === 400 || status === 422) || isNonSchemaError(e)) throw e;
      if (mode === 'json_schema' && caps) rememberJsonSchemaRejected(base, model, caps);
      if (i + 1 < attempts.length) onStage?.('retry', { from: mode, to: attempts[i + 1].mode, reason: e.message });
    }
  }
  throw lastErr;
}

export async function callLLMStream(base, key, model, messages, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const ctrl = new AbortController();
  const external = opts.signal;
  const onExternalAbort = () => ctrl.abort();
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const payload = { ...(opts.extraBody || {}), model, messages, stream: true };
    const res = await fetch(buildChatUrl(base), {
      method: 'POST',
      headers: chatHeaders(base, key, opts.sessionId),
      signal: ctrl.signal,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`LLM HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}`);
      err.status = res.status;
      if (text) err.body = text.slice(0, 2000);
      throw err;
    }
    const ctype = String(res.headers?.get?.('content-type') || '');
    if (/json/i.test(ctype)) {
      const data = await res.json();
      const choice = data?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string') throw new Error('LLM 响应缺少 content');
      opts.onDelta?.(content, content);
      opts.onFinishReason?.(choice.finish_reason);
      return content;
    }
    if (!res.body || !/event-stream/i.test(ctype)) {
      try { res.body?.cancel?.()?.catch?.(() => {}); } catch { /* ignore */ }
      const err = new Error('端点未返回 SSE 流');
      err.noStream = true;
      throw err;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let out = '';
    let finishReason = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const chunk = line.slice(5).trim();
        if (!chunk || chunk === '[DONE]') continue;
        try {
          const choice = JSON.parse(chunk)?.choices?.[0];
          const delta = choice?.delta?.content;
          if (typeof delta === 'string' && delta) {
            out += delta;
            opts.onDelta?.(delta, out);
          }
          if (choice?.finish_reason) finishReason = choice.finish_reason;
        } catch { /* 半截 JSON 等待后续分片 */ }
      }
    }
    if (!out) {
      const err = new Error('LLM 流式响应为空');
      err.noStream = true;
      throw err;
    }
    opts.onFinishReason?.(finishReason);
    return out;
  } catch (e) {
    if (external && external.aborted) {
      const err = new Error('已取消');
      err.canceled = true;
      throw err;
    }
    if (e?.name === 'AbortError') throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}
