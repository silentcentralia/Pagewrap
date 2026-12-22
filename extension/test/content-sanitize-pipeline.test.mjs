// C-01 性能与安全边界测试：
//  - S1: isTrustedRasterDataUrl 严格白名单（仅允许位图 base64，严禁 image/svg+xml 与注入字符）；
//  - S2: sanitizeCapturedHtml(html) 字符串接口契约保持不变（消毒、回填、fail-closed）；
//  - S3: 消毒期新内嵌位图暂存安全边界——新拉取位图绕过 DOMPurify 大字符串扫描但 on* 仍被剥，
//        页面原有 data: URL（含 svg/html/png）与新拉取 SVG 绝不暂存、完整接受 DOMPurify 净化；
//  - S4: 全页抓取管线解析/序列化次数收口——handleCapture('full', true) 全文档 parseFromString=1、
//        <html> outerHTML=2（首次读 live 复用于 createBudget + 末尾唯一一次序列化）；
//  - S5: captureFullPage 直接调用兼容旧契约 + returnDoc 模式零额外序列化；
//  - S6: sanitizeCapturedDocument 防御纵深（拒绝伪造 SVG/跨文档 trustedAssets，绝不触碰 live document）；
//  - S7: captureMainContent 回落 captureFullPage 时同样走内存 Document 管线且不泄漏临时字段。
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import createDOMPurify from "dompurify";
import { concatGroupSource } from "./setup.mjs";

const src = concatGroupSource("content");

function makeWindow(docHtml, { withPurify = true, fetch: fetchImpl } = {}) {
  const dom = new JSDOM(docHtml, {
    url: "https://example.com/post/123",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: async () => ({ success: false }),
    },
  };
  window.TextEncoder = TextEncoder;
  window.location.href = "https://example.com/post/123";
  if (fetchImpl) window.fetch = fetchImpl;
  vm.runInContext(src, dom.getInternalVMContext());
  if (withPurify) window.DOMPurify = createDOMPurify(window);
  return { dom, window };
}

test("S1: isTrustedRasterDataUrl 仅放行合规非 SVG 位图 base64，严拒 svg+xml 与注入字符", () => {
  const { dom, window: win } = makeWindow("<!DOCTYPE html><html><body></body></html>");
  try {
    for (const ok of [
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/jpeg;base64,/9j/4AAQ",
      "data:image/jpg;base64,/9j/4AAQ",
      "data:image/gif;base64,R0lGODlh",
      "data:image/webp;base64,UklGRg==",
      "data:image/avif;base64,AAAAIGZ0eXA=",
      "data:image/bmp;base64,Qk0=",
      "data:image/x-icon;base64,AAABAAE=",
      "data:image/vnd.microsoft.icon;base64,AAABAAE=",
      "DATA:IMAGE/PNG;BASE64,QUFB",
    ]) {
      assert.equal(win.isTrustedRasterDataUrl(ok), true, `应放行合法位图: ${ok}`);
    }
    for (const bad of [
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "data:application/javascript;base64,YWxlcnQoMSk=",
      "data:application/octet-stream;base64,QUFB",
      "data:image/png;charset=utf-8;base64,QUFB",
      'data:image/png;base64,QUFB" onerror="alert(1)',
      "data:image/png;base64,QUFB);background:url(javascript:alert(1)",
      "data:image/png;base64,QUFB\nQUFB",
      "data:image/png;base64,",
      "https://cdn.example.com/a.png",
      "",
      null,
      undefined,
    ]) {
      assert.equal(win.isTrustedRasterDataUrl(bad), false, `应拒绝非安全位图: ${bad}`);
    }
  } finally {
    dom.window.close();
  }
});

