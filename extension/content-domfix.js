/**
 * content-domfix.js — DOM 净化与布局修复（完整页保真）：剥脚本 / 轮播线性化 / 高度链与绝对定位收敛 / SVG 尺寸固化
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
function stripExecutableScripts(doc) {
  for (const s of Array.from(doc.querySelectorAll("script"))) {
    const type = (s.getAttribute("type") || "").toLowerCase();
    if (!type || /javascript|ecmascript|module/.test(type)) s.remove();
  }
  // meta refresh：按属性名（http-equiv）与值都大小写不敏感匹配（<meta HTTP-EQUIV="REFRESH"> 浏览器同样会执行跳转）
  for (const m of Array.from(doc.querySelectorAll('meta'))) {
    if ((m.getAttribute('http-equiv') || '').toLowerCase() === 'refresh') m.remove();
  }
}

/**
 * 移除 <noscript>（带在序列化→重解析后从文本变真元素的坑）——必须在 embedImages 之前跑。
 *
 * 坑根：live 文档里 <noscript> 内容在脚本开启时是「文本」——不进 DOM、`document.images` 不含其中的
 * `<img>`（BBC body 开头塞两个分析像素 `<noscript><img>` 即此例）。但 `document.documentElement.outerHTML`
 * 会把 noscript 文本原样序列化，`DOMParser` 重解析（非脚本上下文）又把它们还原成真元素——克隆的 `<img>`
 * 集合因此比 live 多出 noscript 图。`embedImages` 用「克隆 imgs 文档序 ↔ live document.images 文档序」
 * 的索引对齐取 currentSrc 时整体错位：克隆第 0 张（分析像素）拿到 hero 的图、hero 拿到下一位文章缩略图、
 * 全页图片逐个串位（实测 BBC 整页图整体错位 2 位）。另有第二坑：`sanitizeCapturedHtml` 的 DOMPurify 对
 * <noscript> 默认拆壳留子，把像素升成裸 <img> 在分享页渲染成巨大坏图。
 *
 * 通用规则：整段移除 <noscript>（脚本关闭才显示的兜底内容，本抓取剥脚本、观看者浏览器脚本开启时它本就不
 * 渲染，属死内容；同时消除索引错位与拆壳坏图两类坑）。只作用克隆、零 live 副作用、幂等。
 */
function stripNoScripts(doc) {
  for (const ns of Array.from(doc.querySelectorAll('noscript'))) ns.remove();
}

/**
 * Next.js next/image fill 模式（inline style 含 position:absolute;height:100%;width:100%）
 * 依赖页面 JS 解析父容器高度；分享页剥掉脚本后 height:100% 会在 auto 高度父容器上解析成
 * 巨大的循环高度，图片被上下拉长（实测 Schwab 图表 2.58:1 → 0.09:1）。
 * 退化处理：去掉 position/height/inset（left/top/right/bottom），保留 width:100%——图片回到
 * 文档流、按自然比例渲染，父容器随内容生长，与 live 页视觉一致；object-fit 类不受影响。
 */
function deFillImages(doc) {
  for (const img of Array.from(doc.querySelectorAll("img"))) {
    const style = img.getAttribute("style") || "";
    if (!/position:\s*absolute/i.test(style) || !/height:\s*100%/i.test(style) || !/width:\s*100%/i.test(style)) continue;
    const kept = style.split(";").map(s => s.trim()).filter(Boolean)
      .filter(p => !/^(position|left|top|right|bottom|height)\s*:/.test(p));
    if (kept.length) img.setAttribute("style", kept.join(";"));
    else img.removeAttribute("style");
  }
}

// 轮播"滑轨/幻灯片"结构壳选择器（剥脚本后 height:100% 会在 auto 祖先上报胀成巨值）：
// -container / -wrapper / -inner / -track / -item / 任何含 "slide" 的类名。
const SLIDER_SHELL_SELECTOR = '[class*="-container"], [class*="-wrapper"], [class*="-inner"], [class*="-track"], [class*="-item"], [class*="slide"]';

