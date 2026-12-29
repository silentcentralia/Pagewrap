/**
 * content/meta.js — 页面元数据提取（meta/OG/Twitter 优先、JSON-LD 兜底）
 */

function metaContent(names, properties, doc = document) {
  for (const el of doc.querySelectorAll('meta')) {
    const n = el.getAttribute('name');
    const p = el.getAttribute('property');
    const c = (el.getAttribute('content') || '').trim();
    if ((names.includes(n) || properties.includes(p)) && c) {
      return c;
    }
  }
  return '';
}

const ARTICLE_LD_TYPES = new Set(['Article', 'NewsArticle', 'BlogPosting']);

function flattenLdNodes(data) {
  const out = [];
  const list = Array.isArray(data) ? data : [data];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    out.push(item);
    if (Array.isArray(item['@graph'])) {
      for (const g of item['@graph']) {
        if (g && typeof g === 'object') out.push(g);
      }
    }
  }
  return out;
}

function findArticleLd(doc = document) {
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(s.textContent);
      for (const d of flattenLdNodes(data)) {
        const t = d['@type'];
        const types = Array.isArray(t) ? t : [t];
        if (types.some((x) => ARTICLE_LD_TYPES.has(x))) return d;
      }
    } catch {
      // 跳过单个格式错误的 JSON-LD 块，继续读取后续块
    }
  }
  return null;
}

function ldAuthor(ld) {
  if (!ld || !ld.author) return '';
  const a = Array.isArray(ld.author) ? ld.author[0] : ld.author;
  if (typeof a === 'string') return a.trim();
  return (a && typeof a.name === 'string' && a.name.trim()) || '';
}

export function extractMetadata(doc = document, loc = window.location) {
  const ld = findArticleLd(doc);
  const author = metaContent(['author'], ['article:author'], doc) || ldAuthor(ld);
  const description = metaContent(['description', 'twitter:description'], ['og:description', 'twitter:description'], doc)
    || (ld && typeof ld.description === 'string' ? ld.description : '')
    || '';
  const published = metaContent([], ['article:published_time'], doc)
    || metaContent(['date', 'pubdate'], [], doc)
    || (ld && typeof ld.datePublished === 'string' ? ld.datePublished : '')
    || '';
  const site = metaContent([], ['og:site_name'], doc) || (loc && loc.hostname) || '';
  const image = metaContent(['twitter:image'], ['og:image', 'twitter:image'], doc);
  const langMeta = doc.querySelector('meta[http-equiv="content-language"]');
  const language = (doc.documentElement && doc.documentElement.lang) || (langMeta ? langMeta.getAttribute('content') || '' : '');
  return {
    title: doc.title || (loc && loc.hostname) || '',
    url: (loc && loc.href) || '',
    author,
    description,
    published,
    site,
    image,
    language,
    capturedAt: new Date().toISOString(),
  };
}