test("S2: sanitizeCapturedHtml(html) 字符串接口保持完整兼容（消毒 + style 保真 + fail-closed）", () => {
  const { dom, window: win } = makeWindow("<!DOCTYPE html><html><body></body></html>");
  try {
    assert.equal(win.sanitizeCapturedHtml(""), "");
    assert.equal(win.sanitizeCapturedHtml(null), null);

    const raw = `<html><head><style>.k{color:blue}</style></head><body>
      <script>evil()</script>
      <p onclick="x()">安全正文</p>
      <a href="javascript:alert(1)">bad</a>
      <iframe src="https://www.youtube.com/embed/abc" allowfullscreen></iframe>
      <iframe src="data:image/svg+xml;base64,PHN2Zz4="></iframe>
      <iframe src="http://insecure.example/x"></iframe>
      <img src="data:image/png;base64,QUFB" onerror="boom()">
    </body></html>`;
    const cleaned = win.sanitizeCapturedHtml(raw);
    assert.ok(cleaned.includes(".k{color:blue}"), "保留 <style>");
    assert.ok(cleaned.includes("安全正文"), "保留正文");
    assert.ok(!/<script/i.test(cleaned), "剥 <script>");
    assert.ok(!/onclick|onerror/i.test(cleaned), "剥 on* 事件属性");
    assert.ok(!/javascript:/i.test(cleaned), "剥 javascript: URL");
    assert.ok(cleaned.includes("youtube.com/embed/abc"), "保留 https iframe");
    assert.ok(!/data:image\/svg\+xml/i.test(cleaned), "剥 data:image/svg+xml iframe");
    assert.ok(!/insecure\.example/i.test(cleaned), "剥 http: iframe");
    assert.ok(!/data-ws-[sib]-/.test(cleaned), "不泄漏临时标记属性");

    // fail-closed
    const orig = win.DOMPurify.sanitize;
    win.DOMPurify.sanitize = () => { throw new Error("boom"); };
    try {
      assert.throws(() => win.sanitizeCapturedHtml("<p>x</p>"), /消毒失败/);
    } finally {
      win.DOMPurify.sanitize = orig;
    }
  } finally {
    dom.window.close();
  }
});

