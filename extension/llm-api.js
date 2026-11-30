/**
 * llm-api.js — 对外门面：summarize / chat / testConnection + window.LLMClient 兼容门面（键集不变）
 *
 * 由 llm-client.js（969 行单 IIFE）按域拆出（F51 模块拆分，2026-09-22）。对外契约未变：
 * popup / sidepanel / options 仍只用 window.LLMClient（见 llm-api.js 的兼容门面）。
 * 模块之间只通过命名空间对象互访（window.LLMClient），不共享裸全局符号——
 * 跨文件共享符号必须用 var / function / 命名空间对象（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';
  /**
   * 入口：一次 LLM 调用生成全部启用字段。
   * @param {object} config {apiBase, apiKey, model, fields}
   * @param {string} content 页面主内容纯文本（非 HTML）
   * @param {object} [opts]
   *   - timeoutMs 单次调用超时
   *   - signal 外部取消 AbortSignal（popup「取消」按钮）
   *   - headings 标题锚点清单 [{id,level,text}]（content.js 抓取带回，注入 {{headings}} 占位符）
   *   - paragraphs 段落锚点清单 [{id,text}]（F36 迭代三，注入 {{paragraphs}} 占位符）
   *   - onStage(stage, detail) 阶段回调：'pack'|'llm'|'retry'|'parse'|'done'
   *   - sessionId opencode 端点会话 id（缺省现生成一个；同一次调用内的降级重试共用）
   * @returns {Promise<{fields,formats,labels}>}
   */
  async function summarize(config, content, opts = {}) {
    const fields = LLMConfig.safeParseFields(config.fields);
    const enabled = Object.entries(fields)
      .filter(([, f]) => f.enabled)
      .map(([key, f]) => ({ key, ...f }));
    if (!enabled.length) throw new Error('没有启用的摘要字段，请在设置页至少启用一个');
    if (!config.apiBase || !config.apiKey || !config.model) throw new Error('请在设置页配置 LLM');

    const caps = await LLMConfig.loadCapabilities(); // 端点能力记忆（json_schema 是否被该端点拒绝过）
    const onStage = opts.onStage;
    const t0 = Date.now();
    onStage?.('pack', { bytes: LLMParse.byteLength(content), fields: enabled.length });
    const schema = LLMPrompt.buildCombinedSchema(enabled);
    const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
    // 会话 id：一次 summarize = 一条会话（含其间的降级重试）→ 整个降级链共用一个 id，
    // opencode 端点才认得出这是同一条对话（路由 + 前缀缓存），详见 chatHeaders。
    const sessionId = opts.sessionId || LLMHttp.newSessionId();
    const tLlm = Date.now();
    let finishReason = ''; // 'length' = 输出被长度上限截断（JSON 必然不完整）
    const raw = await LLMHttp.callStructured(
      config.apiBase, config.apiKey, config.model,
      LLMPrompt.combinedMessages(enabled, content, schema, false, opts.headings, opts.paragraphs),
      schema,
      LLMPrompt.combinedMessages(enabled, content, schema, true, opts.headings, opts.paragraphs),
      timeoutMs,
      { onStage, signal: opts.signal, caps, sessionId, onFinishReason: (r) => { finishReason = r; } }
    );
    const llmMs = Date.now() - tLlm;
    onStage?.('parse', {});
    const result = LLMParse.parseCombinedResponse(enabled, raw, {
      failReason: finishReason === 'length' ? '输出被长度上限截断' : '',
    });
    onStage?.('done', { llmMs, totalMs: Date.now() - t0, fields: enabled.length });
    return result;
  }
  /**
   * 多轮对话入口（F37 网页问答）：纯文本回答，流式优先。
   * @param {object} config {apiBase, apiKey, model}（与 summarize 同源的插件 LLM 配置）
   * @param {Array<{role:string, content:string}>} messages 完整消息序列（system + 页面 context + 历史轮次）
   * @param {object} [opts]
   *   - timeoutMs 超时（默认与摘要一致 120s）
   *   - signal 外部取消 AbortSignal（「取消」按钮中断流）
   *   - stream 是否尝试流式（默认 true）；需配合 onDelta
   *   - onDelta(fragment, full) 流式增量回调：本片文本 + 目前累计全文
   *   - onFinishReason(finishReason) 'length' = 输出被截断
   *   - sessionId opencode 端点会话 id：同一对话的各轮应传同一个（popup 存在 currentQa 上），
   *     缺省每次调用现生成一个（仍带合法头，只是少占路由/前缀缓存的便宜）
   * @returns {Promise<string>} 完整回答文本
   *
   * 回落策略：端点以 400/422 拒绝 stream 参数、或未返回 event-stream、或流为空时，
   * **且尚未吐出任何 delta**，回落一次非流式 callLLM；用户取消/超时/限流/鉴权错误
   * 不回落（重试只会翻倍等待）；已吐出 delta 后失败不回落（回落会重复渲染已显示内容）。
   */
  async function chat(config, messages, opts = {}) {
    if (!config.apiBase || !config.apiKey || !config.model) throw new Error('请在设置页配置 LLM');
    const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
    // 一次 chat 调用 = 一条对话轮次：流式与它的非流式回落必须共用同一个 opencode 会话 id
    // （调用方没给就现在生成一个，别让回落的那次请求被厂商当成另一条对话）。
    const sessionId = opts.sessionId || LLMHttp.newSessionId();
    if (opts.stream !== false && typeof opts.onDelta === 'function') {
      let delivered = false;
      const onDelta = (frag, full) => { delivered = true; opts.onDelta(frag, full); };
      try {
        return await LLMHttp.callLLMStream(config.apiBase, config.apiKey, config.model, messages, { ...opts, timeoutMs, sessionId, onDelta });
      } catch (e) {
        const fallbackable = e?.noStream || e?.status === 400 || e?.status === 422;
        if (delivered || !fallbackable) throw e;
      }
    }
    return LLMHttp.callLLM(config.apiBase, config.apiKey, config.model, messages, { timeoutMs, signal: opts.signal, sessionId, onFinishReason: opts.onFinishReason });
  }
  /**
   * 测试连接：发一条最小 chat 请求（"ping"），端点接受配置且返回合法响应即成功。
   * 不展示 LLM 对话内容。
   */
  async function testConnection(config, opts = {}) {
    if (!config.apiBase || !config.apiKey || !config.model) throw new Error('请先填写 API Base / API Key / 模型');
    const timeoutMs = opts.timeoutMs ?? 20000;
    const messages = [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'ping' },
    ];
    await LLMHttp.callLLM(config.apiBase, config.apiKey, config.model, messages, { timeoutMs });
    return true;
  }

  // ---- 对外兼容门面：键集与拆分前 window.LLMClient 相同（popup/sidepanel/options/单测零改动）----
  window.LLMClient = {
    STORAGE_KEY: LLMConfig.STORAGE_KEY,
    DEFAULT_FIELDS: LLMConfig.DEFAULT_FIELDS,
    LEGACY_OUTLINE_PROMPT: LLMConfig.LEGACY_OUTLINE_PROMPT,
    LEGACY_OUTLINE_PROMPT_V2: LLMConfig.LEGACY_OUTLINE_PROMPT_V2,
    LEGACY_OUTLINE_PROMPT_V3: LLMConfig.LEGACY_OUTLINE_PROMPT_V3,
    LEGACY_OUTLINE_PROMPT_V4: LLMConfig.LEGACY_OUTLINE_PROMPT_V4,
    LEGACY_OUTLINE_PROMPT_V5: LLMConfig.LEGACY_OUTLINE_PROMPT_V5,
    LEGACY_OUTLINE_PROMPT_V6: LLMConfig.LEGACY_OUTLINE_PROMPT_V6,
    TASK_LIST_PROMPT: LLMConfig.TASK_LIST_PROMPT,
    LEGACY_TASK_LIST_PROMPT: LLMConfig.LEGACY_TASK_LIST_PROMPT,
    DEFAULT_LLM_TIMEOUT_MS: LLMConfig.DEFAULT_LLM_TIMEOUT_MS,
    sanitizeFields: LLMConfig.sanitizeFields,
    safeParseFields: LLMConfig.safeParseFields,
    loadConfig: LLMConfig.loadConfig,
    saveConfig: LLMConfig.saveConfig,
    buildChatUrl: LLMHttp.buildChatUrl,
    newSessionId: LLMHttp.newSessionId,
    buildCombinedSchema: LLMPrompt.buildCombinedSchema,
    buildCombinedPrompt: LLMPrompt.buildCombinedPrompt,
    applyHeadingsPlaceholder: LLMPrompt.applyHeadingsPlaceholder,
    applyParagraphsPlaceholder: LLMPrompt.applyParagraphsPlaceholder,
    buildHeadingsBlock: LLMPrompt.buildHeadingsBlock,
    buildParagraphBlock: LLMPrompt.buildParagraphBlock,
    parseCombinedResponse: LLMParse.parseCombinedResponse,
    parseFieldValue: LLMParse.parseFieldValue,
    validateField: LLMParse.validateField,
    jsonToReadable: LLMParse.jsonToReadable,
    summarize: summarize,
    chat: chat,
    testConnection: testConnection,
  };
})();
