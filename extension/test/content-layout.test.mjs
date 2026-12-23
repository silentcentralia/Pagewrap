// 内容脚本通用布局重建测试（百分比高度链 + aspect 占位中断 + inline url() 内嵌）——实现见 content-domfix.js：
//  - N1..N5 neutralizeHeightChains：无确定高度祖先的 height:100%/inherit 链 → 注入 height:auto；
//    有确定高度祖先 → 原样保留；min-height/line-height 不算确定高度（属性边界回归）；
//    <style> 缺失时仍按 inline 判定；@media 内规则也能被扫到。
//  - O1..O4 overlayPlaceholderMedia：% 占位 + 随流 aspect-ratio 媒体 → 补 position:relative + 绝对铺满；
//    无 aspect-ratio / 已定位 / 非 % 占位 → 不碰。
//  - E1..E3 embedInlineBackgrounds：inline style url()（background-image）内嵌为 data URL；
//    data: 不 fetch；预算记账走 rewriteCssUrls。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { concatGroupSource } from "./setup.mjs";

const EXT = path.resolve(new URL(".", import.meta.url).pathname, "..");
// F51：内容脚本已按域拆成多个文件，源码 = modules.json 里 content 组的自有脚本按序拼接
// （与真实 content_scripts 注入顺序一致；vendor 由 harness.exclude 排除，测试自行注入桩）
const src = concatGroupSource("content");

function makeWindow(html, { fetch: fetchImpl, fileReaderResult } = {}) {
  const dom = new JSDOM(html, { url: "https://example.com/post/1", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  window.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ success: false }) } };
  window.TextEncoder = TextEncoder;
  window.fetch = fetchImpl || (async () => ({ ok: false }));
  window.FileReader = class {
    result = null; onloadend = null;
    readAsDataURL() { this.result = fileReaderResult || "data:text/plain;base64,QUJD"; if (this.onloadend) this.onloadend(); }
  };
  window.location.href = "https://example.com/post/1";
  vm.runInContext(src, dom.getInternalVMContext());
  return window;
}

const STYLE_HAS = (el, decl) => (el.getAttribute("style") || "").includes(decl);
const STYLE_LACKS = (el, decl) => !(el.getAttribute("style") || "").includes(decl);

// ---------------- neutralizeHeightChains ----------------

test("N1: 无确定高度祖先的 height:100%/inherit 链注入 height:auto；有确定祖先的保留", () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><style>
    .rail{display:grid;grid-template-columns:repeat(2,1fr)}
    .card{height:100%}.card-inner{height:inherit}
    .fixed{height:300px}
  </style></head><body>
    <ul class="rail"><li class="card"><div class="card-inner">x</div></li></ul>
    <div class="fixed"><div class="card"><div class="card-inner">y</div></div></div>
  </body></html>`);
  win.neutralizeHeightChains(win.document);
  const railLi = win.document.querySelector("ul.rail li.card");
  const railInner = win.document.querySelector("ul.rail li.card .card-inner");
  const fixedCard = win.document.querySelector(".fixed .card");
  const fixedInner = win.document.querySelector(".fixed .card .card-inner");
  assert.ok(STYLE_HAS(railLi, "height:auto"), "无祖先确定高度的 li.card 应注入 height:auto");
  assert.ok(STYLE_HAS(railInner, "height:auto"), "再往内一层的 height:inherit 也应注入 height:auto");
  assert.ok(STYLE_LACKS(fixedCard, "height:auto"), "height:300px 确定高度下的 height:100% 不该动");
  assert.equal(fixedCard.getAttribute("style"), null, "确定祖先下的卡片 style 保持无内联");
  assert.equal(fixedInner.getAttribute("style"), null, "确定祖先下的内层 style 保持无内联");
});

test("N2: min-height/line-height 不算确定高度（属性边界回归），@media 内规则同样被扫到", () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><style>
    .banner{min-height:500px;line-height:2rem}
    @media (min-width: 37.5rem){.pct{height:100%}}
  </style></head><body>
    <div class="banner"><div class="pct">x</div></div>
  </body></html>`);
  win.neutralizeHeightChains(win.document);
  const pct = win.document.querySelector(".pct");
  assert.ok(STYLE_HAS(pct, "height:auto"), "min-height/line-height 只提供布局高度、非 height，不应成为确定高度 → 注入 height:auto");
  // 一并验证 @media 内定义的 height:100% 类确实被收集（同一条测试断言覆盖）
  const card = win.document.createElement("div");
  card.className = "pct";
  win.document.body.appendChild(card);
  win.neutralizeHeightChains(win.document);
  assert.ok(STYLE_HAS(card, "height:auto"), "新追加的无祖先 .pct 也应命中（类来自 @media 内规则）");
});

