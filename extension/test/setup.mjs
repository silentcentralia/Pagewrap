/**
 * ESM 测试基建：为每个用例提供隔离的 jsdom、chrome.*（含 scripting / tabs.connect Port）与 fetch mock。
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// 禁止源码在测试 import 时自动执行顶层挂载，由各用例按需显式 init
globalThis.__PW_DISABLE_AUTO_INIT = true;
globalThis.__PW_DISABLE_AUTO_REGISTER = true;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const EXT_DIR = path.resolve(__dirname, '..');

export function readExtFile(rel) {
  return fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
}

const cleanups = [];
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    try { fn(); } catch { /* ignore */ }
  }
});

/**
 * 创建隔离的模拟 Port 对（panel ↔ content）
 */
export function createMockPortPair(name) {
  const aMsgListeners = [];
  const bMsgListeners = [];
  const aDiscListeners = [];
  const bDiscListeners = [];
  let disconnected = false;

  const portA = {
    name,
    postMessage(msg) {
      if (disconnected) throw new Error('Port disconnected');
      for (const fn of bMsgListeners.slice()) fn(msg);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      for (const fn of bDiscListeners.slice()) fn();
    },
    onMessage: { addListener(fn) { aMsgListeners.push(fn); } },
    onDisconnect: { addListener(fn) { aDiscListeners.push(fn); } },
  };

  const portB = {
    name,
    postMessage(msg) {
      if (disconnected) throw new Error('Port disconnected');
      for (const fn of aMsgListeners.slice()) fn(msg);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      for (const fn of aDiscListeners.slice()) fn();
    },
    onMessage: { addListener(fn) { bMsgListeners.push(fn); } },
    onDisconnect: { addListener(fn) { bDiscListeners.push(fn); } },
  };

  return { panelPort: portA, contentPort: portB };
}

/**
 * 构造隔离的测试 DOM + chrome + fetch 环境，并临时绑定到 globalThis（afterEach 自动恢复）。
 */