test("S3: 消毒期位图暂存安全边界——新内嵌位图经暂存免扫描、原有 data: 与新 SVG 完整过 DOMPurify", async () => {
  const FRESH_PNG_B64 = Buffer.from("FRESH_PNG_PAYLOAD_BYTES_1234567890").toString("base64");
  const FRESH_WEBP_B64 = Buffer.from("FRESH_WEBP_BG_PAYLOAD_BYTES_987654").toString("base64");
  const FRESH_PNG2_B64 = Buffer.from("FRESH_PNG2_MIXED_BG_BYTES_55555555").toString("base64");
  const FRESH_SVG_B64 = Buffer.from("<svg onload=alert(1)></svg>").toString("base64");
  const PRE_PNG_B64 = Buffer.from("PREEXISTING_PNG_MUST_NOT_STASH").toString("base64");
  const PRE_SVG_B64 = Buffer.from("<svg onload=alert('pre')></svg>").toString("base64");
  const PRE_HTML_RAW = "data:text/html,<script>alert(1)</script>";

  const html = `<!DOCTYPE html><html><head><title>SecTest</title><style>.ok{color:red}</style></head><body>
    <article>
      <h1>安全测试标题</h1>
      <p>第一段正文内容足够长以供锚点注入与主内容定位。</p>
      <img id="fresh-png" src="https://cdn.example.com/photo.png" onerror="alert('fresh')">
      <img id="fresh-svg" src="https://cdn.example.com/icon.svg" onerror="alert('fsvg')">
      <img id="pre-png" src="data:image/png;base64,${PRE_PNG_B64}" onerror="alert('prepng')">
      <img id="pre-svg" src="data:image/svg+xml;base64,${PRE_SVG_B64}" onerror="alert('presvg')">
      <img id="pre-html" src="${PRE_HTML_RAW}" onerror="alert('prehtml')">
      <img id="pre-js" src="javascript:alert(1)" onerror="alert('prejs')">
      <a id="pre-svg-link" href="data:image/svg+xml;base64,${PRE_SVG_B64}">bad link</a>
      <iframe id="pre-svg-iframe" src="data:image/svg+xml;base64,${PRE_SVG_B64}"></iframe>
      <div id="bg-fresh" style="background-image:url('https://cdn.example.com/bg.webp')" onclick="evil()">bg</div>
      <div id="bg-mixed" style="background-image:url('data:image/svg+xml;base64,${PRE_SVG_B64}'), url('https://cdn.example.com/bg2.png')">mixed</div>
      <script>window.pwned = true;</script>
    </article>
  </body></html>`;

  const { dom, window: win } = makeWindow(html);
  // jsdom 下确保 Blob/FileReader 使用同 realm 构造
  win.fetch = async (url) => {
    const map = {
      "https://cdn.example.com/photo.png": { bytes: "FRESH_PNG_PAYLOAD_BYTES_1234567890", type: "image/png" },
      "https://cdn.example.com/icon.svg": { bytes: "<svg onload=alert(1)></svg>", type: "image/svg+xml" },
      "https://cdn.example.com/bg.webp": { bytes: "FRESH_WEBP_BG_PAYLOAD_BYTES_987654", type: "image/webp" },
      "https://cdn.example.com/bg2.png": { bytes: "FRESH_PNG2_MIXED_BG_BYTES_55555555", type: "image/png" },
    };
    const hit = map[String(url)];
    if (!hit) return { ok: false, status: 404, headers: { get: () => null }, blob: async () => new win.Blob() };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new win.Blob([hit.bytes], { type: hit.type }),
    };
  };

  try {
    // 监听喂给 DOMPurify.sanitize 的输入，验证暂存边界
    const origSanitize = win.DOMPurify.sanitize.bind(win.DOMPurify);
    let seenDirtyType = null;
    let seenDirtyHtml = "";
    win.DOMPurify.sanitize = function (dirty, cfg) {
      seenDirtyType = typeof dirty === "string" ? "string" : (dirty && dirty.nodeType);
      seenDirtyHtml = typeof dirty === "string" ? dirty : (dirty && dirty.outerHTML) || "";
      return origSanitize(dirty, cfg);
    };

    const data = await win.handleCapture("full", true);

    // 1) 验证喂给 DOMPurify 的是 DOM 节点而非整页字符串，且新内嵌位图已被暂存
    assert.equal(seenDirtyType, 1, "应直接把 doc.documentElement 传给 DOMPurify（不先序列化为字符串）");
    assert.ok(!seenDirtyHtml.includes(FRESH_PNG_B64), "新内嵌 PNG 必须在进 DOMPurify 前暂存");
    assert.ok(!seenDirtyHtml.includes(FRESH_WEBP_B64), "新内嵌 inline bg WebP 必须在进 DOMPurify 前暂存");
    assert.ok(!seenDirtyHtml.includes(FRESH_PNG2_B64), "混合 inline bg 中的新内嵌 PNG 必须暂存");

    // 2) 安全不变量：页面原有 data: URL 与新拉取的 SVG 绝不得绕过 DOMPurify
    assert.ok(seenDirtyHtml.includes(FRESH_SVG_B64), "新拉取的 image/svg+xml 不得暂存，必须完整进 DOMPurify");
    assert.ok(seenDirtyHtml.includes(PRE_PNG_B64), "页面原有的 data:image/png 不得暂存，必须完整进 DOMPurify");
    assert.ok(seenDirtyHtml.includes(PRE_SVG_B64), "页面原有的 data:image/svg+xml 不得暂存，必须完整进 DOMPurify");
    assert.ok(seenDirtyHtml.includes("data:text/html"), "页面原有的 data:text/html 不得暂存，必须完整进 DOMPurify");

    // 3) 验证最终输出：新内嵌位图已完整回填、危险内容被彻底剥除、无临时标记残留
    assert.match(data.html, /^<!DOCTYPE html>/, "带 doctype");
    assert.equal("doc" in data, false, "不向消息通道泄漏 Document");
    assert.equal("trustedAssets" in data, false, "不向消息通道泄漏 trustedAssets");
    assert.ok(!/data-ws-[sib]-/.test(data.html), "不残留任何临时占位属性");
    assert.ok(!/#ws-bg-/.test(data.html), "不残留任何背景图占位 token");
    assert.ok(!/<script/i.test(data.html), "脚本已剥");
    assert.ok(!/onerror|onclick/i.test(data.html), "所有 on* 属性（含暂存 img 与 bg 容器）均被 DOMPurify 剥除");

    const parsed = new win.DOMParser().parseFromString(data.html, "text/html");
    assert.equal(parsed.querySelector("#fresh-png").getAttribute("src"), `data:image/png;base64,${FRESH_PNG_B64}`, "新内嵌 PNG 完整回填");
    assert.equal(parsed.querySelector("#fresh-png").getAttribute("onerror"), null, "新内嵌 PNG 上的 onerror 仍被剥除");
    assert.ok(parsed.querySelector("#bg-fresh").getAttribute("style").includes(`url("data:image/webp;base64,${FRESH_WEBP_B64}")`), "新内嵌 inline bg WebP 完整回填");
    assert.equal(parsed.querySelector("#bg-fresh").getAttribute("onclick"), null, "bg 容器 onclick 仍被剥除");
    assert.ok(parsed.querySelector("#bg-mixed").getAttribute("style").includes(`url("data:image/png;base64,${FRESH_PNG2_B64}")`), "混合 bg 中新内嵌 PNG 完整回填");
    assert.equal(parsed.querySelector("#pre-html").getAttribute("src"), null, "原有危险 data:text/html src 被 DOMPurify 剥除");
    assert.equal(parsed.querySelector("#pre-js").getAttribute("src"), null, "原有危险 javascript: src 被 DOMPurify 剥除");
    assert.equal(parsed.querySelector("#pre-svg-link").getAttribute("href"), null, "原有危险 data:image/svg+xml a[href] 被 DOMPurify 剥除");
    assert.equal(parsed.querySelector("#pre-svg-iframe"), null, "原有危险 data:image/svg+xml iframe 被剥除");
    assert.equal(parsed.querySelector("meta[charset]")?.getAttribute("charset"), "UTF-8", "已补 UTF-8 charset");
    assert.ok(Array.isArray(data.headings) && data.headings.length >= 1, "已注入标题锚点");
    assert.ok(Array.isArray(data.paragraphs) && data.paragraphs.length >= 1, "已注入段落锚点");
    assert.ok(data.meta && data.meta.title === "SecTest", "已附带元数据");
  } finally {
    dom.window.close();
  }
});

