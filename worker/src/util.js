/**
 * 工具函数 - 通用响应、ID 生成、HTML 页面模板
 */

// 分享页外壳设计令牌（2026-09-25 现代化改版）：与扩展面板同名的语义令牌，但只给浅色值——
// 分享页包着用户抓取的内容（通常是浅色主题），外壳跟随深色模式会与内容割裂，故固定浅色。
// 定义在这里是为了让 popup-render.js / util.js 共用的内联 var(--*) 在分享页能解析。
const SHARE_TOKENS = ":root{--brand-1:#eaf5ee;--brand-7:#176b4b;--brand-ink-soft:#176b4b;--surface:#fff;--surface-2:#f4f6f4;--text-1:#1c211e;--text-2:#4a544d;--text-3:#747d77;--border:#e5e9e6;--border-strong:#d1d8d3}";

/**
 * 生成唯一短ID
 * 使用12字符ID，碰撞概率极低（约62^12 ≈ 10^21种组合）
 * 直接生成不检查，避免多次R2请求
 */
export function generateUniqueId(length = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);

  let id = '';
  for (let i = 0; i < length; i++) {
    id += chars[randomValues[i] % chars.length];
  }

  return id;
}

/**
 * 验证ID格式
 */
export function isValidId(id) {
  // 12字符，只允许URL安全字符
  const validPattern = /^[A-Za-z0-9_-]{10,14}$/;
  return validPattern.test(id);
}

/**
 * 表格排序脚本 - renderField("table") 表头带 data-i（列下标），点击按列排序。
 * 用**事件委托**而不是表头内联 onclick="sortTable(this)"：内联事件处理器在扩展页（MV3 CSP
 * script-src 'self'）会被拦掉，同一份 renderField 也供扩展面板渲染，委托写法两端都能生效。
 * 与 extension/popup-render.js SHARE_SORT_SCRIPT 逐字同源（render.test.mjs 跨文件守卫盯住）。
 */
const SORT_SCRIPT = `<script>
function sortTable(th){var t=th.closest('table'),i=+th.dataset.i,b=t.querySelector('tbody'),rows=[].slice.call(b.rows);rows.sort(function(a,c){var av=a.cells[i].textContent.trim(),cv=c.cells[i].textContent.trim(),n=parseFloat(av),m=parseFloat(cv);if(!isNaN(n)&&!isNaN(m))return n-m;return av.localeCompare(cv)});rows.forEach(function(r){b.appendChild(r)})}
document.addEventListener('click',function(ev){var th=ev.target&&ev.target.closest?ev.target.closest('th[data-i]'):null;if(th)sortTable(th)},false);
</script>`;

/**
 * 页内锚点跳转脚本（F36）：拦截 a[href^="#"] 点击，目标 id 存在才手动滚动。
 * 必须用脚本而不能靠浏览器原生 fragment 跳转的两个原因：
 * 1. <base> 逃逸：wrapped 完整页保留源页自带的 <base href>（neutralize 不生效于 wrapped），
 *    有 base 时浏览器把 href="#x" 解析为 base#x —— 跨文档导航、直接逃逸出分享页。
 *    preventDefault 后浏览器不再按 base 解析这次点击。非 wrapped 路径 neutralize 已剥 <base>，
 *    本脚本对它只是叠加平滑滚动 + 抵消固定信息栏的偏移。
 * 2. 信息栏遮挡：web-share-bar 是 fixed 顶栏，scrollIntoView 会把目标顶到 viewport 顶被栏盖住，
 *    scrollBy(0,-60) 再上滚一段把标题露出来。
 * 目标 id 不存在（模型编了清单外的锚点）→ 只滚动 no-op；但 preventDefault 无条件执行：
 * 保留源页 <base> 时，死锚点的默认行为是把整页导航到 base#x（跨文档逃逸，Playwright 实测），
 * 不能交给浏览器。无 base 页面里死锚点默认行为本就是无害 no-op（最多改 hash），拦掉无损失。
 * 死锚点兜底（2026-09-17，F36）：模型给大纲标题外推的 ws-anc/ws-par id 不在页面时，不再静默
 * 无反应——按文档序从被点链接向后找**第一个可解析的自锚点**（该小节子小结的 ws-par，或紧随其
 * 后真实标题的 ws-anc），滚到它所在的真正内容（id→原文映射做不到：死 id 不在任何映射里）。
 * 仅对自建的 ws- 命名空间生效，源页自带的死片段链接保持原 no-op 行为。
 * 与 extension/popup-render.js SHARE_ANCHOR_SCRIPT 逐字同源。
 */
const ANCHOR_SCRIPT = `<script>
(function(){document.addEventListener('click',function(ev){var a=ev.target&&ev.target.closest?ev.target.closest('a[href^="#"]'):null;if(!a)return;ev.preventDefault();var id;try{id=decodeURIComponent((a.getAttribute('href')||'').slice(1))}catch(e){return}var el=document.getElementById(id);if(!el){if(id.indexOf('ws-anc')===0||id.indexOf('ws-par')===0){var as=Array.prototype.slice.call(document.querySelectorAll('a[href^="#"]'));for(var k=as.indexOf(a)+1;k<as.length;k++){var tid;try{tid=decodeURIComponent(as[k].getAttribute('href').slice(1))}catch(e2){continue}el=document.getElementById(tid);if(el)break}}}if(!el)return;el.scrollIntoView();window.scrollBy(0,-60);},false)})();
</script>`;

/**
 * 不可信 HTML 净化：移除可执行 <script> 与 <meta http-equiv="refresh">。
 * 分享页在 Worker 域名下渲染，源站脚本可能按 host 判定后把分享页跳回源站首页
 * （实测 psyche.co 的 prevent-mirroring：`if (host !== 'psyche.co') location.href = 'https://psyche.co'`）——
 * 这是"抓取完整网页后点分享链接被带回源站首页"的根因。抓取时 DOM 已渲染，正文在 HTML 里，
 * 移除脚本不影响可见内容，同时去掉失效的 hydration/埋点噪音。JSON-LD/JSON 等数据脚本（type 非 JS）保留。
 */
