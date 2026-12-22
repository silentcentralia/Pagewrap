// 提取：Readability 主内容路径 + DOMPurify 源头全消毒 + 算法切换（默认 Readability）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { makeEnv, loadOptions, readExtFile, concatGroupSource } from "./setup.mjs";

const require = createRequire(import.meta.url);
const EXT = path.resolve(new URL(".", import.meta.url).pathname, "..");

// F51：内容脚本已按域拆成多个文件，源码 = modules.json 里 content 组的自有脚本按序拼接
// （与真实 content_scripts 注入顺序一致；vendor 由 harness.exclude 排除，测试自行注入桩）
const src = concatGroupSource("content");
// 与构建/浏览器一致：直接加载 vendor 里的 Readability（CommonJS 出口），DOMPurify 用官方 createDOMPurify
const Readability = require(path.join(EXT, "vendor", "readability", "Readability.js"));
const createDOMPurify = require("dompurify");

function makeWindow(docHtml, { noReadability = false } = {}) {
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
  // 与 content script 运行期一致：Readability 库在内容脚本之前注入、作为全局可用（typeof 守卫在缺失时不报错）
  if (!noReadability) window.Readability = Readability;
  window.DOMPurify = createDOMPurify(window);
  return window;
}

// 可读页 fixture（篇幅足以让 Readability 判定为文章并跨过 charThreshold）
const ARTICLE = `<!DOCTYPE html><html><head><title>被骗心理学（测试）</title></head><body>
<nav>menu home about contact links that are not the article</nav>
<div class="ads">sponsored content that should be discarded</div>
<article id="post">
  <h1>一篇文章寄给 AI 之后</h1>
  <p>In a world filled with scams, being wary makes perfect sense. But health, trust and decision-making can suffer when the fear of getting conned goes too far. This is the opening of the article we want to extract, with several complete sentences to establish authenticity.</p>
  <p>Which would make you feel worse — losing a hundred dollars to a pickpocket on a busy street, or donating a hundred dollars to charity only to find out it was a scam? For many people it is the latter, and being cheated by someone you decided to trust is distinctly infuriating.</p>
  <p>Getting suckered triggers strong emotions, and not only fury. Researchers studying cybercrimes have documented an array of effects on the mental and physical health of victims of scams, from stress and sleepless nights to financial ruin.</p>
</article>
<footer>footer unrelated to the article body</footer>
</body></html>`;

test("R1: captureMainContentReadability 在可读页提取出文章 HTML + 清洗后 textContent", async () => {
  const win = makeWindow(ARTICLE);
  const d = await win.captureMainContentReadability(false);
  assert.ok(d, "可读页应返回文章");
  assert.ok(d.html, "文章应含 HTML");
  assert.ok(d.html.includes("一篇文章寄给 AI 之后"), "标题应进入文章 HTML");
  assert.match(d.html, /<style/i, "阅读外壳应保留内联样式");
  assert.ok(d.textContent && d.textContent.trim().length > 30, "应带清洗后的 textContent（供摘要）");
  // 与正文无关的导航/广告不应污染阅读文本
  assert.ok(!/Sponsored/.test(d.html), "非正文内容不应进入文章");
});

test("R2: Readability 库缺失 → captureMainContentReadability 返回 null，handleCapture 回落自研仍产出 HTML", async () => {
  const win = makeWindow(ARTICLE, { noReadability: true });
  const direct = await win.captureMainContentReadability(false);
  assert.equal(direct, null, "库缺失时该路径应短路为 null");
  const d = await win.handleCapture("main", false, "readability");
  assert.ok(d && d.html, "method=readability 且库缺失时仍回落自研路径产出 HTML");
  assert.ok(d.text && d.text.trim().length > 20, "回退路径仍带正文 text");
});

