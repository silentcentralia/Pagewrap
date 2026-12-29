import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './setup.mjs';
import {
  SINGLEFILE_OPTIONS,
  createSingleFileFetch,
  prepareClonedDocument,
  stripResidualScripts,
} from '../src/content/singlefile-capture.js';

test('SINGLEFILE_OPTIONS: 确认无损瘦身与不压缩图片参数契约', () => {
  assert.equal(SINGLEFILE_OPTIONS.blockScripts, true);
  assert.equal(SINGLEFILE_OPTIONS.blockAudios, true);
  assert.equal(SINGLEFILE_OPTIONS.blockVideos, true);
  assert.equal(SINGLEFILE_OPTIONS.removeUnusedStyles, true);
  assert.equal(SINGLEFILE_OPTIONS.removeUnusedFonts, true);
  assert.equal(SINGLEFILE_OPTIONS.removeAlternativeImages, true);
  assert.equal(SINGLEFILE_OPTIONS.removeAlternativeFonts, true);
  assert.equal(SINGLEFILE_OPTIONS.removeAlternativeMedias, true);
  assert.equal(SINGLEFILE_OPTIONS.groupDuplicateImages, true);
  assert.equal(SINGLEFILE_OPTIONS.groupDuplicateStylesheets, false, '禁用依赖 onload/<script> 的样式去重');
  assert.equal(SINGLEFILE_OPTIONS.compressHTML, true);
  assert.equal(SINGLEFILE_OPTIONS.removeFrames, false);
  assert.equal(SINGLEFILE_OPTIONS.loadDeferredContent, false);
  assert.equal(SINGLEFILE_OPTIONS.maxResourceSizeEnabled, true);
  assert.equal(SINGLEFILE_OPTIONS.maxResourceSize, 25);
  assert.equal(SINGLEFILE_OPTIONS.networkTimeout, 15000);
});

test('createSingleFileFetch: 直连优先命中；CORS 失败后走 background fetchAssetRaw 并拦截 SSRF 地址', async () => {
  const sentMessages = [];
  const env = makeEnv({
    url: 'https://site.example.com/page',
    onSendMessage: (msg) => sentMessages.push(msg),
    runtimeSendResponse: (msg) => {
      if (msg.action === 'fetchAssetRaw' && msg.url === 'https://cdn.other.com/a.png') {
        return {
          ok: true,
          status: 200,
          contentType: 'image/png',
          url: msg.url,
          base64: Buffer.from('PNGDATA').toString('base64'),
        };
      }
      return { ok: false, status: 404 };
    },
    fetchMocks: [
      {
        match: (u) => u === 'https://site.example.com/local.css',
        response: { ok: true, status: 200, headers: { 'content-type': 'text/css' }, text: 'a{color:blue}' },
      },
      {
        match: (u) => u === 'https://cdn.other.com/a.png' || u === 'https://127.0.0.1/secret.png',
        raw: () => Promise.reject(new TypeError('Failed to fetch (CORS)')),
      },
    ],
  });

  const sfFetch = createSingleFileFetch(() => null);

  // 1. 同源资源直接走页面 fetch，零 background IPC
  const r1 = await sfFetch('https://site.example.com/local.css');
  assert.equal(r1.ok, true);
  assert.equal(new TextDecoder().decode(await r1.arrayBuffer()), 'a{color:blue}');
  assert.equal(sentMessages.length, 0);

  // 2. 跨域 CORS 拦截 → 回退 background fetchAssetRaw（绝不传 referer）
  const r2 = await sfFetch('https://cdn.other.com/a.png');
  assert.equal(r2.ok, true);
  assert.equal(r2.headers.get('content-type'), 'image/png');
  assert.equal(new TextDecoder().decode(await r2.arrayBuffer()), 'PNGDATA');
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0], { action: 'fetchAssetRaw', url: 'https://cdn.other.com/a.png' });

  // 3. SSRF 私网地址在发往 background 前即被拦截返回 403
  const r3 = await sfFetch('https://127.0.0.1/secret.png');
  assert.equal(r3.ok, false);
  assert.equal(r3.status, 403);
  assert.equal(sentMessages.length, 1, 'SSRF URL 不应发送到 background');
  assert.ok(env.fetchCalls.length >= 2);
});

test('prepareClonedDocument & stripResidualScripts: 剥 base/meta refresh/script、补 UTF-8、注入主内容锚点', () => {
  const env = makeEnv({ htmlText: '<!DOCTYPE html><html><body>live</body></html>' });
  const cloned = new env.window.DOMParser().parseFromString(
    '<html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><script>bad()</script></head>' +
    '<body><nav><h2>Nav Title</h2></nav><article><h1>Main Title</h1><h2>Section One</h2><p>First paragraph text here.</p></article></body></html>',
    'text/html'
  );

  const { headings, paragraphs } = prepareClonedDocument(cloned);
  assert.equal(cloned.querySelector('base'), null);
  assert.equal(cloned.querySelector('meta[http-equiv="refresh" i]'), null);
  assert.equal(cloned.querySelector('script'), null);
  assert.ok(cloned.querySelector('meta[charset="UTF-8"]'));
  assert.equal(headings.length, 2);
  assert.equal(headings[0].id, 'ws-anc-0');
  assert.equal(headings[0].text, 'Main Title');
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].id, 'ws-par-0');

  const cleaned = stripResidualScripts('<div>ok</div><script>(function(){})()</script>');
  assert.equal(cleaned, '<div>ok</div>');
});
