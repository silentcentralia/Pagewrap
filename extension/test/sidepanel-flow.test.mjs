import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, createMockPortPair, readExtFile } from './setup.mjs';
import { initSidepanel, activatePanelTab, tabCacheEntry } from '../src/panel/sidepanel.js';
import { state, dom } from '../src/panel/state.js';
import { capturePage } from '../src/panel/capture.js';
import { shareGenerateLink, exportCapturedFile, toggleShareMenu, isShareMenuOpen } from '../src/panel/share.js';
import { askQa } from '../src/panel/qa.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const MOCK_SUMMARY = {
  fields: {
    summary: '这是一段精简 AI 总结。',
    outline: '## [第一章](#ws-anc-0)\n- [首段核心](#ws-par-0)',
  },
  formats: { summary: 'rich_text', outline: 'outline' },
  labels: { summary: '摘要', outline: '大纲' },
};

test('sidepanel UI 契约：仅两个抓取按钮、顶栏为「分享 ▾」下拉菜单、问答无勾选框与上传提示', async () => {
  const env = makeEnv({ htmlText: readExtFile('sidepanel.html'), storage: { privacyNoticeAck: true } });
  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  assert.ok(env.document.getElementById('captureFull'));
  assert.ok(env.document.getElementById('captureMain'));
  assert.equal(env.document.getElementById('captureSelection'), null, '选中内容按钮必须已移除');
  assert.equal(env.document.getElementById('saveBtn'), null, '旧保存并生成链接按钮已替换为分享下拉');
  assert.equal(env.document.getElementById('qaHint'), null, '问答上传提示必须已移除');

  const btn = env.document.getElementById('shareMenuBtn');
  const menu = env.document.getElementById('shareMenu');
  assert.ok(btn && menu);
  assert.equal(menu.hidden, true);

  // 点击展开、按 Escape 关闭、点击外部关闭
  btn.click();
  assert.equal(isShareMenuOpen(), true);
  assert.equal(btn.getAttribute('aria-expanded'), 'true');

  env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(isShareMenuOpen(), false);

  toggleShareMenu();
  assert.equal(isShareMenuOpen(), true);
  env.document.body.click();
  assert.equal(isShareMenuOpen(), false);
});

test('完整页面抓取：按需调用 prepareSingleFile + 分片 Port 拼接完整 HTML，且可正常导出单 HTML（含/不含 DSD 抽屉）', async () => {
  const sentBgMsgs = [];
  const sfHtml = '<!DOCTYPE html><html><head><title>SF Page</title></head><body><h1 id="ws-anc-0">Hello SF</h1><p id="ws-par-0">World</p></body></html>';

  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    storage: { privacyNoticeAck: true }, // 故意不配置 serverUrl 和 authToken！验证纯本地离线工作
    onSendMessage: (m) => sentBgMsgs.push(m),
    runtimeSendResponse: (m) => (m.action === 'prepareSingleFile' ? { success: true, data: { ready: true } } : { success: true }),
    onTabsConnect: (_tabId, info) => {
      const { panelPort, contentPort } = createMockPortPair(info.name);
      contentPort.onMessage.addListener((msg) => {
        if (msg.action === 'start') {
          contentPort.postMessage({ type: 'progress', stage: 'resources', done: 2, total: 2 });
          contentPort.postMessage({
            type: 'meta',
            title: 'SF: Demo / Page',
            url: 'https://example.com/sf',
            text: 'Hello SF World',
            meta: { site: 'Example', author: 'Tom' },
            headings: [{ id: 'ws-anc-0', level: 1, text: 'Hello SF' }],
            paragraphs: [{ id: 'ws-par-0', text: 'World' }],
          });
          // 分 2 片发送，验证分片重组
          const mid = Math.floor(sfHtml.length / 2);
          contentPort.postMessage({ type: 'chunk', index: 0, data: sfHtml.slice(0, mid) });
          contentPort.postMessage({ type: 'chunk', index: 1, data: sfHtml.slice(mid) });
          contentPort.postMessage({ type: 'done' });
        }
      });
      return panelPort;
    },
  });

  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  const captured = await capturePage('full');
  assert.ok(captured);
  assert.equal(captured.mode, 'full');
  assert.equal(captured.html, sfHtml);
  assert.ok(sentBgMsgs.some((m) => m.action === 'prepareSingleFile' && m.tabId === 1));
  assert.match(dom.exportFileHint.textContent, /HTML/);

  // 1) 未生成总结时导出文件：100% 离线无需服务器，且输出纯净原样 SingleFile HTML
  const expPure = await exportCapturedFile();
  assert.equal(expPure.format, 'html');
  assert.equal(expPure.filename, 'SF Demo Page.html');
  assert.equal(expPure.content, sfHtml);
  assert.equal(env.openOptionsCalls.length, 0, '离线导出绝不要求配置服务器或打开设置页');
  assert.equal(env.downloads.length, 1);

  // 2) 生成 AI 总结后再次导出（默认 embedSummary=true）：注入 DSD 悬浮抽屉
  state.currentSummary = MOCK_SUMMARY;
  const expDrawer = await exportCapturedFile();
  assert.ok(expDrawer.content.includes('id="pagewrap-ai-summary-host"'));
  assert.ok(expDrawer.content.includes('<template shadowrootmode="open">'));
  assert.ok(expDrawer.content.includes('这是一段精简 AI 总结。'));

  // 3) 设置关闭 embedSummary=false 后再导出：回归 100% 纯净原样 SingleFile HTML
  state.configCache = { ...state.configCache, embedSummary: false };
  const expOff = await exportCapturedFile();
  assert.equal(expOff.content, sfHtml);
});

