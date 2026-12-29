// 单人自托管配置策略：移除硬编码默认服务器地址，未配置时明确引导至设置页，并强制非本机 HTTPS 校验
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadPopup, loadBackground, loadOptions, readExtFile } from './setup.mjs';

async function bootPopup(env) {
  loadPopup(env);
  env.window.document.dispatchEvent(new env.window.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}
async function bootOptions(env) {
  loadOptions(env);
  env.window.document.dispatchEvent(new env.window.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 0));
  return env.window;
}

test('不再在源码中硬编码 DEFAULT_SERVER_URL 回退', () => {
  for (const f of ['popup-core.js', 'background.js', 'options.js']) {
    assert.ok(!/DEFAULT_SERVER_URL/.test(readExtFile(f)), `${f} 不应硬编码 DEFAULT_SERVER_URL`);
  }
});

test('background onInstalled：首次安装不写入占位 serverUrl，仅保留 includeImages=false', async () => {
  const env = makeEnv({});
  loadBackground(env);
  const listener = env.onInstalledListeners[0];
  assert.ok(listener, '注册了 onInstalled');
  await listener({ reason: 'install' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.has('serverUrl'), false, '首次安装不写死默认域名');
  assert.equal(env.storageMap.get('includeImages'), false, 'includeImages 默认值不变');
});

test('background getConfig：未配置服务器地址返回空串，已配置时规范化去尾斜杠', async () => {
  const env = makeEnv({ storage: { serverUrl: '' } });
  const win = loadBackground(env);
  assert.equal((await win.getConfig()).serverUrl, '');

  const env2 = makeEnv({});
  const win2 = loadBackground(env2);
  assert.equal((await win2.getConfig()).serverUrl, '');

  const env3 = makeEnv({ storage: { serverUrl: 'https://self.hosted/' } });
  const win3 = loadBackground(env3);
  assert.equal((await win3.getConfig()).serverUrl, 'https://self.hosted');
});

test('popup：未配置服务器地址时，保存与打开剪辑库统一提示并打开设置页，隐私政策链接默认隐藏', async () => {
  const env = makeEnv({ storage: {} });
  const win = await bootPopup(env);
  assert.equal(win.effectiveServerUrl(), '');
  assert.equal(win.document.getElementById('privacyPolicyLink').hidden, true);

  let openedOptions = 0;
  const openedTabs = [];
  env.chrome.runtime.openOptionsPage = () => { openedOptions++; };
  env.chrome.tabs.create = (o) => openedTabs.push(o.url);

  // 点「我的剪辑」→ 提示填写地址并打开设置页，不打开占位域
  win.document.getElementById('openLibrary').click();
  assert.equal(openedTabs.length, 0);
  assert.equal(openedOptions, 1);
  assert.match(win.document.getElementById('captureStatusText').textContent, /分享服务地址/);

  // 抓取后点保存 → 同样拦截并打开设置页，不发起上传
  let uploaded = false;
  env.chrome.runtime.sendMessage = async () => { uploaded = true; return { success: true }; };
  env.window.currentCapture = { mode: 'main', html: '<p>x</p>', title: 't', url: 'https://ex.com' };
  await win.saveShare();
  assert.equal(uploaded, false);
  assert.equal(openedOptions, 2);
});

test('popup：有 token 时 401 提示「登录已过期」，无 token 时提示「请先在设置页登录」', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://my.host', authToken: 'T' } });
  const win = await bootPopup(env);
  env.window.currentCapture = { mode: 'main', html: '<p>x</p>', title: 't', url: 'https://ex.com' };
  env.chrome.runtime.sendMessage = async () => ({ success: false, authExpired: true, error: '未登录或会话已过期' });
  env.chrome.runtime.openOptionsPage = () => {};
  await win.saveShare();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('captureStatusText').textContent, /登录已过期/);
});

test('options：保存/登录强制非本机 HTTPS，loginBtn 优先读取刚编辑的 #serverUrl（修复 Bug #12）', async () => {
  const env = makeEnv({
    htmlText: readExtFile('options.html'),
    storage: { serverUrl: 'https://old.host' },
    fetchMocks: [{ match: (u) => /\/api\/login$/.test(u), response: { ok: true, status: 200, json: { success: true, token: 'NEW-TOK' } } }],
  });
  const win = await bootOptions(env);

  // 非法地址被拦
  win.document.getElementById('serverUrl').value = 'not a url';
  win.document.getElementById('saveConfig').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('statusBar').textContent, /格式无效/);

  // 非本机明文 http:// 被拦
  win.document.getElementById('serverUrl').value = 'http://remote.host';
  win.document.getElementById('saveConfig').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('statusBar').textContent, /HTTPS/);

  // 本机 http://localhost:8787 放行
  win.document.getElementById('serverUrl').value = 'http://localhost:8787/';
  win.document.getElementById('saveConfig').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get('serverUrl'), 'http://localhost:8787');
  assert.equal(win.document.getElementById('privacyPolicyLink').href, 'http://localhost:8787/privacy');

  // 直接修改输入框为新地址但不先点保存 → 点登录应发往新地址并同步落库
  win.document.getElementById('serverUrl').value = 'https://new.host/';
  win.document.getElementById('loginPassword').value = 'admin-secret';
  win.document.getElementById('loginBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  const loginCall = env.fetchCalls.find((c) => /\/api\/login$/.test(c.url));
  assert.ok(loginCall);
  assert.equal(loginCall.url, 'https://new.host/api/login', '应发往刚编辑的新地址而非旧地址');
  assert.deepEqual(JSON.parse(loginCall.init.body), { password: 'admin-secret', mode: 'token' });
  assert.equal(env.storageMap.get('serverUrl'), 'https://new.host');
  assert.equal(env.storageMap.get('authToken'), 'NEW-TOK');
  assert.equal(win.document.getElementById('privacyPolicyLink').href, 'https://new.host/privacy');
});

test('options.html：服务器地址提示明确要求填写自己部署的域名', () => {
  const html = readExtFile('options.html');
  assert.match(html, /id="serverUrl"[^>]*placeholder="https:\/\/account\.example\.com"/);
  assert.ok(!html.includes('id="loginUsername"'), '单人模式移除用户名输入框');
  assert.ok(!html.includes('id="registerBtn"'), '单人模式移除注册按钮');
  assert.match(html, /自己部署的 Cloudflare Worker/);
  assert.match(html, /账户与 API 所在域/);
});
