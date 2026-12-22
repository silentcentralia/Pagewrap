// worker/test/qa.test.mjs
// F37 网页问答：sanitizeQa 白名单清洗 + renderQaSection 只读渲染 + handleShare/handleView 存取链路
// + popup-render.js shareQaSection ↔ util.js renderQaSection 跨文件同源守卫（镜像 F36 守卫模式）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { renderQaSection, wrapHtmlContent } from "../src/util.js";
import { handleShare, handleView, sanitizeQa } from "../src/share.js";

// ---- sanitizeQa：白名单清洗 ----
test("sanitizeQa: 只收 {version,turns:[{q,a}]}，非法输入一律 null", () => {
  assert.equal(sanitizeQa(null), null);
  assert.equal(sanitizeQa("string"), null);
  assert.equal(sanitizeQa({}), null);
  assert.equal(sanitizeQa({ turns: "not-array" }), null);
  assert.equal(sanitizeQa([]), null, "数组形态拒绝");
});

test("sanitizeQa: q/a 逐项截断 + 空轮次丢弃 + 轮次上限 20", () => {
  const out = sanitizeQa({
    version: 1,
    turns: [
      { q: "问".repeat(3000), a: "答".repeat(30000) },   // 超长 → 截断到 2000/20000
      { q: "正常问", a: "正常答" },
      { q: "空答", a: "  " },                              // a 空白 → 整轮丢弃
      { q: "", a: "空问" },                                // q 空 → 整轮丢弃
      "not-an-object",                                     // 非对象项跳过
    ],
  });
  assert.equal(out.version, 1, "version 归一为 1");
  assert.equal(out.turns.length, 2);
  assert.equal(out.turns[0].q.length, 2000, "q 截断到 2000 字符");
  assert.equal(out.turns[0].a.length, 20000, "a 截断到 20000 字符");
  assert.equal(out.turns[1].q, "正常问");
  // 全部无效 → null（不上传）
  assert.equal(sanitizeQa({ turns: [{ q: "x", a: "" }] }), null);
  // 轮次上限
  const many = sanitizeQa({ turns: Array.from({ length: 30 }, (_, i) => ({ q: "q" + i, a: "a" + i })) });
  assert.equal(many.turns.length, 20, "轮次封顶 20");
});

// ---- renderQaSection：只读问答区渲染 ----
test("renderQaSection: 逐轮 Q（esc 纯文本）+ A（Markdown 白名单）；无效轮次/无 qaJson 不渲染", () => {
  const html = renderQaSection({ version: 1, turns: [
    { q: "问<b>加粗</b>", a: "**答** 要点" },
    { q: "空答", a: "" },
  ] });
  assert.ok(html.includes('id="web-share-qa"'), "问答区容器");
  assert.ok(html.includes("网页问答"), "栏目标题");
  assert.ok(html.includes("Q：问&lt;b&gt;加粗&lt;/b&gt;"), "问题 esc 转义（防存储型 XSS）");
  assert.ok(html.includes("<strong>答</strong>"), "回答走 Markdown 渲染");
  assert.ok(!html.includes("空答"), "无效轮次不渲染");
  assert.equal(renderQaSection(null), "", "无 qaJson 空串");
  assert.equal(renderQaSection({ turns: [] }), "", "无轮次空串");
  assert.equal(renderQaSection({ turns: [{ q: "x", a: "" }] }), "", "全无效轮次空串");
});

test("wrapHtmlContent: 两个分支都在摘要区后插入问答区", () => {
  const qa = { version: 1, turns: [{ q: "Q1", a: "A1" }] };
  const summary = { fields: { summary: "S" }, formats: { summary: "text" }, labels: { summary: "摘要" } };
  const full = wrapHtmlContent("<html><head></head><body><p>x</p></body></html>", { title: "t" }, "sid", null, renderQaSection(qa));
  assert.ok(full.includes("web-share-qa"), "完整文档分支含问答区");
  // 顺序：问答区在 <p>x</p> 正文之前（信息栏/meta/摘要/问答 → 正文）
  assert.ok(full.indexOf("web-share-qa") < full.indexOf("<p>x</p>"), "问答区插在 body 开头的壳层");
  const frag = wrapHtmlContent("<p>片段</p>", { title: "t" }, "sid", null, renderQaSection(qa));
  assert.ok(frag.includes("web-share-qa"), "片段分支含问答区");
  const none = wrapHtmlContent("<p>x</p>", { title: "t" }, "sid", null, null);
  assert.ok(!none.includes("web-share-qa"), "无问答不渲染占位");
});

// ---- handleShare / handleView 存取链路（显式开放模式） ----
function makeEnv() {
  const puts = [];
  return {
    env: { ALLOW_OPEN_MODE: "true", SHARE_BUCKET: { put: async (key, value, opts) => { puts.push({ key, value, opts }); } } },
    puts,
  };
}

