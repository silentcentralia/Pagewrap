// F36 锚点注入测试：injectHeadingAnchors——正文 h1–h6 注入稳定 id（ws-anc-N）+ 返回 heading 清单。
// 接入点在 handleCapture 消毒后的 charset pass（三模式统一）；本文件单测注入函数本身的行为契约。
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

function makeDoc(docHtml) {
  const dom = new JSDOM(docHtml, { url: "https://example.com/post/123", runScripts: "outside-only" });
  const { window } = dom;
  const messageListeners = []; // 捕获内容脚本注册的 onMessage 监听器（content-runtime.js；J3 直接驱动）
  window.HTMLElement.prototype.scrollIntoView = function () {}; // jsdom 未实现（真实浏览器恒有）
  window.chrome = { runtime: { onMessage: { addListener(fn) { messageListeners.push(fn); } }, sendMessage: async () => ({ success: false }) } };
  window.TextEncoder = TextEncoder;
  window.location.href = "https://example.com/post/123";
  vm.runInContext(src, dom.getInternalVMContext());
  return { win: window, doc: window.document, messageListeners };
}

// VM realm 里返回的对象原型与本 realm 不同（deepStrictEqual 按 prototype 判），JSON 往返成纯对象再比
const plain = (v) => JSON.parse(JSON.stringify(v));

test("A1: 无 id 的 h1–h6 按文档序注入 ws-anc-0..N，清单与 id/层级/文本一一对应", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h1>第一章</h1><p>intro</p><h2>第一节</h2><h3>小节</h3><h2>第二节</h2></body></html>`);
  const hs = plain(win.injectHeadingAnchors(doc));
  assert.deepEqual(hs, [
    { id: "ws-anc-0", level: 1, text: "第一章" },
    { id: "ws-anc-1", level: 2, text: "第一节" },
    { id: "ws-anc-2", level: 3, text: "小节" },
    { id: "ws-anc-3", level: 2, text: "第二节" },
  ]);
  // 注入的 id 真实落在 DOM 上（分享页/预览 iframe 里 getElementById 可命中）
  for (const h of hs) assert.ok(doc.getElementById(h.id), `id ${h.id} 应已注入 DOM`);
});

test("A2: 已有合法 id 的 heading 保留原 id（不破坏源页自带 TOC 锚点）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2 id="intro">Introduction</h2><h2>No ID Here</h2><h3 id="user-defined_x-9">Deep</h3></body></html>`);
  const hs = win.injectHeadingAnchors(doc);
  assert.equal(hs[0].id, "intro");
  assert.equal(hs[1].id, "ws-anc-1"); // 无 id 的仍按清单序编号（编号取清单长度，不因保留 id 产生空洞）
  assert.equal(hs[2].id, "user-defined_x-9");
  assert.ok(!doc.getElementById("ws-anc-0"), "合法 id 不应被覆盖成 ws-anc-0");
});

test("A3: 非法 id（含点号/冒号/空格）被替换为 ws-anc-N（合法白名单 ^[A-Za-z0-9_-]+$）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2 id="sec.1">A</h2><h2 id="sec:2">B</h2><h2 id="sp ace">C</h2><h2 id="ok-1">D</h2></body></html>`);
  const hs = win.injectHeadingAnchors(doc);
  assert.equal(hs[0].id, "ws-anc-0");
  assert.equal(hs[1].id, "ws-anc-1");
  assert.equal(hs[2].id, "ws-anc-2");
  assert.equal(hs[3].id, "ok-1"); // 合法的保留
  assert.ok(!doc.getElementById("sec.1")?.id || doc.getElementById("sec.1") === null, "非法 id 不应残留");
});

test("A4: 空文本标题跳过（不占编号、不进清单）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2>  </h2><h2>Real</h2><h3></h3></body></html>`);
  const hs = plain(win.injectHeadingAnchors(doc));
  assert.deepEqual(hs, [{ id: "ws-anc-0", level: 2, text: "Real" }]);
});

