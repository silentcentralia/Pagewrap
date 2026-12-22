/**
 * llm-http.js — LLM HTTP 调用层（OpenAI 兼容 chat/completions，非流式 + 流式 SSE）
 *
 * 由 llm-client.js（969 行单 IIFE）按域拆出（F51 模块拆分，2026-09-22）。对外契约未变：
 * popup / sidepanel / options 仍只用 window.LLMClient（见 llm-api.js 的兼容门面）。
 * 模块之间只通过命名空间对象互访（window.LLMHttp），不共享裸全局符号——
 * 跨文件共享符号必须用 var / function / 命名空间对象（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';
  // ---- LLM HTTP（OpenAI 兼容 chat/completions）----
  function buildChatUrl(base) {
    const b = String(base || '').replace(/\/+$/, '');
    return /\/chat\/completions$/.test(b) ? b : `${b}/chat/completions`;
  }

  // ---- OpenCode Go / Zen 会话头（2026-09-18）----
  // opencode.ai/zen（含 Go 订阅端点 zen/go，即错误里的 "Console Go"）自 2026-09-06 起要求
  // 每个推理请求带 `x-opencode-session`——每条会话一个稳定 id，缺失即
  // 400 MissingSessionID（"Request is missing x-opencode-session and cannot be routed efficiently"）。
  // 只对 opencode.ai 注入：其它端点（含用户自建代理）不认识这个头，白送一个跨请求稳定的标识符
  // 没有收益。（厂商另一项要求「客户端自报 User-Agent」在浏览器 fetch 里不可达——UA 是禁止修改的头。）
  const OPENCODE_AI_HOST = /(^|\.)opencode\.ai$/i;

  function isOpencodeEndpoint(base) {
    try { return OPENCODE_AI_HOST.test(new URL(String(base)).hostname); } catch { return false; } // 非法 base 交给 fetch 报错
  }

  // 会话 id：一律 opaque 随机串，不含页面 URL/用户信息（厂商只拿它做路由与前缀缓存分片）。
  function newSessionId() {
    const c = typeof crypto !== 'undefined' ? crypto : null;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return 'ws-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  // 请求头：opencode 端点自动补 x-opencode-session。调用方没给会话 id 时现生成一个——
  // 「任何一次推理请求都不裸奔」优先于「id 跨轮稳定」，缺 id 只会少占路由/缓存优化的便宜，
  // 缺头则是硬 400。（稳定 id 的传递：summarize 一次调用内降级重试共用一个；
  // 问答由 popup 存在会话对象上，同一对话的各轮共用。）
  function chatHeaders(base, key, sessionId) {
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (isOpencodeEndpoint(base)) headers['x-opencode-session'] = sessionId || newSessionId();
    return headers;
  }

  async function callLLM(base, key, model, messages, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
    const ctrl = new AbortController();
    // 外部取消信号（popup「取消」按钮）：外部 signal 中止时同步中止内部 controller。
    // 不用 AbortSignal.any（Firefox 109+ 兼容），监听外部 signal 转发到内部 ctrl。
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
        err.status = res.status; // 供 callStructured 区分「格式被拒」与「限流/鉴权」（消息文本可被端点改写，状态码才是事实）
        throw err;
      }
      const data = await res.json();
      const choice = data?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string') throw new Error('LLM 响应缺少 content');
      // 把 finish_reason 交给上层：'length' 表示输出被长度上限截断（JSON 几乎必然不完整），
      // 由 summarize 转成具体失败原因，避免退化成「全字段解析失败」这种误导性提示（2026-09-10）。
      opts.onFinishReason?.(choice.finish_reason);
      return content;
    } catch (e) {
      // 用户取消优先：外部 signal 已中止 → 抛「已取消」（canceled 标记，popup 区分于超时）
      if (external && external.aborted) { const err = new Error('已取消'); err.canceled = true; throw err; }
      // AbortError = 超时中止（fetch 信号），转成可读错误；否则原样抛出
      if (e?.name === 'AbortError') throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * 单次合并调用 + 降级：primary 走 response_format.json_schema（strict）；
   * 400/422（端点不认识该响应格式——DeepSeek/Qwen 等国产端点不支持 json_schema）→ json_object 重试；
   * json_object 同样被 400/422 拒 → 纯文本重试（不带 response_format，靠 stripFences + 宽容解析兜底）。
   * 其余错误码（429 限流 / 401·403 鉴权 / 5xx / 超时 / 网络）不降级：重试只会翻倍等待，且会把端点能力记错。
   *
   * 端点能力探测：某 base|model 的 json_schema 已被 400 拒绝过（capabilities 记忆）时，
   * 跳过 json_schema 直接从 json_object 开始（尝试链变为 [json_object, plain] 共 2 种模式）。
   *
   * 每次尝试前调 onStage('llm', {attempt,total,mode,base,model})，降级切换时调
   * onStage('retry', {from,to,reason})——让 popup 显示"正在等 LLM"是第几次、什么模式，
   * 消除降级重试静默放大等待的盲区。
   */
  async function callStructured(base, key, model, messages, schema, hardMessages, timeoutMs, opts = {}) {
    const { onStage, caps, onFinishReason } = opts;
    const skipSchema = !!(caps && caps[LLMConfig.endpointKey(base, model)]);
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
        return await callLLM(base, key, model, msgs, { responseFormat: fmt, timeoutMs, signal: opts.signal, onFinishReason, sessionId: opts.sessionId, extraBody: opts.extraBody });
      } catch (e) {
        lastErr = e;
        // 只有「端点以 400/422 明确拒绝该响应格式」才降级重试；超时/网络/取消/5xx 直接抛出。
        // 429（限流）/401·403（鉴权）/404 等与响应格式无关——重试只会把等待翻倍，且会把端点能力记错：
        // 曾把一次 429 记成「该端点不支持 json_schema」，此后该端点永久跳过结构化输出（静默降质）。
        const status = e?.status ?? Number((/^LLM HTTP (\d{3})/.exec(e?.message || '') || [])[1]);
        if (!hardMessages || !(status === 400 || status === 422)) throw e;
        // json_schema 被端点 400 拒绝 → 记忆端点能力（本会话+本地存储跳过它）
        if (mode === 'json_schema' && caps) LLMConfig.rememberJsonSchemaRejected(base, model, caps);
        if (i + 1 < attempts.length) onStage?.('retry', { from: mode, to: attempts[i + 1].mode, reason: e.message });
      }
    }
    throw lastErr;
  }
  /**
   * 流式调用（F37 网页问答）：POST stream:true，解析 SSE 分片，逐 delta 回调 onDelta。
   * 与 callLLM 同款的超时/外部取消/错误分类；端点不返回 event-stream（部分端点忽略
   * stream 参数直接回完整 JSON）或流为空时抛 err.noStream，由 chat() 回落非流式。
   */
  async function callLLMStream(base, key, model, messages, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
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
        throw err;
      }
      // 端点忽略 stream 参数回整包 JSON → 标记回落，不在这里做二次解析
      const ctype = String(res.headers?.get?.('content-type') || '');
      if (!res.body || !/event-stream/i.test(ctype)) {
        const err = new Error('端点未返回 SSE 流');
        err.noStream = true;
        throw err;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '', out = '', finishReason = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue; // 空行/注释/event: 行
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const choice = JSON.parse(payload)?.choices?.[0];
            const delta = choice?.delta?.content;
            if (typeof delta === 'string' && delta) {
              out += delta;
              opts.onDelta?.(delta, out);
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;
          } catch { /* 半截 JSON（SSE 分片跨界）→ 留在 buf 等下一片拼齐 */ }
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
      if (external && external.aborted) { const err = new Error('已取消'); err.canceled = true; throw err; }
      if (e?.name === 'AbortError') throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onExternalAbort);
    }
  }

  // ---- 模块导出：本文件全部顶层声明挂到命名空间；跨文件引用一律走 LLMHttp.xxx ----
  window.LLMHttp = {
    buildChatUrl,
    OPENCODE_AI_HOST,
    isOpencodeEndpoint,
    newSessionId,
    chatHeaders,
    callLLM,
    callStructured,
    callLLMStream,
  };
})();
