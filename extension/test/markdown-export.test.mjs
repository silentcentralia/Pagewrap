import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarkdownExport,
  stripDeadAnchorLinks,
  sanitizeDownloadFilename,
} from '../src/shared/markdown-export.js';

test('stripDeadAnchorLinks: 仅清理 #ws-anc-* / #ws-par-* 死锚点，保留外部链接', () => {
  const input = '## [章节一](#ws-anc-0)\n- [要点一](#ws-par-12)\n- [官网](https://example.com/doc)';
  const out = stripDeadAnchorLinks(input);
  assert.equal(out, '## 章节一\n- 要点一\n- [官网](https://example.com/doc)');
});

test('buildMarkdownExport: YAML frontmatter 转义、可选 AI 总结（8 类型 + 去死锚点）、GFM 表格、代码块语言、相对 URL 绝对化与沉浸式翻译双语换行', () => {
  const html = `<!DOCTYPE html><html><head><style>body{color:red}</style></head><body>
    <h1>Title: "Quoted" &amp; Clean</h1>
    <p>Hello world.<immersive-translate-wrap><span class="immersive-translate-target-wrapper">你好世界。</span></immersive-translate-wrap></p>
    <p><img src="/img/pic.png" alt="图1"> <a href="/docs/guide">指南</a></p>
    <table><thead><tr><th>列A</th><th>列B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
    <pre><code class="language-js">const x = 1;</code></pre>
  </body></html>`;

  const summaryJson = {
    fields: {
      summary: '核心摘要内容',
      key_points: ['结论一', '结论二'],
      outline: '## [背景](#ws-anc-0)\n- [首段总结](#ws-par-1)',
      tasks: [{ text: '步骤1', done: true }, { text: '步骤2', done: false }],
      data: { columns: ['项', '值'], rows: [['延迟', '10ms']] },
      quotes: [{ quote: '金句原文', reason: '关键论点' }],
    },
    formats: {
      summary: 'rich_text',
      key_points: 'bullet_list',
      outline: 'outline',
      tasks: 'task_list',
      data: 'table',
      quotes: 'quote_list',
    },
    labels: {
      summary: '摘要',
      key_points: '要点',
      outline: '大纲',
      tasks: '任务',
      data: '数据',
      quotes: '引用',
    },
  };

  const mdWithSummary = buildMarkdownExport({
    html,
    title: 'Title: "Quoted" & Clean',
    url: 'https://example.com/blog/post',
    meta: { site: 'Blog: Tech', author: 'Bob', published: '2026-12-29' },
    summaryJson,
    embedSummary: true,
  });

  // YAML frontmatter 合法转义
  assert.ok(mdWithSummary.startsWith('---\n'));
  assert.ok(mdWithSummary.includes('title: "Title: \\"Quoted\\" & Clean"'));
  assert.ok(mdWithSummary.includes('url: "https://example.com/blog/post"'));
  assert.ok(mdWithSummary.includes('site: "Blog: Tech"'));
  assert.ok(mdWithSummary.includes('author: "Bob"'));

  // 去重首行 H1：全文只出现一次 "# Title: ..."
  assert.equal(mdWithSummary.split('# Title: "Quoted" & Clean').length - 1, 1);

  // AI 总结段：含全部字段且无死锚点
  assert.ok(mdWithSummary.includes('## AI 总结'));
  assert.ok(mdWithSummary.includes('### 摘要\n\n核心摘要内容'));
  assert.ok(mdWithSummary.includes('- 结论一\n- 结论二'));
  assert.ok(mdWithSummary.includes('## 背景\n- 首段总结'));
  assert.ok(!mdWithSummary.includes('#ws-anc-'), '导出 Markdown 不得残留 #ws-anc- 死锚点');
  assert.ok(!mdWithSummary.includes('#ws-par-'), '导出 Markdown 不得残留 #ws-par- 死锚点');
  assert.ok(mdWithSummary.includes('- [x] 步骤1'));
  assert.ok(mdWithSummary.includes('- [ ] 步骤2'));
  assert.ok(mdWithSummary.includes('| 项 | 值 |'));
  assert.ok(mdWithSummary.includes('> 金句原文\n> — 关键论点'));

  // 正文：双语分行、绝对图片/链接、GFM 表格、代码块语言、无 <style> 泄漏
  assert.ok(mdWithSummary.includes('Hello world.\n你好世界。'));
  assert.ok(mdWithSummary.includes('![图1](https://example.com/img/pic.png)'));
  assert.ok(mdWithSummary.includes('[指南](https://example.com/docs/guide)'));
  assert.ok(mdWithSummary.includes('| 列A | 列B |'));
  assert.ok(mdWithSummary.includes('```js\nconst x = 1;\n```'));
  assert.ok(!mdWithSummary.includes('body{color:red}'));

  // 关闭 embedSummary 时不输出 AI 总结段
  const mdNoSummary = buildMarkdownExport({
    html,
    title: 'Title: "Quoted" & Clean',
    url: 'https://example.com/blog/post',
    meta: { site: 'Blog: Tech' },
    summaryJson,
    embedSummary: false,
  });
  assert.ok(!mdNoSummary.includes('## AI 总结'));
  assert.ok(mdNoSummary.includes('Hello world.\n你好世界。'));
});

test('sanitizeDownloadFilename: 清理非法文件名字符、截断过长标题与兜底', () => {
  assert.equal(sanitizeDownloadFilename('Hello: World / Test? *', 'md'), 'Hello World Test.md');
  assert.equal(sanitizeDownloadFilename('   ...   ', 'html'), 'page.html');
  const longName = sanitizeDownloadFilename('测'.repeat(120), 'html');
  assert.ok(longName.endsWith('.html'));
  assert.ok(longName.length <= 85);
});