test("S4: C-01 消除多轮全页解析/序列化风暴——full 模式仅 1 次全页 parseFromString、2 次 <html> outerHTML", async () => {
  const html = `<!DOCTYPE html><html><head><title>PerfPage</title><style>.box{color:#111}</style></head><body>
    <main>
      <h1>性能优化测试</h1>
      <p>第一段正文文本，用于锚点与主内容定位验证。</p>
      <p>第二段正文文本，保证正文块足够长，能被识别为主内容区。</p>
      <p>第三段正文文本，继续补充内容长度与结构完整性。</p>
      <img src="https://cdn.example.com/a.png">
      <div style="background-image:url('https://cdn.example.com/b.png')">card</div>
    </main>
  </body></html>`;

  const { dom, window: win } = makeWindow(html);
  win.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    blob: async () => new win.Blob(["PNGDATA"], { type: "image/png" }),
  });

  try {
    let fullDocParses = 0;
    const origParse = win.DOMParser.prototype.parseFromString;
    win.DOMParser.prototype.parseFromString = function (str, type) {
      // 排除 DOMPurify 内部初始化空文档的 7 字节 '<!---->'
      if (typeof str === "string" && str !== "<!---->" && str.length > 20) fullDocParses++;
      return origParse.call(this, str, type);
    };

    let htmlOuterReads = 0;
    const outerDesc = Object.getOwnPropertyDescriptor(win.Element.prototype, "outerHTML");
    Object.defineProperty(win.Element.prototype, "outerHTML", {
      configurable: true,
      get() {
        if (this.tagName === "HTML") htmlOuterReads++;
        return outerDesc.get.call(this);
      },
      set(v) { return outerDesc.set.call(this, v); },
    });

    try {
      const data = await win.handleCapture("full", true);
      assert.equal(fullDocParses, 1, "全页模式仅应执行 1 次全文档 DOMParser.parseFromString（原为 5 次）");
      assert.equal(htmlOuterReads, 2, "全页模式仅应执行 2 次 <html> outerHTML：首读 live + 末尾唯一终版序列化（原为 7 次）");
      assert.match(data.html, /^<!DOCTYPE html>/);
      assert.ok(data.html.includes("data:image/png;base64,"), "图片成功内嵌");
      assert.ok(data.html.includes('charset="UTF-8"'), "已补 charset");
      assert.ok(data.html.includes('id="ws-anc-0"'), "已注标题锚点");
      assert.ok(data.html.includes('id="ws-par-0"'), "已注段落锚点");
      assert.equal(data.meta.title, "PerfPage");
    } finally {
      win.DOMParser.prototype.parseFromString = origParse;
      Object.defineProperty(win.Element.prototype, "outerHTML", outerDesc);
    }
  } finally {
    dom.window.close();
  }
});

