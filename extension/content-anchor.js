/**
 * content-anchor.js — doctype/charset 收尾 + 标题与段落锚点注入 + 按原文文本定位（live 跳转） + 根字号冻结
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
function withDoctype(html) {
  const s = String(html || '');
  if (!s) return s;
  return /^\s*<!doctype/i.test(s) ? s : '<!DOCTYPE html>\n' + s;
}

/**
 * 自包含补全：快照 HTML 若无字符集声明则补 `<meta charset="UTF-8">`。
 *
 * 背景：完整页快照在无 charset 头（本地 python 服务器 / 部分回源）且 head 缺 <meta charset> 时，
 * 浏览器按默认编码（Latin-1）解码 → 中文乱码（实测产物 head 无 charset，标题变 "Cloudflare OSï¼š"）。
 * outerHTML 只序列化 live 显式写的 meta；部分页靠 HTTP 头带编码、DOM 里没有 charset meta，就被丢。
 */
function ensureCharsetMeta(doc) {
  if (!doc.head || doc.querySelector('meta[charset], meta[http-equiv="content-type"]')) return;
  const meta = doc.createElement("meta");
  meta.setAttribute("charset", "UTF-8");
  doc.head.insertBefore(meta, doc.head.firstChild);
}

/**
 * 锚点注入（AI 摘要大纲 → 原文跳转的基础）：给快照主内容范围里的 h1–h6 按文档序补稳定 id，
 * 返回 heading 清单 [{id, level, text}] 随抓取结果带回（popup 据此构造大纲提示词的锚点清单）。
 *
 * 时机：handleCapture 里消毒（DOMPurify）之后的同一 DOMParser pass——id 在 DOMPurify 默认
 * 白名单内本可存活，放消毒后是零交互成本（不存在被剥/改名（SANITIZE_DOM）的可能），三模式统一覆盖。
 * 范围（F36 迭代三）：root 参数限定收集范围——完整页快照若全 body 收集，导航/侧栏/推荐区的
 * 标题会混进锚点清单，模型把大纲链到它们上（实测 BBC 中文文章：正文只有 h1，侧栏 h2 全在
 * 页面顶部 → 点大纲全跳到页首）。调用方传 findMainContent(pd) 的结果；缺省 body（旧行为）。
 * id 规则 `ws-anc-0..N`：ws- 前缀避开 SANITIZE_DOM 会改名的危险 id（location 等）；源页自带
 * 合法 id（^[A-Za-z0-9_-]+$）的 heading 保留原 id，不破坏页面原有 #锚点 链接。空文本标题跳过。
 */
function injectHeadingAnchors(doc, root) {
  const scope = root || (doc && doc.body) || null;
  const headings = [];
  if (!doc || !scope) return headings;
  const LEGAL_ID = /^[A-Za-z0-9_-]+$/;
  scope.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach(h => {
    const text = (h.textContent || "").trim();
    if (!text) return;
    let id = h.getAttribute("id");
    if (!id || !LEGAL_ID.test(id)) {
      id = "ws-anc-" + headings.length;
      h.setAttribute("id", id);
    }
    headings.push({ id, level: Number(h.tagName[1]), text });
  });
  return headings;
}

/**
 * 段落锚点注入（F36 迭代三）：主内容范围里的段落级文本块（p/li/blockquote/pre/dd）按文档序
 * 编 `ws-par-N`，返回 [{id, text}] 随抓取带回。为什么需要：很多正文没有小节标题（实测 BBC
 * 中文文章正文只有 h1），标题锚点撑不起大纲——段落锚点让大纲小节/小结能链到「真正相关的
 * 段落」。id 同样注入快照（预览/分享页 getElementById 可命中）。
 * 只收「叶子」文本块：块内还嵌同类块时（li 套嵌套列表、blockquote 套 p）跳过容器只收
 * 最内层——每个 id 对应元素的 textContent 即其完整文本，live 侧全等匹配最可靠。
 * 空文本跳过；源页自带合法 id 的保留。
 */
// C-07：段落锚点存有界前缀（200 字足够唯一标识与前缀匹配，避免长页把整文文本在 data.paragraphs 中再传一遍）
const PARAGRAPH_ANCHOR_MAX_LEN = 200;

