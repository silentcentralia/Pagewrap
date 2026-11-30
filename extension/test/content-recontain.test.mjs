// recontainAbsoluteMedia 测试：绝对定位 fill 媒体失去 containing block → 锚回它的盒（通用布局重建）
// 背景：Cloudflare 博客等页面用 JS（hydration）在运行时给视频盒补 position:relative；剥脚本后
// `position:absolute;height:100%;width:100%` 的 iframe/video 回退到视口作 containing block，全部铺满页首。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { concatGroupSource } from "./setup.mjs";
import createDOMPurify from "dompurify";

const EXT = path.resolve(new URL(".", import.meta.url).pathname, "..");
// F51：内容脚本已按域拆成多个文件，源码 = modules.json 里 content 组的自有脚本按序拼接
// （与真实 content_scripts 注入顺序一致；vendor 由 harness.exclude 排除，测试自行注入桩）
const src = concatGroupSource("content");

function makeWindow(docHtml) {
  const dom = new JSDOM(docHtml, {
    url: "https://example.com/post/123",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ success: false }) } };
  window.TextEncoder = TextEncoder;
  window.location.href = "https://example.com/post/123";
  vm.runInContext(src, dom.getInternalVMContext());
  return window;
}

const VIDEO_IFRAME = `border:none;position:absolute;top:0;left:0;height:100%;width:100%`;

test("C1: 复刻 Cloudflare 视频——absolute fill iframe 无定位祖先 → 最近的 padding 盒被设为 relative（锚回盒）", () => {
  const win = makeWindow(`<article><div class="html-block">
    <div style="padding-top:56.25%">
      <iframe style="${VIDEO_IFRAME}" src="https://customer.cloudflarestream.com/xxx/iframe"></iframe>
    </div></div></article>`);
  win.recontainAbsoluteMedia(win.document);
  const box = win.document.querySelector('div[style*="padding-top"]');
  assert.match(box.getAttribute("style"), /position\s*:\s*relative/i, "视频盒被设为 position:relative");
  assert.match(box.getAttribute("style"), /padding-top\s*:\s*56\.25%/, "padding 尺寸信号保留不破坏");
  const ifr = win.document.querySelector("iframe");
  assert.equal(ifr.getAttribute("style"), VIDEO_IFRAME, "iframe 自身样式不动（只重建 hosting 盒）");
});

test("C2: 已有定位祖先（position:relative / absolute）→ 不动（已在盒内）", () => {
  const REL = `<!DOCTYPE html><body>
    <div id="box" style="position:relative;height:300px"><iframe style="position:absolute;height:100%;width:100%"></iframe></div></body>`;
  const win = makeWindow(REL);
  win.recontainAbsoluteMedia(win.document);
  const box = win.document.querySelector("#box");
  assert.match(box.getAttribute("style"), /position\s*:\s*relative/, "原本 relative 保留");
  assert.equal(box.getAttribute("style"), "position:relative;height:300px", "未被重复改写（幂等）");
});

test("C3: 非 fill 的绝对媒体（带明确 px 偏移的小组件）→ 不动", () => {
  const win = makeWindow(`<div style="padding-top:56.25%">
    <iframe style="position:absolute;top:10px;left:10px;width:50px;height:60px"></iframe></div>`);
  win.recontainAbsoluteMedia(win.document);
  assert.equal(win.document.querySelector('div[style*="padding-top"]').getAttribute("style"),
    "padding-top:56.25%", "非 fill 媒体不触发盒重建");
});

test("C4: 非媒体元素（div）的 absolute fill → 不动（只处理 iframe/video/embed/object）", () => {
  const win = makeWindow(`<div style="padding-top:56.25%">
    <div style="position:absolute;height:100%;width:100%"></div></div>`);
  win.recontainAbsoluteMedia(win.document);
  assert.equal(win.document.querySelector('div[style*="padding-top"]').getAttribute("style"),
    "padding-top:56.25%", "div 不触发盒重建");
});

