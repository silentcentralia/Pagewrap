import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  buildMarkdownExport,
  stripDeadAnchorLinks,
  rewriteAnchorLinks,
  slugifyGfm,
  GfmSlugger,
  stripMarkdownInline,
  sanitizeDownloadFilename,
} from '../src/shared/markdown-export.js';
import { handleMainCapture } from '../src/content/capture.js';

test('stripDeadAnchorLinks: 清理 #ws-anc-* / #ws-par-* 与原网页 #id 死锚点，保留外部链接与代码内片段', () => {
  const input = [
    '## [章节一](#ws-anc-0)',
    '- [要点一](#ws-par-12)',
    '## [原生ID](#heading-0)',
    '- [段落原生ID](#p-3f9a)',
    '- [官网](https://example.com/doc#section)',
    '- 保留行内代码 `[示例](#ws-anc-9)` 与图片 ![图](#hash)',
  ].join('\n');
  const out = stripDeadAnchorLinks(input);
  assert.equal(out, [
    '## 章节一',
    '- 要点一',
    '## 原生ID',
    '- 段落原生ID',
    '- [官网](https://example.com/doc#section)',
    '- 保留行内代码 `[示例](#ws-anc-9)` 与图片 ![图](#hash)',
  ].join('\n'));
});

test('slugifyGfm / GfmSlugger / stripMarkdownInline: 通用 GFM 标题锚点与重名去重', () => {
  assert.equal(slugifyGfm('1. Getting Started'), '1-getting-started');
  assert.equal(slugifyGfm('核心原理'), '核心原理');
  assert.equal(slugifyGfm('一、核心原理'), '一核心原理');
  assert.equal(slugifyGfm('使用 React 开发'), '使用-react-开发');
  assert.equal(slugifyGfm('foo_bar-baz'), 'foo_bar-baz');
  assert.equal(slugifyGfm('Details & Notes'), 'details--notes');

  assert.equal(stripMarkdownInline('1\\. Using `foo_bar` & [React](https://react.dev)'), '1. Using foo_bar & React');
  assert.equal(stripMarkdownInline('foo_bar_baz and *italic* and **bold**'), 'foo_bar_baz and italic and bold');

  const slugger = new GfmSlugger();
  assert.equal(slugger.slug('Examples'), 'examples');
  assert.equal(slugger.slug('Examples'), 'examples-1');
  assert.equal(slugger.slug('Examples 1'), 'examples-1-1');
  assert.equal(slugger.slug('Examples'), 'examples-2');

  const s2 = new GfmSlugger();
  assert.equal(s2.slug('Foo 1'), 'foo-1');
  assert.equal(s2.slug('Foo'), 'foo');
  assert.equal(s2.slug('Foo'), 'foo-2');
});

test('rewriteAnchorLinks: 命中映射时改写为 GFM 链接，未命中则剥为纯文案', () => {
  const map = new Map([
    ['heading-0', '核心原理'],
    ['ws-anc-2', 'getting-started'],
  ]);
  const input = '## [原理](#heading-0)\n## [入门](ws-anc-2)\n- [某段](#ws-par-1)\n- [链接](https://a.com#x)';
  const out = rewriteAnchorLinks(input, map);
  assert.equal(out, '## [原理](#核心原理)\n## [入门](#getting-started)\n- 某段\n- [链接](https://a.com#x)');
});

