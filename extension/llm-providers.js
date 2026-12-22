/**
 * llm-providers.js — LLM 提供商预设注册表 + /models 拉取 + models.dev 参考目录 + 联网搜索/额外参数映射
 *
 * 与 llm-{config,prompt,http,parse,api}.js 同属 llm 模块组（清单见 extension/modules.json）。
 * 跨文件只通过 window.LLMProviders 命名空间互访（见 test/module-boundary.test.mjs 的 R1/R2 守卫）。
 */
(function () {
  'use strict';

  const STORAGE_MODELS_DEV_KEY = 'llmModelsDevCache';
  const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000;
  const DEFAULT_MODELS_TIMEOUT_MS = 15000;
  const RESERVED_BODY_KEYS = new Set(['model', 'messages', 'stream', 'response_format']);

  // 主流 LLM 提供商预设：只固定几乎不变的接口根地址、models.dev 对应 id 与平台特色能力写法；
  // 具体模型列表通过平台自带 GET /models 或按需读取 models.dev 公开目录动态获取，同时始终允许手动输入。
  const PRESETS = [
    {
      id: 'openai',
      name: 'OpenAI',
      apiBase: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
      modelsDevId: 'openai',
      hostMatch: /(^|\.)openai\.com$/i,
      webSearchMode: 'openai_tools',
      webSearchHint: 'OpenAI 联网搜索将附带 tools: [{"type":"web_search"}]（仅部分支持联网的模型生效；若模型不支持将自动降级）',
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      apiBase: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      suggestedModels: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'],
      modelsDevId: 'deepseek',
      hostMatch: /(^|\.)deepseek\.com$/i,
      webSearchMode: 'deepseek_tools',
      webSearchHint: 'DeepSeek 官方接口将附带内置联网工具 deepseek_web_search（需配合支持联网的模型如 deepseek-flash；旧模型不支持时将自动降级）',
    },
    {
      id: 'qwen',
      name: '阿里通义千问 (DashScope)',
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      defaultModel: 'qwen-plus',
      suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwq-plus'],
      modelsDevId: 'alibaba',
      hostMatch: /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/i,
      webSearchMode: 'dashscope_flag',
      webSearchHint: '通义千问 DashScope 兼容接口将附带 enable_search: true 开启联网搜索',
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      apiBase: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-4o-mini',
      suggestedModels: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-flash', 'deepseek/deepseek-chat'],
      modelsDevId: 'openrouter',
      hostMatch: /(^|\.)openrouter\.ai$/i,
      webSearchMode: 'openrouter_plugins',
      webSearchHint: 'OpenRouter 将附带 plugins: [{"id":"web"}] 开启联网搜索（也可在模型名后直接加 :online）',
    },
    {
      id: 'gemini',
      name: 'Google Gemini (OpenAI 兼容)',
      apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
      defaultModel: 'gemini-2.5-flash',
      suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
      modelsDevId: 'google',
      hostMatch: /(^|\.)generativelanguage\.googleapis\.com$/i,
      webSearchMode: 'none',
      webSearchHint: 'Gemini 的 OpenAI 兼容层对原生搜索支持有限，可按需在下方「额外请求参数」中填写自定义 JSON',
    },
    {
      id: 'zhipu',
      name: '智谱清言 (BigModel / GLM)',
      apiBase: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModel: 'glm-4-flash',
      suggestedModels: ['glm-4-flash', 'glm-4-plus', 'glm-4-air'],
      modelsDevId: 'zhipuai',
      hostMatch: /(^|\.)bigmodel\.cn$/i,
      webSearchMode: 'zhipu_tools',
      webSearchHint: '智谱 BigModel 将附带 tools: [{"type":"web_search","web_search":{"enable":true}}]',
    },
    {
      id: 'moonshot',
      name: 'Moonshot (Kimi)',
      apiBase: 'https://api.moonshot.cn/v1',
      defaultModel: 'moonshot-v1-8k',
      suggestedModels: ['moonshot-v1-8k', 'moonshot-v1-32k', 'kimi-k2-0711-preview'],
      modelsDevId: 'moonshotai',
      hostMatch: /(^|\.)moonshot\.(cn|ai)$/i,
      webSearchMode: 'none',
      webSearchHint: 'Kimi 联网搜索在官方接口为独立工具端点；如使用支持联网参数的中转网关，可在下方「额外请求参数」中填写',
    },
    {
      id: 'siliconflow',
      name: '硅基流动 (SiliconFlow)',
      apiBase: 'https://api.siliconflow.cn/v1',
      defaultModel: 'deepseek-ai/DeepSeek-V3',
      suggestedModels: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
      modelsDevId: 'siliconflow',
      hostMatch: /(^|\.)siliconflow\.(cn|com)$/i,
      webSearchMode: 'none',
      webSearchHint: '硅基流动暂无统一联网参数，可按模型文档在下方「额外请求参数」中填写 JSON',
    },
    {
      id: 'volcengine',
      name: '火山引擎 (方舟 / 豆包)',
      apiBase: 'https://ark.cn-beijing.volces.com/api/v3',
      defaultModel: '',
      suggestedModels: [],
      modelsDevId: 'volcengine',
      hostMatch: /(^|\.)volces\.com$/i,
      webSearchMode: 'none',
      webSearchHint: '火山引擎方舟需填写推理接入点 ID 作为模型名；如需额外参数可在下方 JSON 中填写',
    },
    {
      id: 'xai',
      name: 'xAI (Grok)',
      apiBase: 'https://api.x.ai/v1',
      defaultModel: 'grok-3-mini',
      suggestedModels: ['grok-3-mini', 'grok-3'],
      modelsDevId: 'xai',
      hostMatch: /(^|\.)x\.ai$/i,
      webSearchMode: 'xai_search',
      webSearchHint: 'xAI Grok 将附带 search_parameters: {"mode":"auto"} 开启联网搜索',
    },
    {
      id: 'opencode',
      name: 'OpenCode Go',
      apiBase: 'https://opencode.ai/zen/go/v1',
      defaultModel: 'kimi-k2.5',
      suggestedModels: ['kimi-k2.5', 'glm-5', 'minimax-m2.5'],
      modelsDevId: 'opencode',
      hostMatch: /(^|\.)opencode\.ai$/i,
      webSearchMode: 'none',
      webSearchHint: 'OpenCode Go 必需的 x-opencode-session 会话头由扩展自动带上',
    },
    {
      id: 'ollama',
      name: '本地 Ollama',
      apiBase: 'http://localhost:11434/v1',
      defaultModel: 'llama3.2',
      suggestedModels: ['llama3.2', 'qwen2.5', 'deepseek-r1'],
      modelsDevId: '',
      keyOptional: true,
      hostMatch: /^(localhost|127\.0\.0\.1|\[::1\])$/i,
      webSearchMode: 'none',
      webSearchHint: '本地 Ollama 无需填写 API Key（留空即可），点「拉取平台模型」可读取本机已拉取的模型',
    },
    {
      id: 'custom',
      name: '自定义 (OpenAI 兼容)',
      apiBase: '',
      defaultModel: '',
      suggestedModels: [],
      modelsDevId: '',
      hostMatch: null,
      webSearchMode: 'none',
      webSearchHint: '自定义平台：若接口支持联网搜索或其他扩展参数，可在下方「额外请求参数」中填写 JSON',
    },
  ];

  const PRESET_MAP = Object.fromEntries(PRESETS.map((p) => [p.id, p]));

  function getPreset(id) {
    return (id && PRESET_MAP[id]) || PRESET_MAP.custom;
  }

  function detectPresetByBase(apiBase) {
    if (!apiBase) return PRESET_MAP.custom;
    let host = '';
    try {
      host = new URL(String(apiBase).trim()).hostname;
    } catch {
      return PRESET_MAP.custom;
    }
    for (const p of PRESETS) {
      if (p.hostMatch && p.hostMatch.test(host)) return p;
    }
    return PRESET_MAP.custom;
  }

  function isLocalApiBase(apiBase) {
    if (!apiBase) return false;
    try {
      const host = new URL(String(apiBase).trim()).hostname;
      return /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i.test(host);
    } catch {
      return false;
    }
  }

  function isConfigReady(config) {
    if (!config) return false;
    const base = String(config.apiBase || '').trim();
    const model = String(config.model || '').trim();
    const key = String(config.apiKey || '').trim();
    if (!base || !model) return false;
    if (!key && !isLocalApiBase(base)) return false;
    return true;
  }

  // ---- /models 端点拉取（各平台 OpenAI 兼容模型列表）----
  function buildModelsUrl(apiBase) {
    const b = String(apiBase || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
    return /\/models$/i.test(b) ? b : `${b}/models`;
  }

  function parseModelsResponse(data) {
    let rawList = [];
    if (Array.isArray(data)) rawList = data;
    else if (data && Array.isArray(data.data)) rawList = data.data;
    else if (data && Array.isArray(data.models)) rawList = data.models;
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const id = typeof item === 'string' ? item.trim() : String(item && (item.id || item.name) || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    out.sort((a, b) => a.localeCompare(b));
    return out;
  }

  async function fetchProviderModels(apiBase, apiKey, opts = {}) {
    const base = String(apiBase || '').trim();
    if (!base) throw new Error('请先填写 API Base URL');
    const url = buildModelsUrl(base);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: ctrl.signal });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`拉取模型失败 HTTP ${res.status}${text ? ': ' + text.slice(0, 160) : ''}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const models = parseModelsResponse(data);
      if (!models.length) throw new Error('平台返回的模型列表为空，请手动填写模型名称');
      return models;
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`拉取模型超时（${Math.round(timeoutMs / 1000)}s）`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- models.dev 开源参考目录（按需拉取 + 本地缓存，不主动后台请求）----
  function parseModelsDevProvider(json, modelsDevId) {
    if (!json || typeof json !== 'object') return { apiBase: '', models: [] };
    // 兼容单平台分片（https://models.dev/providers/{id}.json）与全量目录（https://models.dev/api.json）
    let entry = json;
    if (!entry.models && modelsDevId && json[modelsDevId] && typeof json[modelsDevId] === 'object') {
      entry = json[modelsDevId];
    }
    const apiBase = typeof entry.api === 'string' ? entry.api.trim() : '';
    const rawModels = entry.models && typeof entry.models === 'object' ? entry.models : {};
    const list = [];
    const seen = new Set();
    const items = Array.isArray(rawModels) ? rawModels : Object.entries(rawModels).map(([k, v]) => ({ id: (v && v.id) || k, ...(v && typeof v === 'object' ? v : {}) }));
    for (const m of items) {
      const id = String((m && m.id) || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        name: String((m && m.name) || id),
        reasoning: !!(m && m.reasoning),
        toolCall: !!(m && m.tool_call),
        context: Number(m && m.limit && m.limit.context) || 0,
      });
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    return { apiBase, models: list };
  }

  async function loadModelsDevCache() {
    try {
      const got = (await chrome.storage.local.get(STORAGE_MODELS_DEV_KEY))[STORAGE_MODELS_DEV_KEY];
      return got && typeof got === 'object' ? got : {};
    } catch {
      return {};
    }
  }

  async function saveModelsDevCache(cache) {
    try {
      await chrome.storage.local.set({ [STORAGE_MODELS_DEV_KEY]: cache });
    } catch { /* 写缓存失败不阻塞 */ }
  }

  async function fetchJsonWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method: 'GET', signal: ctrl.signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchModelsDevCatalog(presetId, opts = {}) {
    const preset = getPreset(presetId);
    const devId = (opts.modelsDevId || preset.modelsDevId || '').trim();
    if (!devId) throw new Error('当前平台没有对应的 models.dev 目录条目，请使用「拉取平台模型」或手动输入');

    const cache = await loadModelsDevCache();
    const cached = cache[devId];
    const now = Date.now();
    if (!opts.force && cached && Array.isArray(cached.models) && cached.models.length && (now - (cached.updatedAt || 0) < MODELS_DEV_TTL_MS)) {
      return { apiBase: cached.apiBase || '', models: cached.models, fromCache: true, updatedAt: cached.updatedAt };
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS;
    let parsed = null;
    try {
      const shard = await fetchJsonWithTimeout(`https://models.dev/providers/${encodeURIComponent(devId)}.json`, timeoutMs);
      parsed = parseModelsDevProvider(shard, devId);
    } catch (e) {
      // 单平台分片不可用时回退全量 api.json（仅对 404 或解析为空回退）
      if (e && e.status === 404) {
        const full = await fetchJsonWithTimeout('https://models.dev/api.json', timeoutMs);
        parsed = parseModelsDevProvider(full, devId);
      } else {
        throw new Error('无法连接 models.dev：' + (e && e.message ? e.message : e));
      }
    }

    if (!parsed || !parsed.models.length) {
      throw new Error(`models.dev 中未找到 ${devId} 的模型列表`);
    }
    cache[devId] = { apiBase: parsed.apiBase, models: parsed.models, updatedAt: now };
    await saveModelsDevCache(cache);
    return { apiBase: parsed.apiBase, models: parsed.models, fromCache: false, updatedAt: now };
  }

  // ---- 联网搜索参数映射 + 自定义额外 JSON 参数 ----
  function parseExtraBody(raw) {
    if (raw == null || raw === '') return null;
    let obj = raw;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) return null;
      try {
        obj = JSON.parse(s);
      } catch {
        throw new Error('额外请求参数不是合法的 JSON（需为 JSON 对象，例如 {"enable_search": true}）');
      }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('额外请求参数必须是 JSON 对象（例如 {"enable_search": true}）');
    }
    return obj;
  }

  function resolveProviderPreset(config) {
    const id = config && (config.providerId || config.presetId);
    if (id && id !== 'custom' && PRESET_MAP[id]) return PRESET_MAP[id];
    const detected = detectPresetByBase(config && config.apiBase);
    if (detected.id !== 'custom') return detected;
    return getPreset(id);
  }

  function webSearchPayloadFor(config) {
    const preset = resolveProviderPreset(config);
    switch (preset.webSearchMode) {
      case 'deepseek_tools':
        return {
          mode: 'deepseek_tools',
          supported: true,
          hint: preset.webSearchHint,
          body: { tools: [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }] },
        };
      case 'dashscope_flag':
        return {
          mode: 'dashscope_flag',
          supported: true,
          hint: preset.webSearchHint,
          body: { enable_search: true },
        };
      case 'openrouter_plugins':
        return {
          mode: 'openrouter_plugins',
          supported: true,
          hint: preset.webSearchHint,
          body: { plugins: [{ id: 'web' }] },
        };
      case 'openai_tools':
        return {
          mode: 'openai_tools',
          supported: true,
          hint: preset.webSearchHint,
          body: { tools: [{ type: 'web_search' }] },
        };
      case 'zhipu_tools':
        return {
          mode: 'zhipu_tools',
          supported: true,
          hint: preset.webSearchHint,
          body: { tools: [{ type: 'web_search', web_search: { enable: true } }] },
        };
      case 'xai_search':
        return {
          mode: 'xai_search',
          supported: true,
          hint: preset.webSearchHint,
          body: { search_parameters: { mode: 'auto' } },
        };
      default:
        return {
          mode: 'none',
          supported: false,
          hint: preset.webSearchHint,
          body: null,
        };
    }
  }

  function stripReservedKeys(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!RESERVED_BODY_KEYS.has(k)) out[k] = v;
    }
    return out;
  }

  function buildRequestExtras(config, opts = {}) {
    const useWebSearch = !!opts.useWebSearch;
    const merged = {};
    let webSearchApplied = false;
    if (useWebSearch) {
      const ws = webSearchPayloadFor(config);
      if (ws.supported && ws.body) {
        Object.assign(merged, ws.body);
        webSearchApplied = true;
      }
    }
    const custom = parseExtraBody(config && config.extraBody);
    if (custom) {
      Object.assign(merged, stripReservedKeys(custom));
    }
    const hasKeys = Object.keys(merged).length > 0;
    return { extraBodyObj: hasKeys ? merged : null, webSearchApplied };
  }

  window.LLMProviders = {
    STORAGE_MODELS_DEV_KEY,
    MODELS_DEV_TTL_MS,
    PRESETS,
    getPreset,
    detectPresetByBase,
    isLocalApiBase,
    isConfigReady,
    buildModelsUrl,
    parseModelsResponse,
    fetchProviderModels,
    parseModelsDevProvider,
    loadModelsDevCache,
    saveModelsDevCache,
    fetchModelsDevCatalog,
    parseExtraBody,
    webSearchPayloadFor,
    buildRequestExtras,
  };
})();