test("C5: 多级嵌套选「最近」的带尺寸信号盒（内层 padding 盒优先于外层 width 盒）", () => {
  const win = makeWindow(`<div style="width:100%"><div style="padding-top:56.25%">
    <iframe style="position:absolute;height:100%;width:100%"></iframe></div></div>`);
  win.recontainAbsoluteMedia(win.document);
  const inner = win.document.querySelector('div[style*="padding-top"]');
  const outer = win.document.querySelector('div[style*="width:100%"]');
  assert.match(inner.getAttribute("style"), /position\s*:\s*relative/, "最近盒（内层 padding 盒）被设为 relative");
  assert.equal(outer.getAttribute("style"), "width:100%", "外层盒不动");
});

test("C6: 声明边界守卫——background-position 不算定位祖先；max-width:100% 不算 fill 签名", () => {
  // background:position:relative 是背景定位属性，不应被当成 containing-block 定位祖先
  const a = makeWindow(`<div style="background-position:relative;height:300px">
    <iframe style="position:absolute;height:100%;width:100%"></iframe></div>`);
  a.recontainAbsoluteMedia(a.document);
  // 仍需重建（没有真正的定位祖先）
  assert.match(a.document.querySelector('div[style*="background-position"]').getAttribute("style"),
    /position\s*:\s*relative/i, "background-position 不构成 containing-block，盒照常被重建");
  // max-width:100%（非 width:100%）不构成 fill 签名 → 不动
  const b = makeWindow(`<div style="padding-top:56.25%">
    <iframe style="position:absolute;max-width:100%;height:100%"></iframe></div>`);
  b.recontainAbsoluteMedia(b.document);
  assert.equal(b.document.querySelector('div[style*="padding-top"]').getAttribute("style"),
    "padding-top:56.25%", "max-width 不算 fill，不触发重建");
});

test("C7: captureFullPage 集成——完整页含 absolute fill 视频 iframe → 输出中视频盒带 position:relative", async () => {
  const win = makeWindow(`<link rel="stylesheet" href="/s.css">
    <style>body{color:#000}</style>
    <div class="html-block"><div style="padding-top:56.25%">
      <iframe style="${VIDEO_IFRAME}" src="https://customer.cloudflarestream.com/yyy/iframe"></iframe>
    </div></div>
    <script>location.href = "https://evil.example"</script>`);
  win.fetch = async () => ({ ok: false, text: async () => "" });
  const data = await win.handleCapture("full", false);
  const parsed = new win.DOMParser().parseFromString(data.html, "text/html");
  const box = parsed.querySelector('div[style*="padding-top"]');
  assert.ok(box, "视频盒在输出中保留");
  assert.match(box.getAttribute("style"), /position\s*:\s*relative/i, "captureFullPage 对视频盒应用 recontainAbsoluteMedia");
  const ifr = parsed.querySelector("iframe");
  assert.ok(ifr, "视频 iframe 保留（https 源）");
  assert.ok(!parsed.querySelector("script"), "可执行脚本已剥");
});