/**
 * 去高度膨胀：清理单元素 style 里的 height/min-height/max-height/transform/overflow
 * 并写回 height:auto + overflow:visible（打断百分比高度链条，防轮播项无限长高）。
 */
function resetSliderShell(el) {
  const st = el.getAttribute("style") || "";
  const kept = st.split(";").map(s => s.trim()).filter(
    s => s && !/^(height|min-height|max-height|transform|overflow)\s*:/i.test(s)
  );
  kept.push("height:auto;overflow:visible;");
  el.setAttribute("style", kept.join(";"));
}

/**
 * 线性化 JS 轮播/幻灯片——与 deFillImages 同源的"脚本驱动布局"退化：Swiper/图集靠 JS 定高
 * 滑轨，剥掉脚本后 height:100% 在 auto 祖先上解析成巨值，整页被撑出大片空白（实测单部件 3 万 px）。
 * 只改布局 style、绝不删节点；含 <img> 才处理（纯文本 carousel 不动，防误伤）：
 * 1) 壳复位 height:auto / overflow:visible，打断高度膨胀链；
 * 2) "滑轨"容器改 flex-wrap，把被横向单行挤成细条的幻灯片恢复换行堆叠，按原始长宽比展示。
 */
function linearizeSliders(doc) {
  const roots = Array.from(doc.querySelectorAll('[class*="slideshow"], [class*="carousel"], .swiper, .swiper-container'));
  for (const root of roots) {
    if (!root.querySelector('img')) continue; // 非图集/纯文本轮播不动
    for (const el of root.querySelectorAll(SLIDER_SHELL_SELECTOR)) resetSliderShell(el);
    // "滑轨"选取：优先图集 container，回退 swiper-wrapper；其子项（各幻灯片）恢复流式。
    const track = root.querySelector('[class*="-container"]') || root.querySelector('.swiper-wrapper');
    if (!track) continue;
    let ts = track.getAttribute("style") || "";
    ts = ts.split(";").map(s => s.trim()).filter(s => s && !/^(width|height|flex|display|overflow|position)\s*:/i.test(s)).join(";");
    track.setAttribute("style", (ts ? ts + ";" : "") + "display:flex!important;flex-wrap:wrap!important;height:auto!important;width:auto!important;max-width:100%;overflow:visible!important;");
    for (const item of Array.from(track.children)) {
      const ist = item.getAttribute("style") || "";
      item.setAttribute("style", ist + ";flex:0 0 auto!important;width:auto!important;max-width:100%;height:auto!important;position:static!important;transform:none!important;");
    }
  }
}

/**
 * 通用布局重建：给绝对定位、找不到定位祖先的"填充满盒"媒体找回 containing block。
 *
 * 背景（与 deFillImages/linearizeSliders 同族，同一条根因）：很多站用页面 JS（hydration）在运行时
 * 给媒体包装盒补 `position:relative`。剥掉脚本后，`position:absolute;height:100%;width:100%` 的
 * iframe/video/embed/object 没有最近的定位祖先，回退到视口作 containing block——多个视频全部铺满
 * 页首堆叠、正文该有位却空白（实测 Cloudflare 博客 4 个 CF Stream 视频 → x0,y0、整视口大小摞顶）。
 *
 * 本函数不认站点/框架/媒体 src，是一条"类"级规则（而非逐部件补丁）：
 * 对"绝对定位 + fill 签名（width:100%+height:100% 或 inset:0）"的媒体，沿祖先链向上：
 *  - 若任一个祖先的 inline style 已有定位（absolute/relative/fixed/sticky）→ 已在盒内，不动；
 *  - 否则把最近的"带尺寸信号"盒子（aspect-ratio / height / min-max-height / width / padding 系）
 *    设为 position:relative，让媒体锚回它本来的盒、而不是逃逸到视口。
 *
 * 约束：只作用克隆 DOM（零 live 副作用）；只动"本会逃逸到视口"的 fill 媒体，非 fill 的绝对媒体
 * （带明确 px 偏移的小组件）不动，非媒体元素不动；纯 CSS 布局重建，不改变 DOMPurify 安全策略、
 * 不新增任何放行。幂等（已在盒子内的再跑一遍不受影响）。脱 context 克隆上 getComputedStyle 不可用
 * （实测返回空串），故用内联样式判定——jsdom 与真实浏览器行为一致，可测。
 */
