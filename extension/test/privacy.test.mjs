// F46 站内数据收集披露：首次使用说明（popup/sidepanel）+ 设置页「数据与隐私」卡片。
// 背景：Chrome Web Store 2026-07-01 修订程序政策（2026-08-01 起执行）要求所有数据收集
// 必须显著告知用户，仅靠商店页面披露不再足够。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, loadPopup, loadOptions, readExtFile } from './setup.mjs';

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

test('F46 结构：sidepanel.html 含披露层（弹层 + 四条数据说明 + 确认按钮 + 政策链接）', () => {
  for (const f of ['sidepanel.html']) {
    const html = readExtFile(f);
    assert.ok(html.includes('id="privacyNotice"'), `${f} 有披露层`);
    assert.ok(html.includes('id="privacyAckBtn"'), `${f} 有确认按钮`);
    assert.ok(html.includes('id="privacyPolicyLink"'), `${f} 有隐私政策链接`);
    assert.ok(html.includes('role="dialog"') && html.includes('aria-modal="true"'), `${f} 是模态语义`);
    assert.ok(html.includes('抓取的网页内容会上传到'), `${f} 说明抓取内容去向`);
    assert.ok(html.includes('AI 服务商'), `${f} 说明 AI 数据去向`);
    assert.ok(html.includes('API Key 只存在本机'), `${f} 说明 Key 本地存放`);
    assert.ok(html.includes('没有</b>任何遥测'), `${f} 声明无遥测`);
    assert.ok(html.includes('抓取只在你点击按钮后发生'), `${f} 说明触发时机`);
    // 默认隐藏（未确认时才由 JS 显示）
    assert.match(html, /id="privacyNotice"[^>]*hidden/, `${f} 默认 hidden`);
  }
});

test('F46 首次打开面板：未确认 → 显示披露层；未配置服务器时隐藏政策链接', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  const notice = win.document.getElementById('privacyNotice');
  assert.equal(notice.hidden, false, '未确认时显示');
  assert.equal(win.document.getElementById('privacyPolicyLink').hidden, true, '未配置服务器时不显示占位域链接');
});

test('F46 政策链接跟随用户配置的服务器（自建实例自带政策页）', async () => {
  const env = makeEnv({ storage: { serverUrl: 'https://w.test/' } });
  const win = await bootPopup(env);
  assert.equal(win.document.getElementById('privacyPolicyLink').href, 'https://w.test/privacy', '去掉尾部斜杠拼接');
});

test('F46 点「我已知晓」→ 写 privacyNoticeAck 并隐藏；再次打开不再显示', async () => {
  const env = makeEnv({});
  const win = await bootPopup(env);
  await win.document.getElementById('privacyAckBtn').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(win.document.getElementById('privacyNotice').hidden, true, '确认后隐藏');
  assert.equal(env.storageMap.get('privacyNoticeAck'), true, '确认态落库');

  // 同一份存储再开一次（模拟下次打开面板）
  const env2 = makeEnv({ storage: { privacyNoticeAck: true } });
  const win2 = await bootPopup(env2);
  assert.equal(win2.document.getElementById('privacyNotice').hidden, true, '已确认过则不再打扰');
});

test('F46 读存储失败按「未确认」处理（宁可多披露一次）', async () => {
  const env = makeEnv({});
  loadPopup(env);
  env.window.chrome.storage.local.get = async () => { throw new Error('boom'); };
  env.window.document.dispatchEvent(new env.window.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.window.document.getElementById('privacyNotice').hidden, false);
});

test('F46 设置页：含「数据与隐私」卡片（四类数据 + 无遥测声明 + 政策链接 + 清除本机数据）', () => {
  const html = readExtFile('options.html');
  assert.ok(html.includes('数据与隐私'));
  assert.ok(html.includes('id="privacyPolicyLink"'));
  assert.ok(html.includes('id="clearLocalData"'));
  assert.ok(html.includes('抓取的网页内容'));
  assert.ok(html.includes('API Key 只保存在本机'));
  assert.ok(html.includes('没有</b>遥测'));
  assert.ok(html.includes('账号与登录'));
});

test('F46 设置页：政策链接可用服务器地址覆盖；「清除本机数据」先吊销服务端会话再清凭据与 AI 配置', async () => {
  const env = makeEnv({
    htmlText: readExtFile('options.html'),
    storage: { serverUrl: 'https://w.test', authToken: 'T', authUsername: 'u', llm: { apiKey: 'sk-x' }, llmCapabilities: { 'a|b': true }, extractionMethod: 'custom' },
    fetchMocks: [{ match: (u, i) => /\/api\/logout$/.test(u) && (i?.method || '').toUpperCase() === 'POST',
      response: { ok: true, status: 200, json: { success: true } } }]
  });
  const win = await bootOptions(env);
  assert.equal(win.document.getElementById('privacyPolicyLink').href, 'https://w.test/privacy');

  await win.document.getElementById('clearLocalData').click();
  await new Promise((r) => setTimeout(r, 0));
  const logoutCall = env.fetchCalls.find((c) => /\/api\/logout$/.test(c.url));
  assert.ok(logoutCall, '清除本地数据前应调用服务端 /api/logout');
  assert.equal(logoutCall.init.headers.Authorization, 'Bearer T');
  assert.equal(env.storageMap.has('authToken'), false, '清登录 token');
  assert.equal(env.storageMap.has('authUsername'), false, '清残留用户名键');
  assert.equal(env.storageMap.has('llm'), false, '清 AI 配置（含 Key）');
  assert.equal(env.storageMap.has('llmCapabilities'), false, '清端点能力记忆');
  assert.equal(env.storageMap.get('serverUrl'), 'https://w.test', '服务器地址属设置，保留');
  assert.equal(env.storageMap.get('extractionMethod'), 'custom', '抓取偏好保留');
  assert.match(win.document.getElementById('privacyStatus').textContent, /已清除/);
  // 清完后回到未登录态（登录表单重新显示）
  assert.equal(win.document.getElementById('loginForm').classList.contains('hide'), false);
});