test("A5: 无 body / 无标题 → 空清单（selection 型无标题优雅降级）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body><p>no headings</p></body></html>`);
  assert.deepEqual(plain(win.injectHeadingAnchors(doc)), []);
  assert.deepEqual(plain(win.injectHeadingAnchors(null)), []);
  const bare = new JSDOM("<!DOCTYPE html><html><head></head></html>").window.document;
  assert.deepEqual(plain(win.injectHeadingAnchors(bare)), []);
});

test("A6: 上传 payload 不携带 headings / paragraphs（saveShare 白名单组装）", () => {
  const popupSrc = fs.readFileSync(path.join(EXT, "popup-share.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.ok(!/\{\s*\.\.\.currentCapture/.test(popupSrc), "saveShare 应按白名单构造上传对象而非整包展开 currentCapture");
  assert.ok(!/\bheadings\b/.test(popupSrc) && !/\bparagraphs\b/.test(popupSrc), "saveShare 代码中不应将 headings/paragraphs 放入上传 payload");
});

// ---- F36 迭代（2026-09-15）：面板跳转改走 live 标签页——content-anchor.js findHeadingByText ----

test("J1: findHeadingByText 按原文文本精确匹配（空白归一化），命中同文重复取文档序第一个", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2>Gate   control
theory</h2><p>x</p><h2>Gate control theory</h2><h3>其它</h3></body></html>`);
  const el = win.findHeadingByText(doc, "Gate control theory");
  assert.ok(el, "命中");
  assert.equal(el.tagName, "H2");
  assert.equal(el, doc.querySelector("h2"), "同文重复 → 文档序第一个（与注入序一致）");
});

test("J2: findHeadingByText 未命中 / 非法入参 → null（面板据此无反应，不回落预览）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body><h2>章节</h2></body></html>`);
  assert.equal(win.findHeadingByText(doc, "不存在的章节"), null, "文本不匹配 → null");
  assert.equal(win.findHeadingByText(doc, ""), null, "空文本 → null");
  assert.equal(win.findHeadingByText(doc, null), null, "非法入参 → null");
  assert.equal(win.findHeadingByText(null, "章节"), null, "无 doc → null");
});

test("J3: onMessage jumpToAnchor——命中回 ok:true；未命中回 ok:false（sync 响应，不挂异步通道）", () => {
  const { win, doc, messageListeners } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body><h2>章节一</h2></body></html>`);
  const listener = messageListeners[0];
  assert.ok(listener, "内容脚本注册了 onMessage 监听");
  let resp = null;
  const sendResponse = (r) => { resp = r; };
  const keepOpen = listener({ action: "jumpToAnchor", id: "ws-anc-0", text: "章节一" }, {}, sendResponse);
  assert.equal(keepOpen, undefined, "同步响应，不 return true");
  assert.equal(resp && resp.ok, true, "命中 → ok:true");
  assert.equal(doc.querySelector("h2").style.scrollMarginTop, "70px", "scroll-margin-top 抵 sticky 头部");

  resp = null;
  listener({ action: "jumpToAnchor", id: "ws-anc-9", text: "不存在的" }, {}, sendResponse);
  assert.equal(resp && resp.ok, false, "未命中 → ok:false");
});

// ---- F36 迭代三（2026-09-15）：锚点收集收进主内容 + 段落锚点 ws-par-N ----

test("A7: injectHeadingAnchors(doc, root) 只收 root 范围——侧栏/导航标题不进清单、不注 id（防大纲链到页面装饰）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <nav><h2>头条新闻</h2><h2>特别推荐</h2></nav>
    <main><h1>文章主标题</h1><p>第一段</p><h2>正文小节</h2><p>第二段</p></main>
    <footer><h2>热门内容</h2></footer></body></html>`);
  const root = doc.querySelector("main");
  const hs = plain(win.injectHeadingAnchors(doc, root));
  assert.deepEqual(hs, [
    { id: "ws-anc-0", level: 1, text: "文章主标题" },
    { id: "ws-anc-1", level: 2, text: "正文小节" },
  ]);
  assert.ok(!doc.getElementById("ws-anc-2"), "范围外标题不注入 ws-anc id");
  assert.equal(doc.querySelector("nav h2").getAttribute("id"), null, "侧栏标题无 id");
  // 缺省 root = body（旧行为不回归，A1 契约不变）
  const all = plain(win.injectHeadingAnchors(doc));
  assert.equal(all.length, 5, "缺省范围 = body 全部标题");
});

