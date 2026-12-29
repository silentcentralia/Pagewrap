/**
 * content/sanitize.js — 主要内容源头安全消毒（基于 npm dompurify）
 */

import createDOMPurify from 'dompurify';

function getDOMPurify(win = typeof window !== 'undefined' ? window : undefined) {
  if (typeof createDOMPurify === 'function' && win) {
    const inst = createDOMPurify(win);
    if (inst && typeof inst.sanitize === 'function') return inst;
  }
  if (createDOMPurify && typeof createDOMPurify.sanitize === 'function') {
    return createDOMPurify;
  }
  return null;
}

function generateSanitizeNonce() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(8);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* fallback */ }
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

/**
 * 剥除可执行脚本与 meta refresh（在克隆 Document 上操作）
 */
export function stripDangerousHeadNodes(doc) {
  if (!doc) return;
  for (const el of Array.from(doc.querySelectorAll('script, noscript, base, meta[http-equiv="refresh" i]'))) {
    el.remove();
  }
}

/**
 * 文档级安全消毒：接收 Document 或 HTML 字符串，返回独立消毒后的 Document。
 * - 仅放行 https: iframe 且一律剥除 srcdoc；
 * - 保护 HTML 命名空间 <style> 并中和 </style> 防标签逃逸；
 * - fail-closed：消毒异常直接抛错中止抓取。
 */
export function sanitizeCapturedDocument(input, win = typeof window !== 'undefined' ? window : undefined) {
  if (!input) return null;
  const isDoc = typeof input === 'object' && input.nodeType === 9;
  const DOMPurify = getDOMPurify(win);
  const Parser = (win && win.DOMParser) || (typeof DOMParser !== 'undefined' ? DOMParser : null);
  const hostDoc = (win && win.document) || (typeof document !== 'undefined' ? document : null);

  if (!DOMPurify) {
    if (isDoc) return input;
    if (typeof input === 'string' && Parser) return new Parser().parseFromString(input, 'text/html');
    return input;
  }

  const purifyBaseOpts = {
    WHOLE_DOCUMENT: true,
    ADD_TAGS: ['iframe', 'immersive-translate-wrap'],
    ADD_ATTR: ['allow', 'allowfullscreen', 'loading', 'referrerpolicy', 'width', 'height', 'title', 'scrolling', 'frameborder'],
  };

  try {
    let doc = null;
    if (isDoc) {
      doc = input;
    } else if (Parser) {
      doc = new Parser().parseFromString(String(input), 'text/html');
    } else {
      return DOMPurify.sanitize(String(input), purifyBaseOpts);
    }

    stripDangerousHeadNodes(doc);

    for (const f of Array.from(doc.querySelectorAll('iframe'))) {
      f.removeAttribute('srcdoc');
      const src = f.getAttribute('src');
      let keep = false;
      try {
        keep = !!src && new URL(src, 'https://x/').protocol === 'https:';
      } catch {
        keep = false;
      }
      if (!keep && f.parentNode) f.parentNode.removeChild(f);
    }

    const nonce = generateSanitizeNonce();
    const styleAttr = 'data-ws-s-' + nonce;
    const styleCache = [];
    for (const s of Array.from(doc.querySelectorAll('style'))) {
      if (typeof s.closest === 'function' && s.closest('svg, math')) continue;
      const idx = styleCache.length;
      styleCache.push((s.textContent || '').replace(/<\/style/gi, '<\\/style'));
      s.setAttribute(styleAttr, String(idx));
      s.textContent = '';
    }

    const cleaned = DOMPurify.sanitize(doc.documentElement, {
      ...purifyBaseOpts,
      RETURN_DOM: true,
    });

    let cdoc = null;
    if (cleaned && cleaned.nodeType === 9 && cleaned !== hostDoc) {
      cdoc = cleaned;
    } else if (cleaned && cleaned.nodeType === 1) {
      const owner = cleaned.ownerDocument;
      if (owner && owner !== hostDoc && cleaned.tagName === 'HTML') {
        if (owner.documentElement !== cleaned) owner.replaceChild(cleaned, owner.documentElement);
        cdoc = owner;
      } else if (hostDoc) {
        cdoc = hostDoc.implementation.createHTMLDocument('');
        const adopted = cdoc.adoptNode(cleaned);
        if (adopted.tagName === 'HTML') cdoc.replaceChild(adopted, cdoc.documentElement);
        else cdoc.body.appendChild(adopted);
      }
    } else if (typeof cleaned === 'string' && Parser) {
      cdoc = new Parser().parseFromString(cleaned, 'text/html');
    }

    if (!cdoc || !cdoc.documentElement) {
      throw new Error('DOMPurify returned invalid document');
    }

    if (styleCache.length) {
      for (const s of Array.from(cdoc.querySelectorAll(`style[${styleAttr}]`))) {
        const i = Number(s.getAttribute(styleAttr));
        s.removeAttribute(styleAttr);
        if (typeof s.closest === 'function' && s.closest('svg, math')) continue;
        if (styleCache[i] != null) s.textContent = styleCache[i];
      }
    }

    return cdoc;
  } catch (e) {
    console.warn('[web-share] DOMPurify sanitize failed:', e);
    throw new Error('页面安全消毒失败，已中止抓取');
  }
}

export function sanitizeCapturedHtml(html, win = typeof window !== 'undefined' ? window : undefined) {
  if (!html) return html;
  const res = sanitizeCapturedDocument(html, win);
  if (typeof res === 'string') return res;
  return res && res.documentElement ? res.documentElement.outerHTML : '';
}
