// worker/test/util-security.test.mjs
// S1 共享页存储型 XSS 收口：neutralizeExecutableSurface 在 view 时对「任意写入者」HTML 的可执行面收口
// （JSON /api/share、非 wrapped 上传、首页粘贴分享等均过此函数；wrapped 扩展产物由客户端 DOMPurify 主防）
import { test } from "node:test";
import assert from "node:assert/strict";
import { neutralizeExecutableSurface, stripExecutableScripts, htmlError } from "../src/util.js";

test("neutralizeExecutableSurface: 保留原文视觉内容", () => {
  const html = "<p>你好 <strong>world</strong> <img src=\"https://x/a.png\" alt=\"图\"></p>";
  assert.equal(neutralizeExecutableSurface(html), html, "正常文本/图片不被改动");
});

test("neutralizeExecutableSurface: 剥 <script>（含带 src 与带 JS type），保留 JSON-LD 数据脚本", () => {
  const out = neutralizeExecutableSurface(
    `<script>alert(1)</script><script src="https://x/b.js"></script>` +
    `<script type="application/ld+json">{"@type":"Article"}</script>` +
    `<script type="module">x()</script>`
  );
  assert.ok(!out.includes("alert(1)"), "内联脚本剥除");
  assert.ok(!out.includes("b.js"), "外链脚本剥除");
  const scriptTags = out.match(/<\s*script\b/g) || [];
  assert.equal(scriptTags.length, 1, "仅保留 JSON-LD 这一个数据脚本");
  assert.ok(out.includes('"@type":"Article"'), "JSON-LD 数据脚本保留");
});

test("neutralizeExecutableSurface: 剥任意标签 on* 事件处理器（非 <script> 载体）", () => {
  const out = neutralizeExecutableSurface(
    `<img src="https://x/a.png" onerror="alert(1)">` +
    `<svg><animate onbegin="alert(2)"/></svg>` +
    `<body onload="alert(3)"><p>正文</p></body>` +
    `<button onclick="doEvil()">点</button>`
  );
  assert.ok(!out.includes("onerror"), "img onerror 剥除");
  assert.ok(!out.includes("onbegin"), "svg onbegin 剥除");
  assert.ok(!out.includes("onload"), "body onload 剥除");
  assert.ok(!out.includes("onclick"), "onclick 剥除");
  assert.ok(out.includes("<img", 'img 标签本身保留') && out.includes('src="https://x/a.png"', "src 保留"));
  assert.ok(out.includes("<p>正文</p>", "正文保留"));
});

