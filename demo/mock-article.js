/**
 * 面向大众的双语产品介绍模拟网页（以 Pagewrap 使用场景与核心功能为主题）
 * - 纯自包含 HTML（内联 CSS + 内联 SVG，零外链）
 * - 展示自然双语对照阅读页面，零可点击元素（防止子帧导航与工作台嵌套）
 * - 包含顶部导航、右侧边栏卡片（展示完整页保留 vs 主要内容去噪对比）、流程图、示例笔记块与功能对比表
 */

export const MOCK_ARTICLE_URL = 'https://guide.pagewrap.app/getting-started';

export const MOCK_ARTICLE_META = {
  title: 'Pagewrap: Save Any Webpage, Read Smarter with AI, and Share It Anywhere',
  url: MOCK_ARTICLE_URL,
  site: 'Pagewrap Guide',
  author: 'Pagewrap Team',
  published: '2026-12-20',
  language: 'en',
  description: 'A practical guide to saving webpages permanently, summarizing long or bilingual articles with AI, asking questions while reading, and sharing or exporting offline.',
};

export const MOCK_ARTICLE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pagewrap: Save Any Webpage, Read Smarter with AI, and Share It Anywhere</title>
  <meta name="author" content="Pagewrap Team">
  <meta name="description" content="A practical guide to saving webpages permanently, summarizing long or bilingual articles with AI, asking questions while reading, and sharing or exporting offline.">
  <meta property="og:site_name" content="Pagewrap Guide">
  <meta property="article:published_time" content="2026-12-20">
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8faf8;
      --paper: #ffffff;
      --surface-2: #f1f5f2;
      --text: #18201b;
      --text-2: #445049;
      --text-3: #6c7871;
      --zh: #3c5448;
      --zh-bg: rgba(23, 107, 75, 0.045);
      --accent: #176b4b;
      --accent-soft: #eaf5ee;
      --border: #e3e9e5;
      --code-bg: #f3f6f4;
      --code-fg: #1d2922;
      --shadow: 0 1px 3px rgba(15, 23, 18, 0.05);
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #111513;
        --paper: #171c19;
        --surface-2: #1f2622;
        --text: #ecf2ee;
        --text-2: #b4c0b8;
        --text-3: #7f8c84;
        --zh: #9cc6b0;
        --zh-bg: rgba(107, 199, 151, 0.07);
        --accent: #6bc797;
        --accent-soft: #1d3226;
        --border: #28322c;
        --code-bg: #1f2622;
        --code-fg: #dfeae3;
        --shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
      }
    }
    html[data-theme="dark"] {
      color-scheme: dark;
      --bg: #111513;
      --paper: #171c19;
      --surface-2: #1f2622;
      --text: #ecf2ee;
      --text-2: #b4c0b8;
      --text-3: #7f8c84;
      --zh: #9cc6b0;
      --zh-bg: rgba(107, 199, 151, 0.07);
      --accent: #6bc797;
      --accent-soft: #1d3226;
      --border: #28322c;
      --code-bg: #1f2622;
      --code-fg: #dfeae3;
      --shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
    }
    html[data-theme="light"] {
      color-scheme: light;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.72;
      -webkit-font-smoothing: antialiased;
    }

    /* 顶部站点导航栏（纯静态展示，完整页保留，主要内容模式自动去噪） */
    .site-nav {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--paper);
      border-bottom: 1px solid var(--border);
    }
    .site-nav-inner {
      max-width: 1080px;
      margin: 0 auto;
      padding: 0 22px;
      height: 54px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .site-brand {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      font-weight: 700;
      font-size: 14.5px;
      color: var(--text);
      white-space: nowrap;
      user-select: none;
    }
    .site-brand-badge {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-grid;
      place-items: center;
    }
    .site-links {
      display: flex;
      align-items: center;
      gap: 18px;
      font-size: 13px;
      color: var(--text-3);
      user-select: none;
    }
    .site-cta {
      padding: 4px 11px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      user-select: none;
    }

    /* 主体双栏布局（正文 + 右侧边栏装饰卡片） */
    .page-grid {
      max-width: 1080px;
      margin: 0 auto;
      padding: 26px 22px 64px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 248px;
      gap: 28px;
      align-items: start;
    }
    @media (max-width: 900px) {
      .page-grid { grid-template-columns: 1fr; }
      .site-aside { display: none; }
    }

    article.post-card {
      background: var(--paper);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 32px 36px 40px;
      box-shadow: var(--shadow);
      min-width: 0;
    }
    @media (max-width: 640px) {
      article.post-card { padding: 22px 18px 28px; }
      .site-links { display: none; }
    }

    .post-kicker {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 600;
      letter-spacing: 0.02em;
      margin-bottom: 12px;
    }
    article h1 {
      margin: 0 0 12px;
      font-size: 27px;
      line-height: 1.3;
      letter-spacing: -0.02em;
      color: var(--text);
    }
    .bi-h-zh {
      display: block;
      margin-top: 5px;
      font-size: 0.72em;
      font-weight: 600;
      color: var(--zh);
      letter-spacing: 0;
    }
    .post-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      font-size: 12.5px;
      color: var(--text-3);
      padding-bottom: 18px;
      margin-bottom: 22px;
      border-bottom: 1px solid var(--border);
    }
    .post-meta .dot { opacity: 0.55; }

    article h2 {
      margin: 30px 0 12px;
      font-size: 19px;
      line-height: 1.38;
      color: var(--text);
      padding-top: 4px;
    }
    article p {
      margin: 14px 0;
      font-size: 14.5px;
      color: var(--text);
    }
    .bi-br { display: none; }
    .bi-zh {
      display: block;
      margin-top: 6px;
      padding: 6px 10px;
      border-left: 2px solid var(--accent);
      background: var(--zh-bg);
      border-radius: 0 6px 6px 0;
      color: var(--zh);
      font-size: 13.5px;
      line-height: 1.65;
    }
    article ul {
      margin: 12px 0 16px;
      padding-left: 20px;
      font-size: 14px;
    }
    article li {
      margin: 8px 0;
      color: var(--text);
    }
    article code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px;
      padding: 1.5px 5px;
      border-radius: 4px;
      background: var(--code-bg);
      color: var(--code-fg);
    }
    article pre {
      margin: 16px 0;
      padding: 14px 16px;
      border-radius: 10px;
      background: var(--code-bg);
      border: 1px solid var(--border);
      overflow-x: auto;
      line-height: 1.55;
    }
    article pre code {
      background: transparent;
      padding: 0;
      font-size: 12.5px;
    }
    article blockquote {
      margin: 18px 0;
      padding: 12px 16px;
      border-left: 3px solid var(--accent);
      background: var(--surface-2);
      border-radius: 0 10px 10px 0;
      color: var(--text-2);
      font-size: 14px;
    }
    article blockquote p { margin: 0; }

    .diagram-figure {
      margin: 20px 0 24px;
      padding: 16px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--surface-2);
    }
    .diagram-figure svg {
      width: 100%;
      height: auto;
      display: block;
    }
    .diagram-figure figcaption {
      margin-top: 10px;
      font-size: 12px;
      color: var(--text-3);
      text-align: center;
    }

    .table-wrap {
      margin: 16px 0 20px;
      overflow-x: auto;
    }
    article table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    article th, article td {
      border: 1px solid var(--border);
      padding: 9px 11px;
      text-align: left;
      vertical-align: top;
    }
    article th {
      background: var(--surface-2);
      font-weight: 600;
      color: var(--text);
      white-space: nowrap;
    }

    /* 右侧边栏装饰卡片（纯静态展示，完整页保留、主要内容模式自动去噪） */
    .site-aside {
      position: sticky;
      top: 74px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .aside-card {
      background: var(--paper);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 15px 16px;
      box-shadow: var(--shadow);
      font-size: 12.5px;
      color: var(--text-2);
    }
    .aside-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-3);
      margin-bottom: 10px;
    }
    .toc-list {
      list-style: none;
      padding: 0;
      margin: 0;
      display: flex;
      flex-direction: column;
      gap: 7px;
      color: var(--text-2);
      line-height: 1.4;
    }
    .aside-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .aside-tag {
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text-2);
      font-size: 11px;
    }
    .related-item {
      display: block;
      padding: 7px 0;
      border-top: 1px solid var(--border);
      color: var(--text-2);
      line-height: 1.45;
    }
    .related-item:first-of-type { border-top: none; padding-top: 0; }

    .site-footer {
      border-top: 1px solid var(--border);
      background: var(--paper);
      padding: 20px 22px;
      text-align: center;
      font-size: 12px;
      color: var(--text-3);
    }

    /* 演示锚点跳转高亮脉冲 */
    @keyframes pwDemoFlash {
      0% { background-color: rgba(23, 107, 75, 0.24); box-shadow: 0 0 0 5px rgba(23, 107, 75, 0.16); }
      70% { background-color: rgba(23, 107, 75, 0.12); box-shadow: 0 0 0 4px rgba(23, 107, 75, 0.08); }
      100% { background-color: transparent; box-shadow: 0 0 0 0 transparent; }
    }
    .pw-demo-anchor-flash {
      border-radius: 6px;
      animation: pwDemoFlash 1.7s ease-out;
    }
  </style>