test("P1: sanitizeCapturedHtml 剥代码执行面（on* / script / http & data iframe / srcdoc / javascript:）但保留结构、内联 CSS、任意 https iframe", () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><title>x</title></head><body><p>t</p></body></html>`);
  const raw = `<html><head><style>.x{color:red}</style></head><body>
<p onclick="alert(1)">hi</p>
<p onerror="pwn()">e</p>
<script>bad()</script>
<a href="javascript:void(0)">js</a>
<iframe src="http://evil"></iframe>
<iframe src="https://www.youtube.com/embed/x" allowfullscreen></iframe>
<iframe srcdoc="&lt;script&gt;pwn()&lt;/script&gt;" src="https://stream.example/v"></iframe>
<iframe src="data:text/html,hi"></iframe>
<img src="data:image/png;base64,xx" onerror="x()">
</body></html>`;
  const html = win.sanitizeCapturedHtml(raw);
  assert.ok(html.includes("hi"), "正文文字保留");
  assert.ok(!/onclick/i.test(html), "剥 onclick 事件属性");
  assert.ok(!/onerror/i.test(html), "剥 onerror 事件属性");
  assert.ok(!/<script/i.test(html), "剥脚本");
  assert.ok(!/javascript:/i.test(html), "剥 javascript: URL");
  assert.ok(!/src="http:\/\/evil"/i.test(html), "剥 http: iframe（任 https 策略下非 https 仍删）");
  assert.ok(!/<iframe[^>]*src="data:/i.test(html), "剥 data: iframe");
  assert.ok(!/srcdoc/i.test(html), "剥 srcdoc（可内联脚本的 XSS 载体）");
  assert.match(html, /<iframe[^>]*youtube\.com\/embed\/x/, "保留任意 https iframe（视频嵌入）");
  assert.match(html, /<style/i, "保留内联 <style>（自包含 CSS 关键）");
});

test("P1b: sanitizeCapturedHtml iframe 策略——https iframe（含协议相对）保留 / http·无 src·about:blank·javascript 剥", () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><title>x</title></head><body></body></html>`);
  const raw = `<body>
<iframe src="https://customer-a1b2c3d4.cloudflarestream.com/abc/iframe"></iframe>
<iframe src="//proto.example/x"></iframe>
<iframe></iframe>
<iframe src="http://evil"></iframe>
<iframe src="about:blank"></iframe>
<iframe src="javascript:void(0)"></iframe>
</body>`;
  const html = win.sanitizeCapturedHtml(raw);
  assert.match(html, /customer-a1b2c3d4\.cloudflarestream\.com/, "任意 https 视频 iframe 保留");
  assert.match(html, /\/\/proto\.example/, "协议相对 src（在 https 页解析为 https）保留");
  assert.equal((html.match(/<iframe\b/g) || []).length, 2, "仅保留 2 个 https iframe（cs + 协议相对）");
  assert.ok(!/<iframe[^>]*http:\/\/evil/.test(html), "剥 http: iframe");
  assert.ok(!/about:blank/.test(html), "剥 about:blank");
  assert.ok(!/javascript:/.test(html), "剥 javascript: src");
  assert.ok(!/<iframe(?![^>]*\bsrc\s*=)/.test(html), "剥所有无 src 的 iframe");
});

test("P1c: sanitizeCapturedHtml <style> 安全回填（不泄露临时属性、防异命名空间/闭合标签逃逸）且异常 fail-closed", () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><title>x</title></head><body></body></html>`);
  const raw = `<html><head><style>.ok{color:green}</style></head><body><svg><style>&lt;/style&gt;&lt;img src=x onerror=alert(1)&gt;</style></svg><p>hi</p></body></html>`;
  const html = win.sanitizeCapturedHtml(raw);
  assert.ok(html.includes(".ok{color:green}"), "正常 HTML <style> 样式保留");
  assert.ok(!/data-ws-s/.test(html), "回填后不残留临时标记属性");
  assert.ok(!/<img[^>]*onerror/i.test(html), "svg 内恶意样式不得逃逸成可执行标签");

  // fail-closed：DOMPurify 抛异常时不得放行原始未消毒 HTML
  const orig = win.DOMPurify.sanitize;
  win.DOMPurify.sanitize = () => { throw new Error("boom"); };
  try {
    assert.throws(() => win.sanitizeCapturedHtml("<script>alert(1)</script><p>x</p>"), /消毒失败/);
  } finally {
    win.DOMPurify.sanitize = orig;
  }
});

test("H3: handleCapture('main', …) 默认 Readability 路径产出净化后文章 + 正文 text", async () => {
  const win = makeWindow(ARTICLE);
  const d = await win.handleCapture("main", false, "readability");
  assert.ok(d && d.html, "应产出 HTML");
  assert.ok(d.text && d.text.trim().length > 20, "摘要正文 text 非空");
  assert.ok(!/<script/i.test(d.html), "返回的 html 已被源头消毒");
  assert.equal(d.meta && typeof d.meta === "object", true, "带元数据");
});

test("H4: method='custom' 走自研路径（extractArticleContent），不碰 Readability", async () => {
  const win = makeWindow(ARTICLE);
  const d = await win.handleCapture("main", false, "custom");
  assert.ok(d && d.html, "自研路径应产出 HTML");
  assert.ok(d.text && d.text.trim().length > 20, "正文 text 非空");
});

test("O1: 设置页默认 Readability，切换 custom 即时写入 storage.local", async () => {
  const env = makeEnv({ htmlText: readExtFile("options.html"), storage: {} });
  loadOptions(env);
  env.window.document.dispatchEvent(new env.window.Event("DOMContentLoaded"));
  await new Promise((r) => setTimeout(r, 0));
  const sel = env.window.document.getElementById("extractionMethod");
  assert.equal(sel.value, "readability", "默认 Readability");
  sel.value = "custom";
  sel.dispatchEvent(new env.window.Event("change"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.storageMap.get("extractionMethod"), "custom", "切换即落库");
});