test('buildMarkdownExport（无正文标题网页）: 保留 YAML、8 类型 AI 总结与正文格式，大纲彻底去除跳转锚点', () => {
  const html = `<!DOCTYPE html><html><head><style>body{color:red}</style></head><body>
    <h1 id="ws-anc-0">Title: "Quoted" &amp; Clean</h1>
    <p id="p-orig">Hello world.<immersive-translate-wrap><span class="immersive-translate-target-wrapper">你好世界。</span></immersive-translate-wrap></p>
    <p id="ws-par-1"><img src="/img/pic.png" alt="图1"> <a href="/docs/guide">指南</a></p>
    <table><thead><tr><th>列A</th><th>列B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
    <pre><code class="language-js">const x = 1;</code></pre>
  </body></html>`;

  const summaryJson = {
    fields: {
      summary: '核心摘要内容',
      key_points: ['结论一', '结论二'],
      outline: '## [背景](#ws-anc-0)\n- [首段总结](#p-orig)\n- [次段总结](#ws-par-1)',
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

  // AI 总结段：无正文标题时大纲不输出任何跳转链接，且以嵌套列表呈现
  assert.ok(mdWithSummary.includes('## AI 总结'));
  assert.ok(mdWithSummary.includes('### 摘要\n\n核心摘要内容'));
  assert.ok(mdWithSummary.includes('- 结论一\n- 结论二'));
  assert.ok(mdWithSummary.includes('### 大纲\n\n- **背景**\n  - 首段总结\n  - 次段总结'));
  assert.ok(!mdWithSummary.includes('#ws-anc-'), '无标题网页不得残留 #ws-anc- 死锚点');
  assert.ok(!mdWithSummary.includes('#ws-par-'), '无标题网页不得残留 #ws-par- 死锚点');
  assert.ok(!mdWithSummary.includes('#p-orig'), '无标题网页不得残留原 HTML 段落 id 死锚点');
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

test('buildMarkdownExport（有正文标题网页）: 大纲标题改写为 GFM #slug 可点击跳转，段落与非标题锚点清理为纯文案', () => {
  const html = `<!DOCTYPE html><html><body>
    <h1 id="ws-anc-0">MCP 架构解析</h1>
    <p id="ws-par-0">开篇前言段落。</p>
    <h2 id="getting-started">1. Getting Started</h2>
    <p id="p-1">准备环境与安装。</p>
    <h2 id="heading-0">核心原理</h2>
    <p id="ws-par-2">核心原理解释。</p>
    <h3 id="ws-anc-3">摘要</h3>
    <p id="ws-par-3">正文中恰好也叫“摘要”的小节。</p>
    <h2 id="with-permalink"><a href="#with-permalink">#</a> With Permalink</h2>
    <h2 id="self-wrapped"><a href="https://example.com/mcp#self-wrapped">Self Linked Heading</a></h2>
    <h2 id="bilingual">Bilingual<immersive-translate-wrap><span class="immersive-translate-target-wrapper">双语标题</span></immersive-translate-wrap></h2>
    <h2 id="dup-a">Examples</h2>
    <h2 id="dup-b">Examples</h2>
  </body></html>`;

  const summaryJson = {
    fields: {
      summary: '一段总结文字。',
      outline: [
        '## [前言](#ws-par-0)',
        '- [开篇说明](#ws-par-0)',
        '## [快速上手](#getting-started)',
        '- [安装步骤](#p-1)',
        '## [核心原理](#heading-0)',
        '- [原理解读](#ws-par-2)',
        '#### [正文同名摘要](#ws-anc-3)',
        '- [验证同名去重](#ws-par-3)',
        '### [带图标的标题](#with-permalink)',
        '### [自链接标题](#self-wrapped)',
        '## [双语标题](#bilingual)',
        '## [示例一](#dup-a)',
        '## [示例二](#dup-b)',
      ].join('\n'),
    },
    formats: { summary: 'rich_text', outline: 'outline' },
    labels: { summary: '摘要', outline: '大纲' },
  };

  const md = buildMarkdownExport({
    html,
    title: 'MCP 架构解析',
    url: 'https://example.com/mcp',
    summaryJson,
    embedSummary: true,
  });

  // 大纲渲染为嵌套加粗列表（不发出与正文平级的 ## 标题，避免与“核心原理”自跳转冲突）
  assert.ok(md.includes('### 大纲\n\n- **前言**\n  - 开篇说明'));
  assert.ok(md.includes('- **[快速上手](#1-getting-started)**\n  - 安装步骤'));
  assert.ok(md.includes('- **[核心原理](#核心原理)**\n  - 原理解读'));
  // 跳级（## 直接跳到 ####）安全缩进 2 格而非 4 格代码块，且与 AI 总结的 ### 摘要去重为 #摘要-1
  assert.ok(md.includes('  - **[正文同名摘要](#摘要-1)**\n    - 验证同名去重'));
  assert.ok(md.includes('  - **[带图标的标题](#with-permalink)**'));
  assert.ok(md.includes('  - **[自链接标题](#self-linked-heading)**'));
  assert.ok(md.includes('- **[双语标题](#bilingual-双语标题)**'));
  assert.ok(md.includes('- **[示例一](#examples)**'));
  assert.ok(md.includes('- **[示例二](#examples-1)**'));

  // 正文标题干净可读（无 1\. 转义、无 [#](#...) 脏链接、双语标题不折断）
  assert.ok(md.includes('## 1. Getting Started'));
  assert.ok(md.includes('## 核心原理'));
  assert.ok(md.includes('### 摘要'));
  assert.ok(md.includes('## With Permalink'));
  assert.ok(md.includes('## Self Linked Heading'));
  assert.ok(md.includes('## Bilingual 双语标题'));

  // 不应残留任何原始 HTML id 或段落死锚点
  assert.ok(!md.includes('#heading-0'));
  assert.ok(!md.includes('#getting-started'));
  assert.ok(!md.includes('#ws-anc-'));
  assert.ok(!md.includes('#ws-par-'));
  assert.ok(!md.includes('#p-1'));
  assert.ok(!md.includes('#dup-a'));
  assert.ok(!md.includes('#dup-b'));
});

test('端到端 handleMainCapture → buildMarkdownExport: 验证真实 Readability 抓取后的有标题与无标题页面导出', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevParser = globalThis.DOMParser;

  try {
    // 1) 有标题网页（同时包含原生 ASCII id 与无 id 标题）
    const headedDom = new JSDOM(
      `<!DOCTYPE html><html><head><title>Web Guide</title></head><body><article>
        <h2 id="sec-intro">引言与背景</h2>
        <p id="p-first">This is the first detailed paragraph explaining background context and motivation clearly for readers.</p>
        <h2>Implementation Details</h2>
        <p>This is the second detailed paragraph covering architecture decisions, trade-offs, and concrete patterns.</p>
      </article></body></html>`,
      { url: 'https://example.com/web-guide' }
    );
    globalThis.window = headedDom.window;
    globalThis.document = headedDom.window.document;
    globalThis.DOMParser = headedDom.window.DOMParser;

    const capHeaded = await handleMainCapture('readability', headedDom.window.document, headedDom.window.location);
    const implHeading = capHeaded.headings.find((h) => h.text === 'Implementation Details');
    assert.ok(implHeading, '应为无 id 标题注入锚点');

    const mdHeaded = buildMarkdownExport({
      html: capHeaded.html,
      title: capHeaded.title,
      url: capHeaded.url,
      meta: capHeaded.meta,
      summaryJson: {
        fields: {
          outline: `## [背景说明](#sec-intro)\n- [首段要点](#p-first)\n## [实现细节](#${implHeading.id})\n- [次段要点](#ws-par-1)`,
        },
        formats: { outline: 'outline' },
        labels: { outline: '大纲' },
      },
      embedSummary: true,
    });
    assert.ok(mdHeaded.includes('- **[背景说明](#引言与背景)**\n  - 首段要点'));
    assert.ok(mdHeaded.includes('- **[实现细节](#implementation-details)**\n  - 次段要点'));
    assert.ok(!mdHeaded.includes('#sec-intro'));
    assert.ok(!mdHeaded.includes('#p-first'));
    headedDom.window.close();

    // 2) 无标题网页（仅由 buildArticleHtml 合成顶层 H1）
    const plainDom = new JSDOM(
      `<!DOCTYPE html><html><head><title>Plain Essay</title></head><body><article>
        <p id="p-a">First paragraph of a plain essay without any section headings at all, discussing design trade-offs thoroughly.</p>
        <p>Second paragraph expanding on the main argument with concrete examples and practical lessons learned over time.</p>
        <p>Third paragraph wrapping up the conclusion concisely for anyone reading the archived markdown note later.</p>
      </article></body></html>`,
      { url: 'https://example.com/plain-essay' }
    );
    globalThis.window = plainDom.window;
    globalThis.document = plainDom.window.document;
    globalThis.DOMParser = plainDom.window.DOMParser;

    const capPlain = await handleMainCapture('readability', plainDom.window.document, plainDom.window.location);
    const mdPlain = buildMarkdownExport({
      html: capPlain.html,
      title: capPlain.title,
      url: capPlain.url,
      meta: capPlain.meta,
      summaryJson: {
        fields: {
          outline: '## [第一部分](#ws-anc-0)\n- [首段](#p-a)\n## [第二部分](#ws-par-1)\n- [次段](#ws-par-1)',
        },
        formats: { outline: 'outline' },
        labels: { outline: '大纲' },
      },
      embedSummary: true,
    });
    assert.ok(mdPlain.includes('- **第一部分**\n  - 首段\n- **第二部分**\n  - 次段'));
    assert.ok(!mdPlain.includes('](#'), '无标题网页的大纲不得包含任何页内跳转链接');
    plainDom.window.close();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.DOMParser = prevParser;
  }
});

test('buildMarkdownExport: 解包包裹标题的 <a href="#..."><h3> 与 <strong><h3>（修复 [### Title](#id) 破坏标题语法）', () => {
  const html = `<!DOCTYPE html><html><body>
    <h1 id="ws-anc-0">So You Want to Build a Mainstream Formally Verifiable Language</h1>
    <a href="#grounding-in-logic"><h3 id="grounding-in-logic">Grounding In Logic</h3></a>
    <p id="ws-par-0">Logic allows us to name objects.</p>
    <a href="https://danilafe.com/blog/verifiable_language/#on-mainstream"><h3 id="on-mainstream">On “Mainstream”</h3></a>
    <details><summary>A note</summary>barrier to adoption.</details><a href="#more-on-our-tools"><h3 id="more-on-our-tools">More on our Tools</h3></a>
    <a id="outer-id" href="#outer-id"><h3>Outer ID Heading</h3></a>
    <a href="https://example.com/ext"><h3 id="ext-h">External Heading</h3></a>
    <strong><h3 id="strong-h">Strong Wrapped</h3></strong>
  </body></html>`;

  const md = buildMarkdownExport({
    html,
    title: 'So You Want to Build a Mainstream Formally Verifiable Language',
    url: 'https://danilafe.com/blog/verifiable_language/?utm_source=newsletter',
    summaryJson: {
      fields: {
        outline: [
          '## [逻辑根基](#grounding-in-logic)',
          '- [逻辑说明](#ws-par-0)',
          '## [何谓主流](#on-mainstream)',
          '## [工具面面观](#more-on-our-tools)',
          '## [外层锚点](#outer-id)',
          '## [外链标题](#ext-h)',
          '## [加粗包裹标题](#strong-h)',
        ].join('\n'),
      },
      formats: { outline: 'outline' },
      labels: { outline: '大纲' },
    },
    embedSummary: true,
  });

  // 所有正文标题都必须是合法独立的 ATX 标题，绝不能出现 [### ...](#...) 或 **### ...**
  assert.ok(!md.includes('[### '), '禁止把 ATX 标题包进 Markdown 链接方括号');
  assert.ok(!md.includes('**### '), '禁止把 ATX 标题包进加粗星号');
  assert.ok(md.includes('\n\n### Grounding In Logic\n\n'));
  assert.ok(md.includes('\n\n### On “Mainstream”\n\n'));
  assert.ok(md.includes('barrier to adoption.\n\n### More on our Tools\n\n'), '紧贴前文的 <a><h3> 必须独立成段');
  assert.ok(md.includes('\n\n### Outer ID Heading\n\n'));
  assert.ok(md.includes('\n\n### [External Heading](https://example.com/ext)\n\n'));
  assert.ok(md.includes('\n\n### Strong Wrapped'));

  // 大纲链接精确指向各正文标题的 GFM slug
  assert.ok(md.includes('- **[逻辑根基](#grounding-in-logic)**\n  - 逻辑说明'));
  assert.ok(md.includes('- **[何谓主流](#on-mainstream)**'));
  assert.ok(md.includes('- **[工具面面观](#more-on-our-tools)**'));
  assert.ok(md.includes('- **[外层锚点](#outer-id-heading)**'));
  assert.ok(md.includes('- **[外链标题](#external-heading)**'));
  assert.ok(md.includes('- **[加粗包裹标题](#strong-wrapped)**'));
});

test('buildMarkdownExport: 闭环校验（表格单元格标题不炸表且不建死链、code/strike 解包、闭合 # 与图片 alt、围栏内假标题隔离、无私有区标记泄漏）', () => {
  // 1) 仅表格内含 <h2> 时视为无正文标题：表格完好、大纲无死链
  const tableOnlyHtml = `<!DOCTYPE html><html><body>
    <h1 id="ws-anc-0">Table Only</h1>
    <table><thead><tr><th>列</th></tr></thead><tbody><tr><td><h2 id="in-td">表格内标题</h2></td></tr></tbody></table>
  </body></html>`;
  const mdTableOnly = buildMarkdownExport({
    html: tableOnlyHtml,
    title: 'Table Only',
    url: 'https://example.com/t',
    summaryJson: {
      fields: { outline: '## [总览](#ws-anc-0)\n## [表格节](#in-td)' },
      formats: { outline: 'outline' },
      labels: { outline: '大纲' },
    },
    embedSummary: true,
  });
  assert.ok(mdTableOnly.includes('| 表格内标题 |'), '表格单元格内标题应退化为行内文案，不得撑破 GFM 表格');
  assert.ok(!mdTableOnly.includes('](#'), '仅表格含标题时不得产出页内跳转死链');
  assert.ok(mdTableOnly.includes('- **总览**\n- **表格节**'));

  // 2) 综合对抗用例：strike/code 包裹标题、ATX 闭合 #、C#、标题内图片、~~~~ 含 ``` 假标题、原文自带哨兵前缀
  const complexHtml = `<!DOCTYPE html><html><body>
    <h1 id="ws-anc-0">Edge Cases</h1>
    <p>literal \uE000PWHD text</p>
    <pre><code>\`\`\`md\n## Fake Heading\n\`\`\`</code></pre>
    <strike><h2 id="s-h">Strike Heading</h2></strike>
    <code><h2 id="c-h">Code Heading</h2></code>
    <h2 id="h-hash">Section #</h2>
    <h2 id="h-csharp">C#</h2>
    <h2 id="h-img"><img src="https://example.com/logo.png" alt="Logo"> Title With Image</h2>
    <h2 id="h-img-only"><img src="https://example.com/only.png" alt="Only"></h2>
    <h2 id="h-real-fake">Fake Heading</h2>
    <table><thead><tr><th>H</th></tr></thead><tbody><tr><td><h3 id="td-h">Cell Heading</h3></td></tr></tbody></table>
  </body></html>`;

  const md = buildMarkdownExport({
    html: complexHtml,
    title: 'Edge Cases',
    url: 'https://example.com/edge',
    summaryJson: {
      fields: {
        outline: [
          '## [删除线包裹](#s-h)',
          '## [代码包裹](#c-h)',
          '## [尾部闭合井号](#h-hash)',
          '## [CSharp](#h-csharp)',
          '## [带图标题](#h-img)',
          '## [纯图标题](#h-img-only)',
          '## [真假标题同名](#h-real-fake)',
          '## [表格单元格内标题](#td-h)',
        ].join('\n'),
      },
      formats: { outline: 'outline' },
      labels: { outline: '大纲' },
    },
    embedSummary: true,
  });

  assert.ok(!md.includes('\uE001'), '不得泄漏任何内部哨兵标记');
  assert.ok(md.includes('literal \uE000PWHD text'), '原文原有字符不受哨兵冲突影响');
  assert.ok(md.includes('\n\n## Strike Heading\n\n'));
  assert.ok(md.includes('\n\n## Code Heading\n\n'));
  assert.ok(md.includes('| Cell Heading |'));
  assert.ok(md.includes('- **[删除线包裹](#strike-heading)**'));
  assert.ok(md.includes('- **[代码包裹](#code-heading)**'));
  assert.ok(md.includes('- **[尾部闭合井号](#section)**'), 'CommonMark ATX 闭合 # 不应进入 slug');
  assert.ok(md.includes('- **[CSharp](#c)**'));
  assert.ok(md.includes('- **[带图标题](#title-with-image)**'), '标题内图片 alt 不应混入 GFM slug');
  assert.ok(md.includes('- **纯图标题**'), '纯图片标题无文本时退化为纯文案');
  assert.ok(md.includes('- **[真假标题同名](#fake-heading)**'), '代码块内假标题不得占用真实标题的去重计数');
  assert.ok(md.includes('- **表格单元格内标题**'), '表格单元格内的标题不得生成死链');
});

test('sanitizeDownloadFilename: 清理非法文件名字符、截断过长标题与兜底', () => {
  assert.equal(sanitizeDownloadFilename('Hello: World / Test? *', 'md'), 'Hello World Test.md');
  assert.equal(sanitizeDownloadFilename('   ...   ', 'html'), 'page.html');
  const longName = sanitizeDownloadFilename('测'.repeat(120), 'html');
  assert.ok(longName.endsWith('.html'));
  assert.ok(longName.length <= 85);
});