test("C8: postProcessArticleHtml 集成——readability 文章 HTML 复用布局重建，视频盒带 position:relative", () => {
  const win = makeWindow(``);
  const html = `<div style="padding-top:56.25%"><iframe style="position:absolute;height:100%;width:100%" src="https://v.example/x"></iframe></div>`;
  const out = win.postProcessArticleHtml(html);
  const parsed = new win.DOMParser().parseFromString(out, "text/html");
  assert.match(parsed.querySelector('div[style*="padding-top"]').getAttribute("style"),
    /position\s*:\s*relative/i, "postProcessArticleHtml 应用 recontainAbsoluteMedia");
});
test("C9: bakeInlineSvgSizes——内联 svg（viewBox、无 width/height）按 live 尺寸冻结到克隆；有固有尺寸/显式属性的不动", () => {
  const win = makeWindow(``);
  // 一份"live"文档（含 svg），其 outerHTML 序列化即克隆——与 captureFullPage 的 live→clone 一致
  const liveDoc = new win.DOMParser().parseFromString(`<!DOCTYPE html><html><body>
    <svg class="cf-flame inline-block h-[26px] w-auto" viewBox="0 0 341 156"></svg>
    <svg viewBox="0 0 100 50" width="200" height="50"></svg>
    <div class="h-[20px]">not svg</div>
  </body></html>`, "text/html");
  const clone = new win.DOMParser().parseFromString(liveDoc.documentElement.outerHTML, "text/html");
  // jsdom 无布局 → getBoundingClientRect 返回 0 → 回退类里 h-[Npx] 意图高度
  win.bakeInlineSvgSizes(clone, liveDoc);
  const logo = clone.querySelector('svg[viewBox]:not([width]):not([height])');
  const st = logo.getAttribute("style");
  assert.match(st, /height:\s*26px/, "回退 h-[26px] 冻结高度");
  assert.match(st, /width:\s*57px/, "宽度按 viewBox 341:156 由 26px 推出 57px");
  const hasAttr = clone.querySelector('svg[width="200"]');
  assert.equal(hasAttr.getAttribute("style"), null, "有 width/height 属性的 svg 不动");
  const div = clone.querySelector("div.h-\\[20px\\]");
  assert.equal(div.getAttribute("style"), null, "非 svg 元素不动");
});

test("C10: ensureCharsetMeta——captureFullPage 输出补 UTF-8 charset；已有 charset 不重复", async () => {
  const win = makeWindow(`<style>body{color:#000}</style>
    <script>location.href = "https://e"</script>`); // 无 charset meta 的页
  win.fetch = async () => ({ ok: false, text: async () => "" });
  const withFix = await win.handleCapture("full", false);
  const parsed = new win.DOMParser().parseFromString(withFix.html, "text/html");
  const cs = parsed.querySelectorAll('meta[charset]');
  assert.equal(cs.length, 1, "缺 charset 时补且仅补一个 UTF-8 meta");
  assert.equal(cs[0].getAttribute("charset"), "UTF-8");
  // 已有 charset 的页不重复（ensureCharsetMeta 直接函数验证）
  const win2 = makeWindow(`<meta charset="UTF-8"><p>x</p>`);
  const d2 = new win2.DOMParser().parseFromString(`<head><meta charset="UTF-8"><title>t</title></head><body></body>`, "text/html");
  win2.ensureCharsetMeta(d2);
  assert.equal(d2.querySelectorAll('meta[charset]').length, 1, "已有 charset 不重复插入");
});

test("C11: 真实 DOMPurify 回归——charset 必须在消毒之后补；放之前会被剥", async () => {
  const win = makeWindow(`<style>body{color:#000}</style>
    <div class="html-block"><div style="padding-top:56.25%">
      <iframe style="position:absolute;height:100%;width:100%" src="https://customer.cloudflarestream.com/z/iframe"></iframe>
    </div></div>
    <script>location.href = "https://evil"</script>`);
  win.DOMPurify = createDOMPurify(win); // 注入真实 DOMPurify（此前测试缺它导致 sanitize 空转，漏测"先改后洗"链）
  win.fetch = async () => ({ ok: false, text: async () => "" });

  // 控制：若 charset 放在消毒之前（如原 captureFullPage 里加），真实 DOMPurify 会把它剥掉
  const preMeta = win.sanitizeCapturedHtml('<head><meta charset="UTF-8"></head><body><p>x</p></body>');
  assert.equal(preMeta.includes('charset'), false, "DOMPurify 剥 <meta>：消毒前插 charset 会被抹掉（故必须在消毒后补）");

  // 正确路径：handleCapture 在 sanitize 之后补 charset → 保留
  const data = await win.handleCapture("full", false);
  const parsed = new win.DOMParser().parseFromString(data.html, "text/html");
  const cs = parsed.querySelectorAll('meta[charset]');
  assert.equal(cs.length, 1, "消毒后补 charset：真实 DOMPurify 走完后 meta 仍在");
  assert.equal(cs[0].getAttribute("charset"), "UTF-8");
  const box = parsed.querySelector('div[style*="padding-top"]');
  assert.match(box.getAttribute("style"), /position\s*:\s*relative/, "recontain 与 charset 并行生效");
});

