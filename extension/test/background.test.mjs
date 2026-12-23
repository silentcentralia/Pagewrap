// background.js 的 fetchAsset 代抓逻辑：SSRF 防护（isSafeAssetUrl）+ 抓取转 data URL + onMessage 接线
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadBackground } from './setup.mjs';

test("isSafeAssetUrl: 仅 https 公共地址（SSRF 防护：拒绝 localhost/私网/链路本地）", () => {
  const env = makeEnv({});
  loadBackground(env);
  const { isSafeAssetUrl } = env.window;
  assert.equal(isSafeAssetUrl('https://cdn.example.com/a.png'), true, 'https 公共地址放行');
  assert.equal(isSafeAssetUrl('http://cdn.example.com/a.png'), false, '非 https 拒绝');
  assert.equal(isSafeAssetUrl('https://localhost/x.png'), false, 'localhost 拒绝');
  assert.equal(isSafeAssetUrl('https://intra.local/x.png'), false, '.local 域名拒绝');
  assert.equal(isSafeAssetUrl('https://127.0.0.1/x'), false, '回环地址拒绝');
  assert.equal(isSafeAssetUrl('https://10.1.2.3/x'), false, '私网 A 拒绝');
  assert.equal(isSafeAssetUrl('https://172.16.0.1/x'), false, '私网 B 拒绝');
  assert.equal(isSafeAssetUrl('https://172.32.0.1/x'), true, '172.32 不在私网段 → 放行');
  assert.equal(isSafeAssetUrl('https://192.168.1.1/x'), false, '私网 C 拒绝');
  assert.equal(isSafeAssetUrl('https://169.254.1.1/x'), false, '链路本地拒绝');
  assert.equal(isSafeAssetUrl('https://0.0.0.0/x'), false, '0.0.0.0 拒绝');
  assert.equal(isSafeAssetUrl('not a url'), false, '非法 URL 拒绝');
});

test("isSafeAssetUrl: 保留/内网网段全覆盖（F44：CGNAT、文档/基准、组播、保留、云元数据）", () => {
  const env = makeEnv({});
  loadBackground(env);
  const { isSafeAssetUrl } = env.window;
  const blocked = [
    ['https://100.64.0.1/x', 'CGNAT 100.64/10 起点'],
    ['https://100.127.255.254/x', 'CGNAT 100.64/10 终点'],
    ['https://169.254.169.254/latest/meta-data/', '云元数据地址（AWS/GCP/Azure IMDS）'],
    ['https://192.0.0.1/x', 'IETF 协议分配'],
    ['https://192.0.2.1/x', 'TEST-NET-1'],
    ['https://198.18.0.1/x', '198.18/15 基准测试'],
    ['https://198.19.255.254/x', '198.18/15 终点'],
    ['https://198.51.100.1/x', 'TEST-NET-2'],
    ['https://203.0.113.1/x', 'TEST-NET-3'],
    ['https://224.0.0.1/x', '组播 224/4'],
    ['https://239.255.255.255/x', '组播 224/4 终点'],
    ['https://240.0.0.1/x', '保留 240/4'],
    ['https://255.255.255.255/x', '广播'],
    ['https://192.88.99.1/x', '6to4 中继任播'],
  ];
  for (const [u, why] of blocked) assert.equal(isSafeAssetUrl(u), false, `${why} → 拒`);

  // 边界：私网段外 / 基准段外仍是公网 → 放行
  const allowed = [
    ['https://172.32.0.1/x', '172.32 在私网 B 之外'],
    ['https://100.63.255.254/x', '100.63 在 CGNAT 之外'],
    ['https://100.128.0.1/x', '100.128 在 CGNAT 之外'],
    ['https://198.20.0.1/x', '198.20 在基准段之外'],
    ['https://223.255.255.254/x', '223.x 在组播之外'],
    ['https://8.8.8.8/x', '公网 DNS'],
    ['https://cdn.example.com/x.png', '公网域名'],
  ];
  for (const [u, why] of allowed) assert.equal(isSafeAssetUrl(u), true, `${why} → 放行`);
});

