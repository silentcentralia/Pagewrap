import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './setup.mjs';
import {
  flattenImmersive,
  extractArticleContent,
  extractPlainText,
  countWords,
} from '../src/content/extract.js';
import { handleMainCapture, extractCleanTextForAi } from '../src/content/capture.js';
import { extractMetadata } from '../src/content/meta.js';
import {
  injectHeadingAnchors,
  injectParagraphAnchors,
  resolveLiveAnchor,
} from '../src/content/anchor.js';
import { sanitizeCapturedHtml } from '../src/content/sanitize.js';
import { buildArticleHtml } from '../src/content/build.js';

test('buildArticleHtml: 转义标题防 XSS', () => {
  const html = buildArticleHtml({ title: 'A <script>x()</script> & "B"', content: '<p>ok</p>' });
  assert.ok(html.includes('<title>A &lt;script&gt;x()&lt;/script&gt; &amp; &quot;B&quot;</title>'));
  assert.ok(html.includes('<h1>A &lt;script&gt;x()&lt;/script&gt; &amp; &quot;B&quot;</h1>'));
  assert.ok(!html.includes('<script>x()</script>'));
});

test('extractArticleContent & flattenImmersive: 展开沉浸式翻译 Shadow DOM 并清理导航与编辑器画板噪音', () => {
  const env = makeEnv({
    htmlText: `<!DOCTYPE html><html><head><title>文章标题</title></head><body>
      <nav><a href="/">Home</a><a href="/about">About</a></nav>
      <article>
        <h1>核心文章</h1>
        <p>First paragraph with plenty of real prose content, commas, and meaningful details for extraction.</p>
        <p>Second paragraph.<immersive-translate-wrap></immersive-translate-wrap></p>
        <div class="article-layout-mode-menu">Insert block toolbar</div>
        <div data-component="related-articles"><h3>Related Articles</h3><a href="/r1">R1</a></div>
      </article>
      <footer><a href="/privacy">Privacy</a></footer>
    </body></html>`,
  });
  const wrap = env.document.querySelector('immersive-translate-wrap');
  const shadow = wrap.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<span class="immersive-translate-target-wrapper">第二段中文译文。</span>';

  const article = extractArticleContent(env.document);
  assert.ok(article);
  assert.ok(article.content.includes('核心文章'));
  assert.ok(article.content.includes('第二段中文译文。'), '应保留沉浸式翻译 shadow 内容');
  assert.ok(!article.content.includes('Insert block toolbar'), '编辑器画板噪音应被移除');
  assert.ok(!article.content.includes('Related Articles'), '相关推荐块应被移除');
  assert.equal(wrap.innerHTML, '', 'flattenImmersive 绝不修改 live DOM');
  assert.ok(countWords('你好世界 hello world') === 6);
  assert.ok(extractPlainText(article.el, env.document.body, env.document).includes('第二段中文译文。'));
});

test('handleMainCapture & extractCleanTextForAi: Readability 提取、相对 URL 转绝对、消毒与锚点注入', async () => {
  const env = makeEnv({
    url: 'https://blog.example.com/posts/2026',
    htmlText: `<!DOCTYPE html><html lang="zh-CN"><head>
      <title>深入理解 ESM</title>
      <meta name="author" content="Carol">
      <meta property="og:site_name" content="Tech Daily">
    </head><body>
      <header><nav><a href="/">首页</a></nav></header>
      <main><article>
        <h1>深入理解 ESM</h1>
        <p>这是一篇详尽的技术文章，介绍浏览器扩展如何从传统全局脚本迁移到 ES Modules 与 esbuild 打包管线。文中包含足够长的正文段落以通过 Readability 的可读性阈值检查，确保阅读模式能够准确抽取核心正文内容并剔除无关导航和广告模块。</p>
        <h2>为什么选择按需加载</h2>
        <p>通过按需注入重型抓取引擎，日常浏览网页的零额外开销得以保障，同时保留图片原始链接以便离线导出纯净 Markdown 文档。<img src="/assets/diagram.png" alt="架构图"></p>
        <script>alert('xss')</script>
        <p onclick="evil()">带内联事件的段落</p>
      </article></main>
    </body></html>`,
  });

  const data = await handleMainCapture('readability', env.document, env.window.location);
  assert.equal(data.title, '深入理解 ESM');
  assert.equal(data.url, 'https://blog.example.com/posts/2026');
  assert.equal(data.meta.author, 'Carol');
  assert.equal(data.meta.site, 'Tech Daily');
  assert.ok(data.html.startsWith('<!DOCTYPE html>'));
  assert.ok(data.html.includes('https://blog.example.com/assets/diagram.png'), '相对图片路径应转为绝对 URL');
  assert.ok(!/<script\b/i.test(data.html), '脚本必须被 DOMPurify 剥除');
  assert.ok(!/\sonclick=/i.test(data.html), 'on* 事件属性必须被剥除');
  assert.ok(data.headings.some((h) => h.text === '为什么选择按需加载' && h.id.startsWith('ws-anc-')));
  assert.ok(data.paragraphs.length >= 2);
  assert.ok(data.text.includes('为什么选择按需加载'));

  const aiText = extractCleanTextForAi(env.document);
  assert.ok(aiText.includes('浏览器扩展'));
});

