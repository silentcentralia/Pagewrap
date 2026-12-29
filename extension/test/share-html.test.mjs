import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFullPageShareHtml, buildMainShareHtml } from '../src/shared/share-html.js';

const SAMPLE_SUMMARY = {
  fields: {
    summary: '这是一篇关于架构演进的总结。',
    key_points: ['核心结论 A', '核心结论 B'],
    outline: '## [背景介绍](#ws-anc-0)\n- [首段要点](#ws-par-0)',
    action_items: [{ text: '升级构建管线', done: true }, { text: '验证导出', done: false }],
    metrics: { columns: ['指标', '数值'], rows: [['体积', '1.2MB']] },
    quotes: [{ quote: '原话引用', reason: '点题' }],
  },
  formats: {
    summary: 'rich_text',
    key_points: 'bullet_list',
    outline: 'outline',
    action_items: 'task_list',
    metrics: 'table',
    quotes: 'quote_list',
  },
  labels: {
    summary: '摘要',
    key_points: '要点',
    outline: '大纲',
    action_items: '任务列表',
    metrics: '指标表',
    quotes: '金句',
  },
};

const SAMPLE_META = {
  title: '原始标题 <script>alert(1)</script>',
  site: 'Example Blog',
  author: 'Alice',
  published: '2026-12-29',
  url: 'https://example.com/post',
};

test('buildFullPageShareHtml: 未开启 embedSummary 或无摘要时返回 100% 原样纯净 SingleFile HTML', () => {
  const sfHtml = '<!DOCTYPE html><html><head><title>T</title></head><body><main>Hello</main></body></html>';

  assert.equal(buildFullPageShareHtml(sfHtml, { summaryJson: SAMPLE_SUMMARY, embedSummary: false }), sfHtml);
  assert.equal(buildFullPageShareHtml(sfHtml, { summaryJson: null, embedSummary: true }), sfHtml);
  assert.equal(buildFullPageShareHtml(sfHtml, { summaryJson: { fields: {} }, embedSummary: true }), sfHtml);
});

test('buildFullPageShareHtml: 开启嵌入且有总结时，注入脱离文档流的 Declarative Shadow DOM 悬浮侧边抽屉（默认收起、零 JS）', () => {
  // 故意在内层 iframe srcdoc 放一个 </body>，验证只注入到顶层文档最后一个 </body> 之前！
  const sfHtml = '<!DOCTYPE html><html><head><title>Demo</title></head><body>' +
    '<iframe srcdoc="<html><body>inner</body></html>"></iframe>' +
    '<h2 id="ws-anc-0">Intro</h2><p id="ws-par-0">Body</p></body></html>';

  const out = buildFullPageShareHtml(sfHtml, {
    meta: SAMPLE_META,
    summaryJson: SAMPLE_SUMMARY,
    title: SAMPLE_META.title,
    url: SAMPLE_META.url,
    embedSummary: true,
  });

  // 1. Declarative Shadow DOM 结构与脱离文档流固定容器
  assert.ok(out.includes('id="pagewrap-ai-summary-host"'));
  assert.ok(out.includes('all:initial;position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none'));
  assert.ok(out.includes('<template shadowrootmode="open">'));

  // 2. 默认收起（checkbox 无 checked 属性）+ 纯 CSS label 触发器与遮罩
  assert.ok(out.includes('<input type="checkbox" id="pw-drawer-toggle" class="pw-toggle"'));
  assert.ok(!/<input[^>]*id="pw-drawer-toggle"[^>]*\bchecked\b/i.test(out), '悬浮抽屉必须默认收起');
  assert.ok(out.includes('for="pw-drawer-toggle" class="pw-tab"'));
  assert.ok(out.includes('for="pw-drawer-toggle" class="pw-backdrop"'));
  assert.ok(out.includes('<aside class="pw-drawer"'));

  // 3. 注入位置必须在最后一个 </body> 之前（不在 iframe srcdoc 内）
  assert.ok(out.includes('<iframe srcdoc="<html><body>inner</body></html>"></iframe>'));
  const hostIdx = out.indexOf('id="pagewrap-ai-summary-host"');
  const lastBodyClose = out.lastIndexOf('</body>');
  assert.ok(hostIdx > out.indexOf('inner</body>') && hostIdx < lastBodyClose);

  // 4. 包含摘要字段与页内锚点，无旧固定顶栏，无问答，零 <script> / on* 事件
  assert.ok(out.includes('这是一篇关于架构演进的总结。'));
  assert.ok(out.includes('href="#ws-anc-0"'));
  assert.ok(out.includes('href="#ws-par-0"'));
  assert.ok(out.includes('Example Blog'));
  assert.ok(!out.includes('web-share-info-bar'), '不应再包含旧绿色固定顶栏');
  assert.ok(!out.includes('web-share-qa'), '绝不嵌入网页问答');
  assert.ok(!/<script\b/i.test(out), '必须零 <script> 以兼容 script-src none');
  assert.ok(!/\son[a-z]+\s*=/i.test(out), '必须零内联 on* 事件属性');

  // 5. XSS 转义
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('buildMainShareHtml: 清爽阅读页无固定绿顶栏，支持按 embedSummary 开关显隐内联 AI 总结卡片', () => {
  const articleHtml = '<!DOCTYPE html><html><head><title>Article</title></head><body><h1>Article</h1><p>Paragraph</p></body></html>';

  const withSummary = buildMainShareHtml(articleHtml, {
    meta: SAMPLE_META,
    summaryJson: SAMPLE_SUMMARY,
    title: 'Article',
    url: 'https://example.com/post',
    embedSummary: true,
  });
  assert.ok(withSummary.includes('id="pagewrap-ai-summary"'));
  assert.ok(withSummary.includes('这是一篇关于架构演进的总结。'));
  assert.ok(withSummary.includes('pw-main-source'));
  assert.ok(!withSummary.includes('web-share-info-bar'));
  assert.ok(!/<script\b/i.test(withSummary));
  assert.ok(!/\son[a-z]+\s*=/i.test(withSummary));

  const withoutSummary = buildMainShareHtml(articleHtml, {
    meta: SAMPLE_META,
    summaryJson: SAMPLE_SUMMARY,
    title: 'Article',
    url: 'https://example.com/post',
    embedSummary: false,
  });
  assert.ok(!withoutSummary.includes('id="pagewrap-ai-summary"'));
  assert.ok(!withoutSummary.includes('这是一篇关于架构演进的总结。'));
  assert.ok(withoutSummary.includes('<p>Paragraph</p>'));

  const withEmptyTasks = buildMainShareHtml(articleHtml, {
    meta: SAMPLE_META,
    summaryJson: {
      fields: { summary: '仅有正文摘要', action_items: [] },
      formats: { summary: 'rich_text', action_items: 'task_list' },
      labels: { summary: '摘要', action_items: '任务列表' },
    },
    title: 'Article',
    url: 'https://example.com/post',
    embedSummary: true,
  });
  assert.ok(withEmptyTasks.includes('仅有正文摘要'));
  assert.ok(!withEmptyTasks.includes('任务列表'), '分享页应省略空的任务列表区块');
});