function injectParagraphAnchors(doc, root) {
  const scope = root || (doc && doc.body) || null;
  const paragraphs = [];
  if (!doc || !scope) return paragraphs;
  const LEGAL_ID = /^[A-Za-z0-9_-]+$/;
  scope.querySelectorAll("p, li, blockquote, pre, dd").forEach(el => {
    if (el.querySelector("p, li, blockquote, pre, dd")) return; // 含内层块的容器不收，内层自己收
    const norm = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (!norm) return;
    const text = norm.length > PARAGRAPH_ANCHOR_MAX_LEN ? norm.slice(0, PARAGRAPH_ANCHOR_MAX_LEN) : norm;
    let id = el.getAttribute("id");
    if (!id || !LEGAL_ID.test(id)) {
      id = "ws-par-" + paragraphs.length;
      el.setAttribute("id", id);
    }
    paragraphs.push({ id, text });
  });
  return paragraphs;
}

/** 锚点匹配的文本归一化（抓取清单与 live 两侧同一口径）：空白折叠 + 去首尾空白 */
function normAnchorText(s) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
}

// 容差匹配的文本长度下限：两侧都 ≥ 该长度才启用前缀/包含兜底。
// 短文本（"更多"、"短标题"）用前缀/包含比会误配到别的块上，宁可失败（面板无反应）也不跳错地方。
const ANCHOR_FUZZY_MIN = 12;

/**
 * C-07：预计算每个 selector 下的 [el, normText] 列表；传入 per-jump cache Map 时在整条候选链与三级匹配间复用，
 * 把 12 候选 × 3 轮 = 36 次全页 DOM 扫描压成最多 1 次/selector。
 */
function getNormalizedBlocks(doc, selector, cache) {
  if (cache && cache.has(selector)) return cache.get(selector);
  const raw = doc.body.querySelectorAll(selector);
  const list = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    list[i] = [el, normAnchorText(el.textContent)];
  }
  if (cache) cache.set(selector, list);
  return list;
}

/**
 * 按抓取时存的原文文本在 doc 里找目标块（标题/段落共用，selector 决定集合）。三级匹配：
 *   ① 全等（空白归一化后）：最可靠，取文档序第一个（与 inject*Anchors 的注入序一致）；
 *   ② 双向前缀（两侧都 ≥12 字）：覆盖「清单比 live 长」与「live 比清单长」两个方向；
 *   ③ 双向包含（两侧都 ≥12 字）：译文插在原文中间（非前后缀）时的最后手段。
 *
 * 为什么必须有 ②③（F36 修复轮 2026-09-23，用户实测「面板里大纲标题有链接但点了没反应，其下小结却能跳」）：
 * 沉浸式翻译把原文/译文放在 <immersive-translate-wrap> 的 **shadow root** 里；抓取走 main/Readability
 * （默认路径）时先 flattenImmersive 把 shadow 子节点并入 light DOM 再序列化 → **锚点清单里的标题文本
 * 是「原文+译文」**；而点跳转时读的是 live 页 light DOM → **标题文本是「原文」**。两侧只差译文后缀，
 * 全等恒不成立。段落一直有这套兜底（所以小结照跳），标题此前只做全等 → 译文页上标题几乎必然点不动。
 * 找不到返回 null（面板据此无反应，不回落预览快照）。
 */
function findBlockByText(doc, selector, text, cache = null) {
  if (!doc || !doc.body || typeof text !== "string") return null;
  const target = normAnchorText(text);
  if (target.length < 2) return null;
  const blocks = getNormalizedBlocks(doc, selector, cache);
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i][1] === target) return blocks[i][0];
  }
  if (target.length < ANCHOR_FUZZY_MIN) return null;
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i][1];
    // 两侧都要 ≥12 字符才比前后缀：空文本块（t=""）会让 target.startsWith("") 恒真，
    // 把任何未命中都配到第一个空块上；短装饰文本（"更多"之类）同理防误配。
    if (t.length >= ANCHOR_FUZZY_MIN && (t.startsWith(target) || target.startsWith(t))) return blocks[i][0];
  }
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i][1];
    if (t.length >= ANCHOR_FUZZY_MIN && (t.includes(target) || target.includes(t))) return blocks[i][0];
  }
  return null;
}

/** 面板大纲标题跳转（F36）：live DOM 里按原文标题文本找 h1–h6（容差匹配见 findBlockByText）。 */
function findHeadingByText(doc, text, cache = null) {
  return findBlockByText(doc, "h1, h2, h3, h4, h5, h6", text, cache);
}