const EXECUTABLE_SCRIPT_RE = /<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi;
const SELF_CLOSED_SCRIPT_RE = /<script\b[^>]*\/>/gi;
const META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi;
// 限定属性边界（避免 data-type="application/json" 误匹配为 type）
const SCRIPT_TYPE_ATTR_RE = /(?:^|[\s/])type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
export function stripExecutableScripts(html) {
  const noScripts = html.replace(EXECUTABLE_SCRIPT_RE, (match, attrs) => {
    const t = SCRIPT_TYPE_ATTR_RE.exec(attrs || "");
    const type = ((t && (t[1] ?? t[2] ?? t[3])) || "").trim().toLowerCase();
    // 无 type 或 JS 类型 → 可执行，移除；JSON/JSON-LD 等数据脚本 → 保留
    if (type && !/javascript|ecmascript|module/.test(type)) return match;
    return "";
  });
  return noScripts.replace(SELF_CLOSED_SCRIPT_RE, "").replace(META_REFRESH_RE, "");
}

/**
 * 不可信静态 HTML 的「可执行面」整体收口——Worker 层对「任意写入者」在 view 时的最外层兜底。
 *
 * 安全模型：客户端扩展抓取/消毒后的 HTML（DOMPurify）是首要防线；但 JSON /api/share、非 wrapped
 * 上传、以及首页「粘贴 HTML 生成分享链接」等路径接受的是**原始未消毒 HTML**（攻击者可直接 POST），
 * 靠本函数在分享 rendering 前统一剥离（多写入者 → 单阅读器收口）。只动代码执行面、不触碰样式/正文。
 *
 * 在 stripExecutableScripts（<script>/<meta refresh>）之上按开标签解析属性：
 *  - 任意标签上的 on* 事件处理器属性（含 `/` 或紧贴引号分隔的写法）与 `srcdoc`；
 *  - href/src/xlink:href/action/formaction 里的执行型 URL（先解码实体并剥除空白/控制字符再判定，
 *    拦截 javascript:/vbscript:/非安全图片 data:，含 data:image/svg+xml；保留 data:image/png|jpeg|gif|webp 等）；
 *  - <object>/<embed>/<base> 整标签剥除。
 */
const STRIP_DANGEROUS_TAGS_RE = /<\/?(?:object|embed|base)\b[^>]*>/gi;
const OPEN_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[\s/](?:"[^"]*"|'[^']*'|[^>"'])*)?)(\/?)>/g;
const TAG_ATTR_RE = /([\s/]*)([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const URL_ATTR_NAME_RE = /^(?:href|src|xlink:href|action|formaction)$/i;
const EVENT_OR_SRCDOC_RE = /^(?:on[a-z][a-z0-9_-]*|srcdoc)$/i;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript):/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif)(?:[;,]|$)/i;

function decodeUrlForSchemeCheck(val) {
  return String(val || "")
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;|&newline;/gi, "")
    .replace(/[\x00-\x20]+/g, "");
}

function isUnsafeAttrUrl(val) {
  const norm = decodeUrlForSchemeCheck(val);
  if (UNSAFE_SCHEME_RE.test(norm)) return true;
  if (/^data:/i.test(norm) && !SAFE_DATA_IMAGE_RE.test(norm)) return true;
  return false;
}

export function neutralizeExecutableSurface(html) {
  let out = stripExecutableScripts(html);
  // 1) 剥除 object / embed / base 标签
  out = out.replace(STRIP_DANGEROUS_TAGS_RE, "");
  // 2) 仅在 HTML 开标签内清洗 on*/srcdoc 与危险 URL 属性（不触碰 CSS 文本、正文或 URL 查询参数）
  out = out.replace(OPEN_TAG_RE, (whole, tagName, attrPart, selfClose) => {
    if (!attrPart) return whole;
    let changed = false;
    const cleaned = attrPart.replace(TAG_ATTR_RE, (attrMatch, sep, name, dq, sq, uq) => {
      if (EVENT_OR_SRCDOC_RE.test(name)) {
        changed = true;
        return "";
      }
      if (URL_ATTR_NAME_RE.test(name)) {
        const val = dq !== undefined ? dq : (sq !== undefined ? sq : uq);
        if (val !== undefined && isUnsafeAttrUrl(val)) {
          changed = true;
          return `${sep}${name}=""`;
        }
      }
      return attrMatch;
    });
    return changed ? `<${tagName}${cleaned}${selfClose}>` : whole;
  });
  return out;
}

/**
 * 包装HTML内容 - 添加顶部信息栏 + metaBlock（元数据卡）+ 摘要区 + 问答区
 * @param {string} html 原始 HTML（完整文档或片段）
 * @param {object} pageInfo {title, url, bilingual, views, meta, summaryJson}
 * @param {string} shortId 短链接 ID
 * @param {string} summary 已渲染好的摘要 HTML 块（由调用方用 renderFieldsSection/tlDrBlock 预生成，可为空串）
 * @param {string} qa 已渲染好的问答 HTML 块（由调用方用 renderQaSection 预生成，可为空串；F37）
 */