test("N3: 无 <style> 时按 inline height:100% 判定；无确定祖先注入 auto、有则保留", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div style="height:100%"><span style="height:inherit">a</span></div>
    <div style="height:200px"><span style="height:100%">b</span></div>
  </body></html>`);
  win.neutralizeHeightChains(win.document);
  const a = win.document.querySelector("div[style*='height:100%'] span");
  const outer = win.document.querySelector("div[style*='height:100%']");
  const fixedSpan = win.document.querySelector("div[style*='200px'] span");
  assert.ok(STYLE_HAS(outer, "height:auto"), "inline height:100% 无确定祖先 → auto");
  assert.ok(STYLE_HAS(a, "height:auto"), "inline height:inherit 无确定祖先 → auto");
  assert.ok(STYLE_LACKS(fixedSpan, "height:auto"), "inline height:200px 确定祖先下的 height:100% 不动");
});

// ---------------- overlayPlaceholderMedia ----------------

test("O1: % 占位 + 随流 aspect-ratio 媒体 → 容器补 relative、媒体绝对铺满，且保留原内联", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div class="figure" style="padding-bottom:56.25%"><img style="aspect-ratio:16/9" alt="x"></div>
  </body></html>`);
  win.overlayPlaceholderMedia(win.document);
  const wrap = win.document.querySelector(".figure");
  const img = win.document.querySelector("img");
  assert.ok(STYLE_HAS(wrap, "position:relative"), "容器补 position:relative 作 containing block");
  assert.ok(STYLE_HAS(img, "position:absolute"), "媒体改绝对定位");
  assert.ok(STYLE_HAS(img, "width:100%") && STYLE_HAS(img, "height:100%"), "媒体绝对铺满占位盒");
  assert.ok(STYLE_HAS(img, "aspect-ratio:16/9"), "原 aspect-ratio 内联保留");
});

test("O2: % 占位但媒体无 aspect-ratio → 不碰（占位盒可能是留给别处的真高）", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div style="padding-bottom:56.25%"><img src="x.png" alt="x"></div>
  </body></html>`);
  win.overlayPlaceholderMedia(win.document);
  const wrap = win.document.querySelector("div");
  const img = win.document.querySelector("img");
  assert.equal(wrap.getAttribute("style"), "padding-bottom:56.25%", "容器 style 不变");
  assert.ok(STYLE_LACKS(img, "position:absolute"), "img 不转绝对");
});

test("O3: 已定位媒体 / 非 % 占位 → 不碰", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div style="padding-bottom:56.25%"><img style="aspect-ratio:4/3;position:absolute" alt="a"></div>
    <div style="padding-bottom:20px"><img style="aspect-ratio:4/3" alt="b"></div>
  </body></html>`);
  win.overlayPlaceholderMedia(win.document);
  const absImg = win.document.querySelector("img[alt='a']");
  const pxWrap = win.document.querySelector("div[style*='20px']");
  const pxImg = win.document.querySelector("img[alt='b']");
  assert.ok(STYLE_LACKS(pxWrap, "position:relative"), "已定位媒体所在容器不重复加 relative");
  assert.deepEqual(pxWrap.getAttribute("style"), "padding-bottom:20px", "px 占位（非 % 占位）不碰");
  assert.deepEqual(absImg.getAttribute("style"), "aspect-ratio:4/3;position:absolute", "已定位媒体不改写");
  assert.deepEqual(pxImg.getAttribute("style"), "aspect-ratio:4/3", "px 占位下的 img 不碰");
});

// ---------------- embedInlineBackgrounds ----------------

test("NS1: stripNoScripts 移除 <noscript>（含 img 承载的分析像素）——防 DOMPurify 拆壳成渲染残留 + 减少 liveSrcs 对齐偏差", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <noscript><img src="pix.png"></noscript>
    <div id="real"><img id="hero" src="h.jpg"></div>
  </body></html>`);
  win.stripNoScripts(win.document);
  assert.equal(win.document.querySelectorAll("noscript").length, 0, "所有 noscript 移除");
  assert.equal(win.document.querySelectorAll("img").length, 1, "真实 img 保留");
  assert.ok(win.document.querySelector("#hero"), "正文 img 不受影响");
});

test("NS2: noscript/foster-parent 额外 img 使 liveSrcs 索引对齐失效 → 数量守卫弃用 liveSrcs 退化为自身属性，整页不串图", async () => {
  const win = makeWindow(`<!DOCTYPE html><html><body><p>x</p></body></html>`);
  // 模拟浏览器克隆：head <noscript><img> 被 foster-parent 到 body 直下的分析像素 + 两张真实图。
  // 浏览器式 liveSrcs 只有真实图（document.images 排除 noscript 内容）——长度 2 ≠ 克隆 3。
  const doc = new win.DOMParser().parseFromString(
    '<html><body><img id="pixel" src="https://pixel/px.gif"><img id="hero" src="https://img/real/hero.jpg"><img id="s1" src="https://img/real/s1.jpg"></body></html>',
    "text/html");
  const liveSrcs = ["https://img/chosen/hero-current.jpg", "https://img/chosen/s1-current.jpg"];
  win.fetchAssetToDataUrl = async (url) => "data:emb/" + String(url).split("/").pop(); // URL 决定 data，可断言谁内嵌了谁
  const budget = win.createBudget(doc.documentElement.outerHTML);
  await win.embedImages(doc, "https://example.com/", budget, liveSrcs);
  const heroSrc = doc.querySelector("#hero").getAttribute("src");
  const s1Src = doc.querySelector("#s1").getAttribute("src");
  const pixelSrc = doc.querySelector("#pixel").getAttribute("src");
  assert.equal(heroSrc, "data:emb/hero.jpg", "数量不等 → 弃 liveSrcs：hero 按自身 src 内嵌（否则会拿到错位的 s1-current）");
  assert.ok(!heroSrc.includes("current") && !heroSrc.includes("s1"), "hero 不内嵌任何错位 currentSrc");
  assert.equal(s1Src, "data:emb/s1.jpg", "s1 按自身内嵌");
  assert.equal(pixelSrc, "data:emb/px.gif", "像素按自身内嵌（不会变成 hero）");
});

test("E1: inline background-image url() 内嵌为 data URL，srcset 同一语法", async () => {
  let fetched = [];
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div style="background-image:url('https://img.example.com/thumb.jpg')">卡片</div>
  </body></html>`, {
    fetch: async (url) => { fetched.push(String(url)); return { ok: true, status: 200, headers: { get: () => null }, blob: async () => ({ size: 4 }), text: async () => "" }; },
  });
  const budget = win.createBudget(win.document.documentElement.outerHTML);
  await win.embedInlineBackgrounds(win.document, "https://example.com/post/1", budget);
  const div = win.document.querySelector("div");
  assert.ok(/url\("?data:text\/plain;base64,QUJD"?\)/.test(div.getAttribute("style")), "inline url() 改写成 data URL");
  assert.ok(fetched.includes("https://img.example.com/thumb.jpg"), "远程缩略图被拉取");
});