export function makeEnv(opts = {}) {
  const htmlText = opts.htmlText !== undefined ? opts.htmlText : readExtFile('sidepanel.html');
  const dom = new JSDOM(htmlText, {
    url: opts.url || 'https://extension.test/sidepanel.html',
    pretendToBeVisual: true,
  });
  const { window } = dom;

  const storageMap = new Map(opts.storage ? Object.entries(opts.storage) : []);
  const onInstalledListeners = [];
  const onStartupListeners = [];
  const contextMenuClickListeners = [];
  const contextMenuCreated = [];
  const contextMenuRemoveAll = [];
  const notificationsCreated = [];
  const onActivatedListeners = [];
  const onRemovedListeners = [];
  const runtimeListeners = [];
  const storageChangedListeners = [];
  const executeScriptCalls = [];
  const tabsCreateCalls = [];
  const tabsSendCalls = [];
  const connectCalls = [];
  const openOptionsCalls = [];
  const downloads = [];

  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) return Object.fromEntries(storageMap);
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) {
            if (storageMap.has(k)) out[k] = storageMap.get(k);
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) storageMap.set(k, v);
          if (opts.onStorageChanged) opts.onStorageChanged(obj);
        },
        async remove(keys) {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) storageMap.delete(k);
        },
      },
      onChanged: { addListener(fn) { storageChangedListeners.push(fn); } },
    },
    runtime: {
      id: 'test-extension-id',
      getManifest: () => JSON.parse(readExtFile('manifest.json')),
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      onInstalled: { addListener(fn) { onInstalledListeners.push(fn); } },
      onStartup: { addListener(fn) { onStartupListeners.push(fn); } },
      sendMessage(message) {
        if (opts.onSendMessage) opts.onSendMessage(message);
        if (opts.runtimeSendResponse !== undefined) {
          const r = typeof opts.runtimeSendResponse === 'function'
            ? opts.runtimeSendResponse(message)
            : opts.runtimeSendResponse;
          return Promise.resolve(r);
        }
        return Promise.resolve({ success: true });
      },
      openOptionsPage() {
        openOptionsCalls.push(true);
        if (opts.onOpenOptionsPage) opts.onOpenOptionsPage();
      },
    },
    scripting: {
      async executeScript(injection) {
        executeScriptCalls.push(injection);
        if (opts.onExecuteScript) return opts.onExecuteScript(injection);
        return [{ result: true }];
      },
    },
    sidePanel: {
      async setPanelBehavior() { return undefined; },
    },
    tabs: {
      create(obj) {
        tabsCreateCalls.push(obj);
        if (opts.onTabsCreate) opts.onTabsCreate(obj);
      },
      async query() {
        return [{
          id: opts.activeTabId ?? 1,
          title: opts.activeTabTitle ?? 'Page Title',
          url: opts.activeTabUrl ?? 'https://example.com/article',
          ...(opts.activeWindowId !== undefined ? { windowId: opts.activeWindowId } : {}),
        }];
      },
      async sendMessage(tabId, message) {
        tabsSendCalls.push({ tabId, message });
        if (opts.onTabsSendMessage) return opts.onTabsSendMessage(tabId, message);
        return { success: true, data: { html: '<p>content</p>', title: 'Page Title', url: 'https://example.com/article', text: 'content', meta: {} } };
      },
      connect(tabId, info) {
        connectCalls.push({ tabId, info });
        if (opts.onTabsConnect) return opts.onTabsConnect(tabId, info);
        return createMockPortPair((info && info.name) || 'mock').panelPort;
      },
      onActivated: { addListener(fn) { onActivatedListeners.push(fn); } },
      onRemoved: { addListener(fn) { onRemovedListeners.push(fn); } },
    },
    contextMenus: {
      create(opt) { contextMenuCreated.push(opt); },
      removeAll(cb) { contextMenuRemoveAll.push(true); if (cb) cb(); },
      onClicked: { addListener(fn) { contextMenuClickListeners.push(fn); } },
    },
    notifications: {
      create(opt, cb) {
        notificationsCreated.push(opt);
        if (cb) cb('id');
        return Promise.resolve('id');
      },
    },
  };

  // fetch mock
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    const mocks = opts.fetchMocks || [];
    for (const m of mocks) {
      if (m.match(String(url), init)) {
        if (m.raw) return typeof m.raw === 'function' ? await m.raw(String(url), init) : m.raw;
        const r = typeof m.response === 'function' ? await m.response(String(url), init) : m.response;
        const hdrs = new Headers(r.headers || {});
        return {
          ok: r.ok,
          status: r.status,
          url: r.url || String(url),
          headers: hdrs,
          json: async () => r.json,
          text: async () => (typeof r.text === 'string' ? r.text : (typeof r.json === 'string' ? r.json : JSON.stringify(r.json))),
          arrayBuffer: async () => (r.arrayBuffer ? r.arrayBuffer : new TextEncoder().encode(r.text || '').buffer),
        };
      }
    }
    return {
      ok: false,
      status: 404,
      url: String(url),
      headers: new Headers(),
      json: async () => ({ error: 'no fetch mock' }),
      text: async () => 'no fetch mock',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };

  // 捕获 Blob 下载（URL.createObjectURL + <a download>.click()）
  const origCreateObjectURL = globalThis.URL.createObjectURL;
  const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
  const blobRegistry = new Map();
  let blobSeq = 0;
  const mockCreateObjectURL = (blob) => {
    const u = `blob:test/${++blobSeq}`;
    blobRegistry.set(u, blob);
    return u;
  };
  const mockRevokeObjectURL = (u) => {
    blobRegistry.delete(u);
  };

  const origAnchorClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute('download')) {
      const blob = blobRegistry.get(this.href) || null;
      downloads.push({ download: this.download, href: this.href, blob });
      return;
    }
    return origAnchorClick.call(this);
  };

  // 保存并替换 globalThis 绑定
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    DOMParser: globalThis.DOMParser,
    Element: globalThis.Element,
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    createObjectURL: origCreateObjectURL,
    revokeObjectURL: origRevokeObjectURL,
  };

  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.DOMParser = window.DOMParser;
  globalThis.Element = window.Element;
  globalThis.chrome = chrome;
  globalThis.fetch = fetchImpl;
  window.chrome = chrome;
  window.fetch = fetchImpl;
  globalThis.URL.createObjectURL = mockCreateObjectURL;
  globalThis.URL.revokeObjectURL = mockRevokeObjectURL;
  window.URL.createObjectURL = mockCreateObjectURL;
  window.URL.revokeObjectURL = mockRevokeObjectURL;

  const clipboardWrites = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { async writeText(t) { clipboardWrites.push(t); } },
    configurable: true,
  });

  cleanups.push(() => {
    window.HTMLAnchorElement.prototype.click = origAnchorClick;
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.DOMParser = saved.DOMParser;
    globalThis.Element = saved.Element;
    globalThis.chrome = saved.chrome;
    globalThis.fetch = saved.fetch;
    globalThis.URL.createObjectURL = saved.createObjectURL;
    globalThis.URL.revokeObjectURL = saved.revokeObjectURL;
    try { dom.window.close(); } catch { /* ignore */ }
  });

  return {
    dom,
    window,
    document: window.document,
    chrome,
    storageMap,
    fetchCalls,
    executeScriptCalls,
    tabsCreateCalls,
    tabsSendCalls,
    connectCalls,
    openOptionsCalls,
    downloads,
    clipboardWrites,
    onInstalledListeners,
    onStartupListeners,
    contextMenuClickListeners,
    contextMenuCreated,
    contextMenuRemoveAll,
    notificationsCreated,
    onActivatedListeners,
    onRemovedListeners,
    runtimeListeners,
    storageChangedListeners,
  };
}
