/**
 * content-build.js — 抓取结果 HTML 组装（文章 HTML / 选区 HTML）
 *
 * 由 content.js（1686 行单文件）按域拆出（F51 模块拆分，2026-09-22）。加载顺序见 extension/modules.json
 * （manifest.content_scripts.js 必须与它逐字一致，守卫测试盯着）。
 *
 * 内容脚本运行在 isolated world 的同一全局词法环境里，跨文件约定（见 test/module-boundary.test.mjs）：
 *   - 跨文件共享的行为一律 function（runPool / reportCaptureProgress / throwIfCaptureAborted / isCaptureAborted
 *     与各抓取、抽取、渲染函数）；
 *   - 取消标志本身是 content-runtime.js 的模块私有变量，其它文件只经 isCaptureAborted() /
 *     throwIfCaptureAborted() 询问，不直接读标志（把隐式全局依赖收成具名接口）；
 *   - 顶层 const 只在本文件内用；重名在浏览器会让整个文件 SyntaxError 不执行。
 */
function buildArticleHtml(article) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${article.title}</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      max-width: 800px;
      margin: 0 auto;
      padding: 40px 20px;
      line-height: 1.8;
      color: #333;
      background: #f9f9f9;
    }
    h1 { font-size: 24px; margin-bottom: 30px; color: #222; }
    p { margin: 15px 0; }
    img { max-width: 100%; height: auto; display: block; margin: 20px auto; }
    pre, code { background: #f0f0f0; padding: 2px 6px; border-radius: 3px; }
    pre { padding: 15px; overflow-x: auto; }
    blockquote {
      border-left: 4px solid #667eea;
      margin: 20px 0;
      padding-left: 20px;
      color: #555;
    }
    a { color: #667eea; }
  </style>
</head>
<body>
  <h1>${article.title}</h1>
  ${article.content}
</body>
</html>`;
}

/**
 * 构建选中内容HTML
 */
function buildSelectionHtml(content, title) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      max-width: 800px;
      margin: 0 auto;
      padding: 40px 20px;
      line-height: 1.8;
      color: #333;
      background: #f9f9f9;
    }
    .source-info {
      font-size: 12px;
      color: #999;
      margin-bottom: 20px;
      padding: 10px;
      background: #f0f0f0;
      border-radius: 6px;
    }
    .content-wrapper {
      background: white;
      padding: 30px;
      border-radius: 10px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.05);
    }
    img { max-width: 100%; height: auto; }
  </style>
</head>
<body>
  <div class="source-info">
    来源: <a href="${window.location.href}">${window.location.href}</a>
  </div>
  <div class="content-wrapper">
    ${content}
  </div>
</body>
</html>`;
}

/**
 * 处理图片 - 并行转换为 base64 嵌入
 */