test("isSafeAssetUrl: 非标准 IPv4 写法经 URL 规范化后仍被拦（十进制/八进制/十六进制/短写法）", () => {
  const env = makeEnv({});
  loadBackground(env);
  const { isSafeAssetUrl } = env.window;
  // WHATWG URL 会把这些归一成点分四段：2130706433→127.0.0.1、0x7f000001→127.0.0.1、127.1→127.0.0.1、0→0.0.0.0
  for (const u of [
    'https://2130706433/x',
    'https://0177.0.0.1/x',
    'https://0x7f000001/x',
    'https://127.1/x',
    'https://0/x',
    'https://0x0/x',
  ]) {
    assert.equal(isSafeAssetUrl(u), false, `${u} 应被拦`);
  }
});

test("isSafeAssetUrl: IPv6 内网/特殊地址拦、公网放行（F44）", () => {
  const env = makeEnv({});
  loadBackground(env);
  const { isSafeAssetUrl } = env.window;
  const blocked = [
    ['https://[::1]/x', '回环 ::1'],
    ['https://[::]/x', '未指定 ::'],
    ['https://[fc00::1]/x', 'ULA fc00::/7'],
    ['https://[fd12:3456::1]/x', 'ULA fd00::/8'],
    ['https://[fe80::1]/x', '链路本地 fe80::/10'],
    ['https://[febf::1]/x', '链路本地 fe80::/10 终点'],
    ['https://[ff02::1]/x', '组播 ff00::/8'],
    ['https://[::ffff:127.0.0.1]/x', 'IPv4-mapped 回环'],
    ['https://[::ffff:169.254.169.254]/x', 'IPv4-mapped 元数据地址'],
    ['https://[64:ff9b::a00:1]/x', 'NAT64 内嵌 10.0.0.1'],
    ['https://[2002:7f00:1::]/x', '6to4 内嵌 127.0.0.1'],
    ['https://[2001:db8::1]/x', '文档段 2001:db8::/32'],
  ];
  for (const [u, why] of blocked) assert.equal(isSafeAssetUrl(u), false, `${why} → 拒`);
  // 公网 IPv6（2001:4860 是 Google）→ 放行
  assert.equal(isSafeAssetUrl('https://[2001:4860:4860::8888]/x'), true, '公网 IPv6 放行');
  assert.equal(isSafeAssetUrl('https://[2606:4700::1111]/x'), true, 'Cloudflare 公网 IPv6 放行');
});

test("isSafeAssetUrl: 内网专用域名后缀、尾部点号、DNS 反射域与单标签主机名一律拒（F44）", () => {
  const env = makeEnv({});
  loadBackground(env);
  const { isSafeAssetUrl } = env.window;
  for (const u of [
    'https://intranet/x.png',
    'https://wiki/x.png',
    'https://router/x.png',
    'https://host.local/x',
    'https://x.localhost/x',
    'https://api.internal/x',
    'https://nas.home.arpa/x',
    'https://printer.lan/x',
    'https://jira.corp/x',
    'https://portal.intranet/x',
    'https://localhost./x',
    'https://intra.local./x',
    'https://127.0.0.1./x',
    'https://127.0.0.1.nip.io/x',
    'https://169.254.169.254.sslip.io/x',
    'https://app.lvh.me/x',
    'https://app.localtest.me/x',
    'https://[::127.0.0.1]/x',
  ]) {
    assert.equal(isSafeAssetUrl(u), false, `${u} 应被拦`);
  }
});