export function wrapHtmlContent(html, pageInfo, shortId, summary = null, qa = null) {
  // summary/qa 语义：已渲染的 HTML 块；统一为空串避免插入 "null"
  const summaryHtml = summary || "";
  const qaHtml = qa || "";

  // 不可信内容净化：移除可执行脚本与刷三跳转，并收口 on*/执行型 URL/srcdoc/object 等可执行面——
  // 覆盖 JSON /api/share、非 wrapped 上传、首页粘贴分享等「任意写入者」的存储型 XSS 面
  // （源站脚本可能把分享页跳回源站首页，见 SORT_SCRIPT 上方注释；也挡 <img onerror> 等非 <script> 载体）
  html = neutralizeExecutableSurface(String(html));

  // 检查是否已有完整的HTML结构
  const hasHead = html.includes('<head') || html.includes('<HEAD');
  const hasBody = html.includes('<body') || html.includes('<BODY');

  if (!hasHead && !hasBody) {
    // 如果只是片段内容，包装成完整HTML
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(pageInfo.title || 'Shared Page')}</title>
  <style>
    ${SHARE_TOKENS}
    .share-info-bar {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      background: #c2d9b2;
      color: #294a2e;
      padding: 8px 16px;
      font-size: 14px;
      font-family: system-ui, -apple-system, sans-serif;
      z-index: 999999;
      display: flex;
      justify-content: space-between;
      align-items: center;
      box-shadow: 0 2px 10px rgba(0,0,0,0.2);
    }
    .share-info-bar a { color: #294a2e; }
    .share-close-btn {
      background: rgba(41,74,46,0.16);
      border: none;
      color: #294a2e;
      padding: 4px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
    }
    .share-close-btn:hover { background: rgba(41,74,46,0.28); }
    body { margin-top: 40px; }
  </style>
</head>
<body>
  <div class="share-info-bar">
    <span>分享页面: ${escapeHtml(pageInfo.title || 'Untitled')}</span>
    <span><a href="/privacy" style="font-size:12px;opacity:.75">隐私政策</a>
    <button class="share-close-btn" onclick="this.parentElement.style.display='none';document.body.style.marginTop='0';">关闭</button></span>
  </div>
  ${metaBlock(pageInfo.meta)}
  ${summaryHtml}
  ${qaHtml}
  ${html}
  ${SORT_SCRIPT}
  ${ANCHOR_SCRIPT}
</body>
</html>`;
  }

  // 对于完整HTML，尝试在body开始处插入信息栏
  // 使用简单的字符串替换，避免复杂的DOM操作
  const infoBarStyle = `
<style id="web-share-styles">
${SHARE_TOKENS}
.web-share-bar {
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  background: #c2d9b2 !important;
  color: #294a2e !important;
  padding: 10px 20px !important;
  font-size: 14px !important;
  font-family: system-ui, -apple-system, sans-serif !important;
  z-index: 2147483647 !important;
  display: flex !important;
  justify-content: space-between !important;
  align-items: center !important;
  box-shadow: 0 2px 10px rgba(0,0,0,0.2) !important;
}
.web-share-bar a { color: #294a2e !important; text-decoration: none !important; }
.web-share-bar-btn {
  background: rgba(41,74,46,0.16) !important;
  border: none !important;
  color: #294a2e !important;
  padding: 5px 15px !important;
  border-radius: 6px !important;
  cursor: pointer !important;
  font-size: 13px !important;
  margin-left: 10px !important;
}
.web-share-bar-btn:hover { background: rgba(41,74,46,0.28) !important; }
</style>`;

  const infoBarHtml = `
<div class="web-share-bar" id="web-share-info-bar">
  <span><strong>${escapeHtml(pageInfo.title || 'Shared Page')}</strong></span>
  <div>
    <a href="/privacy" style="font-size:12px;opacity:.75;margin-right:10px">隐私政策</a>
    <button class="web-share-bar-btn" onclick="document.getElementById('web-share-info-bar').style.display='none'">关闭</button>
  </div>
</div>`;

  // 尝试在 </head> 前插入样式
  let modifiedHtml = html.replace(/<\/head>/i, infoBarStyle + '</head>');

  // 尝试在 <body> 后插入信息栏 + metaBlock + 摘要区 + 问答区
  modifiedHtml = modifiedHtml.replace(/<body[^>]*>/i, (match) => match + infoBarHtml + metaBlock(pageInfo.meta) + summaryHtml + qaHtml);

  // 表格排序 + 锚点跳转脚本插到 </body> 前（无 </body> 时静默跳过）
  modifiedHtml = modifiedHtml.replace(/<\/body>/i, SORT_SCRIPT + ANCHOR_SCRIPT + '</body>');

  // doctype 兜底：写入者给的 HTML 常常已在序列化环节丢掉 <!DOCTYPE html>（扩展侧外层用
  // documentElement.outerHTML，doctype 是它的兄弟节点），缺它浏览器按 quirks mode 渲染分享页
  // （quirks 下 height:100% 相对视口解析，会放大「剥脚本后高度爆炸」这类问题）。幂等：已有不动。
  if (!/^\s*<!doctype/i.test(modifiedHtml)) modifiedHtml = '<!DOCTYPE html>\n' + modifiedHtml;

  return modifiedHtml;
}

/**
 * 404 页面
 */
export function htmlNotFound() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 - 页面不存在</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
      background: #f5f7fa;
    }
    .container {
      text-align: center;
      padding: 40px 28px;
      background: #fff;
      border: 1px solid #e5e8ed;
      border-radius: 12px;
    }
    h1 { color: #97b981; font-size: 64px; margin: 0; }
    p { color: #4e5969; margin: 20px 0; font-size: 18px; }
    a {
      color: #294a2e;
      text-decoration: none;
      padding: 10px 20px;
      border-radius: 8px;
      background: #c2d9b2;
      display: inline-block;
      margin-top: 10px;
    }
    a:hover { background: #aecba0; }
  </style>
</head>
<body>
  <div class="container">
    <h1>404</h1>
    <p>分享页面不存在或已过期</p>
    <a href="/">返回首页</a>
  </div>
</body>
</html>`;
}

/**
 * 错误页面
 */
export function htmlError(message) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>错误</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
      background: #f5f7fa;
    }
    .container {
      text-align: center;
      padding: 40px 28px;
      background: #fff;
      border: 1px solid #e5e8ed;
      border-radius: 12px;
      max-width: 500px;
    }
    h1 { color: #c62828; font-size: 48px; margin: 0; }
    p { color: #4e5969; margin: 20px 0; word-break: break-word; }
    a {
      color: #294a2e;
      text-decoration: none;
      padding: 10px 20px;
      border-radius: 8px;
      background: #c2d9b2;
      display: inline-block;
      margin-top: 10px;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>错误</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/">返回首页</a>
  </div>
</body>
</html>`;
}

/**
 * HTML 转义 - 用户文本插入 HTML 前必须转义（XSS 防护）
 */
export function escapeHtml(text) {
  // 顺序敏感：& 必须先转，否则后转的 &quot; 会被二次转成 &amp;quot;
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 行内 Markdown 语法（白名单安全渲染）：
 * 链接 / 行内代码 / 粗体 / 斜体。文本已预先 escapeHtml，替换结果直接可嵌 HTML。
 */
const INLINE = {
  code: /`([^`]+)`/g,
  strong: /\*\*([^*]+)\*\*/g,
  em: /\*([^*]+)\*/g,
  link: /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
  // 页内锚点链接（F36）：大纲标题 → 原文对应章节。字符类 [A-Za-z0-9_-]+ 是安全白名单——
  // javascript:/data:/引号/空格都不可能命中，与 link 分支互斥（# 开头不匹配 https?://）。
  // 不带 target/_blank：同文档跳转。样式 color:inherit——默认蓝在整片深色标题里会跳出来
  // （2026-09-15 用户反馈），继承所在标题颜色、只留下划线标记可点。与 extension/popup-render.js mdInline 同源。
  frag: /\[([^\]]+)\]\(#([A-Za-z0-9_-]+)\)/g,
};
function inline(s) {
  return s
    .replace(INLINE.frag, "<a href=\"#$2\" style=\"color:inherit;text-decoration:underline\">$1</a>")
    .replace(INLINE.link, "<a href=\"$2\" target=\"_blank\" rel=\"noopener noreferrer\">$1</a>")
    .replace(INLINE.code, "<code style=\"background:var(--surface-2);padding:1px 4px;border-radius:3px\">$1</code>")
    .replace(INLINE.strong, "<strong>$1</strong>")
    .replace(INLINE.em, "<em>$1</em>");
}

/**
 * 标题字号阶梯（相对字段正文字号的 em，故分享页 13px / 扩展 popup 14px 两种基准都适用）。
 * 浏览器默认 h2=1.5em 在字段区里会压过整块摘要，改用贴近正文的阶梯：只留 1px 级层次差，
 * 靠加粗维持「这是标题」（2026-09-10）。与 extension/popup-render.js HEADING_SIZE 同源。
 */
const HEADING_SIZE = { 1: 1.15, 2: 1.07, 3: 1, 4: 0.93, 5: 0.9, 6: 0.9 };

/**
 * 大纲层级缩进（px，非 em——em 会按各元素自身字号解析，标题(1.07em)与列表(1em)会算出不同值，
 * 台阶就对不齐了）。每深一级由一层引导线包裹层提供：border 2px + padding 10px = HEADING_INDENT；
 * 紧随标题的列表再相对该标题右移 LIST_BASE。
 * 为什么层级必须靠缩进而不是靠字号：字号阶梯一级只差 1px（15/14/13px），实测在那个尺度下
 * 完全看不出来，用户看到的是一整片加粗文本（2026-09-10 实测：三级标题都渲染成了同一片灰）。
 * 横向位置是唯一能一眼数出层级的线索。与 extension/popup-render.js 同源。
 */
const HEADING_INDENT = 12;
const LIST_BASE = 20;

/**
 * 标题上间距（下间距固定 3px）：上 > 下才谈得上「这个标题领着自己下面那组条目」的邻近性分组。
 * 首个标题取 0——字段标签已经把它与上一个字段隔开了，再加一份只会让大纲比别的字段多出一截空档
 * （2026-09-11 实测截图：标签→首标题 37.8px，而摘要 27.5 / 要点 28.0）。
 * 12→8 是同日第二次收：12px 时大纲的纵向节奏在 23.8/27.5/35.8 之间跳，其它字段却是一路 23.8 均速，
 * 这是「大纲跟别的字段不像一家人」的主因——标题外边距贡献的空档是行距差（1.7 vs 1.6）的 2.6 倍。
 * 层级本身由缩进承担，标题上下 8:3 仍是不对称的，分组不丢。
 */
const HEADING_TOP = 8;

/**
 * 标题下间距 3 → 2px，同时把列表的上外边距 2px 收成 0（2026-09-11 用户要求「略微减少标题与其下
 * 无序列表正文之间的间距」）。实测墨迹空档：标题→首条目 16.17 → 13.17px。
 * 用户的约束是「不小于无序列表条目之间的间距」——大纲条目的 li 没有外边距，条目间墨迹空档 = 行距
 * 减字面高 ≈ 10.78px，13.17 ≥ 10.78 成立，所以不需要动用兜底方案（先减条目间距）。
 */
const HEADING_BOTTOM = 2;

/**
 * 大纲的左侧引导线：每深一级套一层竖线（2026-09-11 用户要求「第二、三层级也有引导线，
 * 用从深到浅的主题色」——此前只有最外面那一条）。railStyle(depth) 同时提供缩进与线本身，
 * 所以标题不再自己带 padding-left（见 HEADING_INDENT）。
 *
 * 颜色由深到浅取品牌色阶：--brand-5(#c2d9b2) → --brand-2(#d6e6cd) → --brand-1(#eaf2e6)。
 * 越往里越浅是有意的——层级越深，线越退让，不与正文抢注意力；反过来（外浅内深）会让最里层最重，
 * 而最里层恰恰是内容最少、最不需要强调的一层。
 * 最深用 --brand-5 而不是品牌色阶里最深的 --brand-7(#97b981)：后者是字段名/激活态的颜色，
 * 2px 竖线用它会在整块大纲里跳出来，正好与「细淡的引导线」相反。
 * 写死色值而非 var(--brand-5)：分享页 HTML 由本函数的输出直接烘成，那里没有扩展的 :root 令牌，
 * var() 解析失败会退化成继承色（同 renderFieldsSection 里字段名品牌绿的处理）。
 * 超出第三级（模型没守「≤3 层」）沿用最浅那色，只继续缩进不再加深新的色。
 * 与 extension/popup-render.js 同源。
 */
const RAIL_WIDTH = 2;
const RAIL_PAD = HEADING_INDENT - RAIL_WIDTH; // 10：与 RAIL_WIDTH 相加必须正好等于 HEADING_INDENT
const RAIL_COLORS = ["#c2d9b2", "#d6e6cd", "#eaf2e6"];
const railStyle = (depth) => `border-left:${RAIL_WIDTH}px solid ${RAIL_COLORS[Math.min(depth, RAIL_COLORS.length - 1)]};padding-left:${RAIL_PAD}px`;

/**
 * 最外层那条（深度 0）：把整块大纲框成「一个结构体」，与摘要/要点的普通散文段区分开。
 * 2026-09-11 前这里是用户指定的 #edf2f7（细淡蓝灰，让正文不贴线）；加了二、三级引导线后
 * 按用户「从深（中间的品牌色）到浅（最浅的品牌色）」的要求统一进品牌色阶，它成了色阶最深的一级。
 * 与 extension/popup-render.js OUTLINE_RAIL 同源。
 */
const OUTLINE_RAIL = railStyle(0);

/**
 * 表格辅助（F37，2026-09-17 用户实测补）——与 extension/popup-render.js 同源（跨文件守卫测试盯住）：
 * 模型在自由散文里会输出 markdown 表格（摘要字段提示词禁表格，问答无此约束），旧渲染器只认标题/列表，
 * 表格整块落成字面竖线段落。视觉沿用摘要「表格」字段（表头浅灰底、数据行仅上边框、无竖线）。
 * renderMdTable 的 inlineFn 由调用方注入（popup 传 mdInline / worker 传 inline），两镜像函数体同形。
 */
// 单元格下限 6em（=72px@12px）：中文可任意断行，自动布局下浏览器会把短标签列压到 1 字宽
// （实测「中国模型」竖排成 4 行，2026-09-17 Playwright 复现）；给每列一个下限后首列恢复 1 行且不溢出。
const MD_TABLE_CELL = "padding:5px 8px;min-width:6em";
// 分隔行：每个单元格只由 - 与可选 : 组成（至少一个 -），外层竖线可选
const MD_TABLE_SEP_RE = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
function isMdTableSeparator(line) {
  const s = String(line).trim();
  return s.includes("-") && MD_TABLE_SEP_RE.test(s);
}
// 拆行：去掉首尾可选竖线后按 | 切分并 trim（模型常省略外层竖线）
function splitMdTableRow(line) {
  let s = String(line).trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}
function renderMdTable(header, rows, inlineFn) {
  const th = `<th style="${MD_TABLE_CELL};background:var(--surface-2);text-align:left;font-size:12px">`;
  const td = `<td style="${MD_TABLE_CELL};border-top:1px solid var(--border);font-size:12px">`;
  const head = header.map((c) => `${th}${inlineFn(c)}</th>`).join("");
  const body = rows.map((r) => `<tr>${header.map((_, i) => `${td}${inlineFn(r[i] ?? "")}</td>`).join("")}</tr>`).join("");
  return `<table style="border-collapse:collapse;width:100%;margin:6px 0"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * 极简 Markdown 渲染（白名单子集）：标题/引用/无序列表/有序列表/行内样式/表格。
 * 输入先 escapeHtml 再套行内替换，原始 HTML 无法注入。
 */
export function renderMarkdown(text) {
  const esc = escapeHtml(String(text));
  const lines = esc.split("\n");
  const out = [];
  let inCode = false;
  // 标题层级归一化：以全文最浅的标题为 0 级。提示词要求大纲从 ## 起，但模型有时从 #（当文档标题）
  // 或直接 ### 起——不做归一化时 lv=1 被夹到 0、真正的一级反而顶格，整个台阶就是错的。
  let minLevel = 7;
  for (let i = 0, fence = false; i < lines.length; i++) {
    if (/^```/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const m = lines[i].match(/^\s*(#{1,6})\s+/);
    if (m && m[1].length < minLevel) minLevel = m[1].length;
  }
  if (minLevel === 7) minLevel = 0; // 全文无标题
  // 已打开的引导线包裹层数（1..railDepth，恒连续）。层级现在由**包裹层**表达：
  // 每深一级套一层 railStyle，标题/列表本身不再带层级偏移——同一个容器里的东西天然同层，
  // 「这条列表归上面那个标题」也不再靠算出来的数字，而是靠它在谁的包裹层里（结构即归属）。
  let railDepth = 0;
  const closeRailsTo = (d) => { while (railDepth > d) { out.push("</div>"); railDepth--; } };
  const openRailsTo = (d) => { while (railDepth < d) { railDepth++; out.push(`<div style="${railStyle(railDepth)}">`); } };
  // 缓冲中的列表条目 {indent, ol, text, anchor}——与 extension/popup-render.js renderMarkdown 同源：
  // 连续列表条目按前导空格缩进合并成嵌套 <ul>/<ol>；被非列表行打断即整体刷新。
  // anchor（F36 迭代三恢复）：该条目所属章节的锚点 id——小结没有模型给的链接时，渲染器把整条
  // 包成所属章节的跳转链接（确定性兜底；模型按提示词 v5 会给小结链段落锚点，那种自带链接不包）。
  let items = null;
  // 当前章节锚点：从标题行里的 [标题](#id) 提取（h[2] 已整体 esc 过，但 frag 正则的
  // 字符都不在 esc 转义集里，直接匹配安全）。标题没带链接 → null。
  let curAnchor = null;
  const renderList = (children) => {
    const childOl = children.length > 0 && children.every((c) => c.ol);
    const tag = childOl ? "ol" : "ul";
    const lis = children.map((c) => {
      // 小结自带链接（模型链的段落/标题/http）时不嵌套 <a>（HTML 不允许 a 嵌 a，浏览器会拆开排版）
      // 兜底链接与 frag 分支同款样式（color:inherit + 下划线）——不带样式会落 UA 默认蓝，
      // 同一屏里「模型链过的小结黑、兜底小结蓝」（2026-09-15 用户实测截图）
      const linked = c.anchor && !/\]\((?:https?:|#)[^)]*\)/.test(c.text);
      const body = linked ? `<a href="#${c.anchor}" style="color:inherit;text-decoration:underline">${inline(c.text)}</a>` : inline(c.text);
      return `<li style="font-size:13px;color:var(--text-1);margin:3px 0">${body}${c.children.length ? renderList(c.children) : ""}</li>`;
    }).join("");
    // 列表上外边距 2px → 0：让标题与它下面那组条目更紧（见 HEADING_BOTTOM）。
    // 列表内条目之间的间距不动——那正是「标题→列表」不许低于的下限。
    // 不再有 offset 参数：列表整段的层级偏移由它所在的引导线包裹层提供（原来那个
    // curLevel-minLevel 的乘法是扁平输出时代替包裹层用的）。
    const style = childOl ? `margin:0 0 2px;padding-left:26px;list-style:decimal` : `margin:0 0 2px;padding-left:${LIST_BASE}px;list-style:disc`;
    return `<${tag} style="${style}">${lis}</${tag}>`;
  };
  const flushList = () => {
    if (!items) return;
    const root = { children: [] };
    const stack = [];
    for (const it of items) {
      while (stack.length && stack[stack.length - 1].indent >= it.indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].node : root;
      const node = { ol: it.ol, text: it.text, anchor: it.anchor, children: [] };
      parent.children.push(node);
      stack.push({ indent: it.indent, node });
    }
    out.push(renderList(root.children));
    items = null;
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (/^```/.test(line)) {
      flushList();
      if (inCode) { out.push("</pre>"); inCode = false; }
      else { out.push("<pre>"); inCode = true; }
      continue;
    }
    // 围栏内：原始转义行作为纯文本保留，不跑标题/引用/列表/表格/段落解析（保证 </pre> 收尾与内容原样）
    if (inCode) { out.push(`${line}\n`); continue; }
    // 表格（F37）：本行含竖线（且本身不是分隔行）+ 下一行是分隔行 → 成表，连续竖线行并入本表（空行终止）
    if (line.includes("|") && !isMdTableSeparator(line) && li + 1 < lines.length && isMdTableSeparator(lines[li + 1])) {
      flushList();
      const header = splitMdTableRow(line);
      const rows = [];
      let ri = li + 2;
      while (ri < lines.length && lines[ri].trim() && lines[ri].includes("|") && !isMdTableSeparator(lines[ri])) {
        rows.push(splitMdTableRow(lines[ri]));
        ri++;
      }
      out.push(renderMdTable(header, rows, inline));
      li = ri - 1; // 跳过已消费的数据行（循环自增补回 1）
      continue;
    }
    // 容忍前导空白：模型常把标题也缩进，旧正则只认顶格 # 会把 "  ## 标题" 渲染成字面井号（2026-09-10）
    const h = line.match(/^\s*(#{1,6})\s+(.*)/);
    if (h) {
      flushList();
      const lv = h[1].length;
      // 首个标题上间距 0（与摘要/要点「标签→首行」的空档对齐，见 HEADING_TOP）。
      // 必须在 push 包裹层之前算：包裹层的 <div> 也会进 out，会把首个标题误判成「不是首个」。
      const top = out.length ? HEADING_TOP : 0;
      const depth = Math.max(0, lv - minLevel);
      closeRailsTo(depth); // 先收掉比本级更深的层，再补开不足的层（标题跳级时中间层也补上）
      openRailsTo(depth);
      // F36：更新当前章节锚点（供其下小结兜底链接）；本标题没带链接则清空（后续小结不链接）
      const am = h[2].match(/\[([^\]]*)\]\(#([A-Za-z0-9_-]+)\)/);
      curAnchor = am ? am[2] : null;
      // 标题自身不再带 padding-left：层级偏移完全由包裹层提供，加了就翻倍
      out.push(`<h${lv} style="margin:${top}px 0 ${HEADING_BOTTOM}px;font-size:${HEADING_SIZE[lv] || 0.9}em;font-weight:700">${inline(h[2])}</h${lv}>`);
      continue;
    }
    const q = line.match(/^&gt;\s?(.*)/);
    if (q) { flushList(); out.push(`<blockquote style="border-left:3px solid var(--border-strong);padding-left:8px;color:var(--text-2);margin:4px 0">${inline(q[1])}</blockquote>`); continue; }
    const lm = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (lm) {
      const indent = lm[1].replace(/\t/g, "  ").length;
      if (!items) items = [];
      items.push({ indent, ol: /^\d+\./.test(lm[2]), text: lm[3], anchor: curAnchor });
      continue;
    }
    flushList();
    if (line.trim()) out.push(`<p style="margin:4px 0">${inline(line)}</p>`);
  }
  flushList();
  // 未闭合围栏时兜底补 </pre>，保证开闭平衡
  if (inCode) out.push("</pre>");
  closeRailsTo(0); // 收尾：把还开着的引导线包裹层全部合上（未闭合的标签会把后面的字段吞进大纲）
  return out.join("");
}

/**
 * 归一化大纲里偶发漏写 `#` 的锚点链接（如 `## [标题](ws-anc-0)` / `## [标题](h-add-more-agents)`），
 * 与 extension/popup-render.js 同源（跨文件守卫测试盯住）：只动白名单 `[A-Za-z0-9_-]+`，跳过围栏与行内反引号。
 */
function normalizeOutlineAnchors(text) {
  const s = String(text == null ? '' : text);
  if (!s || !s.includes('](')) return s;
  const BARE_LINK_RE = /\[([^\]]+)\]\(\s*(#?)\s*([A-Za-z0-9_-]+)\s*\)/g;
  const WHOLE_BULLET_RE = /^\s*(?:[-*]|\d+\.)\s+\[[^\]]+\]\(\s*#?\s*[A-Za-z0-9_-]+\s*\)\s*[。.]?\s*$/;
  const WS_ID_RE = /^ws-(?:anc|par)-/;
  const lines = s.split('\n');
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode || !line.includes('](')) continue;
    const isHeading = /^\s*#{1,6}\s+/.test(line);
    const isWholeBullet = !isHeading && WHOLE_BULLET_RE.test(line);
    const parts = line.split(/(`[^`]*`)/);
    let changed = false;
    for (let pi = 0; pi < parts.length; pi += 2) {
      const seg = parts[pi];
      if (!seg || !seg.includes('](')) continue;
      const next = seg.replace(BARE_LINK_RE, (whole, label, hash, id, offset) => {
        if (hash === '#' && whole === `[${label}](#${id})`) return whole;
        const prevCh = offset > 0 ? seg[offset - 1] : '';
        if (/[A-Za-z0-9_$]/.test(prevCh)) return whole;
        if (hash === '#' || WS_ID_RE.test(id) || isHeading || isWholeBullet) {
          changed = true;
          return `[${label}](#${id})`;
        }
        return whole;
      });
      if (next !== seg) parts[pi] = next;
    }
    if (changed) lines[i] = parts.join('');
  }
  return lines.join('\n');
}

/**
 * 按字段格式渲染单个值。未知格式回退通用文本；值为 null 返回空串。
 */
export function renderField(value, format) {
  if (value == null) return "";
  if (value && value.error) return `<div style="color:var(--text-3);font-size:12px">（解析失败：${escapeHtml(value.error)}）</div>`;
  switch (format) {
    case "rich_text": case "markdown":
      return `<div style="font-size:13px;line-height:1.7;color:var(--text-1)">${renderMarkdown(value)}</div>`;
    case "text":
      return `<div style="font-size:13px;color:var(--text-1)">${escapeHtml(value)}</div>`;
    case "bullet_list":
      // 行高与 rich_text / outline 对齐（1.7）：此前要点类字段没有显式行高，会继承外层（分享页是
      // 宿主页面自己的值），同一张面板里两个无序列表两种行距（2026-09-11，镜像 popup-render.js）
      return `<ul style="margin:4px 0;padding-left:20px;line-height:1.7">${(Array.isArray(value) ? value : []).map(i => `<li style="font-size:13px;color:var(--text-1);margin:3px 0">${escapeHtml(i)}</li>`).join("")}</ul>`;
    case "outline": {
      // 2026-09-10 起大纲默认是 Markdown 字符串（## 分级标题 + "- " 小结），直接走 Markdown 渲染。
      // 数组分支只服务存量分享与仍回传 {title,children} 的旧模型（两个分支同挂引导线，字段外观不分裂）。
      if (!Array.isArray(value)) return `<div style="font-size:13px;line-height:1.7;color:var(--text-1);${OUTLINE_RAIL}">${renderMarkdown(normalizeOutlineAnchors(String(value)))}</div>`;
      // 第一层级(顶层)节点标题加粗，便于扫结构；子级保持常规字重（2026-08-31）。
      // 每个嵌套的 <ul>（depth ≥ 1）自带一条引导线，颜色按深度取色阶——与 Markdown 分支同一套，
      // 存量分享里的大纲不因为换了数据形态就换外观。
      const walk = (nodes, depth) => `<ul style="margin:2px 0;${depth ? railStyle(depth) : "padding-left:16px"};list-style:none">${nodes.map(n => {
        const weight = depth === 0 ? ";font-weight:bold" : "";
        return `<li><details${(n.children || []).length ? "" : " open"}><summary style="font-size:13px;color:var(--text-1);cursor:pointer${weight}">${escapeHtml(n.title)}</summary>${(n.children || []).length ? walk(n.children, depth + 1) : ""}</details></li>`;
      }).join("")}</ul>`;
      return `<div style="${OUTLINE_RAIL}">${walk(value, 0)}</div>`;
    }
    case "task_list":
      return `<ul style="list-style:none;padding-left:4px">${(Array.isArray(value) ? value : []).map(i => `<li style="font-size:13px;color:var(--text-1);margin:4px 0"><label><input type="checkbox" disabled${i.done ? " checked" : ""}> ${escapeHtml(i.text)}</label></li>`).join("")}</ul>`;
    case "table": {
      if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return "";
      const esc = escapeHtml;
      // data-i 用 map 的下标而非 columns.indexOf(c)：重复列名时 indexOf 会给两列同一个下标，
      // 点第二列排的是第一列（排序塌缩）。排序由 SORT_SCRIPT 的事件委托驱动，不写内联 onclick。
      const thead = `<tr>${value.columns.map((c, i) => `<th data-i="${i}" style="cursor:pointer;padding:6px 10px;background:var(--surface-2);text-align:left;font-size:12px">${esc(c)} ⇅</th>`).join("")}</tr>`;
      const tbody = value.rows.map(r => `<tr>${value.columns.map((_, i) => `<td style="padding:6px 10px;border-top:1px solid var(--border);font-size:12px">${esc(r[i] ?? "")}</td>`).join("")}</tr>`).join("");
      return `<table data-sortable="1" style="border-collapse:collapse;width:100%;font-family:system-ui">${thead}${tbody}</table>`;
    }
    case "quote_list":
      return (Array.isArray(value) ? value : []).map(q => `<blockquote style="margin:6px 0;padding:8px 12px;border-left:3px solid var(--brand-7);background:var(--surface-2);font-size:13px;color:var(--text-1)">${escapeHtml(q.quote)}${q.reason ? `<div style="margin-top:4px;color:var(--text-3);font-size:12px">— ${escapeHtml(q.reason)}</div>` : ""}</blockquote>`).join("");
    default:
      return `<div style="font-size:13px;color:var(--text-1)">${escapeHtml(typeof value === "string" ? value : JSON.stringify(value))}</div>`;
  }
}

/**
 * 摘要字段区（新形态 {fields, formats, labels}）：按声明顺序渲染每个字段。
 * 无 summaryJson / 无字段 / 渲染结果全空时返回空串。
 */
export function renderFieldsSection(summaryJson) {
  if (!summaryJson || typeof summaryJson !== "object") return "";
  const { fields, formats, labels } = summaryJson;
  if (!fields || typeof fields !== "object") return "";
  const keys = Object.keys(fields);
  if (!keys.length) return "";
  const body = keys.map(k => {
    const label = (labels && labels[k]) || k;
    const html = renderField(fields[k], (formats && formats[k]) || "markdown");
    if (!html) return "";
    // 字段名 15px，大于正文 13px、也大于大纲内的 h2（1.07em≈13.9px），层级才分得清（2026-09-10）
    // 字段间距 8→12px（2026-09-11 用户要求「略微增大各字段之间的间距」，与 popup 的 6→10 同为 +4px）
    return `<div style="margin:12px 0"><div style="font-weight:600;color:var(--brand-7);font-size:15px;margin-bottom:2px">${escapeHtml(label)}</div>${html}</div>`;
  }).join("");
  if (!body) return "";
  return `<div id="web-share-fields" style="font-family:system-ui,-apple-system,sans-serif;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin:12px 0">${body}</div>`;
}

/**
 * 网页问答区（F37）：qaJson = { version, turns: [{q, a}] } 的只读渲染——访客不可追问
 * （LLM key 不出客户端，F29；对话在扩展面板内进行，勾选轮次随分享上传）。
 * 扩展 popup-render.js shareQaSection 与本函数同源：容器/标题/问题/回答模板逐字一致（跨文件守卫测试盯住）——
 * wrapped 通道由扩展把问答区烘进 HTML，本函数服务 worker 非 wrapped 通道。
 * 无 qaJson / 无有效轮次（q/a 任一为空）时返回空串，不渲染占位。
 */
export function renderQaSection(qaJson) {
  if (!qaJson || typeof qaJson !== "object" || !Array.isArray(qaJson.turns)) return "";
  const turns = qaJson.turns.filter(t => t && t.q && t.a);
  if (!turns.length) return "";
  const body = turns.map(t =>
    `<div style="margin:10px 0">` +
      `<div style="font-weight:600;color:var(--brand-ink-soft);background:var(--brand-1);border-radius:6px;padding:6px 10px;font-size:13px">Q：${escapeHtml(t.q)}</div>` +
      `<div style="font-size:13px;line-height:1.7;margin-top:4px;padding:0 4px">${renderMarkdown(t.a)}</div>` +
    `</div>`
  ).join("");
  return `<div id="web-share-qa" style="font-family:system-ui,-apple-system,sans-serif;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin:12px 0"><div style="font-weight:600;color:var(--brand-7);font-size:15px;margin-bottom:2px">网页问答</div>${body}</div>`;
}

/**
 * 网页元数据卡：site/author/published/capturedAt/image/description。
 * 无 meta 或全空时返回空串，不渲染占位。
 */
export function metaBlock(meta) {
  if (!meta || typeof meta !== "object") return "";
  const esc = escapeHtml;
  const bits = [];
  if (meta.site) bits.push(`<span style="font-weight:600">${esc(meta.site)}</span>`);
  if (meta.author) bits.push(`<span>${esc(meta.author)}</span>`);
  if (meta.published) bits.push(`<span>${esc(meta.published)}</span>`);
  if (meta.capturedAt) { try { bits.push(`<span>${new Date(meta.capturedAt).toLocaleString()}</span>`); } catch { bits.push(`<span>${esc(meta.capturedAt)}</span>`); } }
  const img = meta.image ? `<img src="${esc(meta.image)}" style="max-width:80px;max-height:80px;border-radius:6px;margin-right:10px" onerror="this.style.display='none'">` : "";
  const desc = meta.description ? `<div style="margin-top:4px;color:#555;font-size:12px">${esc(meta.description)}</div>` : "";
  if (!img && !bits.length && !desc) return "";
  return `<div style="font-family:system-ui;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:12px 0;display:flex;align-items:flex-start;font-size:13px;color:var(--text-1);gap:4px">${img}<div style="display:flex;flex-direction:column;gap:2px">${bits.join("")}${desc}</div></div>`;
}

/**
 * TL;DR 区块 - 分享页展示摘要字段（summary/keypoints/tags/outline，旧版四字段形态）
 * 无摘要或字段全空时返回空串，不渲染占位
 */
export function tlDrBlock(summary) {
  if (!summary) return "";
  const parts = [];
  const sec = (label, body) => `<div style="margin:6px 0"><b style="color:var(--text-1)">${label}</b><div style="color:var(--text-2);font-size:13px;margin-top:2px">${body}</div></div>`;
  if (summary.summary) parts.push(sec("页面总结", `<p>${escapeHtml(summary.summary)}</p>`));
  if (summary.keypoints) parts.push(sec("核心结论", `<p>${escapeHtml(summary.keypoints)}</p>`));
  if (summary.tags) parts.push(sec("标签", `<p>${escapeHtml(summary.tags)}</p>`));
  if (summary.outline) parts.push(sec("页面大纲", `<pre style="white-space:pre-wrap;font-size:12px;margin:4px 0">${escapeHtml(summary.outline)}</pre>`));
  if (!parts.length) return "";
  return `<div id="web-share-tldr" style="font-family:system-ui,-apple-system,sans-serif;background:var(--surface-2);border:1px solid #e5e8ed;border-radius:8px;padding:12px 16px;margin:12px 0"><b style="color:#97b981">TL;DR</b>${parts.join("")}</div>`;
}

/**
 * 工具函数
 */
export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status: status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders()
    }
  });
}

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}

/**
 * 内容域隔离（F43）：用户上传/抓取的 HTML 与「账户界面」（/app、/admin、/login 的 token 存同源
 * localStorage）必须不同源，否则 wrapped 通道原样返回的上传内容里的一段 <script> 就能偷 token。
 *
 * 生产（wrangler [vars]）：
 *   ACCOUNT_HOST = account.example.com —— 登录/我的剪辑/管理后台/API（token 所在域）
 *   CONTENT_HOST = share.example.com   —— 分享查看 /{shortId} 与 /assets/*（用户内容所在域）
 * 账户域上的短链接 302 到内容域；内容域上的账户页面 302 回账户域。
 *
 * 开发/预览：localhost / 127.0.0.1 / *.workers.dev 一律「同源」——本地 wrangler dev 与集成测试
 * （integration.mjs 直接 GET localhost:8787/{id}）不能因为生产配置而变成 302。
 */
export function isDevHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "0.0.0.0" || h === "::1" || h.endsWith(".workers.dev");
}

/**
 * 「非生产请求」判定：本地开发/预览一律关掉隔离。
 *
 * 除了 hostname（localhost / 127.0.0.1 / *.workers.dev），还必须看协议：`wrangler dev` 会把
 * request.url 重写成**第一条 custom domain 路由的 host**（实测：带 [[routes]] 时无论请求 Host 是什么，
 * url.hostname 恒为第一条 custom domain 路由），只靠 hostname 判定会把本地 dev/集成测试误判成生产，
 * 导致 shareUrl 指向内容域、GET /{id} 变 302。dev 的 URL 协议是 http:，生产自定义域是 https:，
 * 故协议是可靠信号（也顺带把明文 http 访问降级为「不隔离」，符合安全默认）。
 */
export function isLocalRequest(request) {
  const u = new URL(request.url);
  return u.protocol !== "https:" || isDevHost(u.hostname);
}

/**
 * 分享内容应使用的外域 origin（无尾部斜杠）。
 * 未配置 CONTENT_HOST 或请求来自开发/预览时回落请求自身 origin（行为与隔离前完全一致）。
 */
export function contentOrigin(request, env) {
  const origin = new URL(request.url).origin;
  const host = String((env && env.CONTENT_HOST) || "").trim();
  if (!host) return origin;
  if (isLocalRequest(request)) return origin;
  return `https://${host}`;
}

/**
 * 账户域 origin（无尾部斜杠）——内容域上访问账户页面时 302 回账户域用。
 * 未配置 ACCOUNT_HOST 或请求来自开发/预览时回落请求自身 origin。
 */
export function accountOrigin(request, env) {
  const origin = new URL(request.url).origin;
  const host = String((env && env.ACCOUNT_HOST) || "").trim();
  if (!host) return origin;
  if (isLocalRequest(request)) return origin;
  return `https://${host}`;
}

/** 分享内容页的安全响应头（内容域专用；见 worker.js 的内容域分支）。 */
export function contentSecurityHeaders({ noindex = true } = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
  // 隐私政策页（/privacy）在内容域也要可被索引（商店要求政策 URL 可公开访问）
  if (noindex) headers["X-Robots-Tag"] = "noindex, nofollow";
  return headers;
}