test("C13（2026-09-21）：handleCapture 产物必须带 <!DOCTYPE html>（否则预览与分享页跑 quirks mode）", async () => {
  // 根因：整条链路用 documentElement.outerHTML 序列化（doctype 是它的兄弟节点），DOMPurify
  // WHOLE_DOCUMENT 虽会补回 doctype，但紧随的 style 回填 reparse 又把外层换成 outerHTML。
  // 缺 doctype 时浏览器按 quirks mode 渲染快照（height:100% 相对视口解析）——
  // wrapped 通道 worker 原样返回，更不会补。
  const win = makeWindow(`<style>body{margin:0}</style><p>正文</p>`);
  win.DOMPurify = createDOMPurify(win);
  win.fetch = async () => ({ ok: false, text: async () => "" });
  for (const mode of ["full", "main", "selection"]) {
    if (mode === "selection") {
      const range = win.document.createRange();
      range.selectNodeContents(win.document.body);
      const sel = win.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
    }
    const data = await win.handleCapture(mode, false);
    assert.match(data.html, /^<!DOCTYPE html>/, `${mode} 模式产物以 <!DOCTYPE html> 开头`);
  }
});

test("C14（2026-09-21）：自研主内容路径只跑一次 extractArticleContent（不再二次全量重跑）", async () => {
  const win = makeWindow(`<main><article><h1>标题</h1>${Array.from({ length: 6 }, (_, i) => `<p>第${i}段正文内容足够长以便通过字数阈值判定，带逗号，也有句号。</p>`).join("")}</article></main>`);
  win.DOMPurify = createDOMPurify(win);
  win.fetch = async () => ({ ok: false, text: async () => "" });
  const orig = win.extractArticleContent;
  let calls = 0;
  win.extractArticleContent = function (...args) { calls++; return orig.apply(this, args); };
  const data = await win.handleCapture("main", false, "custom");
  assert.equal(calls, 1, "自研主内容路径只调用一次 extractArticleContent（文本复用同一份克隆）");
  assert.ok(data.text && data.text.includes("正文内容"), "仍产出摘要用正文文本");
});

test("C12: 系统性修复——大 <style>（含 Tailwind 工具类 .flex 等）经 handleCapture 的真实 DOMPurify 后保留（DOMPurify 不再把大内联 CSS 整段截断）；script/on* 仍被清", async () => {
  // 构造 >30KB 的 CSS（DOMPurify 此前会整段丢弃），含 .flex 工具类 + @font-face
  const pad = "/*p*/\n".repeat(9000); // ~36KB
  const bigCss = `.flex{display:flex}\n.h-\\[26px\\]{height:26px}\n@font-face{font-family:x;src:url(data:font/woff2;base64,AAAA)}\n` + pad;
  const win = makeWindow(`<style id=big>${bigCss}</style><p>x</p>
    <script>location.href="https://evil"</script>
    <div onclick="evil()"></div>`);
  win.DOMPurify = createDOMPurify(win); // 真实 DOMPurify（此前未加载会空转，漏测）
  win.fetch = async () => ({ ok: false, text: async () => "" });
  const data = await win.handleCapture("full", false);
  const parsed = new win.DOMParser().parseFromString(data.html, "text/html");
  const st = parsed.querySelector("#big");
  assert.ok(st, "大 <style> 保留");
  assert.match(st.textContent, /\.flex\{display:flex\}/, ".flex 工具类规则幸存（系统根因修复）");
  assert.match(st.textContent, /h-\\\[26px\\\]\{height:26px\}/, "任意值类幸存");
  assert.ok(!parsed.querySelector("script"), "DOMPurify 仍剥 script");
  assert.ok(!parsed.querySelector("[onclick]"), "DOMPurify 仍剥 on* 事件属性");
});