test('主要内容抓取 + 离线导出 Markdown：自动导出 .md，遵循 embedSummary 且清理死锚点', async () => {
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    storage: { privacyNoticeAck: true },
    onTabsSendMessage: async (_tabId, msg) => {
      if (msg.action === 'capture' && msg.mode === 'main') {
        return {
          success: true,
          data: {
            html: '<!DOCTYPE html><html><body><h1>My Guide</h1><p>Read <a href="/doc">here</a><img src="/a.png" alt="img"></p></body></html>',
            title: 'My Guide',
            url: 'https://example.com/guide',
            text: 'My Guide Read here',
            meta: { site: 'Docs', author: 'Eva' },
            headings: [],
            paragraphs: [],
          },
        };
      }
      return { success: true };
    },
  });

  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  const captured = await capturePage('main');
  assert.equal(captured.mode, 'main');
  assert.match(dom.exportFileHint.textContent, /Markdown/);

  state.currentSummary = MOCK_SUMMARY;
  const exp = await exportCapturedFile();
  assert.equal(exp.format, 'markdown');
  assert.equal(exp.filename, 'My Guide.md');
  assert.ok(exp.content.includes('## AI 总结'));
  assert.ok(!exp.content.includes('#ws-anc-0'), '导出 Markdown 必须剥离网页死锚点');
  assert.ok(exp.content.includes('![img](https://example.com/a.png)'));
  assert.ok(exp.content.includes('[here](https://example.com/doc)'));
});

test('分享 → 生成链接：Sidepanel 直连上传 POST /api/upload，支持 DSD 抽屉、50MB 拦截与 401 处理', async () => {
  let uploadedHtml = '';
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    storage: {
      privacyNoticeAck: true,
      serverUrl: 'https://share.example.com',
      authToken: 'secret-tok',
      embedSummary: true,
    },
    fetchMocks: [
      {
        match: (u, i) => u === 'https://share.example.com/api/upload' && i?.method === 'POST',
        response: async (_u, init) => {
          const file = init.body.get('file');
          uploadedHtml = await file.text();
          return { ok: true, status: 200, json: { id: 'abc1234567', shareUrl: 'https://content.example.com/abc1234567' } };
        },
      },
    ],
  });

  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  state.currentCapture = {
    mode: 'full',
    html: '<!DOCTYPE html><html><body><p>Full Body</p></body></html>',
    title: 'Full Title',
    url: 'https://origin.example.com/p',
    text: 'Full Body',
    meta: { site: 'Origin' },
    ownerTabId: 1,
  };
  state.currentSummary = MOCK_SUMMARY;

  const res = await shareGenerateLink();
  assert.equal(res.shareUrl, 'https://content.example.com/abc1234567');
  assert.equal(env.fetchCalls[0].init.headers.Authorization, 'Bearer secret-tok');
  assert.ok(uploadedHtml.includes('<template shadowrootmode="open">'), '完整页分享必须带 DSD 悬浮抽屉');
  assert.ok(dom.resultLink.classList.contains('show'));
  assert.equal(dom.shareUrlEl.href, 'https://content.example.com/abc1234567');
  assert.equal(dom.shareMenuBtn.disabled, false, '生成链接后仍可继续点击分享菜单导出本地文件');

  // 超过 50MB 时前端直接拦截并引导改用导出文件（绝不发网络请求）
  const beforeCalls = env.fetchCalls.length;
  state.currentCapture = {
    ...state.currentCapture,
    html: '<!DOCTYPE html><html><body>' + 'x'.repeat(50 * 1024 * 1024 + 64) + '</body></html>',
  };
  const overRes = await shareGenerateLink();
  assert.equal(overRes, null);
  assert.equal(env.fetchCalls.length, beforeCalls, '超过 50MB 不应发起上传请求');
  assert.match(dom.captureStatusText.textContent, /50 MB.*导出文件/);
});