test("fetchAssetForEmbed: 带 redirect:'error'（F44——不跟随重定向，切断「公网 → 内网」盲 SSRF）", async () => {
  const env = makeEnv({});
  loadBackground(env);
  const { fetchAssetForEmbed } = env.window;
  let seen = null;
  env.window.fetch = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, headers: { get: (k) => (k === 'content-type' ? 'image/png' : '') }, arrayBuffer: async () => new Uint8Array([1]).buffer };
  };
  await fetchAssetForEmbed('https://cdn.example.com/a.png', 'https://page.test/');
  assert.equal(seen.opts.redirect, 'error', '必须显式 redirect:error（默认 follow 会跟到内网地址）');
  assert.equal(seen.opts.credentials, 'omit');
  assert.equal(seen.opts.referrer, 'https://page.test/');

  // 无 referer 分支同样要带 redirect:error
  await fetchAssetForEmbed('https://cdn.example.com/a.png');
  assert.equal(seen.opts.redirect, 'error');
  assert.equal(seen.opts.referrer, undefined);

  // 内网/保留地址在发请求前就被拦下（fetch 根本不该被调用）
  let called = false;
  env.window.fetch = async () => { called = true; return { ok: false }; };
  assert.equal(await fetchAssetForEmbed('https://169.254.169.254/latest/meta-data/'), null);
  assert.equal(await fetchAssetForEmbed('https://[fd00::1]/x'), null);
  assert.equal(called, false, '危险地址不得发出请求');
});

test("fetchAssetForEmbed: 成功转 data URL；非 2xx/超限/私网 返回 null", async () => {
  const env = makeEnv({});
  loadBackground(env);
  const { fetchAssetForEmbed } = env.window;
  // 成功：PNG 4 字节
  env.window.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k === 'content-type' ? 'image/png' : '') },
    arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer, // \x89PNG
  });
  assert.equal(
    await fetchAssetForEmbed('https://cdn.example.com/a.png', 'https://page.test/'),
    'data:image/png;base64,iVBORw==',
    '返回 data URL（content-type + arrayBuffer 转 base64）'
  );
  // 非 2xx → null
  env.window.fetch = async () => ({ ok: false, status: 403, headers: { get: () => '' } });
  assert.equal(await fetchAssetForEmbed('https://cdn.example.com/b.png', 'https://page.test/'), null, '非 2xx → null');
  // content-length 超 25MB → 不读 body → null
  let bodyRead = false;
  env.window.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k === 'content-length' ? '30000000' : '') },
    arrayBuffer: async () => { bodyRead = true; return new ArrayBuffer(1); },
  });
  assert.equal(await fetchAssetForEmbed('https://cdn.example.com/c.png'), null, '超限 → null');
  assert.equal(bodyRead, false, '超限不读 body');
  // 私网 → 直接拒绝，不 fetch
  let fetched = false;
  env.window.fetch = async () => { fetched = true; return { ok: true, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(1) }; };
  assert.equal(await fetchAssetForEmbed('https://localhost/x.png'), null, '私网 → null');
  assert.equal(fetched, false, '私网不发起 fetch（SSRF 防护）');
});