test("handleShare: qaJson 白名单清洗后在写入时渲染进 R2 成品 HTML（wrapped=1）；全无效不渲染问答区", async () => {
  const { env, puts } = makeEnv();
  const res = await handleShare(
    { json: async () => ({ html: "<p>x</p>", title: "t", qaJson: { version: 1, turns: [{ q: "Q1", a: "**A1**" }, { q: "bad", a: "" }] } }), url: "https://share.example.com/" },
    env
  );
  assert.equal(res.status, 200);
  assert.equal(puts[0].opts.customMetadata.wrapped, "1");
  assert.equal(puts[0].opts.httpMetadata.contentType, "text/html; charset=utf-8");
  const storedHtml = puts[0].value;
  assert.ok(storedHtml.includes('id="web-share-qa"'), "有效轮写入时即渲染进问答区");
  assert.ok(storedHtml.includes("Q：Q1") && storedHtml.includes("<strong>A1</strong>"), "有效轮渲染正确");
  assert.ok(!storedHtml.includes("bad"), "无效轮被清洗不渲染");

  const { env: env2, puts: puts2 } = makeEnv();
  await handleShare(
    { json: async () => ({ html: "<p>x</p>", qaJson: { turns: [{ q: "x", a: "" }] } }), url: "https://share.example.com/" },
    env2
  );
  assert.ok(!puts2[0].value.includes("web-share-qa"), "全无效 → 不渲染问答区");
});

test("handleView: 历史非 wrapped R2 pageData.qaJson → 分享页渲染只读问答区（旧分享无 qaJson 零回归）", async () => {
  const makeLegacyObj = (payload) => {
    let used = false;
    const raw = JSON.stringify(payload);
    return {
      customMetadata: {},
      text: async () => {
        if (used) throw new TypeError("Body has already been used");
        used = true;
        return raw;
      }
    };
  };
  const object = makeLegacyObj({
    html: "<html><head></head><body><p>正文</p></body></html>",
    title: "t",
    url: "",
    qaJson: { version: 1, turns: [{ q: "页面讲了什么", a: "讲了 **要点**" }] }
  });
  const res = await handleView("abc1234567", { SHARE_BUCKET: { get: async () => object } }, {});
  const html = await res.text();
  assert.ok(html.includes("web-share-qa"), "问答区渲染");
  assert.ok(html.includes("页面讲了什么"), "问题渲染");
  assert.ok(html.includes("<strong>要点</strong>"), "回答 Markdown 渲染");

  const legacy = makeLegacyObj({ html: "<html><head></head><body><p>旧分享</p></body></html>", title: "t" });
  const res2 = await handleView("abc1234567", { SHARE_BUCKET: { get: async () => legacy } }, {});
  const html2 = await res2.text();
  assert.ok(!html2.includes("web-share-qa"), "旧分享无 qaJson 不渲染问答区（零回归）");
});

// ---- F37 跨文件同源守卫：popup-render.js shareQaSection（wrapped 烘焙）↔ util.js renderQaSection（非 wrapped 渲染）----
// 两镜像的 <p> 渲染细节有已知差异（popup 面板靠 CSS、worker 内联 margin），故守卫盯住**手工-authored
// 模板串**（容器/标题/问题/回答/轮次的 style 属性序列 + Q： 前缀 + 栏目名），逐值比对——
// 任一侧改样式另一侧不改会被测出（同 F36 守卫按值比对的思路）。
test("F37 跨文件守卫：问答区 authored 模板串在 popup-render.js 与 worker util.js 同源", () => {
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const extract = (src, fnName) => {
    const m = src.match(new RegExp("function " + fnName + "\\([\\s\\S]*?\\n\\}"));
    assert.ok(m, fnName + " 函数体可定位");
    return {
      styles: (m[0].match(/style="([^"]*)"/g) || []).map((s) => s.replace(/^style="|"$/g, "")),
      hasQPrefix: m[0].includes("Q："),
      hasLabel: m[0].includes("网页问答"),
      hasContainer: m[0].includes('id="web-share-qa"'),
    };
  };
  const w = extract(workerSrc, "renderQaSection");
  const p = extract(popupSrc, "shareQaSection");
  assert.deepEqual(w.styles, p.styles, "容器/标题/问题/回答/轮次的 style 属性序列逐字同源");
  assert.equal(w.hasQPrefix, p.hasQPrefix, "问题前缀 Q： 同源");
  assert.equal(w.hasLabel, p.hasLabel, "栏目名「网页问答」同源");
  assert.equal(w.hasContainer, p.hasContainer, "容器 id web-share-qa 同源");
});
