// jsdom 测试基建：构造 DOM、mock chrome.* 与 fetch、并在 jsdom window 内 eval 扩展源码
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach } from 'node:test';
import { JSDOM } from 'jsdom';

const EXT_DIR = path.resolve(new URL('.', import.meta.url).pathname, '..');

// 每个 makeEnv 建一个 jsdom；若测试结束不 close，jsdom 内部（pretendToBeVisual 的 rAF 循环 /
// runScripts 的加载器）会留下一个 Node 级计时器，事件循环永不排空 → node --test 跑完全部用例后
// 卡在 teardown 不退出（2026-09-20 定位：98 个未关闭 dom 留下 1 个存活 Timeout）。
// 在根测试套件注册 afterEach：每个用例后关闭「本用例内新建」的 jsdom（不动并发的其它文件）。
const liveDoms = [];
afterEach(() => {
  while (liveDoms.length) {
    const dom = liveDoms.pop();
    try { dom.window.close(); } catch { /* 已关闭或已销毁：忽略 */ }
  }
});

export function readExtFile(rel) {
  return fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
}

// ---- 脚本清单（modules.json 是唯一真相）----
// 拆模块后不再在 harness 里手写「先 llm-* 再 popup-*」这类顺序：顺序全部来自 modules.json，
// 由 test/module-boundary.test.mjs 断言它与各 HTML 的 <script src>、manifest.content_scripts 逐字一致。
export const MODULES = JSON.parse(readExtFile('modules.json'));

/** 解析组（支持 extends 继承：sidepanel = popup + sidepanel.js） */
export function resolveGroup(name) {
  const g = MODULES.groups[name];
  if (!g) throw new Error(`modules.json 里没有组 ${name}`);
  const base = g.extends ? resolveGroup(g.extends) : [];
  return [...base, ...(g.files || [])];
}

/** harness 要不要在 jsdom 里 eval 这个文件（vendor 与 vendor 依赖的 init 脚本排除） */
function harnessSkips(file) {
  return (MODULES.harness?.exclude || []).some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}

/** 该组在 jsdom harness 里实际加载的文件（按顺序） */
export function groupScripts(name) {
  return resolveGroup(name).filter((f) => !harnessSkips(f));
}

/**
 * 该组的拼接源码（供守卫测试静态扫描顶层声明用）。
 * 与 loadGroup 用同一份拼接，保证「静态扫到的」＝「实际 eval 的」。
 */
export function concatGroupSource(name) {
  return groupScripts(name).map((f) => readExtFile(f)).join('\n');
}

/**
 * 按 modules.json 顺序加载一个页面脚本组（拼接后单次 eval——与真实浏览器「多个经典脚本共享全局词法环境」语义一致：
 * 跨文件 const/let 可见、重复顶层声明同样 SyntaxError）。
 * 逐个文件独立 eval 会与浏览器产生差异（window.eval 下 let/const 不跨文件，实测），故不用。
 */
export function loadGroup(env, name) {
  const files = groupScripts(name);
  const src = files.map((f) => `// ---- ${f} ----\n${readExtFile(f)}`).join('\n');
  evalInWindow(env.window, src, `${name}: [${files.length} files]`);
  return env.window;
}

/**
 * 构造一个测试环境。
 * @param {object} opts
 * @param {string} opts.htmlText — 构造 DOM 的 HTML（默认读真实 sidepanel.html）
 * @param {object} opts.storage — chrome.storage.local 初始内容（Map）
 * @param {object} opts.runtimeSendResponse — chrome.runtime.sendMessage 注入的同步返回
 * @param {Array} opts.fetchMocks — [{match:(url,init)=>bool, response:{ok,status,json:object}}]
 */
