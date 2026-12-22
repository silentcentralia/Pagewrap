// 内容脚本抓取行为测试：extractMetadata（content-meta.js）/ 主内容 shadow flatten / 双语快照移除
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

function makeWindow(bodyHtml, { lang = "zh-CN" } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html lang="${lang}"><head>${bodyHtml}</head><body><p>正文</p></body></html>`, {
    url: "https://example.com/post/123", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const { window } = dom;
  // content-runtime.js 顶层注册 chrome.runtime.onMessage —— 运行源码前注入 chrome 桩
  window.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ success: false }) } };
  window.TextEncoder = TextEncoder; // jsdom 无 TextEncoder，注入 Node 全局实现供 createBudget 记账
  window.location.href = "https://example.com/post/123"; // jsdom URL 固定
  vm.runInContext(src, dom.getInternalVMContext());
  return window;
}

test("extractMetadata: OG/meta/JSON-LD 数据源与优先级回退", () => {
  const win = makeWindow(`
    <meta name="author" content="作者甲">
    <meta name="description" content="描述甲">
    <meta property="article:published_time" content="2026-01-01">
    <meta property="og:site_name" content="示例站">
    <meta property="og:image" content="https://img/x.png">
    <script type="application/ld+json">{"@type":"Article","author":{"name":"LD作者"},"datePublished":"2026-02-02"}</script>`);
  const m = win.extractMetadata();
  assert.equal(m.author, "作者甲", "meta[name=author] 优先于 JSON-LD");
  assert.equal(m.description, "描述甲");
  assert.equal(m.published, "2026-01-01", "article:published_time 优先于 JSON-LD datePublished");
  assert.equal(m.site, "示例站");
  assert.equal(m.image, "https://img/x.png");
  assert.equal(m.language, "zh-CN");
  assert.equal(m.title, "example.com", "无 <title> 时回退 hostname");
  assert.match(m.capturedAt, /^\d{4}-\d{2}-\d{2}T/, "capturedAt 为 ISO");
});

test("extractMetadata: JSON-LD 兜底 + 缺失留空", () => {
  const win = makeWindow(`<script type="application/ld+json">{"@type":"NewsArticle","author":{"name":"LD作者"},"description":"LD描述","datePublished":"2026-02-02"}</script>`);
  const m = win.extractMetadata();
  assert.equal(m.author, "LD作者");
  assert.equal(m.description, "LD描述");
  assert.equal(m.published, "2026-02-02");
  assert.equal(m.site, "example.com", "无 og:site_name → hostname");
});

test("handleCapture: 所有模式返回 meta 且不再含 bilingual 分支", async () => {
  const win = makeWindow(`<meta name="author" content="A">`);
  // full 模式
  win.document.title = "标题";
  const data = await win.handleCapture("full", false);
  assert.ok(data.meta, "full 模式带 meta");
  assert.equal(data.meta.author, "A");
  assert.equal(data.bilingual, undefined, "不再输出 bilingual 字段");
});

test("captureMainContent: immersive-translate-wrap 的 shadow 内容被 flatten 进 HTML", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const article = doc.createElement("article");
  // 正文足够长（>500 字符），确保该 article 被选为"最大正文"而不是被当成小卡片跳过
  const p0 = doc.createElement("p");
  p0.textContent = "正文段落。".repeat(120);
  const p = doc.createElement("p");
  p.textContent = "原文";
  const wrap = doc.createElement("immersive-translate-wrap");
  const shadow = wrap.attachShadow({ mode: "open" });
  const orig = doc.createElement("span"); orig.className = "original"; orig.textContent = "原文";
  const trans = doc.createElement("span"); trans.className = "target"; trans.textContent = "译文";
  shadow.appendChild(orig); shadow.appendChild(trans);
  p.appendChild(wrap);
  article.appendChild(p0);
  article.appendChild(p);
  doc.body.appendChild(article);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("译文"), "shadow 译文进入序列化 HTML");
  assert.ok(data.html.includes("原文"), "原文（light DOM 与 flatten 后 span）仍保留");
});

test("captureMainContent: 首个 article 是推荐卡片时不误抓，取 <main> 内正文", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  // 模拟"你可能喜欢"推荐卡片：多个 <article> 但文本量很小（<500）
  for (let i = 0; i < 3; i++) {
    const card = doc.createElement("article");
    card.className = "group/card";
    const a = doc.createElement("a");
    a.textContent = "推荐卡片 " + i;
    card.appendChild(a);
    doc.body.appendChild(card);
  }
  // 真实正文放在 <main> 中（文本量充足）
  const main = doc.createElement("main");
  const h = doc.createElement("h1"); h.textContent = "文章标题";
  const p = doc.createElement("p"); p.textContent = "正文内容。".repeat(100);
  main.appendChild(h); main.appendChild(p);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("文章标题"), "主内容含标题");
  assert.ok(data.html.includes("正文内容。".repeat(50)), "主内容含正文段落");
  assert.ok(!data.html.includes("推荐卡片"), "不含推荐卡片内容");
});

test("captureMainContent: 文本充足的 <article> 优先于 <main> 兜底", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const article = doc.createElement("article");
  const ap = doc.createElement("p"); ap.textContent = "正文段落。".repeat(120);
  article.appendChild(ap);
  doc.body.appendChild(article);
  const main = doc.createElement("main");
  const mp = doc.createElement("p"); mp.textContent = "main 内其他内容。".repeat(60);
  main.appendChild(mp);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("正文段落。"), "选中 article 正文");
  assert.ok(!data.html.includes("main 内其他内容"), "未用 main 兜底");
});

test("extractPlainText: 复用主内容元素（<main>），不含导航噪音", () => {
  const win = makeWindow(``);
  const doc = win.document;
  const nav = doc.createElement("nav"); nav.textContent = "导航链接";
  doc.body.appendChild(nav);
  const main = doc.createElement("main");
  const p = doc.createElement("p"); p.textContent = "正文内容。".repeat(80);
  main.appendChild(p);
  doc.body.appendChild(main);
  const t = win.extractPlainText();
  assert.ok(t.includes("正文内容。".repeat(10)), "含正文文本");
  assert.ok(!t.includes("导航链接"), "不含导航噪音");
});

test("captureMainContent: 选中容器内「相关推荐」类非内容块被去噪移除", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  const p = doc.createElement("p"); p.textContent = "正文内容。".repeat(60);
  main.appendChild(p);
  // 「相关推荐」块：类名含 recommended、标题与大量链接文本，非正文
  const aside = doc.createElement("aside");
  aside.className = "recommended";
  const h = doc.createElement("h2"); h.textContent = "Recommended";
  const a1 = doc.createElement("a"); a1.href = "/x1"; a1.textContent = "Another long article title that is definitely very long".repeat(2);
  const a2 = doc.createElement("a"); a2.href = "/x2"; a2.textContent = "And yet another very long headline to read later".repeat(2);
  aside.appendChild(h); aside.appendChild(a1); aside.appendChild(a2);
  main.appendChild(aside);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("正文内容。".repeat(20)), "正文保留");
  assert.ok(!data.html.includes("Recommended"), "相关推荐导航块被移除");
});

test("captureMainContent: <main> 含多个有实质内容的 <article>（列表页）保留父容器不塌缩", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  for (let i = 0; i < 2; i++) {
    const art = doc.createElement("article");
    const h = doc.createElement("h2"); h.textContent = "Card " + i;
    const p = doc.createElement("p"); p.textContent = "卡片正文段落内容，".repeat(80) + i;
    art.appendChild(h); art.appendChild(p);
    main.appendChild(art);
  }
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("Card 0") && data.html.includes("Card 1"), "两个卡片都在（父容器被保留，不塌缩到单卡片）");
});

test("captureMainContent: 文本量大但链接密度高的卡片不被误选为主内容", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  // 卡片：>500 字符但几乎全是链接文字，正文极少——旧算法按字符量会误选
  const card = doc.createElement("article");
  card.className = "group/card";
  for (let i = 0; i < 8; i++) {
    const a = doc.createElement("a"); a.href = "/x/" + i;
    a.textContent = "A very long trending article headline number " + i + " ".repeat(20);
    card.appendChild(a);
  }
  doc.body.appendChild(card);
  // 真正文：<main> 内散文
  const main = doc.createElement("main");
  const p = doc.createElement("p"); p.textContent = "这是真正的正文段落，包含足够的散文内容。".repeat(40);
  main.appendChild(p);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("这是真正的正文段落"), "选中 <main> 散文正文");
  assert.ok(!data.html.includes("trending article headline"), "链接密度高的卡片未被选中");
});

test("captureMainContent: 卡片网格块（多图+多标题+少散文，如「You may like」）被去噪移除", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  const p = doc.createElement("p"); p.textContent = "正文内容。".repeat(60);
  main.appendChild(p);
  // 「You may like」卡片网格：标签是 <p>（非标题标签）、每卡片一个 <img>+<h4>+<a>，散文极少
  const aside = doc.createElement("aside");
  aside.className = "font-body";
  const label = doc.createElement("p"); label.textContent = "You may like";
  aside.appendChild(label);
  for (let i = 0; i < 3; i++) {
    const art = doc.createElement("article");
    const img = doc.createElement("img"); img.src = "/img" + i + ".png"; img.alt = "img " + i;
    const h4 = doc.createElement("h4"); h4.textContent = "Card title " + i;
    const a = doc.createElement("a"); a.href = "/c/" + i; a.textContent = "Read " + i;
    art.appendChild(img); art.appendChild(h4); art.appendChild(a);
    aside.appendChild(art);
  }
  main.appendChild(aside);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("正文内容。".repeat(20)), "正文保留");
  assert.ok(!data.html.includes("You may like"), "卡片网格块被移除");
});

test("captureMainContent: Schwab 式页面——站内导航/Mosaic 相关推荐/TermList 话题列表/PageFooter 页脚声明/站底 footer 结构噪音块被移除，正文保留", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  main.id = "content--main";
  // 站内导航：链接 + 足够非链接文字使旧评分不判负（score=0）→ 仅结构识别能移除
  const navWrap = doc.createElement("div"); navWrap.className = "lg:bg-metal-800";
  const nav = doc.createElement("nav"); nav.setAttribute("aria-label", "Section");
  const nspan = doc.createElement("span");
  nspan.textContent = "Market commentary and analysis from Schwab advisors across investing, trading, accounts, products and resources.";
  nav.appendChild(nspan);
  for (const t of ["Investing", "Trading", "Accounts", "Products", "Resources"]) {
    const a = doc.createElement("a"); a.href = "/" + t; a.textContent = t;
    nav.appendChild(a);
  }
  navWrap.appendChild(nav); main.appendChild(navWrap);
  // 正文
  const body = doc.createElement("div"); body.className = "w-full max-w-story";
  const p0 = doc.createElement("p");
  p0.textContent = "The equity market has continued to defy gravity this year, " + "正文内容。".repeat(80);
  body.appendChild(p0);
  // Mosaic 相关推荐：data-component + 双语文字推高词数 → 旧 isLikelyContent 判为内容
  const mosaic = doc.createElement("div");
  mosaic.setAttribute("data-component", "Mosaic");
  mosaic.setAttribute("data-dl-component.type", "related-content");
  mosaic.setAttribute("data-dl-component.title", "More from Charles Schwab");
  const mh = doc.createElement("h2"); mh.textContent = "More from Charles Schwab 来自嘉信理财的更多内容"; mosaic.appendChild(mh);
  for (let i = 0; i < 3; i++) {
    const tile = doc.createElement("div"); tile.setAttribute("data-component", "ArticleTile");
    const a = doc.createElement("a"); a.href = "/story/" + i;
    const h3 = doc.createElement("h3"); h3.textContent = "Headline number " + i + " 标题" + i;
    const p = doc.createElement("p");
    p.textContent = "Key data tracks the investments, and it matters a lot for the economy and the markets, given the current backdrop. 数据追踪投资，这一点对经济与市场十分重要。";
    a.appendChild(h3); a.appendChild(p); tile.appendChild(a); mosaic.appendChild(tile);
  }
  body.appendChild(mosaic);
  // TermList 话题列表
  const term = doc.createElement("div");
  term.setAttribute("data-component", "TermList");
  term.setAttribute("data-dl-component.type", "term");
  const th = doc.createElement("h2"); th.textContent = "Explore more topics 探索更多话题"; term.appendChild(th);
  for (const t of ["ETFs", "Retirement", "Markets"]) { const a = doc.createElement("a"); a.href = "/t/" + t; a.textContent = t; term.appendChild(a); }
  body.appendChild(term);
  // PageFooter 页脚声明：多段散文式样板文本 → 旧 isLikelyContent 判为内容
  const pf = doc.createElement("div");
  pf.setAttribute("data-component", "PageFooter");
  pf.setAttribute("data-dl-component.type", "page-footer");
  for (let i = 0; i < 3; i++) {
    const p = doc.createElement("p");
    p.textContent = "Source: Bloomberg Index Services Limited. The PHLX Semiconductor Sector Index is a capitalization-weighted index composed of 30 semiconductor companies, provided for informational purposes only, without warranty of any kind. " + i;
    pf.appendChild(p);
  }
  body.appendChild(pf);
  // 站底 footer
  const footer = doc.createElement("footer"); footer.id = "footer";
  for (const t of ["About Schwab", "Terms of Use", "Privacy", "Accessibility"]) { const a = doc.createElement("a"); a.href = "/" + t; a.textContent = t; footer.appendChild(a); }
  body.appendChild(footer);
  main.appendChild(body);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("The equity market has continued"), "正文保留");
  assert.ok(!data.html.includes("Investing"), "站内导航被移除");
  assert.ok(!data.html.includes("More from Charles Schwab"), "相关推荐 Mosaic 被移除");
  assert.ok(!data.html.includes("Explore more topics"), "话题列表 TermList 被移除");
  assert.ok(!data.html.includes("Bloomberg Index Services"), "页脚声明 PageFooter 被移除");
  assert.ok(!data.html.includes("About Schwab"), "站底 footer 被移除");
  assert.ok(!data.html.includes("lg:bg-metal-800"), "导航空壳容器被清理");
});

test("captureMainContent: 无 data-* 标记的相关推荐块靠标题短语（Related stories）移除", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  const p = doc.createElement("p"); p.textContent = "正文内容。".repeat(80);
  main.appendChild(p);
  // 相关推荐：无 class/data-* 标记，仅标题短语 + 长描述使旧评分不判负
  const rel = doc.createElement("div");
  const h = doc.createElement("h2"); h.textContent = "Related stories"; rel.appendChild(h);
  for (let i = 0; i < 3; i++) {
    const a = doc.createElement("a"); a.href = "/r/" + i;
    const h3 = doc.createElement("h3"); h3.textContent = "Another market story that covers the economy, the Fed, and inflation expectations for the coming quarters.";
    const p2 = doc.createElement("p");
    p2.textContent = "This related article explains the key drivers behind the recent moves, and it offers a longer perspective on what investors should watch, across sectors and asset classes, over the next several months. " + i;
    a.appendChild(h3); a.appendChild(p2); rel.appendChild(a);
  }
  main.appendChild(rel);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("正文内容。".repeat(20)), "正文保留");
  assert.ok(!data.html.includes("Related stories"), "标题短语命中的相关推荐块被移除");
});

test("captureMainContent: data-component=Panel/Container/ProgrammaticCTA 与 data-dl-component.type=highlight/cta 的正文块不被结构去噪误删", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const main = doc.createElement("main");
  // 文章标题头：<header> 内 h1 被 div 包裹（设计系统常见）+ 副标题 p —— 结构去噪不得移除（标题会丢）
  const artHeader = doc.createElement("header");
  const titleWrap = doc.createElement("div"); titleWrap.className = "title-wrap";
  const h1 = doc.createElement("h1"); h1.textContent = "The Way You Make Me Feel: Sentiment's Message"; titleWrap.appendChild(h1);
  artHeader.appendChild(titleWrap);
  const sub = doc.createElement("p"); sub.textContent = "A closer look at how investor behavior and attitudes diverge, and what that means for the markets ahead."; artHeader.appendChild(sub);
  main.appendChild(artHeader);
  // Key takeaways（highlight 面板）
  const hl = doc.createElement("div"); hl.setAttribute("data-component", "Panel"); hl.setAttribute("data-dl-component.type", "highlight");
  const h = doc.createElement("h2"); h.textContent = "Key takeaways"; hl.appendChild(h);
  const lp = doc.createElement("p"); lp.textContent = "Investor sentiment is unusually split, but the market is not yet showing a uniformly euphoric extreme, and record margin debt raises longer-term risks. " + "正文。".repeat(30); hl.appendChild(lp);
  main.appendChild(hl);
  // 正文 Container
  const c = doc.createElement("div"); c.setAttribute("data-component", "Container");
  const cp = doc.createElement("p"); cp.textContent = "正文内容。".repeat(100); c.appendChild(cp);
  main.appendChild(c);
  // 内容型 aside（作者介绍，散文 ≥50 词）——isLikelyContent 守卫应保留
  const aside = doc.createElement("aside"); aside.className = "author-bio";
  const ah = doc.createElement("h3"); ah.textContent = "About the author"; aside.appendChild(ah);
  const ap = doc.createElement("p"); ap.textContent = "Liz Ann Sonders is the chief investment strategist for Schwab and has more than thirty years of experience in the industry, writing on markets, the economy, and investor behavior for clients and the broader public alike. " + "作者介绍。".repeat(20); aside.appendChild(ap);
  main.appendChild(aside);
  // 内嵌广告位 Promo（cta）——Obsidian 输出也保留该块
  const promo = doc.createElement("div"); promo.setAttribute("data-component", "ProgrammaticCTA"); promo.setAttribute("data-dl-component.type", "cta");
  const ph = doc.createElement("h2"); ph.textContent = "Diversified? Tax efficient? Cost effective?"; promo.appendChild(ph);
  const pa = doc.createElement("a"); pa.href = "/schwab-index-funds-etfs"; pa.textContent = "Learn about Index Funds"; promo.appendChild(pa);
  main.appendChild(promo);
  doc.body.appendChild(main);
  const data = await win.captureMainContent(false);
  assert.ok(data.html.includes("Sentiment's Message"), "文章标题头（header+包裹 div 的 h1）保留");
  assert.ok(data.html.includes("Key takeaways"), "highlight 面板保留");
  assert.ok(data.html.includes("正文内容。".repeat(20)), "正文保留");
  assert.ok(data.html.includes("About the author"), "内容型 aside（作者介绍）保留");
  assert.ok(data.html.includes("Learn about Index Funds"), "cta promo 块保留");
});

test("fetchAssetToDataUrl: 拒绝内网/本机/非 https 地址且强制 redirect:error（SSRF 防护）", async () => {
  const win = makeWindow(``);
  let fetchCalled = false;
  let bgCalled = false;
  win.fetch = async () => { fetchCalled = true; return { ok: true, blob: async () => new win.Blob(["x"]) }; };
  win.chrome.runtime.sendMessage = async () => { bgCalled = true; return { success: true, dataUrl: "data:text/plain;base64,QQ==" }; };

  for (const bad of [
    "http://127.0.0.1:11434/api/tags",
    "http://localhost:3000/secret",
    "https://localhost/secret",
    "https://localhost./secret",
    "https://10.0.0.1/internal.png",
    "https://192.168.1.1/admin.png",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/x.png",
    "https://127.0.0.1.nip.io/x.png",
    "https://intranet/logo.png",
    "http://cdn.example.com/a.png",
  ]) {
    assert.equal(await win.fetchAssetToDataUrl(bad), null, `${bad} 应被内容脚本直接拦截`);
  }
  assert.equal(fetchCalled, false, "危险地址不得发起直连 fetch");
  assert.equal(bgCalled, false, "危险地址不得转发给 background");

  // 合法公网 https 请求必须显式 redirect:'error'
  const seenOpts = [];
  win.fetch = async (url, init) => {
    seenOpts.push(init);
    return { ok: true, blob: async () => new win.Blob(["x"], { type: "image/png" }) };
  };
  await win.fetchAssetToDataUrl("https://cdn.example.com/ok.png");
  assert.equal(seenOpts[0].redirect, "error", "直连 fetch 必须禁止重定向");
});

test("inlineStylesheets: 跳过内网/非 https 外部样式表且强制 redirect:error", async () => {
  const win = makeWindow(`<link rel="stylesheet" href="http://127.0.0.1:11434/api/tags"><link rel="stylesheet" href="https://192.168.1.1/a.css"><link rel="stylesheet" href="https://example.com/ok.css">`);
  const fetched = [];
  win.fetch = async (url, init) => {
    fetched.push({ url, redirect: init && init.redirect });
    return { ok: true, text: async () => "body{color:red}" };
  };
  const doc = win.document;
  await win.inlineStylesheets(doc, "https://example.com/", win.createBudget(""));
  assert.deepEqual(fetched, [{ url: "https://example.com/ok.css", redirect: "error" }], "仅抓取安全公网 https 样式表且禁止重定向");
});

test("fetchAssetToDataUrl: 成功返回 data URL；CORS 失败带页面 referer 重试；全败走 background 后 null", async () => {
  const win = makeWindow(``);
  const calls = [];
  win.fetch = async (url, init) => {
    calls.push({ referrerPolicy: init && init.referrerPolicy, referrer: init && init.referrer });
    if (calls.length === 1) throw new Error("blocked"); // 首次 CORS 失败
    return { ok: true, blob: async () => new win.Blob(["x"], { type: "image/png" }) };
  };
  const dataUrl = await win.fetchAssetToDataUrl("https://img.test/a.png");
  assert.match(dataUrl, /^data:image\/png;base64,/, "返回 data URL");
  assert.equal(calls.length, 2, "首次失败后重试");
  assert.equal(calls[1].referrerPolicy, "unsafe-url", "重试携带完整 referer（防盗链站按页面来源放行）");
  assert.equal(calls[1].referrer, "https://example.com/post/123", "referrer = 页面 baseURI");
  // 全败：直接 fetch 全返回非 ok → background 兜底失败 → null
  win.fetch = async () => ({ ok: false, blob: async () => new win.Blob() });
  assert.equal(await win.fetchAssetToDataUrl("https://img.test/b.png"), null);
});

test("fetchAssetToDataUrl: 直接 fetch 全被 CORS/热链拦 → background 代抓兜底（带页面 referer）", async () => {
  const win = makeWindow(``);
  win.fetch = async () => { throw new Error("blocked"); }; // CORS/热链全拦
  const sent = [];
  win.chrome.runtime.sendMessage = async (msg) => {
    sent.push(msg);
    if (msg.url === "https://img.test/cors.png") return { success: true, dataUrl: "data:image/png;base64,Q0FQ" };
    return { success: false };
  };
  assert.equal(await win.fetchAssetToDataUrl("https://img.test/cors.png"), "data:image/png;base64,Q0FQ", "background 返回的 data URL");
  assert.equal(sent.length, 1, "background 只请求一次");
  assert.equal(sent[0].action, "fetchAsset", "消息 action");
  assert.equal(sent[0].url, "https://img.test/cors.png");
  assert.equal(sent[0].referer, "https://example.com/post/123", "background 带页面 referer");
  assert.equal(await win.fetchAssetToDataUrl("https://img.test/fail.png"), null, "background 失败 → null");
});

test("createBudget: 预算为 48MB 减初始字节；spend 累计后 exhausted", () => {
  const win = makeWindow(``);
  const b = win.createBudget("x".repeat(1024)); // 初始 1KB
  assert.ok(!b.exhausted());
  b.spend(1024 * 1024 * 48); // 加 48MB（含初始 1KB 后 > 48MB）→ 超预算
  assert.ok(b.exhausted());
});

test("fetchAssetToDataUrl: content-length 超 25MB 直接跳过（不读 body）", async () => {
  const win = makeWindow(``);
  let blobCalled = false;
  win.fetch = async () => ({ ok: true, headers: { get: () => "30000000" }, blob: async () => { blobCalled = true; return new win.Blob(["x"]); } });
  const dataUrl = await win.fetchAssetToDataUrl("https://img.test/huge.png");
  assert.equal(dataUrl, null);
  assert.equal(blobCalled, false, "超大资源不读 body");
});

test("inlineStylesheets: link 转 style 且 url()/@font-face 转 data URL（相对路径按 CSS 基准解析）", async () => {
  const win = makeWindow(`<link rel="stylesheet" href="/css/main.css"><style>body{background:url(foo.png)}</style>`);
  win.fetch = async (url) => {
    if (url === "https://example.com/css/main.css") {
      return { ok: true, text: async () => `@font-face{font-family:F;src:url(../fonts/f.woff2)}h1{background:url(bg.png)}` };
    }
    if (url === "https://example.com/fonts/f.woff2" || url === "https://example.com/css/bg.png" || url === "https://example.com/foo.png") {
      return { ok: true, blob: async () => new win.Blob([new Uint8Array([1, 2, 3])], { type: "application/octet-stream" }) };
    }
    return { ok: false, blob: async () => new win.Blob() };
  };
  const doc = win.document;
  const budget = win.createBudget("");
  await win.inlineStylesheets(doc, "https://example.com/", budget);
  const style = doc.querySelector("style");
  assert.ok(style, "link 被替换为 style");
  assert.match(style.textContent, /@font-face/, "外部 CSS 含 font-face");
  assert.match(style.textContent, /url\("data:/, "外部 CSS url() 转 data URL");
  assert.ok(!doc.querySelector('link[rel="stylesheet"]'), "原 link 移除");
  const allCss = Array.from(doc.querySelectorAll("style")).map(s => s.textContent).join("");
  assert.ok(!allCss.includes("bg.png") && !allCss.includes("foo.png"), "外部与内联 url() 均被重写为 data URL");
});

test("rewriteCssUrls: data:/#/blob: 引用与 fetch 失败保留原样", async () => {
  const win = makeWindow(``);
  win.fetch = async () => ({ ok: false, blob: async () => new win.Blob() });
  const out = await win.rewriteCssUrls("a{background:url(data:image/png;base64,AAA)}b{background:url(bad.png)}c{background:url(#x)}", "https://e.com/", win.createBudget(""));
  assert.ok(out.includes("url(data:image/png;base64,AAA)"), "data: 保留");
  assert.ok(out.includes("url(bad.png)"), "fetch 失败保留");
  assert.ok(out.includes("url(#x)"), "# 保留");
});

test("inlineStylesheets: link 派生 style 不被页面 base 二次重写（pass1 fetch 失败的引用保持原样）", async () => {
  const win = makeWindow(`<link rel="stylesheet" href="/css/main.css">`);
  let pageBaseBadPngFetched = false;
  win.fetch = async (url) => {
    if (url === "https://example.com/css/main.css") {
      return { ok: true, text: async () => `h1{background:url(bad.png)}` };
    }
    if (url === "https://example.com/bad.png") { // 页面 base 解析可成功——若被二次重写会误嵌入
      pageBaseBadPngFetched = true;
      return { ok: true, blob: async () => new win.Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) };
    }
    return { ok: false, blob: async () => new win.Blob() };
  };
  const doc = win.document;
  const budget = win.createBudget("");
  await win.inlineStylesheets(doc, "https://example.com/", budget);
  const style = doc.querySelector("style");
  assert.ok(style, "link 被替换为 style");
  assert.ok(style.textContent.includes("url(bad.png)"), "按 CSS 自身 href 解析失败（css/bad.png）→ 保留原样，未被用页面 base 二次重写");
  assert.equal(pageBaseBadPngFetched, false, "页面 base 的 bad.png 未被二次 fetch");
});

test("embedImages: src/srcset/picture/懒加载 全部转 data URL，并清 data-*/loading", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const div = doc.createElement("div");
  div.innerHTML = `
    <img id="a" src="/a.png">
    <img id="b" srcset="/b-1x.png 1x, /b-2x.png 2x">
    <img id="c" src="blank.gif" data-src="/c.png" data-srcset="/c-2x.png 2x" loading="lazy">
    <picture><source id="s" srcset="/s-1x.png 1x, /s-2x.png 2x"><img id="d" src="/d.png"></picture>`;
  doc.body.appendChild(div);
  win.fetch = async (url) => ({ ok: true, blob: async () => new win.Blob([new Uint8Array([9])], { type: "image/png" }) });
  const budget = win.createBudget("");
  await win.embedImages(doc, "https://e.com/", budget);
  assert.match(doc.querySelector("#a").src, /^data:image\/png;base64,/, "普通 src");
  assert.match(doc.querySelector("#b").src, /^data:/, "srcset 最高分辨率写入 src");
  assert.ok(!doc.querySelector("#b").hasAttribute("srcset"), "srcset 清空");
  assert.match(doc.querySelector("#c").src, /^data:/, "懒加载 data-src 生效");
  assert.ok(!doc.querySelector("#c").hasAttribute("data-src") && !doc.querySelector("#c").hasAttribute("loading"), "data-*/loading 清除");
  assert.match(doc.querySelector("#d").src, /^data:/, "picture 内 img 内嵌");
  assert.equal(doc.querySelector("#s"), null, "picture <source> 被移除（内层 img 已按实际显示图内嵌）");
});

test("embedImages: 优先内嵌 currentSrc（浏览器实际显示图）而非 srcset 最高分辨率——避免长宽比被拉伸", async () => {
  const win = makeWindow(``);
  const doc = win.document;
  const div = doc.createElement("div");
  // srcset 两条长宽比不同：b-2x 是最高分辨率（横向 1280x480），浏览器实际显示 b-1x（方形 640x640）
  div.innerHTML = `<img id="p" srcset="/b-1x.png 1x, /b-2x.png 2x" width="300" height="300">`;
  doc.body.appendChild(div);
  const fetched = [];
  win.fetch = async (url) => {
    fetched.push(url);
    if (url.includes("b-2x")) return { ok: true, blob: async () => new win.Blob([new Uint8Array([2])], { type: "image/png" }) };
    return { ok: true, blob: async () => new win.Blob([new Uint8Array([1])], { type: "image/png" }) };
  };
  const budget = win.createBudget("");
  // liveSrcs[0] = 浏览器实际选中的 srcset 条目（方形 b-1x）
  await win.embedImages(doc, "https://e.com/", budget, ["https://e.com/b-1x.png"]);
  assert.ok(fetched.includes("https://e.com/b-1x.png"), "抓取 currentSrc（实际显示图）");
  assert.ok(!fetched.includes("https://e.com/b-2x.png"), "不抓取 srcset 最高分辨率（避免长宽比不匹配）");
  assert.ok(doc.querySelector("#p").src.startsWith("data:image/png;base64,"), "src 已内嵌");
});

test("deFillImages: Next.js fill 模式 img（absolute+height:100%+width:100%）剥脚本后 height:100% 会拉长 → 退化保留 width:100% 自然比例", () => {
  const win = makeWindow(``);
  const doc = win.document;
  const div = doc.createElement("div");
  div.innerHTML = `
    <img id="fill" style="position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0;color:transparent" data-nimg="fill">
    <img id="partial" style="position:absolute;height:50%;width:100%">
    <img id="normal" style="width:50%" src="https://x/a.png">
    <img id="plain" src="https://x/b.png">`;
  doc.body.appendChild(div);
  win.deFillImages(doc);
  const fill = doc.querySelector("#fill").getAttribute("style");
  assert.ok(fill && /width:\s*100%/.test(fill), "fill 模式保留 width:100%");
  assert.ok(!/position|height|left|top|right|bottom/i.test(fill), "fill 模式去掉 position/height/inset（防 height:100% 拉长）");
  assert.match(doc.querySelector("#partial").getAttribute("style"), /height:\s*50%/, "height:50% 非 fill 完整签名 → 不动");
  assert.equal(doc.querySelector("#normal").getAttribute("style"), "width:50%", "非 absolute → 不动");
  assert.equal(doc.querySelector("#plain").getAttribute("style"), null, "无 style → 不动");
});

test("captureFullPage: 剥脚本后调用 deFillImages（Next.js fill 图退化为自然比例）", async () => {
  const win = makeWindow(`
    <link rel="stylesheet" href="/s.css">
    <style>body{color:#000}</style>
    <img id="fill" style="position:absolute;height:100%;width:100%;left:0;top:0" data-nimg="fill">
    <script>location.href = "https://evil.example"</script>`);
  win.fetch = async () => ({ ok: false, text: async () => "" }); // CSS 抓取失败 → 保留 link，但不影响 deFill
  const data = await win.handleCapture("full", false);
  const parsed = new win.DOMParser().parseFromString(data.html, "text/html");
  const fill = parsed.querySelector("#fill");
  assert.ok(fill, "fill 图仍在");
  assert.ok(!/position|height|left|top/i.test(fill.getAttribute("style")), "captureFullPage 对 fill 图应用 deFillImages");
  assert.ok(!parsed.querySelector("script"), "脚本已剥");
});

test("parseSrcset: 解析 w/x 描述符并取最大分辨率", () => {
  const win = makeWindow(``);
  const entries = win.parseSrcset("/x-1.png 640w, /x-2.png 1280w, /x-3.png 2x");
  assert.equal(entries.length, 3);
  const best = entries.reduce((a, b) => (b.num > a.num ? b : a));
  assert.equal(best.num, 1280, "取最大描述符（1280w 的 num 最高）");
  assert.equal(best.url, "/x-2.png", "最佳条目 URL 与描述符分离");
});

test("captureFullPage: 剥可执行脚本保留 JSON-LD，移除 meta refresh", async () => {
  const win = makeWindow(`
    <meta http-equiv="refresh" content="0; url=https://evil.example">
    <script>window.location.href='https://psyche.co'</script>
    <script src="https://x.com/app.js"></script>
    <script type="application/ld+json">{"@type":"Article"}</script>`);
  win.document.title = "标题";
  const data = await win.captureFullPage(false);
  assert.ok(!data.html.includes("location.href"), "内联可执行脚本被移除");
  assert.ok(!data.html.includes("app.js"), "外链脚本被移除");
  assert.ok(!data.html.includes("http-equiv"), "meta refresh 被移除");
  assert.ok(data.html.includes('application/ld+json'), "JSON-LD 数据脚本保留");
  assert.ok(data.html.includes("<h1>") || data.html.includes("标题"), "正文仍在");
});

test("captureFullPage: 大写 HTTP-EQUIV=\"REFRESH\" 的 meta 同样被剥离（值大小写不敏感）", async () => {
  // CSS 属性选择器 meta[http-equiv="refresh"] 对 VALUE 大小写敏感，浏览器却对大写 REFRESH 同样执行跳转——
  // 回归：改为遍历 meta 并按 http-equiv 值 toLowerCase() 匹配后，大写写法也必须被剥掉
  const win = makeWindow(`<META HTTP-EQUIV="REFRESH" content="0; url=https://evil.example"><meta http-equiv="refresh" content="0; url=https://evil.example">`);
  win.document.title = "t";
  const data = await win.captureFullPage(false);
  assert.ok(!/http-equiv\s*=\s*"REFRESH"/i.test(data.html), "大写 HTTP-EQUIV=REFRESH 被移除");
  assert.ok(!data.html.includes("http-equiv"), "小写 meta refresh 也被移除");
});

test("captureFullPage: CSS 恒内嵌，图片随 includeImages 内嵌（含预算）", async () => {
  const win = makeWindow(`<link rel="stylesheet" href="/main.css"><img id="a" src="/a.png">`);
  win.fetch = async (url) => {
    if (url.endsWith("main.css")) return { ok: true, text: async () => `h1{background:url(bg.png)}` };
    return { ok: true, blob: async () => new win.Blob([new Uint8Array([5])], { type: "image/png" }) };
  };
  win.document.title = "t";
  const noImg = await win.captureFullPage(false);
  assert.ok(noImg.html.includes("data:"), "CSS 恒内嵌");
  assert.ok(noImg.html.includes("/a.png"), "不嵌图时图片保留远程");
  const withImg = await win.captureFullPage(true);
  assert.ok(withImg.html.includes("data:image/png"), "includeImages 时图片内嵌");
  assert.ok(!withImg.html.includes('src="/a.png"'), "includeImages 时 <img src> 不再保留远程引用（已被 data URL 替换）");
});

test("captureFullPage: 组件作用域 html,body{62.5%} 不污染根字号——烘 live 计算 px 并 !important 钉死", async () => {
  // V2EX 顶栏场景：序列化 DOM 里带着一条"仅组件作用域内生效"的 `html,body{font-size:62.5%}` 根规则，
  // 线下由后面同源的 16px 规则决定根字号（live 计算 html/body = 16px）。抓取把它做成独立自包含页后，
  // 脚本剥掉、作用域机制没了，62.5% 会全局生效把根打成 10px（继承取字塌到 9px）——freezeRootFontSize
  // 必须把 live 计算后的 16px 以 !important 烘进快照压过它。
  const win = makeWindow(`
    <style>html,body{font-size:62.5%}</style>
    <style>html,body{font-size:16px}</style>`);
  win.document.title = "t";
  const data = await win.captureFullPage(false);
  assert.match(data.html, /html\{font-size:16px !important\}/, "烘 live 计算根字号 16px 并 !important 钉死，压过组件 62.5%");
  assert.match(data.html, /body\{font-size:16px !important\}/, "body 自身也被钉死，防 body{62.5%} 让继承取字塌陷");
  // 独立自包含重渲：!important 钉死必须胜出（回归——无钉死时残留 62.5% 会把根打成 62.5%=10px）
  const rendered = new JSDOM(data.html, { runScripts: "dangerously", pretendToBeVisual: true });
  assert.equal(rendered.window.getComputedStyle(rendered.window.document.documentElement).fontSize, "16px", "自包含页根字号 = live 实测 16px");
  assert.equal(rendered.window.getComputedStyle(rendered.window.document.body).fontSize, "16px", "自包含页 body = live 实测 16px");
});

test("freezeRootFontSize: live 无法读出可用 px（如 jsdom 返回空/%）时安全跳过，不注入坏规则", async () => {
  // live 根字号取不到 px → 不新增任何 <style>，避免注入 font-size:62.5 这种坏值
  const win = makeWindow(``); // 无任何 font-size 规则 → jsdom 默认 16px，能读出，这里构造不可读场景走 `in-66`
  const doc = new win.DOMParser().parseFromString("<html><head></head><body></body></html>", "text/html");
  const styleBefore = doc.head.querySelectorAll("style").length;
  // 强行让 live 计算值为不可用：直接调内部，用假 live 传空计算值
  const fakeLive = { documentElement: win.document.documentElement, body: win.document.body };
  const origGet = win.getComputedStyle;
  win.getComputedStyle = () => ({ fontSize: "" }); // 模拟连 px 都解析不出
  win.freezeRootFontSize(doc, fakeLive);
  win.getComputedStyle = origGet;
  assert.equal(doc.head.querySelectorAll("style").length, styleBefore, "读不出 px 时不得注入根字号规则");
});