test("background onMessage: fetchAsset → sendResponse 返回 data URL；非法 URL → success:false", async () => {
  const env = makeEnv({});
  const listeners = [];
  env.chrome.runtime.onMessage.addListener = (fn) => listeners.push(fn);
  loadBackground(env);
  env.window.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k === 'content-type' ? 'image/png' : '') },
    arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
  });
  const handler = listeners[0];
  assert.ok(handler, 'background 注册了 onMessage 监听');

  // 合法 URL → 成功（携带本扩展 sender.id）
  const contentSender = { id: 'test-extension-id', tab: { id: 1 } };
  let resp;
  handler({ action: 'fetchAsset', url: 'https://cdn.example.com/a.png', referer: 'https://page.test/' }, contentSender, (r) => { resp = r; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(resp.success, true, 'fetchAsset 成功');
  assert.match(resp.dataUrl, /^data:image\/png;base64,/, '返回 data URL');

  // 私网 URL → success:false（SSRF 防护在 background 兜底）
  handler({ action: 'fetchAsset', url: 'https://127.0.0.1/admin', referer: 'https://page.test/' }, contentSender, (r) => { resp = r; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(resp.success, false, '私网 URL 拒绝');

  // 外部/伪造 sender.id → 拒绝
  let foreignResp;
  handler({ action: 'fetchAsset', url: 'https://cdn.example.com/a.png', referer: 'https://page.test/' }, { id: 'evil-ext' }, (r) => { foreignResp = r; });
  assert.equal(foreignResp.success, false, '非本扩展 sender 拒绝');
});

test("background onMessage: uploadContent / copyToClipboard 禁止 content script（sender.tab）调用", async () => {
  const env = makeEnv({});
  const listeners = [];
  env.chrome.runtime.onMessage.addListener = (fn) => listeners.push(fn);
  loadBackground(env);
  let fetchCalled = false;
  env.window.fetch = async () => {
    fetchCalled = true;
    return { ok: true, json: async () => ({ success: true, shareUrl: 'https://share.example.com/abc' }) };
  };
  const handler = listeners[0];

  // content script（带 sender.tab）发 uploadContent → 拒绝，不发起网络请求
  let csResp;
  handler({ action: 'uploadContent', data: { html: '<p>x</p>' }, serverUrl: 'https://127.0.0.1:8080' }, { id: 'test-extension-id', tab: { id: 7 } }, (r) => { csResp = r; });
  assert.equal(csResp.success, false, 'content script 禁止调用 uploadContent');
  assert.equal(fetchCalled, false, '被拒绝后不得发起 fetch');

  // content script 发 copyToClipboard → 拒绝
  let clipResp;
  handler({ action: 'copyToClipboard', text: 'evil' }, { id: 'test-extension-id', tab: { id: 7 } }, (r) => { clipResp = r; });
  assert.equal(clipResp.success, false, 'content script 禁止调用 copyToClipboard');

  // 扩展特权页（无 sender.tab）发 uploadContent → 放行
  let extResp;
  handler({ action: 'uploadContent', data: { html: '<p>x</p>' }, serverUrl: 'https://account.example.com' }, { id: 'test-extension-id' }, (r) => { extResp = r; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(extResp.success, true, '扩展特权页允许 uploadContent');
  assert.equal(fetchCalled, true);

  // uploadToServer 拒绝非本机明文 http://
  await assert.rejects(
    () => env.window.uploadToServer({ html: '<p>x</p>' }, 'http://10.0.0.1/share', 'T'),
    /HTTPS/
  );
  // 本机开发 http://localhost 放行
  const localRes = await env.window.uploadToServer({ html: '<p>x</p>' }, 'http://localhost:8787', null);
  assert.equal(localRes.success, true);
});

test("Firefox: action.onClicked → sidebarAction.open()（无 default_popup 时点图标切侧栏）", () => {
  const env = makeEnv({});
  let opened = 0;
  const actionListeners = [];
  // Firefox 环境：background.js 里用 browser.* 命名空间；Chrome 无 browser 全局，走上面 setPanelBehavior
  env.window.browser = {
    sidebarAction: { open: () => { opened++; } },
    action: { onClicked: { addListener: (fn) => actionListeners.push(fn) } },
  };
  loadBackground(env);
  assert.equal(actionListeners.length, 1, 'Firefox 下注册 action.onClicked 监听（点图标切侧栏）');
  actionListeners[0]();
  assert.equal(opened, 1, 'onClicked 触发 sidebarAction.open()');
});

test("Chrome（无 browser 全局）: 不注册 action.onClicked，setPanelBehavior 仅在 onInstalled / onStartup 调用（U-09）", () => {
  const env = makeEnv({});
  let setPanelBehaviorCalls = 0;
  env.chrome.sidePanel = {
    setPanelBehavior: async () => { setPanelBehaviorCalls++; },
  };
  loadBackground(env);
  assert.equal(setPanelBehaviorCalls, 0, '冷启动顶层不调用 setPanelBehavior（避免每次 SW 唤醒都发 IPC）');
  assert.equal(typeof env.window.browser, 'undefined', 'Chrome 无 browser 全局，Firefox onClicked 分支不注册');
  assert.equal(env.onInstalledListeners.length, 1, '注册了 onInstalled');
  assert.equal(env.onStartupListeners.length, 1, '注册了 onStartup');
  env.onInstalledListeners[0]({ reason: 'install' });
  assert.equal(setPanelBehaviorCalls, 1, 'onInstalled 内调用 setPanelBehavior');
  env.onStartupListeners[0]();
  assert.equal(setPanelBehaviorCalls, 2, 'onStartup 内调用 setPanelBehavior');
});

test("U-09 SW 不注册 storage.onChanged，右键菜单每次按需直读存储最新配置", async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://first.test', includeImages: false, authToken: 'TOK1' } });
  loadBackground(env);
  assert.equal(env.storageChangedListeners.length, 0, 'background.js 不注册 storage.onChanged（避免无关存储写入唤醒 SW）');

  const sentMsgs = [];
  const uploadedUrls = [];
  const uploadedTokens = [];
  env.window.chrome.tabs.sendMessage = (id, m, cb) => {
    sentMsgs.push(m);
    if (cb) cb({ success: true, data: { title: 't', html: '<p>x</p>' } });
  };
  env.window.fetch = async (url, init) => {
    uploadedUrls.push(String(url));
    uploadedTokens.push(init && init.headers ? init.headers.Authorization : null);
    return { ok: true, status: 200, json: async () => ({ shareUrl: 'https://share.test/1' }) };
  };

  await env.contextMenuClickListeners[0]({ menuItemId: 'sharePage' }, { id: 1 });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sentMsgs[0].includeImages, false);
  assert.equal(uploadedUrls[0], 'https://first.test/api/share');
  assert.equal(uploadedTokens[0], 'Bearer TOK1');

  // 直接修改存储且不触发任何 storage.onChanged：下次右键菜单应立刻读到最新配置
  env.storageMap.set('includeImages', true);
  env.storageMap.set('serverUrl', 'https://second.test');
  env.storageMap.set('authToken', 'TOK2');

  await env.contextMenuClickListeners[0]({ menuItemId: 'sharePage' }, { id: 2 });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sentMsgs[1].includeImages, true, '按需直读最新 includeImages');
  assert.equal(uploadedUrls[1], 'https://second.test/api/share', '按需直读最新 serverUrl');
  assert.equal(uploadedTokens[1], 'Bearer TOK2', '按需直读最新 authToken');
});

// ---- 2026-09-21 修复：右键菜单 includeImages / 菜单重建 / 通知 iconUrl ----
test("右键菜单：includeImages 读存储真实值（true → 内嵌图片；未设置 → false）", async () => {
  // 曾经 getConfig 只读 serverUrl/authToken，config.includeImages 恒 undefined → 右键分享永远不内嵌图片
  for (const [stored, expected] of [[true, true], [undefined, false]]) {
    const env = makeEnv({ storage: stored === undefined ? { serverUrl: 'https://w.test' } : { serverUrl: 'https://w.test', includeImages: stored } });
    loadBackground(env);
    const sent = [];
    env.window.chrome.tabs.sendMessage = async (id, m) => { sent.push(m); return { success: true, data: { title: 't', html: '<p>x</p>' } }; };
    for (const fn of env.contextMenuClickListeners) await fn({ menuItemId: 'sharePage' }, { id: 1 });
    assert.equal(sent[0].includeImages, expected, `存储 includeImages=${stored} → capture 消息 ${expected}`);
  }
});

test("右键菜单：onInstalled（含 update）先 removeAll 再 create 两项（防 duplicate id）", async () => {
  const env = makeEnv({ storage: {} });
  loadBackground(env);
  for (const fn of env.onInstalledListeners) await fn({ reason: 'update' });
  assert.equal(env.contextMenuRemoveAll.length >= 1, true, 'onInstalled 应调用 contextMenus.removeAll');
  assert.deepEqual(env.contextMenuCreated.map((m) => m.id), ['sharePage', 'shareSelection'], '重建两个菜单项');
  assert.equal(env.storageMap.has('includeImages'), false, 'update 不重写 install 默认值');
});

test("通知：basic 通知带 iconUrl（缺 iconUrl 时 Chrome/Firefox 建不出通知）", () => {
  const env = makeEnv({ storage: { serverUrl: '' } });
  loadBackground(env);
  env.window.showNotification('网页分享助手', '请先在扩展设置中配置服务器地址');
  assert.equal(env.notificationsCreated.length, 1, '发出一次通知');
  assert.match(env.notificationsCreated[0].iconUrl || '', /^data:image\/png;base64,/, 'iconUrl 为内联 PNG data URL');
  assert.equal(env.notificationsCreated[0].type, 'basic');
});