test("neutralizeExecutableSurface: 中性化 javascript:/vbscript:/执行型 data: URL，保留 data:image", () => {
  const out = neutralizeExecutableSurface(
    `<a href="javascript:alert(1)">点</a>` +
    `<a href="JAVASCRIPT:alert(2)">点2</a>` +
    `<img src="vbscript:msgbox(1)">` +
    `<a href="data:text/html,<script>alert(3)</script>">d</a>` +
    `<iframe src="javascript:alert(4)"></iframe>` +
    `<img src="data:image/png;base64,iVBORw0KGgo=">`
  );
  assert.ok(!/href="javascript:/i.test(out), "href=javascript: 清空");
  assert.ok(!/href="JAVASCRIPT:/i.test(out), "大小写敏感的 javascript: 清空");
  assert.ok(!/src="vbscript:/i.test(out), "src=vbscript: 清空");
  assert.ok(!/data:text\/html/i.test(out), "data:text/html 执行型 URL 清空");
  assert.ok(/src="data:image\/png/i.test(out), "data:image/*（内嵌 base64 图）保留");
  assert.ok(!/iframe/.test(out) || !/javascript:alert\(4\)/.test(out), "iframe javascript: 中性化");
});

test("neutralizeExecutableSurface: 剥 iframe srcdoc、<object>/<embed>/<base>", () => {
  const out = neutralizeExecutableSurface(
    `<iframe srcdoc="<script>alert(1)</script>"></iframe>` +
    `<object data="data:text/html,<script>alert(2)</script>"></object>` +
    `<embed src="https://x/e.swf">` +
    `<base href="https://evil.example/">`
  );
  assert.ok(!out.includes("srcdoc"), "iframe srcdoc 剥除");
  assert.ok(!/<\s*(?:object|embed|base)\b/i.test(out), "object/embed/base 标签移除");
});

test("neutralizeExecutableSurface: <meta http-equiv=refresh> 剥除（防分享页跳回源站）", () => {
  const out = neutralizeExecutableSurface(`<meta http-equiv="refresh" content="0;url=https://source.example">`);
  assert.ok(!/refresh/i.test(out), "meta refresh 移除");
});

test("stripExecutableScripts: 保持原签名行为（脚本+refresh），不含 on* 剥除", () => {
  const out = stripExecutableScripts(`<img onerror="alert(1)"><script>alert(1)</script>`);
  assert.ok(!/<\s*script\b/i.test(out), "<script> 元素剥除");
  assert.ok(out.includes("onerror"), "stripExecutableScripts 不剥 on*（职责分离，on* 由 neutralizeExecutableSurface 收口）");
});
// F36：大纲锚点链接（href="#ws-anc-N"）必须原样通过 neutralizeExecutableSurface
test("neutralizeExecutableSurface: fragment 链接 href=\"#ws-anc-1\" 原样存活", () => {
  const out = neutralizeExecutableSurface(`<a href="#ws-anc-1">章节一</a><h2 id="ws-anc-1">章节一</h2>`);
  assert.ok(out.includes(`href="#ws-anc-1"`), "fragment href 不被改写/剥除");
  assert.ok(out.includes(`id="ws-anc-1"`), "heading 的 id 属性保留");
});

test("stripExecutableScripts: 拦截 data-type 伪装与含空白闭合标签的 <script>", () => {
  const out = stripExecutableScripts(
    `<script data-type="application/json">evil1()</script>` +
    `<script>evil2()</script   >` +
    `<script type="application/ld+json">{"ok":true}</script>`
  );
  assert.ok(!out.includes("evil1"), "data-type 不得被误判为数据脚本 type");
  assert.ok(!out.includes("evil2"), "含空白的 </script > 同样剥除");
  assert.ok(out.includes('{"ok":true}'), "合法 JSON-LD 保留");
});

test("neutralizeExecutableSurface: 修复绕过（斜杠/无空格事件属性、空白与实体编码协议、SVG data URL、formaction），且不误伤 URL 参数", () => {
  const out = neutralizeExecutableSurface(
    `<img/onerror="a()"><img src="x"onerror="b()">` +
    `<a href="  javascript:c()">1</a>` +
    `<a href="&#x6a;avascript:d()">2</a>` +
    `<img src="data:image/svg+xml;base64,PHN2Zz4=">` +
    `<button formaction="javascript:e()">go</button>` +
    `<a href="https://example.com/path/online=1?on=2">正常链接</a>`
  );
  assert.ok(!/onerror/i.test(out), "斜杠与紧贴引号的 onerror 均被剥除");
  assert.ok(!/javascript:/i.test(out) && !/&#x6a;/i.test(out), "空白与实体编码 javascript: 均被中性化");
  assert.ok(!/image\/svg\+xml/i.test(out), "data:image/svg+xml 被中性化");
  assert.ok(!/formaction="javascript/i.test(out), "formaction 执行型 URL 被中性化");
  assert.ok(out.includes('href="https://example.com/path/online=1?on=2"'), "正常 URL 中的 /online=1 查询串不得被误伤");
});

test("htmlError: 错误信息经 HTML 转义防注入", () => {
  const page = htmlError(`<img src=x onerror="alert(1)">`);
  assert.ok(!page.includes('<img src=x'), "原始标签不得直出");
  assert.ok(page.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'), "包含转义后实体");
});