test("P1: injectParagraphAnchors——p/li/blockquote/pre/dd 按文档序编 ws-par-N；容器块跳过只收叶子；空文本跳过；合法 id 保留", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <p id="keep-me">保留自带 id 的段落</p><p>第二段</p>
    <ul><li>含嵌套列表的外层项<ul><li>内层列表项</li></ul></li></ul>
    <blockquote>引用块</blockquote>
    <p>   </p>
    <pre>代码块</pre></body></html>`);
  const ps = plain(win.injectParagraphAnchors(doc));
  // 叶子规则：外层 li 含内层 li → 容器不收，内层自己收（每个 id 的元素 textContent 即完整文本）
  assert.deepEqual(ps.map((p) => p.id), ["keep-me", "ws-par-1", "ws-par-2", "ws-par-3", "ws-par-4"]);
  assert.equal(ps[0].text, "保留自带 id 的段落");
  assert.equal(ps[2].text, "内层列表项", "嵌套 li 只收内层");
  assert.ok(!ps.some((p) => p.text.includes("含嵌套列表的外层项")), "容器 li 不进清单");
  assert.ok(!doc.getElementById("ws-par-5"), "空文本块不占编号");
});

test("P2: findParagraphByText——全等优先；前缀包含兜底（译文注入/剥节点漂移）；短文本不启用前缀；未命中 null", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <p>闸门理论由梅尔扎克与沃尔提出，成为疼痛医学的转折点。</p>
    <p>闸门理论由梅尔扎克与沃尔提出，成为疼痛医学的转折点。翻译组件注入的译文。</p>
    <p>短段</p></body></html>`);
  const ps = doc.querySelectorAll("p");
  assert.equal(win.findParagraphByText(doc, "闸门理论由梅尔扎克与沃尔提出，成为疼痛医学的转折点。"), ps[0], "全等 → 文档序第一个");
  assert.equal(
    win.findParagraphByText(doc, "闸门理论由梅尔扎克与沃尔提出，成为疼痛医学的转折点。翻译组件注入的译文。"),
    ps[1], "live 侧变长（注入译文）→ 前缀包含命中"
  );
  assert.equal(win.findParagraphByText(doc, "闸门"), null, "短于 12 字不启用前缀兜底（防误配；「短段」是全等命中另算）");
  assert.equal(win.findParagraphByText(doc, "完全不存在的段落内容"), null, "未命中 → null");
  // 空文本块陷阱：t="" 时 target.startsWith("") 恒真，未命中会被配到第一个空块——两侧都须 ≥12 字符
  const emptyDoc = (() => {
    const d = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
      <li></li><p>   </p><p>闸门理论由梅尔扎克与沃尔提出，成为疼痛医学的转折点。</p></body></html>`);
    return d;
  })();
  assert.equal(win.findParagraphByText(emptyDoc.doc, "与页面任何块都不匹配的长文本内容xyz"), null, "空文本块不充当万能前缀");
  assert.equal(win.findParagraphByText(doc, ""), null, "空文本 → null");
  assert.equal(win.findParagraphByText(null, "x"), null, "无 doc → null");
});

test("J4: jumpToAnchor 按 id 前缀分发——ws-par-* 走段落匹配（命中段落并滚动），ws-anc-* 走标题匹配", () => {
  const { win, doc, messageListeners } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h1>标题</h1><p>目标段落：闸门理论改变了疼痛治疗的方式。</p></body></html>`);
  const listener = messageListeners[0];
  let resp = null;
  const sendResponse = (r) => { resp = r; };
  listener({ action: "jumpToAnchor", id: "ws-par-0", text: "目标段落：闸门理论改变了疼痛治疗的方式。" }, {}, sendResponse);
  assert.equal(resp && resp.ok, true, "段落锚点命中 → ok:true");
  assert.equal(doc.querySelector("p").style.scrollMarginTop, "70px", "段落同样加 scroll-margin-top");

  resp = null;
  listener({ action: "jumpToAnchor", id: "ws-par-0", text: "与任何段落都不同的文本" }, {}, sendResponse);
  assert.equal(resp && resp.ok, false, "段落匹配不到 → ok:false（面板回落预览）");
});

