import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, readExtFile } from './setup.mjs';
import { initOptionsPage, FIELD_PRESETS } from '../src/options/index.js';
import { LLMClient } from '../src/llm/index.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('options: 默认开启 embedSummary，支持切换持久化，且已彻底移除旧 includeImages', async () => {
  const env = makeEnv({ htmlText: readExtFile('options.html') });
  const ctl = initOptionsPage(env.document, env.window);
  await ctl.boot();

  assert.equal(env.document.getElementById('includeImages'), null, '旧 includeImages 选项应已移除');
  const chk = env.document.getElementById('embedSummary');
  assert.ok(chk, '必须存在 embedSummary 复选框');
  assert.equal(chk.checked, true, 'embedSummary 默认必须为勾选状态');

  chk.checked = false;
  chk.dispatchEvent(new env.window.Event('change'));
  await tick();
  assert.equal(env.storageMap.get('embedSummary'), false);

  chk.checked = true;
  chk.dispatchEvent(new env.window.Event('change'));
  await tick();
  assert.equal(env.storageMap.get('embedSummary'), true);
});

test('options: embedSummary=false 从存储正确回显', async () => {
  const env = makeEnv({
    htmlText: readExtFile('options.html'),
    storage: { embedSummary: false, extractionMethod: 'custom' },
  });
  const ctl = initOptionsPage(env.document, env.window);
  await ctl.boot();

  assert.equal(env.document.getElementById('embedSummary').checked, false);
  assert.equal(env.document.getElementById('extractionMethod').value, 'custom');
});

test('options: 单密码登录（mode:token）、HTTPS 校验、退出撤销服务端会话与隐私清除', async () => {
  const env = makeEnv({
    htmlText: readExtFile('options.html'),
    fetchMocks: [
      {
        match: (u, i) => u === 'https://share.example.com/api/login' && i?.method === 'POST',
        response: { ok: true, status: 200, json: { token: 'tok-abc' } },
      },
      {
        match: (u, i) => u === 'https://share.example.com/api/logout' && i?.method === 'POST',
        response: { ok: true, status: 200, json: { ok: true } },
      },
    ],
  });
  const ctl = initOptionsPage(env.document, env.window);
  await ctl.boot();

  const serverInput = env.document.getElementById('serverUrl');
  const saveBtn = env.document.getElementById('saveConfig');

  // 非 HTTPS 远端域名被拒绝
  serverInput.value = 'http://share.example.com';
  saveBtn.click();
  await tick();
  assert.match(env.document.getElementById('statusBar').textContent, /HTTPS/);

  // 合法 HTTPS 地址 + 登录
  serverInput.value = 'https://share.example.com/';
  env.document.getElementById('loginPassword').value = 'secret-pass';
  env.document.getElementById('loginBtn').click();
  await tick(10);

  assert.equal(env.storageMap.get('authToken'), 'tok-abc');
  assert.equal(env.storageMap.get('serverUrl'), 'https://share.example.com');
  const loginBody = JSON.parse(env.fetchCalls[0].init.body);
  assert.deepEqual(loginBody, { password: 'secret-pass', mode: 'token' });
  assert.equal(env.document.getElementById('loginForm').classList.contains('hide'), true);
  assert.equal(env.document.getElementById('loggedInView').classList.contains('hide'), false);

  // 退出登录应调用 /api/logout 并清理本地 token
  env.document.getElementById('logoutBtn').click();
  await tick(10);
  assert.equal(env.storageMap.has('authToken'), false);
  assert.ok(env.fetchCalls.some((c) => c.url === 'https://share.example.com/api/logout' && c.init.headers.Authorization === 'Bearer tok-abc'));
});

test('options: FIELD_PRESETS 与 LLMClient.DEFAULT_FIELDS 提示词同源无漂移', () => {
  assert.equal(FIELD_PRESETS.rich_text.prompt, LLMClient.DEFAULT_FIELDS.summary.prompt);
  assert.equal(FIELD_PRESETS.bullet_list.prompt, LLMClient.DEFAULT_FIELDS.key_points.prompt);
  assert.equal(FIELD_PRESETS.outline.prompt, LLMClient.DEFAULT_FIELDS.outline.prompt);
  assert.equal(FIELD_PRESETS.task_list.prompt, LLMClient.TASK_LIST_PROMPT);
});
