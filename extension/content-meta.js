/**
 * content-meta.js — 选区读取与页面元数据提取（meta/OG 优先、JSON-LD 兜底）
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
function getSelectedContent() {
  const selection = window.getSelection();
  if (!selection || selection.toString().trim() === '') {
    return null;
  }

  return {
    text: selection.toString(),
    html: selection.getRangeAt(0).cloneContents().innerHTML || selection.toString()
  };
}

// ---- 页面元数据提取（F26：extractMetadata）----

/**
 * 按 name/property 取首个非空 meta content；name 与 property 命中任一即返回。
 */
function metaContent(names, properties) {
  for (const el of document.querySelectorAll('meta')) {
    const n = el.getAttribute('name');
    const p = el.getAttribute('property');
    if ((names.includes(n) || properties.includes(p)) && (el.getAttribute('content') || '').trim()) {
      return el.getAttribute('content').trim();
    }
  }
  return '';
}

/**
 * 找第一个 Article/NewsArticle/BlogPosting 类型 JSON-LD 对象（兼容数组与 @type 数组）。
 */
function findArticleLd() {
  try {
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      const data = JSON.parse(s.textContent);
      const list = Array.isArray(data) ? data : [data];
      for (const d of list) {
        const t = d['@type'];
        const types = Array.isArray(t) ? t : [t];
        if (types.some((x) => ['Article', 'NewsArticle', 'BlogPosting'].includes(x))) return d;
      }
    }
  } catch {}
  return null;
}

function ldAuthor(ld) {
  if (!ld || !ld.author) return '';
  const a = Array.isArray(ld.author) ? ld.author[0] : ld.author;
  return (a && (a.name || '')) || '';
}

/**
 * 提取页面元数据（标题/作者/描述/发布时间/站点/图片/语言/抓取时间）。
 * meta/OG 优先，JSON-LD 兜底；site 无 og:site_name 时回退 hostname。
 */
function extractMetadata() {
  const ld = findArticleLd();
  const author = metaContent(['author'], ['article:author']) || ldAuthor(ld);
  const description = metaContent(['description'], ['og:description', 'twitter:description']) || (ld && ld.description) || '';
  const published = metaContent([], ['article:published_time']) || metaContent(['date', 'pubdate'], []) || (ld && ld.datePublished) || '';
  const site = metaContent([], ['og:site_name']) || window.location.hostname || '';
  const image = metaContent([], ['og:image', 'twitter:image']);
  const language = document.documentElement.lang || (document.querySelector('meta[http-equiv="content-language"]')?.getAttribute('content') || '');
  return {
    title: document.title || window.location.hostname,
    url: window.location.href,
    author, description, published, site, image, language,
    capturedAt: new Date().toISOString(),
  };
}