// ---- F36 修复轮（2026-09-23，用户实测：面板里「大纲标题有链接但点了没反应，其下小结却能跳」）----

test("J5: findHeadingByText 容差匹配——清单「原文+译文」vs live「原文」不再恒失败（沉浸式翻译扁平化漂移）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2>How pain fibers work in the body</h2><p>x</p><h2>短标题甲乙</h2></body></html>`);
  const hs = doc.querySelectorAll("h2");
  // 根因：抓取（main/Readability 默认路径）先 flattenImmersive 把 wrap 的 shadow 子节点并入 light DOM 再序列化
  // → 锚点清单里的文本 = 原文+译文；而点跳转时读 live light DOM = 原文。两侧只有前缀关系，全等恒失败。
  assert.equal(
    win.findHeadingByText(doc, "How pain fibers work in the body【译文】痛觉纤维在体内如何工作。"),
    hs[0], "清单更长（原文+译文）→ 前缀兜底命中"
  );
  // 反方向：抓取之后译文才注入 → live 更长（段落匹配一直是这个方向，标题此前没有）
  assert.equal(win.findHeadingByText(doc, "How pain fibers work in the body"), hs[0], "全等优先仍然命中");
  // 译文被插在原文中间（非前后缀）→ 包含兜底
  assert.equal(win.findHeadingByText(doc, "痛觉纤维【译文】How pain fibers work in the body"), hs[0], "包含兜底命中");
  assert.equal(win.findHeadingByText(doc, "完全不存在的一整句标题内容xyz"), null, "未命中 → null");
  assert.equal(win.findHeadingByText(doc, "短标题甲乙"), hs[1], "短标题全等命中（不走容差）");
  assert.equal(win.findHeadingByText(doc, "短标题甲乙译"), null, "短文本（两侧 <12 字）不启用容差 → null（防误配）");
});

test("J5b: 空标题块不充当万能前缀（两侧 ≥12 字守卫；target.startsWith('') 陷阱）", () => {
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h1></h1><h2>   </h2><h2>真实的标题文本内容</h2></body></html>`);
  assert.equal(win.findHeadingByText(doc, "与任何标题都不匹配的长文本内容xyz"), null, "空块不匹配");
  assert.equal(win.findHeadingByText(doc, ""), null, "空文本 → null");
});

test("J6: jumpToAnchor 候选链 + id 优先——死锚点落到候选里第一个可解析锚点；源页自带 id 直接命中", () => {
  const { win, doc, messageListeners } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2 id="intro">How pain fibers work in the body</h2>
    <p>痛觉纤维绕过闸门直接进入大脑，这解释了幻肢痛。</p></body></html>`);
  const listener = messageListeners[0];
  const h2 = doc.querySelector("h2"), p = doc.querySelector("p");
  let resp = null;
  const sendResponse = (r) => { resp = r; };
  // ① 候选链：第一个 id 在 live 页不存在（清单外 id），第二个是段落锚点 → 落到第二个（镜像分享页向后兜底）
  listener({ action: "jumpToAnchor", id: "ws-anc-99", candidates: [
    { id: "ws-anc-99" },
    { id: "ws-par-0", text: "痛觉纤维绕过闸门直接进入大脑，这解释了幻肢痛。" },
  ] }, {}, sendResponse);
  assert.equal(resp && resp.ok, true, "候选链第二个命中 → ok:true");
  assert.equal(p.style.scrollMarginTop, "70px", "滚的是真正命中的元素");
  assert.equal(h2.style.scrollMarginTop, "", "没命中的候选不滚动");
  // ② 源页自带合法 id 的标题锚点：live 页同 id 存在 → getElementById 精确命中，不需要文本匹配
  resp = null;
  listener({ action: "jumpToAnchor", id: "intro", candidates: [{ id: "intro" }] }, {}, sendResponse);
  assert.equal(resp && resp.ok, true, "自带 id → 按 id 命中");
  assert.equal(h2.style.scrollMarginTop, "70px", "滚动该标题");
  // ③ 整条链都解析不到 → ok:false（面板无反应，不回落预览）
  resp = null;
  listener({ action: "jumpToAnchor", id: "ws-anc-99", candidates: [
    { id: "ws-anc-99" }, { id: "ws-par-9", text: "与页面任何段落都不同的长文本内容" },
  ] }, {}, sendResponse);
  assert.equal(resp && resp.ok, false, "全链失败 → ok:false");
  // ④ 旧形态（只有 id/text、无 candidates）仍兼容——面板与内容脚本版本不一致时不至于全废
  resp = null;
  listener({ action: "jumpToAnchor", id: "ws-anc-0", text: "How pain fibers work in the body" }, {}, sendResponse);
  assert.equal(resp && resp.ok, true, "单锚点旧形态兼容");
});

