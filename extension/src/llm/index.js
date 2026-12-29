/**
 * llm/index.js — LLM 对外门面（summarize / chat / testConnection + 全部配置与工具方法）
 */

import * as LLMProviders from './providers.js';
import * as LLMConfig from './config.js';
import * as LLMPrompt from './prompt.js';
import * as LLMHttp from './http.js';
import * as LLMParse from './parse.js';

export async function summarize(config, content, opts = {}) {
  const fields = LLMConfig.safeParseFields(config.fields);
  const enabled = Object.entries(fields)
    .filter(([, f]) => f.enabled)
    .map(([key, f]) => ({ key, ...f }));
  if (!enabled.length) throw new Error('没有启用的摘要字段，请在设置页至少启用一个');
  if (!LLMProviders.isConfigReady(config)) throw new Error('请在设置页配置 LLM');
  const { extraBodyObj } = LLMProviders.buildRequestExtras(config, { useWebSearch: false });

  const caps = await LLMConfig.loadCapabilities();
  const onStage = opts.onStage;
  const t0 = Date.now();
  onStage?.('pack', { bytes: LLMParse.byteLength(content), fields: enabled.length });
  const schema = LLMPrompt.buildCombinedSchema(enabled);
  const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
  const sessionId = opts.sessionId || LLMHttp.newSessionId();
  const tLlm = Date.now();
  let finishReason = '';
  const raw = await LLMHttp.callStructured(
    config.apiBase,
    config.apiKey,
    config.model,
    LLMPrompt.combinedMessages(enabled, content, schema, false, opts.headings, opts.paragraphs),
    schema,
    LLMPrompt.combinedMessages(enabled, content, schema, true, opts.headings, opts.paragraphs),
    timeoutMs,
    { onStage, signal: opts.signal, caps, sessionId, extraBody: extraBodyObj, onFinishReason: (r) => { finishReason = r; } }
  );
  const llmMs = Date.now() - tLlm;
  onStage?.('parse', {});
  const result = LLMParse.parseCombinedResponse(enabled, raw, {
    failReason: finishReason === 'length' ? '输出被长度上限截断' : '',
    headings: opts.headings,
    paragraphs: opts.paragraphs,
  });
  onStage?.('done', { llmMs, totalMs: Date.now() - t0, fields: enabled.length });
  return result;
}

export async function chat(config, messages, opts = {}) {
  if (!LLMProviders.isConfigReady(config)) throw new Error('请在设置页配置 LLM');
  const timeoutMs = opts.timeoutMs ?? LLMConfig.DEFAULT_LLM_TIMEOUT_MS;
  const sessionId = opts.sessionId || LLMHttp.newSessionId();
  const useWebSearch = typeof opts.webSearch === 'boolean' ? opts.webSearch : !!config.webSearch;
  const { extraBodyObj, webSearchApplied } = LLMProviders.buildRequestExtras(config, { useWebSearch });

  const runWithExtras = async (extraBody) => {
    let delivered = false;
    if (opts.stream !== false && typeof opts.onDelta === 'function') {
      const onDelta = (frag, full) => { delivered = true; opts.onDelta(frag, full); };
      try {
        return await LLMHttp.callLLMStream(config.apiBase, config.apiKey, config.model, messages, { ...opts, timeoutMs, sessionId, extraBody, onDelta });
      } catch (e) {
        const fallbackable = e?.noStream || e?.status === 400 || e?.status === 422;
        if (delivered || !fallbackable) { e._delivered = delivered; throw e; }
      }
    }
    return LLMHttp.callLLM(config.apiBase, config.apiKey, config.model, messages, { timeoutMs, signal: opts.signal, sessionId, extraBody, onFinishReason: opts.onFinishReason });
  };

  try {
    return await runWithExtras(extraBodyObj);
  } catch (e) {
    const status = e?.status ?? Number((/^LLM HTTP (\d{3})/.exec(e?.message || '') || [])[1]);
    if (webSearchApplied && !e._delivered && (status === 400 || status === 422)) {
      const { extraBodyObj: fallbackExtras } = LLMProviders.buildRequestExtras(config, { useWebSearch: false });
      opts.onWebSearchFallback?.(e);
      return await runWithExtras(fallbackExtras);
    }
    throw e;
  }
}

export async function testConnection(config, opts = {}) {
  if (!LLMProviders.isConfigReady(config)) throw new Error('请先填写 API Base / API Key / 模型');
  const { extraBodyObj } = LLMProviders.buildRequestExtras(config, { useWebSearch: false });
  const timeoutMs = opts.timeoutMs ?? 20000;
  const messages = [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'ping' },
  ];
  await LLMHttp.callLLM(config.apiBase, config.apiKey, config.model, messages, { timeoutMs, extraBody: extraBodyObj });
  return true;
}

export const LLMClient = {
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
  LEGACY_TASK_LIST_PROMPT_V2: LLMConfig.LEGACY_TASK_LIST_PROMPT_V2,
  LEGACY_TASK_LIST_PROMPT_V3: LLMConfig.LEGACY_TASK_LIST_PROMPT_V3,
  DEFAULT_LLM_TIMEOUT_MS: LLMConfig.DEFAULT_LLM_TIMEOUT_MS,
  PROVIDERS: LLMProviders.PRESETS,
  getPreset: LLMProviders.getPreset,
  detectPresetByBase: LLMProviders.detectPresetByBase,
  isConfigReady: LLMProviders.isConfigReady,
  buildModelsUrl: LLMProviders.buildModelsUrl,
  fetchProviderModels: LLMProviders.fetchProviderModels,
  fetchModelsDevCatalog: LLMProviders.fetchModelsDevCatalog,
  parseExtraBody: LLMProviders.parseExtraBody,
  webSearchPayloadFor: LLMProviders.webSearchPayloadFor,
  buildRequestExtras: LLMProviders.buildRequestExtras,
  createProfile: LLMConfig.createProfile,
  setActiveProfile: LLMConfig.setActiveProfile,
  sanitizeFields: LLMConfig.sanitizeFields,
  safeParseFields: LLMConfig.safeParseFields,
  loadConfig: LLMConfig.loadConfig,
  saveConfig: LLMConfig.saveConfig,
  resetCapabilitiesCache: LLMConfig.resetCapabilitiesCache,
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
  summarize,
  chat,
  testConnection,
};

export default LLMClient;