test('extractMetadata: 支持 twitter:* name/property、跳过损坏 JSON-LD 并支持 @graph 与字符串 author', () => {
  const env = makeEnv({
    url: 'https://news.example.com/story',
    htmlText: `<!DOCTYPE html><html lang="en"><head>
      <title>Story Title</title>
      <meta name="twitter:description" content="Twitter Desc">
      <meta name="twitter:image" content="https://news.example.com/cover.jpg">
      <script type="application/ld+json">{ bad json</script>
      <script type="application/ld+json">{"@graph":[{"@type":"WebSite"},{"@type":"NewsArticle","author":"Jane Doe","datePublished":"2026-12-29"}]}</script>
    </head><body></body></html>`,
  });

  const meta = extractMetadata(env.document, env.window.location);
  assert.equal(meta.title, 'Story Title');
  assert.equal(meta.author, 'Jane Doe');
  assert.equal(meta.published, '2026-12-29');
  assert.equal(meta.description, 'Twitter Desc');
  assert.equal(meta.image, 'https://news.example.com/cover.jpg');
  assert.equal(meta.site, 'news.example.com');
  assert.equal(meta.language, 'en');
});

test('injectHeadingAnchors / injectParagraphAnchors / resolveLiveAnchor: 保留合法原 id 并支持容差文本定位', () => {
  const env = makeEnv({
    htmlText: `<!DOCTYPE html><html><body>
      <h2 id="existing-sec">Original Section Heading</h2>
      <h2>Second Heading Without ID</h2>
      <p>This is a sufficiently long paragraph text for fuzzy matching in live DOM.</p>
    </body></html>`,
  });

  const cloned = env.document.cloneNode(true);
  const headings = injectHeadingAnchors(cloned, cloned.body);
  const paragraphs = injectParagraphAnchors(cloned, cloned.body);

  assert.equal(headings[0].id, 'existing-sec');
  assert.equal(headings[1].id, 'ws-anc-1');
  assert.equal(paragraphs[0].id, 'ws-par-0');

  assert.equal(resolveLiveAnchor('existing-sec', '', null, env.document), env.document.getElementById('existing-sec'));
  assert.equal(
    resolveLiveAnchor('ws-anc-1', 'Second Heading Without ID', null, env.document)?.textContent,
    'Second Heading Without ID'
  );
  // 双语附加译文前缀容差匹配
  assert.ok(
    resolveLiveAnchor('ws-par-0', 'This is a sufficiently long paragraph text for fuzzy matching in live DOM. 中文译文', null, env.document)
  );
});

test('sanitizeCapturedHtml: 放行 https iframe（剥 srcdoc）、拦截 http/javascript iframe、保护合法 <style>', () => {
  const env = makeEnv({ htmlText: '<!DOCTYPE html><html><body></body></html>' });
  const dirty = `<!DOCTYPE html><html><head><style>.a{color:green}</style></head><body>
    <iframe src="https://player.example.com/v/1" srcdoc="<script>x()</script>"></iframe>
    <iframe src="http://insecure.example.com/v/2"></iframe>
    <iframe src="javascript:alert(1)"></iframe>
    <img src="x" onerror="alert(1)">
  </body></html>`;

  const clean = sanitizeCapturedHtml(dirty, env.window);
  assert.ok(clean.includes('https://player.example.com/v/1'));
  assert.ok(!clean.includes('srcdoc'));
  assert.ok(!clean.includes('insecure.example.com'));
  assert.ok(!clean.includes('javascript:alert'));
  assert.ok(!clean.includes('onerror'));
  assert.ok(clean.includes('.a{color:green}'));
});
