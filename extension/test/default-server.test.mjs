// F50 开箱可用：默认服务器地址指向生产 + 首次使用引导（未登录不再被「请先配置服务器地址」拦死）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadPopup, loadBackground, loadOptions, readExtFile } from './setup.mjs';

const PROD = 'https://account.example.com';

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

test('F50 三处 DEFAULT_SERVER_URL 字面量同源（跨文件守卫）', () => {
  const pick = (f) => (readExtFile(f).match(/DEFAULT_SERVER_URL\s*=\s*'([^']+)'/) || [])[1];
  const values = { 'popup-core.js': pick('popup-core.js'), 'background.js': pick('background.js'), 'options.js': pick('options.js') };
  for (const [f, v] of Object.entries(values)) {
    assert.equal(v, PROD, `${f} 的默认服务器地址应为生产地址`);
  }
});

test('F50 background onInstalled：安装即写入生产 serverUrl（不再写空串）', async () => {
  const env = makeEnv({});
  loadBackground(env);
  const listener = env.onInstalledListeners[0];
  assert.ok(listener, '注册了 onInstalled');
  await listener({ reason: 'install' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get('serverUrl'), PROD, '安装默认值 = 生产地址');
  assert.equal(env.storageMap.get('includeImages'), false, 'includeImages 默认值不变');
});

test('F50 background getConfig：存储为空/缺键时回退生产地址（右键分享不静默失败）', async () => {
  const env = makeEnv({ storage: { serverUrl: '' } });
  const win = loadBackground(env);
  assert.equal((await win.getConfig()).serverUrl, PROD, '空串 → 回退默认');
  assert.equal((await win.getConfig()).serverUrl, PROD, '缓存后仍是默认值');

  const env2 = makeEnv({});
  const win2 = loadBackground(env2);
  assert.equal((await win2.getConfig()).serverUrl, PROD, '缺键 → 回退默认');

  const env3 = makeEnv({ storage: { serverUrl: 'https://self.hosted' } });
  const win3 = loadBackground(env3);
  assert.equal((await win3.getConfig()).serverUrl, 'https://self.hosted', '用户配置优先（自建实例）');
});

test('F50 popup：未配置服务器地址也能保存（走默认），且隐私链接/我的剪辑入口用默认地址', async () => {
  const env = makeEnv({ storage: {}, runtimeSendResponse: { success: true, data: { shareUrl: PROD + '/abc1234567' } } });
  const win = await bootPopup(env);
  assert.equal(win.effectiveServerUrl(), PROD, '未配置 → 默认');
  assert.equal(win.document.getElementById('privacyPolicyLink').href, PROD + '/privacy');

  // 我的剪辑：未登录也打开 <默认>/app#（不再弹「请先设置服务器地址」）
  const opened = [];
  env.chrome.tabs.create = (o) => opened.push(o.url);
  win.document.getElementById('openLibrary').click();
  assert.deepEqual(opened, [PROD + '/app#'], '用默认地址打开剪辑库（无 token 时 hash 为空）');

  // 抓取后保存：不再被「请先配置服务器地址」拦下，直接走上传（此处 mock 返回 401 → 引导登录）
  env.window.currentCapture = { mode: 'main', html: '<p>x</p>', title: 't', url: 'https://ex.com' };
  let openedOptions = false;
  env.chrome.runtime.openOptionsPage = () => { openedOptions = true; };
  env.chrome.runtime.sendMessage = async () => ({ success: false, authExpired: true, error: '未登录或会话已过期' });
  await win.saveShare();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(openedOptions, '未登录保存 → 打开设置页引导登录');
  assert.match(win.document.getElementById('captureStatusText').textContent, /请先在设置页登录/, '首次使用文案（不是「登录已过期」）');
});

test('F50 popup：有 token 时过期文案仍是「登录已过期」', async () => {
  const env = makeEnv({ storage: { authToken: 'T', authUsername: 'u' } });
  const win = await bootPopup(env);
  env.window.currentCapture = { mode: 'main', html: '<p>x</p>', title: 't', url: 'https://ex.com' };
  env.chrome.runtime.sendMessage = async () => ({ success: false, authExpired: true, error: '未登录或会话已过期' });
  env.chrome.runtime.openOptionsPage = () => {};
  await win.saveShare();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('captureStatusText').textContent, /登录已过期/);
});

test('F50 options：服务器地址可留空（= 用默认）且登录回退默认地址', async () => {
  // 留空保存：不再报「请输入服务器地址」
  const env = makeEnv({ htmlText: readExtFile('options.html'), storage: { serverUrl: PROD } });
  const win = await bootOptions(env);
  win.document.getElementById('serverUrl').value = '';
  win.document.getElementById('saveConfig').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get('serverUrl'), '', '空值落库（语义 = 使用默认）');
  assert.match(win.document.getElementById('statusBar').textContent, /自己部署的服务域名/, '留空保存时明确提示上传与登录前需填写自己部署的域名');

  // 非法地址仍被拦
  win.document.getElementById('serverUrl').value = 'not a url';
  win.document.getElementById('saveConfig').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(win.document.getElementById('statusBar').textContent, /格式无效/);

  // 未配置服务器时登录：请求打到默认地址而不是直接报错
  const env2 = makeEnv({
    htmlText: readExtFile('options.html'),
    storage: {},
    fetchMocks: [{ match: (u) => /\/api\/login$/.test(u), response: { ok: true, status: 200, json: { token: 'T', username: 'u', role: 'user' } } }],
  });
  const win2 = await bootOptions(env2);
  win2.document.getElementById('loginUsername').value = 'u';
  win2.document.getElementById('loginPassword').value = 'pw';
  win2.document.getElementById('loginBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  const loginCall = env2.fetchCalls.find((c) => /\/api\/login$/.test(c.url));
  assert.ok(loginCall, '发起了登录请求');
  assert.ok(loginCall.url.startsWith(PROD), `登录请求打到默认地址（实际 ${loginCall.url}）`);
  assert.equal(env2.storageMap.get('authToken'), 'T', '登录成功');
});

test('F50 options.html：服务器地址提示明确要求填写自己部署的域名（不含“通常无需修改”和“需带 /privacy”）', () => {
  const html = readExtFile('options.html');
  assert.match(html, /id="serverUrl"[^>]*placeholder="https:\/\/account\.example\.com"/, 'placeholder 给出账户域示例格式');
  assert.ok(!html.includes('通常无需修改'), '不再误导用户“通常无需修改”');
  assert.ok(!html.includes('默认已指向'), '不再宣称“默认已指向”占位域名');
  assert.ok(!html.includes('需带 /privacy'), '用户自用无需提示“需带 /privacy 隐私政策页”');
  assert.match(html, /自己部署的 Cloudflare Worker/, '明确说明需要填写自己部署的服务域名');
  assert.match(html, /账户与 API 所在域/, '说明双域隔离时应填写账户域');
});