export function makeEnv(opts = {}) {
  const htmlText = opts.htmlText !== undefined ? opts.htmlText : readExtFile('sidepanel.html');

  const dom = new JSDOM(htmlText, {
    runScripts: 'dangerously',
    url: 'https://extension.test/sidepanel.html',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  liveDoms.push(dom); // 用例结束后由 afterEach 统一 close（释放 jsdom 内部计时器）

  // chrome.storage.local mock（in-memory）
  const storageMap = new Map(opts.storage ? Object.entries(opts.storage) : []);
  // onInstalled / onStartup 监听器捕获：测试可触发 background.js 的安装与启动处理器
  const onInstalledListeners = [];
  const onStartupListeners = [];
  // contextMenus.onClicked 监听器捕获：测试可触发 background.js 右键菜单 capture（验证 mode 分支）
  const contextMenuClickListeners = [];
  // contextMenus.create 记录 + removeAll 调用计数：验证「每次 onInstalled 先清再建」（防 duplicate id）
  const contextMenuCreated = [];
  const contextMenuRemoveAll = [];
  // notifications.create 调用记录：验证 basic 通知带 iconUrl（缺 iconUrl 时 Chrome/Firefox 建不出通知）
  const notificationsCreated = [];
  // tabs.onActivated / onUpdated / onRemoved 监听器捕获：测试可触发侧栏脚本的 tab 切换重置逻辑
  const onActivatedListeners = [];
  const onUpdatedListeners = [];
  const onRemovedListeners = [];
  // runtime.onMessage 监听器捕获：测试可触发 popup 的 captureProgress 处理器（完整页抓取进度）
  const runtimeListeners = [];
  // storage.onChanged 监听器捕获：测试可触发 popup 账户态刷新逻辑（设置页登录/退出后的跨页面同步）
  const storageChangedListeners = [];
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) {
            const obj = Object.fromEntries(storageMap);
            return obj;
          }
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
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      onInstalled: { addListener(fn) { onInstalledListeners.push(fn); } },
      onStartup: { addListener(fn) { onStartupListeners.push(fn); } },
      // popup 侧 sendMessage → 返回注入的响应；background 侧不调 sendMessage
      sendMessage(message) {
        if (opts.onSendMessage) opts.onSendMessage(message);
        if (opts.runtimeSendResponse !== undefined) {
          const r = typeof opts.runtimeSendResponse === 'function'
            ? opts.runtimeSendResponse(message)
            : opts.runtimeSendResponse;
          return Promise.resolve(r);
        }
        return Promise.resolve({ success: false, error: 'no mock' });
      },
      id: 'test-extension-id',
      openOptionsPage: opts.onOpenOptionsPage || (() => {}),
    },
    tabs: {
      create: opts.onTabsCreate
        ? (obj) => { opts.onTabsCreate(obj); }
        : () => {},
      query: async () => [{
        id: opts.activeTabId ?? 1,
        title: opts.activeTabTitle ?? 'Page Title',
        url: opts.activeTabUrl,
        ...(opts.activeWindowId !== undefined ? { windowId: opts.activeWindowId } : {}),
      }],
      sendMessage: async () => ({ success: true, data: { title: 't', content: 'c' } }),
      onActivated: { addListener(fn) { onActivatedListeners.push(fn); } },
      onUpdated: { addListener(fn) { onUpdatedListeners.push(fn); } },
      onRemoved: { addListener(fn) { onRemovedListeners.push(fn); } },
    },
    contextMenus: {
      create(opt) { contextMenuCreated.push(opt); },
      removeAll(cb) { contextMenuRemoveAll.push(true); if (cb) cb(); },
      onClicked: { addListener(fn) { contextMenuClickListeners.push(fn); } },
    },
    notifications: { create(opt, cb) { notificationsCreated.push(opt); if (cb) cb('id'); return Promise.resolve('id'); } },
  };
  // 非严格：把 chrome 挂到 window
  window.chrome = chrome;
  Object.defineProperty(window, 'chrome', { value: chrome, configurable: true });

  // jsdom 不带 TextDecoder（真实浏览器都有）；F37 流式 SSE 解析需要它，缺失时补一个
  // Node 实现的 polyfill（忽略 {stream:true}——测试数据不切多字节字符）。
  if (!window.TextDecoder) {
    window.TextDecoder = class {
      decode(value) { return value ? Buffer.from(value).toString('utf8') : ''; }
    };
  }

  // fetch mock
  const fetchCalls = [];
  window.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    const mocks = opts.fetchMocks || [];
    for (const m of mocks) {
      if (m.match(String(url), init)) {
        // raw：直接返回自定义 Response 形对象（F37 流式测试用——带 headers/body.getReader 的 SSE 流）
        if (m.raw) return typeof m.raw === 'function' ? m.raw(String(url), init) : m.raw;
        const r = typeof m.response === 'function' ? m.response(String(url), init) : m.response;
        return {
          ok: r.ok,
          status: r.status,
          json: async () => r.json,
          text: async () => (typeof r.json === 'string' ? r.json : JSON.stringify(r.json)),
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'no fetch mock' }) };
  };
  Object.defineProperty(window, 'fetch', { value: window.fetch, configurable: true });

  // 顶层引用 document/window 时，需要这些在 vm 作用域可见
  return { dom, window, chrome, storageMap, fetchCalls, htmlText, onInstalledListeners, onStartupListeners, contextMenuClickListeners, contextMenuCreated, contextMenuRemoveAll, notificationsCreated, onActivatedListeners, onUpdatedListeners, onRemovedListeners, runtimeListeners, storageChangedListeners };
}

/**
 * 在 jsdom window 作用域内 eval 一段源码（页面脚本作用域内运行）。
 * 用 window.eval 直接在页面脚本作用域内运行，`document`/`chrome`/`fetch`
 * 等自由标识符会解析到 window 的属性上。function 声明挂到 window，可
 * 在 eval 之外通过 window.fn 调用。
 *
 * 注意：window.eval 是间接 eval——let/const/箭头函数声明只活在这一次 eval 的词法环境里，
 * 不挂到 window、也不能被后续 eval 看到。所以跨文件共享符号必须用 var/function 或显式
 * 命名空间对象（var 规则由 test/module-boundary.test.mjs 静态守卫）。
 *
 * sourceText 仅来自扩展自己的源文件（test fixture），非用户输入。
 */
export function evalInWindow(window, sourceText, filename = 'extension-script') {
  // 用 jsdom 的 window.eval，在页面脚本上下文执行
  window.eval(sourceText);
  return window;
}

/** 加载 llm 库组（llm-config/prompt/http/parse/api 五件套，被 popup / options 共用） */
export function loadLlmClient(env) {
  return loadGroup(env, 'llm');
}

/** 加载 popup 页面脚本组（顺序来自 modules.json） */
export function loadPopup(env) {
  return loadGroup(env, 'popup');
}

/** 加载 options 页面脚本组 */
export function loadOptions(env) {
  return loadGroup(env, 'options');
}

/** 加载 background service worker */
export function loadBackground(env) {
  return loadGroup(env, 'background');
}

/** 加载 sidepanel 组（= popup 全组 + sidepanel.js，顺序来自 modules.json） */
export function loadSidepanel(env) {
  return loadGroup(env, 'sidepanel');
}