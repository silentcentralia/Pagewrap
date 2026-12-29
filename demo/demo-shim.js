/**
 * 演示模式共享内存 Shim 层（chrome.* + 离线 fetch）
 * - 供真实 sidepanel.html、真实 options.html 与真实 Worker /app、/login 页面共同使用
 * - 100% 离线运行，零真实外网请求，支持 AbortSignal 取消与实时存储联动
 */

import {
  DEMO_SERVER_URL,
  DEMO_CONTENT_ORIGIN,
  DEMO_AUTH_TOKEN,
  createInitialStorage,
  buildMockSummaryData,
  matchMockQaAnswer,
  MOCK_MODELS_BY_PROVIDER,
} from './mock-data.js';
import { buildFullPageShareHtml } from '../extension/src/shared/share-html.js';
import { PRESETS, detectPresetByBase } from '../extension/src/llm/providers.js';
import { DEFAULT_FIELDS } from '../extension/src/llm/config.js';

function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function makeDemoShortId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function buildSeededSummary(capture) {
  const fields = buildMockSummaryData(['summary', 'key_points', 'outline'], DEFAULT_FIELDS, capture);
  return {
    fields,
    formats: {
      summary: DEFAULT_FIELDS.summary.outputType,
      key_points: DEFAULT_FIELDS.key_points.outputType,
      outline: DEFAULT_FIELDS.outline.outputType,
    },
    labels: {
      summary: DEFAULT_FIELDS.summary.label,
      key_points: DEFAULT_FIELDS.key_points.label,
      outline: DEFAULT_FIELDS.outline.label,
    },
  };
}