function recontainAbsoluteMedia(doc) {
  const PREFIX = /(?:^|[;\s])/; // 声明起始边界（防 background-position / max-width 等子串误命中）
  const POSITIONED = new RegExp(PREFIX.source + "position\\s*:\\s*(?:absolute|relative|fixed|sticky)(?:\\s*!important)?\\s*(?:;|$)", "i");
  const FILLH = new RegExp(PREFIX.source + "height\\s*:\\s*100%", "i");
  const FILLW = new RegExp(PREFIX.source + "width\\s*:\\s*100%", "i");
  const INSET0 = /inset\s*:\s*0(?:px)?\s*(?:;|$)/i;
  const BOX = new RegExp(PREFIX.source + "(?:aspect-ratio|height|min-height|max-height|width|padding(?:-top|-bottom|-left|-right)?)\\s*:", "i");
  for (const el of doc.querySelectorAll("iframe, video, embed, object")) {
    const st = el.getAttribute("style") || "";
    if (!/position\s*:\s*absolute/i.test(st)) continue; // 只处理绝对定位媒体
    // fill 签名：用 width+height 100% 铺满容器，或 inset:0；否则是带明确偏移的小组件，不碰
    if (!INSET0.test(st) && !(FILLW.test(st) && FILLH.test(st))) continue;
    let anchor = null;
    let positioned = false;
    for (let a = el.parentElement; a && a !== doc.body; a = a.parentElement) {
      const s = a.getAttribute("style") || "";
      if (POSITIONED.test(s)) { positioned = true; break; } // 已有定位祖先 → 盒内正常，别动
      if (!anchor && BOX.test(s)) anchor = a; // 最近的带尺寸信号盒子（候选锚）
    }
    if (!positioned && anchor) {
      const cur = anchor.getAttribute("style") || "";
      anchor.setAttribute("style", (cur ? cur + ";" : "") + "position:relative");
    }
  }
}