/**
 * 面板大纲段落跳转（F36 迭代三）：live DOM 里按「抓取时存的段落原文」找文本块（p/li/blockquote/pre/dd，
 * 与 injectParagraphAnchors 同一集合）。匹配规则与标题共用（findBlockByText）。
 */
function findParagraphByText(doc, text, cache = null) {
  return findBlockByText(doc, "p, li, blockquote, pre, dd", text, cache);
}

/**
 * 面板跳转的目标解析（F36 修复轮）：
 *   ① 源页自带合法 id 的锚点在 live 页同 id 存在（injectHeadingAnchors/injectParagraphAnchors 保留原 id）
 *      → getElementById 精确命中，不需要任何文本匹配（最可靠，且不受翻译/改版影响）；
 *   ② 否则按抓取时的原文文本做容差匹配，按 id 前缀分发到标题/段落两套集合。
 * 解析不到返回 null：调用方继续试候选链里的下一个锚点，全失败才回 ok:false（面板无反应）。
 */
function resolveLiveAnchor(id, text, cache = null) {
  const key = String(id == null ? "" : id);
  if (!key) return null;
  const byId = document.getElementById(key);
  if (byId) return byId;
  if (typeof text !== "string" || !text) return null;
  return key.startsWith("ws-par-")
    ? findParagraphByText(document, text, cache)
    : findHeadingByText(document, text, cache);
}

/** 读 live 元素的计算字号（jsdom 对 % 不水解，只认 px 值；真实浏览器恒返回水解后的 px）。返回 px 数或 0。 */
function pxOf(el) {
  try {
    const v = getComputedStyle ? getComputedStyle(el).fontSize : ""; // 浏览器返回 "16px" 等水解值
    return typeof v === "string" && /^\d+(\.\d+)?px$/.test(v) ? Math.round(parseFloat(v)) : 0;
  } catch { return 0; }
}

/**
 * 保真补全（根字号冻结，测试用的"只读根散发"即 getComputedStyle）：把 live 页「计算后」的
 * html/body 根字号以 !important 规则烘进快照，防组件作用域缩放规则在自包含页全局生效。
 *
 * 背景（同族于 recontainAbsoluteMedia 等"一剥就失效"）：Vue/框架组件作用域样式常在序列化 DOM 里
 * 留下一条裸 `html,body{font-size:62.5%}`（实测 V2EX 顶栏）——在线下，作用域机制使它对 `<html>`
 * 不生效、根字号保持 16px；抓取把它做成独立自包含页后，脚本剥掉、作用域机制没了，这条规则便
 * 全局生效：62.5%×16px→根 10px，所有靠继承取字的文字塌到 ~9px（"剪辑后字体过小"）。
 *
 * 通用规则（非逐站点补丁）：在 live 页（布局正确）上读 html/body 的「计算后」字号 px，向克隆 head
 * 注入 `html{font-size:Npx !important}` / `body{font-size:Npx !important}`（!important 压过任何
 * 非重要级联），让快照根字号恒等于线上实测值。钉的是 live 计算值而非硬编码——线上真用 10px 根
 * 的页也会钉成 10px，不误伤。只动根字号一根线，不碰 DOMPurify 安全策略、不新增任何放行。
 * 幂等（再跑覆盖为同值）。脱 context 克隆上 getComputedStyle 不可用，故靠第二个参数传 live 文档。
 */
function freezeRootFontSize(doc, liveDoc) {
  const htmlPx = pxOf(liveDoc.documentElement);
  const bodyPx = pxOf(liveDoc.body);
  if (!htmlPx && !bodyPx) return;
  const rules = [];
  if (htmlPx) rules.push(`html{font-size:${htmlPx}px !important}`);
  if (bodyPx) rules.push(`body{font-size:${bodyPx}px !important}`); // body 自身 62.5% 也要压住，不能只钉 html
  const st = doc.createElement("style");
  st.textContent = rules.join("\n");
  doc.head.insertBefore(st, doc.head.firstChild);
}

/**
 * 抓取完整页面（分享级自包含）：
 * 1) 序列化 → DOMParser 克隆（不碰 live 页面）；
 * 2) CSS/字体恒内嵌（inlineStylesheets）；includeImages 时图片内嵌（embedImages）；
 * 3) 剥可执行脚本与 meta refresh；
 * 4) 预算 48MB（base64 膨胀计入），超预算保留远程。
 */