test("S5: captureFullPage 复用首次 outerHTML（createBudget 不再二次序列化）且兼容直接调用与 returnDoc 模式", async () => {
  const html = `<!DOCTYPE html><html><head><title>Reuse</title></head><body><p>hello</p></body></html>`;
  const { dom, window: win } = makeWindow(html);
  try {
    let htmlOuterReads = 0;
    const outerDesc = Object.getOwnPropertyDescriptor(win.Element.prototype, "outerHTML");
    Object.defineProperty(win.Element.prototype, "outerHTML", {
      configurable: true,
      get() {
        if (this.tagName === "HTML") htmlOuterReads++;
        return outerDesc.get.call(this);
      },
      set(v) { return outerDesc.set.call(this, v); },
    });
    try {
      // returnDoc 模式：只读 1 次 live outerHTML，clone 零序列化
      const docRes = await win.captureFullPage(false, { returnDoc: true });
      assert.equal(htmlOuterReads, 1, "returnDoc 模式仅读 1 次 live outerHTML");
      assert.equal(docRes.doc.nodeType, 9, "返回内存 Document");
      assert.equal(docRes.html, undefined, "returnDoc 模式不提前序列化 html");

      // 直接调用默认模式：读 1 次 live + 1 次返回 html（共 2 次，不再为 createBudget 额外序列化第 3 次）
      htmlOuterReads = 0;
      const htmlRes = await win.captureFullPage(false);
      assert.equal(htmlOuterReads, 2, "默认模式仅 2 次 outerHTML（复用 live rawHtml 算 budget）");
      assert.ok(typeof htmlRes.html === "string" && htmlRes.html.includes("hello"));
    } finally {
      Object.defineProperty(win.Element.prototype, "outerHTML", outerDesc);
    }
  } finally {
    dom.window.close();
  }
});

test("S6: sanitizeCapturedDocument 防御纵深——拒绝伪造 SVG/跨文档登记项且绝不修改 live document", () => {
  const { dom, window: win } = makeWindow("<!DOCTYPE html><html><head><title>Live</title></head><body><p id='live'>keep</p></body></html>");
  try {
    const svgUrl = "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+";
    const doc = new win.DOMParser().parseFromString(
      `<!DOCTYPE html><html><body><img id="x" src="${svgUrl}" onerror="evil()"><div id="y" style='background-image:url("${svgUrl}")'></div></body></html>`,
      "text/html"
    );
    const otherDoc = new win.DOMParser().parseFromString(`<html><body><img src="data:image/png;base64,QUFB"></body></html>`, "text/html");
    const forged = {
      imgEls: new Map([
        [doc.querySelector("#x"), svgUrl],
        [otherDoc.querySelector("img"), "data:image/png;base64,QUFB"],
      ]),
      styleUrls: new Map([
        [doc.querySelector("#y"), new Set([svgUrl])],
      ]),
    };

    const origSanitize = win.DOMPurify.sanitize.bind(win.DOMPurify);
    let dirtySeen = "";
    win.DOMPurify.sanitize = (dirty, cfg) => {
      dirtySeen = dirty.outerHTML;
      return origSanitize(dirty, cfg);
    };
    const cdoc = win.sanitizeCapturedDocument(doc, forged);
    assert.ok(dirtySeen.includes(svgUrl), "伪造登记的 SVG data URL 仍被拒绝暂存，完整进 DOMPurify");
    assert.equal(cdoc.querySelector("#x").getAttribute("onerror"), null, "onerror 被剥除");
    assert.notEqual(cdoc, win.document, "返回的 cdoc 必须是独立文档，绝非 live document");
    assert.equal(win.document.querySelector("#live")?.textContent, "keep", "live document 完全未被触碰");
  } finally {
    dom.window.close();
  }
});

test("S7: captureMainContent 回落 captureFullPage 时正确走 Document 路径并清理临时字段", async () => {
  const { dom, window: win } = makeWindow(
    `<!DOCTYPE html><html><head><title>Fallback</title></head><body><h1>回落测试</h1><img src="https://cdn.example.com/fb.png"><script>bad()</script></body></html>`
  );
  win.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    blob: async () => new win.Blob(["FB_PNG"], { type: "image/png" }),
  });
  win.extractArticleContent = () => null;
  try {
    const data = await win.handleCapture("main", true, "custom");
    assert.match(data.html, /^<!DOCTYPE html>/);
    assert.ok(data.html.includes("data:image/png;base64,"), "回落全页仍内嵌图片");
    assert.ok(!/<script/i.test(data.html), "脚本已消毒");
    assert.equal("doc" in data, false, "无 doc 泄漏");
    assert.equal("trustedAssets" in data, false, "无 trustedAssets 泄漏");
    assert.ok(data.meta && data.meta.title === "Fallback");
  } finally {
    dom.window.close();
  }
});