// 「height 声明为 100% / inherit」在声明块里的识别（属性边界防误匹配 min-height / line-height）：
// 仅匹配独立属性 height，且值为此二者。
const HEIGHT_PCT_RE = /(?:^|;)\s*height\s*:\s*(?:100%|inherit)\s*(?:!important\s*)?(?:;|$)/i;
// height 声明为"确定长度"（px/rem/em/vh 等具体单位，含无单位的 0）——这类东西能给后代的
// height:100% 提供可解析的 containing block 高度，判定"链已闭合"时用之。
const HEIGHT_CONCRETE_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|ex|ch|vw|vh|vmin|vmax|cm|mm|in|pt|pc|q)?$/i;
// C-06：直接定位独立 height: 属性，跳过不含 height 的 multi-MB @font-face / data: 块，避免整段复制与全量正则扫描
const HEIGHT_PROP_RE = /(?:^|[;{\s])height\s*:/gi;
const HEIGHT_INLINE_VAL_RE = /(?:^|;)\s*height\s*:\s*([^;!]+)/i;
const HEIGHT_PCT_VAL_RE = /^(?:100%|inherit)$/i;
const CSS_CLASS_RE = /\.([_a-zA-Z][\w-]*)/g;

/**
 * 通用布局重建（百分比高度链族）：打断「height:100%/inherit 在无确定高度祖先的 flex/grid 卡片轨
 * 里的循环解析」——剥脚本后这类链会整轨单元素膨胀成巨值（实测 BBC 最常读/相关文章轨单项 14330px、
 * 整页 115953px）。
 *
 * 背景（同族于 recontainAbsoluteMedia/deFillImages 的"一剥就失效"）：很多站用 JS/媒体查询给卡片轨
 * （最常读/相关推荐/轮播的 <li>/<div>）设确定高度，卡片内的 `height:100%` / `height:inherit` 才
 * 有处可解析。做成独立自包含页剥掉脚本后没有任何祖先提供确定高度，flex/grid 容器按内容生长、百分比
 * 高度链互相引用循环解析成巨值——页面被成段空白撑到几万 px。
 *
 * 通用规则（非逐站点补丁）：从克隆自身内联的 <style> 里收集「height:100%/inherit」类与「height:
 * 确定长度」类（类规则按 .类名 提取，兼容原子 CSS/BEM；@media 内规则同样被扫到）；自上而下走 DOM，
 * 记录「祖先是否有确定高度」——一个元素的 height:100%/inherit 若其祖先链上无任何确定高度，就把它
 * 钉成 height:auto（让容器按内容自然生长）。只动"无可解析目标的高度声明"，合法填满确定高盒子的
 * height:100% 原样保留。不认站点/组件名，一条类级规则救一类。只作用克隆 DOM；脱 context 克隆上
 * getComputedStyle 不可用，故纯靠内联样式 + 类名匹配判定，jsdom 与真实浏览器行为一致可测。
 */
function neutralizeHeightChains(doc) {
  if (!doc || !doc.body) return;
  const pctCls = new Set();
  const defCls = new Set();
  for (const st of doc.querySelectorAll("style")) {
    const raw = st.textContent || "";
    // 快速跳过完全不含 height 子串的样式表（如纯 @font-face / 颜色变量表），零字符串拷贝
    if (!raw || !/height/i.test(raw)) continue;
    const css = raw.includes("/*") ? raw.replace(/\/\*[\s\S]*?\*\//g, "") : raw;
    HEIGHT_PROP_RE.lastIndex = 0;
    let m;
    while ((m = HEIGHT_PROP_RE.exec(css)) !== null) {
      const valStart = HEIGHT_PROP_RE.lastIndex;
      const semi = css.indexOf(";", valStart);
      const close = css.indexOf("}", valStart);
      if (close === -1) break;
      const valEnd = (semi !== -1 && semi < close) ? semi : close;
      let val = css.slice(valStart, valEnd);
      const bang = val.indexOf("!");
      if (bang !== -1) val = val.slice(0, bang);
      val = val.trim();
      const isPct = HEIGHT_PCT_VAL_RE.test(val);
      const isDef = !isPct && HEIGHT_CONCRETE_RE.test(val);
      if (!isPct && !isDef) continue;
      // 回溯找所属声明块的 '{'；若先遇到 '}' 则不在声明块内（如 @media 条件），跳过
      let open = -1;
      for (let k = m.index; k >= 0; k--) {
        const ch = css.charCodeAt(k);
        if (ch === 123) { open = k; break; } // '{'
        if (ch === 125) break;               // '}'
      }
      if (open === -1) continue;
      let selStart = 0;
      for (let k = open - 1; k >= 0; k--) {
        const ch = css.charCodeAt(k);
        if (ch === 123 || ch === 125) { selStart = k + 1; break; }
      }
      const sel = css.slice(selStart, open);
      if (!sel.includes(".")) continue;
      const targetSet = isPct ? pctCls : defCls;
      CSS_CLASS_RE.lastIndex = 0;
      let cm;
      while ((cm = CSS_CLASS_RE.exec(sel)) !== null) {
        targetSet.add(cm[1]);
      }
    }
  }
  const hasAnyPctCls = pctCls.size > 0;
  const hasAnyDefCls = defCls.size > 0;
  const walk = (root, ancestorDefinite) => {
    if (ancestorDefinite || !root) return;
    const children = root.children;
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      const st = el.getAttribute("style") || "";
      let definite = false;
      let isPct = false;
      if (st.length >= 8 && (st.includes("height") || (st.includes("H") && /height/i.test(st)))) {
        if (HEIGHT_PCT_RE.test(st)) {
          isPct = true;
        } else {
          const hm = st.match(HEIGHT_INLINE_VAL_RE);
          if (hm && HEIGHT_CONCRETE_RE.test(hm[1].trim())) definite = true;
        }
      }
      if ((hasAnyDefCls && !definite) || (hasAnyPctCls && !isPct)) {
        const cl = el.classList;
        if (cl && cl.length) {
          for (let j = 0; j < cl.length; j++) {
            const c = cl[j];
            if (!definite && hasAnyDefCls && defCls.has(c)) definite = true;
            if (!isPct && hasAnyPctCls && pctCls.has(c)) isPct = true;
            if (definite && isPct) break;
          }
        }
      }
      if (isPct) {
        const cur = st.replace(/;\s*$/, "");
        el.setAttribute("style", (cur ? cur + ";" : "") + "height:auto");
      }
      if (!definite) walk(el, false);
    }
  };
  walk(doc.body, false);
}

// 占位盒的"百分比 padding 占位"声明识别（padding-top/bottom: X%，即 aspect-ratio 占位盒的经典写法）。
const PADDING_PLACEHOLDER_RE = /(?:^|;)\s*padding-(?:bottom|top)\s*:\s*\d+(?:\.\d+)?%/i;
// 元素自身已定位（absolute/relative/fixed/sticky）——已脱离 in-flow / 已处盒内，不碰。
const INLINE_POSITIONED_RE = /(?:^|;)\s*position\s*:\s*(?:absolute|fixed|relative|sticky)(?:\s*!important)?\s*(?:;|$)/i;

/**
 * 通用布局重建（aspect 占位中断族）：把「padding-bottom/top 百分占比 + 仍随流的 aspect-ratio 媒体」
 * 的占位盒补回经典"绝对铺满"画法——媒体不再把盒撑成"自身高 + 占位高"的双高。
 *
 * 背景（同族）：响应式图片的经典画法是 `父盒 padding-bottom:X%（占位）` + `子媒体 position:absolute
 * 铺满`。很多站靠页面 JS（hydration）在运行时给占位盒补 position:relative、把媒体转出文档流。剥掉脚本
 * 后快照停在"中间态"：父盒保留 % 占位 padding、媒体却带着 aspect-ratio 随流——二者叠加，每一张图
 * 都被撑成双高（实测 BBC 头条图 725px vs 线上 362px、整页多出 ~4k px 空白）。
 *
 * 通用规则（非逐站点补丁）：对 inline style 含百分比 padding-top/bottom 的容器，若其直接子元素是
 * 未定位（无 position 声明）的媒体（img/video/iframe/embed/object）且带 inline aspect-ratio（自持
 * 长宽比、与占位重复计高），则：容器补 position:relative 作 containing block（若尚未定位），媒体改
 * position:absolute;left:0;top:0;width:100%;height:100% 铺满占位盒——回到经典画法，盒高即占位高、
 * 与线上一致。已定位媒体、非 % 占位、无 aspect-ratio 一律不碰。纯内联判定、只作用克隆，幂等。
 */
function overlayPlaceholderMedia(doc) {
  for (const wrap of Array.from(doc.querySelectorAll('[style*="padding-bottom"], [style*="padding-top"]'))) {
    const st = wrap.getAttribute("style") || "";
    if (!PADDING_PLACEHOLDER_RE.test(st)) continue;
    const media = Array.from(wrap.children).find(el => {
      if (!/^(IMG|VIDEO|IFRAME|EMBED|OBJECT)$/.test(el.tagName)) return false;
      const ms = el.getAttribute("style") || "";
      if (INLINE_POSITIONED_RE.test(ms)) return false; // 已定位的媒体不再动
      return /aspect-ratio\s*:/.test(ms);             // 带 aspect-ratio 的随流媒体 → 与占位重复计高
    });
    if (!media) continue;
    if (!/(?:^|;)\s*position\s*:/i.test(st)) {
      wrap.setAttribute("style", st.replace(/;\s*$/, "") + (st ? ";" : "") + "position:relative");
    }
    const ms = media.getAttribute("style") || "";
    const kept = ms.split(";").map(s => s.trim()).filter(Boolean)
      .filter(p => !/^(position|left|right|top|bottom|inset|width|height)\s*:/i.test(p));
    kept.push("position:absolute;left:0;top:0;width:100%;height:100%");
    media.setAttribute("style", kept.join(";"));
  }
}

/**
 * 通用布局重建（svg 尺寸族）：把「内联 svg logo 的实测渲染尺寸」烘进快照。
 *
 * 背景：很多站用要求类（Tailwind `h-[26px]`/`w-auto` 等）给内联 `<svg>`（有 viewBox、无
 * width/height 属性）定尺寸。这些 svg 没有固有尺寸，完全靠 CSS 类撑起来；剥脚本后若该类规则
 * 在内联后的 CSS 里缺失（实测 Cloudflare 博客：产物 11 个 <style> 里 `.h-\[x\]` 规则 0 命中），
 * svg 失去高度约束、按 viewBox 比例被容器撑满——三个 Cloudflare logo 从 26px 撑成 1169×535 摞在页首。
 *
 * 通用规则（非逐站点补丁）：在 live 页（布局正确）上读每个内联 svg 的实测渲染盒（rect 为 0 的
 * 隐藏/无布局元素回退到类里 `h-[Npx]` 意图高度），把宽高以 inline style 冻结到克隆对应节点——
 * 让快照自持尺寸，不再依赖"可能丢失的"任何 CSS 类。live 与克隆结构/顺序一致（克隆即 live 序列化），
 * 按文档序配对。只动"有 viewBox 且无 width/height 属性"的 svg（其余 svg/文本/flex 布局一律不碰），
 * 幂等（再跑覆盖为同值）。
 */
function bakeInlineSvgSizes(doc, liveDoc) {
  const sel = "svg[viewBox]:not([width]):not([height])";
  const live = [];
  for (const el of liveDoc.querySelectorAll(sel)) {
    let w = 0, h = 0;
    try { const r = el.getBoundingClientRect(); w = Math.round(r.width); h = Math.round(r.height); } catch {}
    if (!h) { // live 无布局（隐藏 / jsdom）→ 回退到类里 h-[Npx] 意图高度
      const m = (el.getAttribute("class") || "").match(/h-\[(\d+(?:\.\d+)?)px\]/);
      h = m ? Math.round(parseFloat(m[1])) : 0;
    }
    if (!w && h) { // 宽度缺失 → 按 viewBox 纵横比由高度推出（logo 宽高比恒定）
      const vb = (el.getAttribute("viewBox") || "").split(/\s+/);
      const vw = parseFloat(vb[2]), vh = parseFloat(vb[3]);
      if (vw > 0 && vh > 0) w = Math.round(h * vw / vh);
    }
    live.push({ w, h });
  }
  let i = 0;
  for (const el of doc.querySelectorAll(sel)) {
    const s = live[i++];
    if (!s || !(s.h > 0) || !isFinite(s.h) || s.h > 20000) continue;
    // 保留非尺寸声明，替换既有 width/height，再冻结实测宽高（内联 svg 快照自持）
    const kept = (el.getAttribute("style") || "").split(";").map(x => x.trim())
      .filter(x => x && !/^width\s*:|^height\s*:/i.test(x)).join(";");
    el.setAttribute("style", (kept ? kept + ";" : "") + `width:${s.w || 0}px;height:${s.h}px`);
  }
}

/**
 * 自包含补全：快照 HTML 若无 doctype 则前置 `<!DOCTYPE html>`。
 * 为什么必须补：整条抓取链路的序列化都用 `doc.documentElement.outerHTML`（doctype 是 documentElement
 * 的兄弟节点，outerHTML 不含它），DOMPurify WHOLE_DOCUMENT 虽会补回 doctype，但紧随的 style 回填
 * reparse（sanitizeCapturedHtml 内）又把外层换成 documentElement.outerHTML。缺 doctype 的快照在预览
 * iframe 与分享页（wrapped 通道 worker 原样返回）里都按 quirks mode 渲染。幂等：已有 doctype 不动。
 */
