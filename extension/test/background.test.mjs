import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './setup.mjs';
import {
  isSafeAssetUrl,
  fetchAssetRaw,
  prepareSingleFile,
  ensureContentScript,
  uploadToServer,
  getConfig,
  registerBackgroundListeners,
  MAX_ASSET_BYTES,
} from '../src/background.js';

test('isSafeAssetUrl: F44 SSRF 严格仅允许公网 https 地址', () => {
  assert.equal(isSafeAssetUrl('https://cdn.example.com/a.png'), true);
  assert.equal(isSafeAssetUrl('https://images.unsplash.com/photo.jpg?w=800'), true);
  assert.equal(isSafeAssetUrl('https://[2606:4700:4700::1111]/x.png'), true);

  // 拒绝 http、回环、私网、元数据、单标签主机、反射域、尾部点绕过、IPv6 私网
  const blocked = [
    'http://cdn.example.com/a.png',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://localhost/x',
    'https://localhost./x',
    'https://foo.localhost/x',
    'https://intra.local/x',
    'https://intra.local./x',
    'https://api.internal/x',
    'https://127.0.0.1/x',
    'https://2130706433/x',
    'https://0x7f000001/x',
    'https://10.0.0.1/x',
    'https://100.64.0.1/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.16.0.1/x',
    'https://192.168.1.1/x',
    'https://127.0.0.1.nip.io/x',
    'https://intranet/x',
    'https://[::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://[fc00::1]/x',
    'https://[fe80::1]/x',
  ];
  for (const u of blocked) {
    assert.equal(isSafeAssetUrl(u), false, `应当拦截 SSRF URL: ${u}`);
  }
});

test('fetchAssetRaw: 拒绝不安全地址；公网 https 不带跨站 Referer、redirect:error、保留 charset content-type', async () => {
  const env = makeEnv({
    fetchMocks: [
      {
        match: (u) => u === 'https://cdn.example.com/style.css',
        response: {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/css; charset=gbk' },
          text: 'body{color:red}',
        },
      },
    ],
  });

  const blocked = await fetchAssetRaw('https://127.0.0.1/secret');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 403);
  assert.equal(env.fetchCalls.length, 0);

  const ok = await fetchAssetRaw('https://cdn.example.com/style.css');
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.contentType, 'text/css; charset=gbk');
  assert.equal(Buffer.from(ok.base64, 'base64').toString('utf8'), 'body{color:red}');

  assert.equal(env.fetchCalls.length, 1);
  const init = env.fetchCalls[0].init;
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  assert.equal(init.referrer, undefined, '绝不向跨站资源发送页面 Referer');
  assert.ok(init.signal, '必须附带 AbortController 超时 signal');
});

test('fetchAssetRaw: 超过 25MB content-length 直接拒绝返回 413', async () => {
  makeEnv({
    fetchMocks: [
      {
        match: () => true,
        response: {
          ok: true,
          status: 200,
          headers: { 'content-length': String(MAX_ASSET_BYTES + 1) },
          text: 'x',
        },
      },
    ],
  });
  const res = await fetchAssetRaw('https://cdn.example.com/huge.png');
  assert.equal(res.ok, false);
  assert.equal(res.status, 413);
});

test('prepareSingleFile: 按需先注 allFrames singlefile-frames.js，再注顶层 singlefile-capture.js', async () => {
  const env = makeEnv({});
  const res = await prepareSingleFile(42);
  assert.deepEqual(res, { ready: true });
  assert.equal(env.executeScriptCalls.length, 2);
  assert.deepEqual(env.executeScriptCalls[0], { target: { tabId: 42, allFrames: true }, files: ['singlefile-frames.js'] });
  assert.deepEqual(env.executeScriptCalls[1], { target: { tabId: 42, allFrames: false }, files: ['singlefile-capture.js'] });
});

test('ensureContentScript: ping 命中跳过注入，未响应时按需补注 content.js', async () => {
  const env1 = makeEnv({ onTabsSendMessage: async () => ({ success: true }) });
  const r1 = await ensureContentScript(7);
  assert.deepEqual(r1, { injected: false });
  assert.equal(env1.executeScriptCalls.length, 0);

  const env2 = makeEnv({ onTabsSendMessage: async () => { throw new Error('Receiving end does not exist'); } });
  const r2 = await ensureContentScript(8);
  assert.deepEqual(r2, { injected: true });
  assert.deepEqual(env2.executeScriptCalls, [{ target: { tabId: 8, allFrames: false }, files: ['content.js'] }]);
});

test('registerBackgroundListeners: 安装默认 embedSummary=true、单右键菜单 sharePage、拒绝来自网页 sender.tab 的特权消息', async () => {
  const env = makeEnv({});
  registerBackgroundListeners();

  env.onInstalledListeners[0]({ reason: 'install' });
  const cfg = await getConfig();
  assert.equal(cfg.embedSummary, true);
  assert.deepEqual(env.contextMenuCreated.map((m) => m.id), ['sharePage']);

  // 来自网页 content script（含 sender.tab）不得调用 prepareSingleFile 或 uploadContent
  const reply1 = await new Promise((resolve) => {
    env.runtimeListeners[0](
      { action: 'prepareSingleFile', tabId: 1 },
      { id: 'test-extension-id', tab: { id: 1 } },
      resolve
    );
  });
  assert.equal(reply1.success, false);
  assert.equal(reply1.error, 'Forbidden sender');

  const reply2 = await new Promise((resolve) => {
    env.runtimeListeners[0](
      { action: 'uploadContent', data: { html: '<p>x</p>' }, serverUrl: 'https://share.example.com' },
      { id: 'test-extension-id', tab: { id: 1 } },
      resolve
    );
  });
  assert.equal(reply2.success, false);
  assert.equal(reply2.error, 'Forbidden sender');
});

test('uploadToServer: 强制 HTTPS 校验与 50MB 在线上限拦截', async () => {
  makeEnv({});
  await assert.rejects(
    () => uploadToServer({ html: '<p>hi</p>' }, 'http://example.com', 'tok'),
    /HTTPS/
  );
  await assert.rejects(
    () => uploadToServer({ html: 'a'.repeat(50 * 1024 * 1024 + 10) }, 'https://share.example.com', 'tok'),
    /50 MB.*导出文件/
  );
});