test("E2: data:/# 引用不 fetch、原样保留；无 url() 的元素不改写", async () => {
  let fetched = [];
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div style="background-image:url('data:image/svg+xml;base64,AAAA')">a</div>
    <div style="background:url(#grad)">b</div>
    <div style="color:red">c</div>
  </body></html>`, {
    fetch: async (url) => { fetched.push(String(url)); return { ok: true, status: 200, headers: { get: () => null }, blob: async () => ({ size: 4 }) }; },
  });
  const budget = win.createBudget(win.document.documentElement.outerHTML);
  await win.embedInlineBackgrounds(win.document, "https://example.com/post/1", budget);
  const a = win.document.querySelector("div:first-child");
  const b = win.document.querySelector("div:nth-child(2)");
  const c = win.document.querySelector("div:nth-child(3)");
  assert.deepEqual(a.getAttribute("style"), "background-image:url('data:image/svg+xml;base64,AAAA')", "data: 原样保留");
  assert.deepEqual(b.getAttribute("style"), "background:url(#grad)", "#fragment 原样保留");
  assert.deepEqual(c.getAttribute("style"), "color:red", "无 url() 的元素不改写");
  assert.equal(fetched.length, 0, "不应拉取任何资源");
});

// ---------------- C-06: neutralizeHeightChains 优化 ----------------

test("N4 (C-06): 含超大 base64 @font-face 的 <style> 快速跳过无关块且仍准确中和高度链，并剪枝确定高度祖先子树", () => {
  const bigBase64 = "A".repeat(1024 * 1024); // 1MB base64 字体载荷
  const win = makeWindow(`<!DOCTYPE html><html><head>
    <style id="no-height">body{color:#222}@font-face{font-family:F1;src:url("data:font/woff2;base64,${bigBase64}")}</style>
    <style id="with-height">
      /* .commented-out { height: 100%; } */
      @font-face{font-family:F2;src:url("data:font/woff2;base64,${bigBase64}")}
      .pct-card{height:100% !important}
      .fixed-box{height:240px}
    </style>
  </head><body>
    <div id="unanchored" class="pct-card"><span>a</span></div>
    <div id="commented" class="commented-out"><span>b</span></div>
    <div id="fixed" class="fixed-box"><div id="anchored" class="pct-card"><div id="deep"><span>c</span></div></div></div>
  </body></html>`);
  const t0 = Date.now();
  win.neutralizeHeightChains(win.document);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `2MB base64 style 下 neutralizeHeightChains 应毫秒级完成（实测 ${elapsed}ms）`);
  assert.ok(STYLE_HAS(win.document.querySelector("#unanchored"), "height:auto"), "无确定祖先的 .pct-card 注入 height:auto");
  assert.equal(win.document.querySelector("#commented").getAttribute("style"), null, "注释中的规则不误触发");
  assert.equal(win.document.querySelector("#anchored").getAttribute("style"), null, "确定高度祖先下的 .pct-card 保留不动");

  // 验证 walk 遇到确定高度祖先即剪枝：不再访问其后代节点属性
  const deep = win.document.querySelector("#deep");
  let deepTouched = false;
  const origGetAttr = deep.getAttribute.bind(deep);
  deep.getAttribute = (name) => { deepTouched = true; return origGetAttr(name); };
  win.neutralizeHeightChains(win.document);
  assert.equal(deepTouched, false, "确定高度祖先的子树应立即剪枝，不遍历深层后代");
});