test('分享 → 生成链接：401 登录过期时清理本地 token 并打开设置页', async () => {
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    storage: {
      privacyNoticeAck: true,
      serverUrl: 'https://share.example.com',
      authToken: 'expired-tok',
    },
    fetchMocks: [
      {
        match: (u, i) => u === 'https://share.example.com/api/upload' && i?.method === 'POST',
        response: { ok: false, status: 401, json: { error: '会话已过期' } },
      },
    ],
  });

  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  state.currentCapture = {
    mode: 'main',
    html: '<!DOCTYPE html><html><body><p>Body</p></body></html>',
    title: 'Main',
    url: 'https://origin.example.com/m',
    text: 'Body',
    meta: {},
    ownerTabId: 1,
  };

  const res = await shareGenerateLink();
  assert.equal(res, null);
  assert.equal(env.storageMap.has('authToken'), false);
  assert.equal(env.openOptionsCalls.length, 1);
  assert.equal(dom.accountStateEl.textContent, '未登录');
  assert.match(dom.captureStatusText.textContent, /重新登录/);
});

test('网页问答纯本地化 + per-tab 切页隔离：无复选框、问答不随分享上传、切 tab 恢复各自状态', async () => {
  const env = makeEnv({
    htmlText: readExtFile('sidepanel.html'),
    storage: {
      privacyNoticeAck: true,
      llm: { apiBase: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-4o-mini' },
    },
    fetchMocks: [
      {
        match: (u) => u === 'https://api.openai.com/v1/chat/completions',
        response: {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          json: { choices: [{ finish_reason: 'stop', message: { content: '这是回答内容' } }] },
        },
      },
    ],
  });

  const { bootShell } = await initSidepanel(env.document, env.window);
  await bootShell();

  state.currentCapture = {
    mode: 'main',
    html: '<!DOCTYPE html><html><body><p>Tab 1 Content</p></body></html>',
    title: 'Tab 1',
    url: 'https://example.com/1',
    text: 'Tab 1 Content',
    meta: {},
    ownerTabId: 1,
  };

  dom.qaInput.value = '核心观点是什么？';
  await askQa();
  await tick();

  assert.equal(dom.qaMessages.querySelectorAll('input[type="checkbox"]').length, 0, '问答区绝不渲染上传勾选框');
  assert.ok(dom.qaMessages.textContent.includes('核心观点是什么？'));
  assert.ok(dom.qaMessages.textContent.includes('这是回答内容'));

  // 切到 tab 2 → 面板重置空白，tab 1 缓存妥善保留
  activatePanelTab(2);
  assert.equal(state.currentCapture, null);
  assert.equal(dom.qaMessages.innerHTML, '');
  assert.ok(tabCacheEntry(1)?.qa?.conversations?.[0]?.turns?.length === 1);

  // 切回 tab 1 → 完整恢复抓取与问答
  activatePanelTab(1);
  assert.equal(state.currentCapture?.title, 'Tab 1');
  assert.ok(dom.qaMessages.textContent.includes('这是回答内容'));
});