export function createDemoBridge(payload, hostCallbacks) {
  const storageMap = new Map();
  const storageListeners = new Set();
  const runtimeListeners = new Set();
  const sharesMap = new Map();

  let cookieAuthed = true;
  let activePort = null;
  let activeCaptureRef = payload.fullCapture;
  let sidepanelApi = null;
  let optionsApi = null;

  function seedInitialState() {
    storageMap.clear();
    const init = createInitialStorage();
    for (const [k, v] of Object.entries(init)) {
      storageMap.set(k, clone(v));
    }
    cookieAuthed = true;
    activeCaptureRef = payload.fullCapture;

    sharesMap.clear();
    const seededSummary = buildSeededSummary(payload.fullCapture);
    const seededHtml = buildFullPageShareHtml(payload.fullCapture.html, {
      meta: payload.fullCapture.meta,
      summaryJson: seededSummary,
      title: payload.fullCapture.title,
      url: payload.fullCapture.url,
      embedSummary: true,
    });
    const seedId = 'PwDemo2026A1';
    sharesMap.set(seedId, {
      shortId: seedId,
      title: payload.fullCapture.title,
      url: payload.fullCapture.url,
      createdAt: '2026-12-20T09:30:00.000Z',
      shareUrl: `${DEMO_CONTENT_ORIGIN}/${seedId}`,
      summary: seededSummary.fields.summary.slice(0, 120),
      meta: payload.fullCapture.meta,
      html: seededHtml,
      mode: 'full',
    });
  }

  seedInitialState();

  function notifyStorageChanged(changes) {
    if (!Object.keys(changes).length) return;
    for (const fn of Array.from(storageListeners)) {
      try {
        fn(clone(changes), 'local');
      } catch (err) {
        console.warn('[pagewrap-demo] storage.onChanged listener error:', err);
      }
    }
  }

  function createSingleFilePort(name) {
    const panelMsgListeners = [];
    const panelDiscListeners = [];
    let disconnected = false;
    let aborted = false;

    const emitToPanel = (msg) => {
      if (disconnected || aborted) return;
      for (const fn of panelMsgListeners.slice()) {
        try { fn(msg); } catch { /* ignore */ }
      }
    };

    const runStream = async () => {
      const cap = payload.fullCapture;
      const steps = [
        [90, { type: 'progress', stage: 'init' }],
        [130, { type: 'progress', stage: 'frames' }],
        [140, { type: 'progress', stage: 'resources', done: 4, total: 12 }],
        [140, { type: 'progress', stage: 'resources', done: 9, total: 12 }],
        [130, { type: 'progress', stage: 'resources', done: 12, total: 12 }],
        [140, { type: 'progress', stage: 'postprocess' }],
      ];
      for (const [delay, msg] of steps) {
        await new Promise((r) => setTimeout(r, delay));
        if (disconnected || aborted) {
          if (aborted && !disconnected) emitToPanel({ type: 'error', error: '已取消' });
          return;
        }
        emitToPanel(msg);
      }

      activeCaptureRef = cap;
      emitToPanel({
        type: 'meta',
        title: cap.title,
        url: cap.url,
        text: cap.text,
        meta: clone(cap.meta),
        headings: clone(cap.headings),
        paragraphs: clone(cap.paragraphs),
      });

      const html = String(cap.html || '');
      const mid = Math.floor(html.length / 2);
      emitToPanel({ type: 'chunk', index: 0, data: html.slice(0, mid) });
      emitToPanel({ type: 'chunk', index: 1, data: html.slice(mid) });
      emitToPanel({ type: 'progress', stage: 'done' });
      emitToPanel({ type: 'done' });
      if (activePort === port) activePort = null;
    };

    const port = {
      name,
      postMessage(msg) {
        if (disconnected) return;
        if (msg && msg.action === 'start') {
          runStream();
        } else if (msg && msg.action === 'abort') {
          aborted = true;
          emitToPanel({ type: 'error', error: '已取消' });
        }
      },
      disconnect() {
        if (disconnected) return;
        disconnected = true;
        if (activePort === port) activePort = null;
        for (const fn of panelDiscListeners.slice()) {
          try { fn(); } catch { /* ignore */ }
        }
      },
      abortExternal() {
        aborted = true;
        if (!disconnected) {
          for (const fn of panelMsgListeners.slice()) {
            try { fn({ type: 'error', error: '已取消' }); } catch { /* ignore */ }
          }
        }
      },
      onMessage: { addListener(fn) { panelMsgListeners.push(fn); } },
      onDisconnect: { addListener(fn) { panelDiscListeners.push(fn); } },
    };

    activePort = port;
    return port;
  }

  const chromeShim = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) {
            const all = {};
            for (const [k, v] of storageMap.entries()) all[k] = clone(v);
            return all;
          }
          if (typeof keys === 'string') {
            return storageMap.has(keys) ? { [keys]: clone(storageMap.get(keys)) } : {};
          }
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (storageMap.has(k)) out[k] = clone(storageMap.get(k));
            }
            return out;
          }
          if (typeof keys === 'object') {
            const out = {};
            for (const [k, def] of Object.entries(keys)) {
              out[k] = storageMap.has(k) ? clone(storageMap.get(k)) : def;
            }
            return out;
          }
          return {};
        },
        async set(obj) {
          const changes = {};
          for (const [k, v] of Object.entries(obj || {})) {
            const oldValue = storageMap.has(k) ? clone(storageMap.get(k)) : undefined;
            storageMap.set(k, clone(v));
            changes[k] = { oldValue, newValue: clone(v) };
            if (k === 'authToken' && v) cookieAuthed = true;
          }
          notifyStorageChanged(changes);
        },
        async remove(keys) {
          const arr = Array.isArray(keys) ? keys : [keys];
          const changes = {};
          for (const k of arr) {
            if (storageMap.has(k)) {
              const oldValue = clone(storageMap.get(k));
              storageMap.delete(k);
              changes[k] = { oldValue, newValue: undefined };
            }
          }
          notifyStorageChanged(changes);
        },
      },
      onChanged: {
        addListener(fn) { storageListeners.add(fn); },
        removeListener(fn) { storageListeners.delete(fn); },
      },
    },
    runtime: {
      id: 'pagewrap-demo-extension',
      getManifest() {
        return { version: payload.version || '2.0.1', name: 'Pagewrap' };
      },
      onMessage: {
        addListener(fn) { runtimeListeners.add(fn); },
        removeListener(fn) { runtimeListeners.delete(fn); },
      },
      async sendMessage(msg) {
        if (msg && msg.action === 'prepareSingleFile') {
          return { success: true, data: { ready: true } };
        }
        if (msg && msg.action === 'ensureContentScript') {
          return { success: true };
        }
        return { success: true };
      },
      openOptionsPage() {
        hostCallbacks.openOptionsModal();
      },
    },
    windows: {
      async getCurrent() { return { id: 1 }; },
    },
    tabs: {
      async query() {
        return [{
          id: 1,
          windowId: 1,
          active: true,
          url: payload.articleMeta.url,
          title: payload.articleMeta.title,
        }];
      },
      connect(_tabId, info) {
        return createSingleFilePort((info && info.name) || 'pwSingleFileCapture');
      },
      async sendMessage(_tabId, msg) {
        if (!msg || typeof msg !== 'object') return { success: false };
        if (msg.action === 'captureAbort') {
          if (activePort) activePort.abortExternal();
          return { success: true };
        }
        if (msg.action === 'capture' && msg.mode === 'main') {
          await new Promise((r) => setTimeout(r, 280));
          const method = msg.method === 'custom' ? 'custom' : 'readability';
          const cap = payload.mainCaptures[method] || payload.mainCaptures.readability;
          activeCaptureRef = cap;
          return { success: true, data: clone(cap) };
        }
        if (msg.action === 'jumpToAnchor') {
          const ok = hostCallbacks.jumpToAnchor(msg);
          return { success: true, ok };
        }
        return { success: true };
      },
      create({ url }) {
        hostCallbacks.openUrlModal(url);
      },
      onActivated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
  };

  function resolveModelsForUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      const preset = detectPresetByBase(u.origin + u.pathname);
      if (preset && MOCK_MODELS_BY_PROVIDER[preset.id]) {
        return MOCK_MODELS_BY_PROVIDER[preset.id];
      }
    } catch { /* ignore */ }
    return MOCK_MODELS_BY_PROVIDER.openai;
  }

  function createMockSseStream(fullText, signal) {
    const encoder = new TextEncoder();
    // 按小段切分以呈现真实流式 Markdown 增量渲染
    const chunks = [];
    for (let i = 0; i < fullText.length; i += 6) {
      chunks.push(fullText.slice(i, i + 6));
    }

    let idx = 0;
    let timer = null;
    let closed = false;

    return new ReadableStream({
      start(controller) {
        const finishAbort = () => {
          if (closed) return;
          closed = true;
          if (timer) clearTimeout(timer);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          controller.error(err);
        };
        if (signal) {
          if (signal.aborted) { finishAbort(); return; }
          signal.addEventListener('abort', finishAbort, { once: true });
        }

        const pushNext = () => {
          if (closed) return;
          if (idx >= chunks.length) {
            const doneEvt =
              `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
              `data: [DONE]\n\n`;
            controller.enqueue(encoder.encode(doneEvt));
            closed = true;
            if (signal) signal.removeEventListener('abort', finishAbort);
            controller.close();
            return;
          }
          const delta = chunks[idx++];
          const evt = `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`;
          controller.enqueue(encoder.encode(evt));
          timer = setTimeout(pushNext, 26);
        };

        timer = setTimeout(pushNext, 160);
      },
      cancel() {
        closed = true;
        if (timer) clearTimeout(timer);
      },
    });
  }

  async function mockFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const signal = init && init.signal;

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, DEMO_SERVER_URL);
    } catch {
      return jsonResp({ error: 'Invalid demo URL' }, 400);
    }
    const pathname = parsedUrl.pathname;

    // 1. Worker API: POST /api/upload
    if (pathname === '/api/upload' && method === 'POST') {
      await waitAbortable(260, signal);
      const authHeader = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
      if (!authHeader || !storageMap.get('authToken')) {
        return jsonResp({ error: '未登录或会话已过期' }, 401);
      }
      const form = init.body;
      let html = '';
      let title = payload.articleMeta.title;
      let sourceUrl = payload.articleMeta.url;
      let meta = payload.articleMeta;
      let summaryPreview = null;
      if (form && typeof form.get === 'function') {
        const file = form.get('file');
        if (file && typeof file.text === 'function') html = await file.text();
        title = String(form.get('title') || title);
        sourceUrl = String(form.get('url') || sourceUrl);
        try {
          const m = form.get('meta');
          if (m) meta = JSON.parse(m);
        } catch { /* ignore */ }
        try {
          const sj = form.get('summaryJson');
          if (sj) {
            const parsed = JSON.parse(sj);
            const first = parsed && parsed.fields && Object.values(parsed.fields)[0];
            if (typeof first === 'string') summaryPreview = first.slice(0, 140);
          }
        } catch { /* ignore */ }
      }
      const shortId = makeDemoShortId();
      const shareUrl = `${DEMO_CONTENT_ORIGIN}/${shortId}`;
      sharesMap.set(shortId, {
        shortId,
        title,
        url: sourceUrl,
        createdAt: new Date().toISOString(),
        shareUrl,
        summary: summaryPreview,
        meta,
        html,
        mode: activeCaptureRef === payload.fullCapture ? 'full' : 'main',
      });
      return jsonResp({ success: true, shortId, shareUrl });
    }

    // 2. Worker API: GET /api/me/shares
    if (pathname === '/api/me/shares' && method === 'GET') {
      if (!cookieAuthed) return jsonResp({ error: '未登录' }, 401);
      const list = Array.from(sharesMap.values())
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map(({ html: _h, mode: _m, ...rest }) => rest);
      return jsonResp({ success: true, shares: list });
    }

    // 3. Worker API: DELETE /api/me/shares/:id
    if (pathname.startsWith('/api/me/shares/') && method === 'DELETE') {
      if (!cookieAuthed) return jsonResp({ error: '未登录' }, 401);
      const id = decodeURIComponent(pathname.slice('/api/me/shares/'.length));
      if (!sharesMap.has(id)) return jsonResp({ error: '分享不存在' }, 404);
      sharesMap.delete(id);
      return jsonResp({ success: true });
    }

    // 4. Worker API: POST /api/login
    if (pathname === '/api/login' && method === 'POST') {
      await waitAbortable(180, signal);
      let body = {};
      try { body = JSON.parse(String(init.body || '{}')); } catch { /* ignore */ }
      if (!body.password) return jsonResp({ error: '请输入管理员密码' }, 400);
      cookieAuthed = true;
      if (body.mode === 'token') {
        return jsonResp({ success: true, token: DEMO_AUTH_TOKEN });
      }
      return jsonResp({ success: true });
    }

    // 5. Worker API: POST /api/logout
    if (pathname === '/api/logout' && method === 'POST') {
      cookieAuthed = false;
      return jsonResp({ success: true });
    }

    // 6. models.dev 参考目录（单平台分片与全量）
    if (parsedUrl.hostname === 'models.dev') {
      await waitAbortable(220, signal);
      const shardMatch = /^\/providers\/([^/]+)\.json$/.exec(pathname);
      if (shardMatch) {
        const devId = decodeURIComponent(shardMatch[1]);
        const preset = PRESETS.find((p) => p.modelsDevId === devId) || PRESETS[0];
        const list = MOCK_MODELS_BY_PROVIDER[preset.id] || preset.suggestedModels || ['gpt-4o-mini'];
        const modelsObj = {};
        for (const id of list) modelsObj[id] = { id, name: id, limit: { context: 128000 } };
        return jsonResp({ api: preset.apiBase, models: modelsObj });
      }
      const catalog = {};
      for (const p of PRESETS) {
        if (!p.modelsDevId) continue;
        const list = MOCK_MODELS_BY_PROVIDER[p.id] || p.suggestedModels || [];
        const modelsObj = {};
        for (const id of list) modelsObj[id] = { id, name: id, limit: { context: 128000 } };
        catalog[p.modelsDevId] = { api: p.apiBase, models: modelsObj };
      }
      return jsonResp(catalog);
    }

    // 7. Provider /models 列表拉取
    if (/\/models\/?$/.test(pathname) && method === 'GET') {
      await waitAbortable(220, signal);
      const models = resolveModelsForUrl(rawUrl);
      return jsonResp({ data: models.map((id) => ({ id })) });
    }

    // 8. LLM /chat/completions（连接测试 / 结构化摘要 / 流式问答）
    if (/\/chat\/completions\/?$/.test(pathname) && method === 'POST') {
      let body = {};
      try { body = JSON.parse(String(init.body || '{}')); } catch { /* ignore */ }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
      const lastUserText = String((lastUser && lastUser.content) || '').trim();

      // 8a. 设置页「测试连接」
      if (lastUserText === 'ping' && !body.stream) {
        await waitAbortable(260, signal);
        return jsonResp({
          choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
        });
      }

      // 8b. 网页问答（真实 SSE 流式响应）
      if (body.stream) {
        const sysMsg = messages.find((m) => m && m.role === 'system');
        const sysText = String((sysMsg && sysMsg.content) || '');
        const webSearch = !!(
          body.enable_search ||
          body.search_parameters ||
          (Array.isArray(body.plugins) && body.plugins.some((p) => p && p.id === 'web')) ||
          (Array.isArray(body.tools) && body.tools.length > 0) ||
          sysText.includes('补充（联网搜索）')
        );
        const answerText = matchMockQaAnswer(lastUserText, { webSearch });
        const stream = createMockSseStream(answerText, signal);
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }

      // 8c. 结构化 AI 摘要
      await waitAbortable(680, signal);
      const llmCfg = storageMap.get('llm') || {};
      const fieldsCfg = (llmCfg && llmCfg.fields) || DEFAULT_FIELDS;
      let requestedKeys = null;
      const schemaProps = body.response_format &&
        body.response_format.json_schema &&
        body.response_format.json_schema.schema &&
        body.response_format.json_schema.schema.properties;
      if (schemaProps && typeof schemaProps === 'object') {
        requestedKeys = Object.keys(schemaProps);
      }
      if (!requestedKeys || !requestedKeys.length) {
        requestedKeys = Object.keys(fieldsCfg).filter((k) => fieldsCfg[k].enabled !== false);
      }
      const data = buildMockSummaryData(requestedKeys, fieldsCfg, activeCaptureRef || payload.fullCapture);
      return jsonResp({
        choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }],
      });
    }

    // 9. 任何未匹配请求一律拦截，确保 100% 离线零外网泄露
    return jsonResp({ error: '演示模式离线运行，已拦截外部请求' }, 404);
  }

  return {
    chrome: chromeShim,
    fetch: mockFetch,
    payload,
    getSeededSummary: () => buildSeededSummary(payload.fullCapture),
    getShareByUrl(url) {
      try {
        const u = new URL(url, DEMO_CONTENT_ORIGIN);
        const id = u.pathname.replace(/^\/+/, '');
        return sharesMap.get(id) || null;
      } catch {
        return null;
      }
    },
    getShareById(id) {
      return sharesMap.get(id) || null;
    },
    isCookieAuthed() {
      return cookieAuthed;
    },
    onExportDownload(info) {
      hostCallbacks.openExportModal(info);
    },
    openUrlModal(url) {
      hostCallbacks.openUrlModal(url);
    },
    registerSidepanel(api) {
      sidepanelApi = api;
    },
    getSidepanel() {
      return sidepanelApi;
    },
    registerOptions(api) {
      optionsApi = api;
    },
    getOptions() {
      return optionsApi;
    },
    async flushOptionsIfOpen() {
      if (optionsApi && typeof optionsApi.flushSave === 'function') {
        await optionsApi.flushSave();
      }
    },
    resetAll() {
      if (activePort) {
        activePort.disconnect();
        activePort = null;
      }
      seedInitialState();
      if (sidepanelApi && typeof sidepanelApi.resetToInitial === 'function') {
        sidepanelApi.resetToInitial();
      }
    },
  };
}
