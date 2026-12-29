/**
 * content/build.js — 主要内容阅读模式 HTML 组装
 */

import { esc } from '../shared/render.js';

export function buildArticleHtml(article) {
  const safeTitle = esc((article && article.title) || '');
  const content = (article && article.content) || '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
      max-width: 800px;
      margin: 0 auto;
      padding: 36px 20px 64px;
      line-height: 1.8;
      color: #1c211e;
      background: #fafafa;
    }
    h1 { font-size: 26px; line-height: 1.35; margin: 0 0 24px; color: #141816; }
    h2, h3, h4 { margin: 24px 0 10px; line-height: 1.4; color: #141816; }
    p { margin: 14px 0; }
    img { max-width: 100%; height: auto; display: block; margin: 18px auto; border-radius: 6px; }
    pre, code { background: #eff2f0; padding: 2px 6px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { padding: 14px 16px; overflow-x: auto; line-height: 1.55; }
    pre code { background: transparent; padding: 0; }
    blockquote {
      border-left: 3px solid #176b4b;
      margin: 18px 0;
      padding: 4px 0 4px 16px;
      color: #4a544d;
    }
    table { border-collapse: collapse; width: 100%; margin: 18px 0; }
    th, td { border: 1px solid #d9e0dc; padding: 8px 10px; text-align: left; }
    th { background: #f2f5f3; }
    a { color: #176b4b; }
  </style>
</head>
<body>
  <h1>${safeTitle}</h1>
  ${content}
</body>
</html>`;
}