// ---- C-07: data.paragraphs 截断至 200 字前缀 + findBlockByText / jumpToAnchor 共享 per-jump 缓存 ----

test("P3 (C-07): injectParagraphAnchors 将超长段落截断为 200 字符前缀，且仍可通过 findParagraphByText 前缀匹配回 live 段落", () => {
  const longPara = "这是一个用于验证段落锚点截断优化的超长正文段落，前两百字足以在页面中唯一标识该段落。".repeat(15);
  assert.ok(longPara.length > 500, "前置：原始段落远超 200 字符");
  const { win, doc } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <p>${longPara}</p>
    <p>短段落原样保留。</p>
  </body></html>`);
  const ps = plain(win.injectParagraphAnchors(doc));
  assert.equal(ps.length, 2);
  assert.equal(ps[0].text.length, 200, "超长段落 text 应截断至 200 字符");
  assert.equal(ps[0].text, longPara.slice(0, 200), "截断内容为规范化前 200 字符前缀");
  assert.equal(ps[1].text, "短段落原样保留。", "短段落不受截断影响");
  // 截断后的 200 字符前缀仍能命中 live 页完整段落（pass 2 前缀匹配）
  const matched = win.findParagraphByText(doc, ps[0].text);
  assert.equal(matched, doc.querySelector("p"), "200 字截断前缀仍精准命中原段落");
});

test("J7 (C-07): jumpToAnchor 候选链共享 per-jump 缓存，同一 selector 全页仅 querySelectorAll 一次（非 N×3 次）", () => {
  const paras = Array.from({ length: 10 }, (_, i) => `<p>第${i}段正文内容，足够长以触发三级容差扫描检查。</p>`).join("");
  const { doc, messageListeners } = makeDoc(`<!DOCTYPE html><html><head><title>t</title></head><body>
    <h2>章节标题一：足够长用于容差检查</h2>
    ${paras}
  </body></html>`);
  const listener = messageListeners[0];
  const callsBySelector = new Map();
  const origQsa = doc.body.querySelectorAll.bind(doc.body);
  doc.body.querySelectorAll = (sel) => {
    callsBySelector.set(sel, (callsBySelector.get(sel) || 0) + 1);
    return origQsa(sel);
  };

  // 12 个候选（前 10 个死段落 + 1 个死标题 + 最后 1 个命中段落）
  const candidates = [];
  for (let i = 0; i < 10; i++) {
    candidates.push({ id: `ws-par-dead-${i}`, text: `完全不存在的段落候选文本编号_${i}_足够长触发三轮匹配` });
  }
  candidates.push({ id: "ws-anc-dead-0", text: "完全不存在的标题候选文本_足够长触发三轮匹配" });
  candidates.push({ id: "ws-par-9", text: "第9段正文内容，足够长以触发三级容差扫描检查。" });

  let resp = null;
  listener({ action: "jumpToAnchor", id: candidates[0].id, candidates }, {}, (r) => { resp = r; });
  assert.equal(resp && resp.ok, true, "末尾候选命中");
  const paraCalls = callsBySelector.get("p, li, blockquote, pre, dd") || 0;
  const headingCalls = callsBySelector.get("h1, h2, h3, h4, h5, h6") || 0;
  assert.equal(paraCalls, 1, `11 个段落候选只应扫描段落 selector 1 次（实测 ${paraCalls}）`);
  assert.equal(headingCalls, 1, `标题 selector 只应扫描 1 次（实测 ${headingCalls}）`);
});