</head>
<body>
  <header class="site-nav">
    <div class="site-nav-inner">
      <div class="site-brand">
        <span class="site-brand-badge" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg>
        </span>
        <span>Pagewrap Guide</span>
      </div>
      <div class="site-links" aria-label="Topics">
        <span>Save Pages</span>
        <span>AI Summary</span>
        <span>Q&amp;A &amp; Share</span>
        <span>Privacy</span>
      </div>
      <span class="site-cta">Bilingual View</span>
    </div>
  </header>

  <div class="page-grid">
    <main>
      <article class="post-card">
        <div class="post-kicker">Product Guide · Bilingual View</div>
        <h1>
          Pagewrap: Save Any Webpage, Read Smarter with AI, and Share It Anywhere
          <span class="bi-h-zh">Pagewrap：把好文章完整存下来，用 AI 读得更快、分享更省心</span>
        </h1>
        <div class="post-meta">
          <span>By Pagewrap Team</span>
          <span class="dot">·</span>
          <span>2026-12-20</span>
          <span class="dot">·</span>
          <span>3 min read</span>
          <span class="dot">·</span>
          <span>Bilingual Translated View</span>
        </div>

        <p>
          We all save great articles into browser bookmarks, only to discover months later that the link is dead, the layout broke, or we can no longer remember why we saved it. Pagewrap is a lightweight browser side panel built for everyday reading: capture any webpage cleanly, let AI distill the key takeaways, ask questions about the page as you read, and keep or share a copy in one click.<br class="bi-br">
          <span class="bi-zh">我们都习惯把好文章放进浏览器收藏夹，结果几个月后再点开，常常发现链接失效、排版错乱，甚至早忘了当初为什么要收藏它。Pagewrap 是一个为日常阅读打造的轻量侧边栏助手：一键完整存下网页、用 AI 提炼重点、边读边提问，还能随时离线保存或分享给朋友。</span>
        </p>

        <figure class="diagram-figure">
          <svg viewBox="0 0 720 166" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Pagewrap everyday workflow">
            <defs>
              <marker id="pwArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#176b4b" />
              </marker>
            </defs>
            <rect x="12" y="22" width="150" height="122" rx="10" fill="#ffffff" stroke="#176b4b" stroke-width="1.5" opacity="0.95"/>
            <text x="87" y="52" text-anchor="middle" font-size="12.5" font-weight="700" fill="#176b4b">1. Capture 抓取</text>
            <text x="87" y="78" text-anchor="middle" font-size="11" fill="#445049">Full Page 完整原样</text>
            <text x="87" y="98" text-anchor="middle" font-size="11" fill="#445049">Main Content 纯净正文</text>
            <text x="87" y="122" text-anchor="middle" font-size="10.5" fill="#6c7871">Supports Bilingual 双语友好</text>

            <line x1="162" y1="83" x2="202" y2="83" stroke="#176b4b" stroke-width="1.8" marker-end="url(#pwArrow)"/>

            <rect x="206" y="22" width="166" height="122" rx="10" fill="#eaf5ee" stroke="#176b4b" stroke-width="1.5"/>
            <text x="289" y="52" text-anchor="middle" font-size="12.5" font-weight="700" fill="#176b4b">2. Read with AI 辅助阅读</text>
            <text x="289" y="78" text-anchor="middle" font-size="11" fill="#18201b">Summary &amp; Outline 摘要大纲</text>
            <text x="289" y="98" text-anchor="middle" font-size="11" fill="#18201b">Jump to Source 原文精准定位</text>
            <text x="289" y="122" text-anchor="middle" font-size="10.5" fill="#3c5448">Side-Panel Q&amp;A 边读边问</text>

            <line x1="372" y1="58" x2="422" y2="46" stroke="#176b4b" stroke-width="1.8" marker-end="url(#pwArrow)"/>
            <line x1="372" y1="108" x2="422" y2="120" stroke="#176b4b" stroke-width="1.8" marker-end="url(#pwArrow)"/>

            <rect x="428" y="16" width="280" height="58" rx="10" fill="#ffffff" stroke="#176b4b" stroke-width="1.5" opacity="0.95"/>
            <text x="568" y="40" text-anchor="middle" font-size="12" font-weight="700" fill="#176b4b">3A. Save Offline 离线保存</text>
            <text x="568" y="58" text-anchor="middle" font-size="11" fill="#445049">Single .html or Clean .md · 无需登录</text>

            <rect x="428" y="92" width="280" height="58" rx="10" fill="#ffffff" stroke="#176b4b" stroke-width="1.5" stroke-dasharray="5 3" opacity="0.95"/>
            <text x="568" y="116" text-anchor="middle" font-size="12" font-weight="700" fill="#176b4b">3B. Share a Link 生成短链（可选）</text>
            <text x="568" y="134" text-anchor="middle" font-size="11" fill="#445049">Send a clean page + AI summary to friends</text>
          </svg>
          <figcaption>Figure 1: Three simple steps — capture a page, read faster with AI, and keep or share it your way.</figcaption>
        </figure>

        <h2 id="sec-capture">
          Two Capture Modes: Keep the Exact Look or Save Clean Notes
          <span class="bi-h-zh">两种抓取模式：保留原样网页，或提取纯净笔记</span>
        </h2>

        <p>
          Sometimes you want to archive a richly designed article, product page, or bilingual translated page exactly as it appears on screen. Choose <strong>Full Page</strong> and Pagewrap packs the layout, graphics, and bilingual text into one standalone <code>.html</code> file that opens offline in any browser — even if the original website disappears tomorrow.<br class="bi-br">
          <span class="bi-zh">有时候你想把一篇排版精致的图文专栏、资料页或双语翻译页面原封不动存下来。选择<strong>「完整页面」</strong>，Pagewrap 会把排版、原画质图片和双语文字打包成单个 <code>.html</code> 文件，哪怕原网站将来打不开了，双击文件依然能离线完整打开。</span>
        </p>

        <p>
          Other times you just want clean reading notes without menus, sidebars, or recommendations. Switch to <strong>Main Content</strong> to strip away page clutter automatically and export a tidy <code>.md</code> file that drops straight into Obsidian, Notion, or your personal folder.<br class="bi-br">
          <span class="bi-zh">而在另一些时候，你只想要干净的正文笔记，不想保留顶部菜单、侧边栏和推荐卡片。切换到<strong>「主要内容」</strong>，Pagewrap 会自动过滤无关干扰，一键导出整洁的 <code>.md</code> 文件，直接放进 Obsidian、Notion 或本地笔记库就能继续整理。</span>
        </p>

        <h2 id="sec-summary">
          Read Long Articles Faster with AI Summaries and Jump-to-Source
          <span class="bi-h-zh">用 AI 摘要与原文跳转，几分钟读懂长文</span>
        </h2>

        <p>
          With a single click on <strong>Generate Summary</strong>, Pagewrap turns a long article into a concise summary, core takeaways, and a structured outline. You can toggle which sections you want right in the side panel, or add your own custom fields in Settings — such as action checklists, comparison tables, or notable quotes.<br class="bi-br">
          <span class="bi-zh">点一下<strong>「生成摘要」</strong>，Pagewrap 就能把长文提炼成精简摘要、核心要点与结构化大纲。你可以直接在侧栏按需勾选本次要生成的栏目，也可以在设置里自由添加自定义字段，比如行动清单、数据对比表或金句摘录。</span>
        </p>

        <p>
          Best of all, you never have to blindly trust an AI recap. Every heading and bullet in the outline links straight back to the exact spot in the original page — click any item on the right and the article on the left smoothly scrolls to that paragraph so you can double-check details in seconds.<br class="bi-br">
          <span class="bi-zh">更重要的是，你完全不必盲信 AI 的转述。大纲里的每一条标题和要点都直接关联原文位置——在右侧随手一点，左侧页面就会平滑滚动并高亮对应段落，几秒钟就能回原文核对细节。</span>
        </p>

        <pre><code class="language-markdown">---
title: "Pagewrap: Save Any Webpage, Read Smarter with AI"
site: "Pagewrap Guide"
---

## AI 总结
- 一键保存完整网页（.html）或纯净正文笔记（.md）
- 大纲支持直接跳回原文段落，省去翻找时间
- 导出网页时 AI 总结默认收在右侧悬浮抽屉，不打扰正文阅读</code></pre>

        <h2 id="sec-qa-share">
          Ask Follow-Up Questions, Export Offline, or Share a Link
          <span class="bi-h-zh">边读边问、离线导出，或一键分享给朋友</span>
        </h2>

        <p>
          Stuck on an unfamiliar concept or want to compare two points in the article? Type directly into <strong>Webpage Q&amp;A</strong> at the bottom of the side panel. You can run multi-turn conversations, open separate chat threads for different topics, and toggle web search on whenever you want extra background context beyond the page.<br class="bi-br">
          <span class="bi-zh">读到难懂的概念，或者想把文章前后观点放在一起对比？直接在侧栏底部的<strong>「网页问答」</strong>输入框提问即可。支持连续追问、随时开启新对话区分话题，需要查页面之外的背景资料时还可以顺手点亮「联网」按钮。</span>
        </p>

        <p>
          When you are ready to keep or share the page, open the top <strong>Share</strong> menu. Choose <strong>Export File</strong> to save locally with zero account required, or <strong>Generate Link</strong> to create a clean short URL. If you already generated an AI summary, full-page exports tuck it neatly into a collapsible right-edge drawer — folded out of the way by default, and ready to open with a tap.<br class="bi-br">
          <span class="bi-zh">整理完毕想存档或发给朋友时，点击顶栏<strong>「分享 ▾」</strong>即可：选择<strong>「导出文件」</strong>无需账号就能直接离线保存；选择<strong>「生成链接」</strong>则生成可分享的短链接。若已生成 AI 摘要，完整网页会自动把摘要收纳在右侧可展开的悬浮抽屉里，默认收起不遮挡画面，需要时一点即看。</span>
        </p>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Scenario / 使用场景</th>
                <th>What You Get / 你会得到</th>
                <th>AI Summary / 附带摘要</th>
                <th>Account / 需要登录</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Archive Full Webpage (收藏完整网页)</td>
                <td>Standalone <code>.html</code> file</td>
                <td>Collapsible right-side drawer</td>
                <td>No (100% Offline)</td>
              </tr>
              <tr>
                <td>Take Clean Reading Notes (整理读书笔记)</td>
                <td>Tidy <code>.md</code> Markdown note</td>
                <td>Top summary + clickable outline</td>
                <td>No (100% Offline)</td>
              </tr>
              <tr>
                <td>Share with Friends (分享给好友阅读)</td>
                <td>Public short link</td>
                <td>Optional summary included</td>
                <td>Optional self-hosted</td>
              </tr>
              <tr>
                <td>Ask Questions While Reading (边读边问)</td>
                <td>Multi-turn AI chat in panel</td>
                <td>Kept private, never exported</td>
                <td>No (Use your own AI)</td>
              </tr>
            </tbody>
          </table>
        </div>

        <h2 id="sec-privacy">
          Private by Default, Yours to Keep
          <span class="bi-h-zh">默认本地运行，你的数据只属于你</span>
        </h2>

        <p>
          You do not need to register an account or pay for a cloud subscription to use Pagewrap. Capturing pages, exporting files, generating summaries, and chatting with articles all work locally right after installation — you simply connect your preferred AI provider, and online link sharing remains completely optional.<br class="bi-br">
          <span class="bi-zh">使用 Pagewrap 不需要注册账号，也没有云端订阅绑定。安装后无需部署服务器，抓取网页、离线导出文件、AI 总结和网页问答都能直接在本地运行——只需填入你常用的 AI 服务，在线短链接分享完全按需可选。</span>
        </p>

        <blockquote>
          <p>
            Your reading stays yours: AI keys remain strictly inside your own browser, side-panel Q&amp;A chats are never uploaded or included in shared files, and every saved HTML or Markdown file is an open standard you can keep forever.<br class="bi-br">
            <span class="bi-zh">阅读记录始终属于你自己：AI 密钥只留在你的浏览器本地，侧栏里的提问记录绝不会随分享上传或导出，每一份保存下来的 HTML 和 Markdown 都是开放通用格式，可以长久放心收藏。</span>
          </p>
        </blockquote>

        <ul>
          <li><strong>Bilingual Friendly</strong>: Keeps both original text and translations neatly organized in saved webpages and exported Markdown notes.</li>
          <li><strong>Zero Clutter When Browsing</strong>: Only runs when you click to capture, so everyday browsing stays fast and light.</li>
          <li><strong>Try It Right Now</strong>: Click any outline item on the right to jump here, try switching to Main Content, or open Share to preview the saved page!</li>
        </ul>
      </article>
    </main>

    <aside class="site-aside" aria-label="Sidebar">
      <div class="aside-card">
        <div class="aside-title">On This Page</div>
        <ul class="toc-list">
          <li>1. Full Page vs. Clean Notes</li>
          <li>2. AI Summary &amp; Jump-to-Source</li>
          <li>3. Q&amp;A, Export &amp; Sharing</li>
          <li>4. Privacy &amp; Ownership</li>
        </ul>
      </div>

      <div class="aside-card" data-component="newsletter-promo">
        <div class="aside-title">Demo Tip</div>
        <p style="margin:0">Notice these sidebar cards? They stay intact in Full Page mode and disappear automatically in Main Content mode.</p>
        <div class="aside-tags">
          <span class="aside-tag">Offline HTML</span>
          <span class="aside-tag">Markdown</span>
          <span class="aside-tag">AI Reading</span>
        </div>
      </div>

      <div class="aside-card" data-component="related-articles">
        <div class="aside-title">Popular Uses</div>
        <div class="related-item">Saving bilingual tutorials before links expire</div>
        <div class="related-item">Turning long essays into Obsidian Markdown notes</div>
        <div class="related-item">Sharing annotated articles with teammates</div>
      </div>
    </aside>
  </div>

  <footer class="site-footer">
    Pagewrap Interactive Demo · Bilingual Sample Article
  </footer>
</body>
</html>`;
