// 完整页抓取过程诊断测试：
//  - C1 captureFullPage 经 reportCaptureProgress 发射阶段序列（serialize→styles→images→postprocess），
//    styles/images 的 k/N 已完成计数单调收敛到 total 且精确；
//  - C2 并发池（CAPTURE_CONCURRENCY=6）：N 张图全部内嵌为 data URL、在途并发峰值 ≤6 且确实并行（>1）；
//  - C3 取消：onMessage 收到 captureAbort → 模块级标志置位 → captureFullPage 抛「已取消」且短路；
//  - C4 inlineStylesheets 并发下 styles k/total 计数到 link+style 总数、<link> 被替换为 <style>。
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
const CONCURRENCY = 6;

// 抓取用 DOM：3 份外链 CSS + N 张远程图
function pageHtml(nImages = 8) {
  const imgs = Array.from({ length: nImages }, (_, i) => `<img src="a${i + 1}.jpg">`).join("");
  return `<!DOCTYPE html><html><head><title>t</title>
    <link rel="stylesheet" href="s1.css">
    <link rel="stylesheet" href="s2.css">
    <link rel="stylesheet" href="s3.css">
  </head><body><h1>title</h1>${imgs}</body></html>`;
}

// fetch mock：测定在途并发峰值，并返回可被内嵌(resp.blob)与样式表(resp.text)两用的小响应。
function concurrencyFetchMock() {
  let active = 0, peak = 0;
  const fetchMock = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 2)); // 制造重叠窗口，让并发真实并发
    active--;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "a{}",
      blob: async () => ({ size: 4 }),
    };
  };
  return { fetch: fetchMock, getPeak: () => peak };
}

// 构造 jsdom 窗口并注入内容脚本组（清单见 modules.json）；mock chrome（捕获 captureProgress 上报 + 捕获 onMessage 处理器）
function makeWin(docHtml, { fetch: fetchImpl } = {}) {
  const dom = new JSDOM(docHtml, { url: "https://example.com/post/123", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const progressEvents = [];
  let onMsgHandler = null;
  let onConnectHandler = null;
  window.chrome = {
    runtime: {
      onMessage: { addListener(fn) { onMsgHandler = fn; } },
      onConnect: { addListener(fn) { onConnectHandler = fn; } },
      sendMessage: async (msg) => { progressEvents.push(msg); return { success: true }; },
    },
  };
  window.fetch = fetchImpl || (async () => ({ ok: false }));
  window.TextEncoder = TextEncoder;
  // 让 blobToDataUrl 确定性产出 data URL（不依赖真实 Blob 序列化）
  window.FileReader = class { result = null; onloadend = null; readAsDataURL() { this.result = "data:text/plain;base64,QUJD"; if (this.onloadend) this.onloadend(); } };
  window.location.href = "https://example.com/post/123";
  vm.runInContext(src, dom.getInternalVMContext());
  return { window, progressEvents, onMsgHandler, onConnectHandler };
}

const stages = (events) => events.filter(m => m.action === "captureProgress").map(m => m.stage);
const byStage = (events, stage) => events.filter(m => m.action === "captureProgress" && m.stage === stage).map(m => m.detail);

test("C1: captureFullPage 发射阶段序列 serialize→styles→images→postprocess，k/N 计数精确收敛", async () => {
  const { window, progressEvents } = makeWin(pageHtml());
  window.PROGRESS_THROTTLE_MS = 0; // 关闭 C-08 节流以验证 runPool 逐项单调递增（节流另有专测）
  await window.captureFullPage(true);
  const s = stages(progressEvents);
  assert.ok(s.includes("serialize"), "应上报 serialize 阶段");
  assert.ok(s.includes("postprocess"), "应上报 postprocess 阶段");
  const styleIdx = s.indexOf("styles"), imgIdx = s.indexOf("images");
  assert.ok(styleIdx >= 0 && imgIdx > styleIdx, "styles 应在 images 之前");
  // styles：3 份 CSS → k/3 单调收敛
  const styles = byStage(progressEvents, "styles");
  assert.equal(styles[styles.length - 1].done, 3, "styles 完成计数应达 3");
  assert.equal(styles[styles.length - 1].total, 3, "styles 总数应为 3");
  // images：8 张图 → k/8 单调收敛且每步 +1（并发下计数仍精确为已完成数）
  const imgs = byStage(progressEvents, "images");
  assert.equal(imgs[imgs.length - 1].done, 8, "images 完成计数应达 8");
  assert.equal(imgs[imgs.length - 1].total, 8, "images 总数应为 8");
  const doneSeq = imgs.map(d => d.done);
  for (let i = 0; i < doneSeq.length; i++) assert.equal(doneSeq[i], i + 1, `第 ${i} 次 images 进度应为 ${i + 1}`);
});

test("C2: 并发池——8 张图全部内嵌为 data URL，在途并发峰值 ≤6 且并行确实发生（>1）", async () => {
  const { window, progressEvents } = makeWin(pageHtml());
  const { fetch, getPeak } = concurrencyFetchMock();
  window.fetch = fetch;
  const html = window.document.documentElement.outerHTML;
  const budget = window.createBudget(html);
  await window.embedImages(window.document, "https://example.com/post/123", budget, []);
  const imgs = Array.from(window.document.querySelectorAll("img"));
  assert.equal(imgs.length, 8);
  for (const img of imgs) assert.match(img.getAttribute("src"), /^data:/, "每张图都应内嵌为 data URL");
  const imgsProgress = byStage(progressEvents, "images");
  assert.equal(imgsProgress[imgsProgress.length - 1].done, 8, "images 完成计数应达 8");
  const peak = getPeak();
  assert.ok(peak <= CONCURRENCY, `并发峰值 ${peak} 不得超过 ${CONCURRENCY}`);
  assert.ok(peak > 1, `并发峰值 ${peak} 应 >1（串行会被记为 1，本池应真实并行）`);
});

test("C3: 取消——onMessage 收到 captureAbort 后 captureFullPage 短路并抛「已取消」", async () => {
  const { window, onMsgHandler } = makeWin(pageHtml());
  // 模拟 popup 点「取消」：content script 的 onMessage 处理器置模块级标志
  onMsgHandler({ action: "captureAbort" }, {}, () => {});
  await assert.rejects(window.captureFullPage(true), /已取消/, "抓取应抛「已取消」");
});

test("C4: inlineStylesheets 并发——styles k/total 计数到 link+style 总数，<link> 被替换为 <style>", async () => {
  const { window, progressEvents } = makeWin(pageHtml(0)); // 无图
  window.PROGRESS_THROTTLE_MS = 0; // 关闭 C-08 节流以验证逐份计数
  window.fetch = concurrencyFetchMock().fetch;             // 成功的 fetch（link 抓取 ok:true 才替换）
  const doc = window.document;
  const budget = window.createBudget(doc.documentElement.outerHTML);
  await window.inlineStylesheets(doc, "https://example.com/post/123", budget);
  assert.equal(doc.querySelectorAll("link[rel='stylesheet']").length, 0, "<link> 应全部替换");
  assert.equal(doc.querySelectorAll("style").length, 3, "应有 3 份 <style>");
  const styles = byStage(progressEvents, "styles");
  assert.ok(styles.length >= 3, "应至少上报 3 次 styles 进度");
  assert.equal(styles[styles.length - 1].done, 3, "styles 完成计数应达 3");
  assert.equal(styles[styles.length - 1].total, 3, "styles 总数应为 3");
});
// ---- F32 加固二：子资源超时 + CSS url() 并发/去重/保序 ----

test("T-timeout: fetchAssetToDataUrl 对挂起资源超时中止（AbortError → 直接放弃，不无限 hang）", async () => {
  const { window } = makeWin(pageHtml());
  window.ASSET_FETCH_TIMEOUT_MS = 50; // 覆盖全局超时，测试不用等 8s
  // fetch 永不 resolve，仅监听 signal 的 abort → 以 AbortError 拒绝（模拟浏览器网络挂起）
  window.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => { const e = new Error("timeout"); e.name = "AbortError"; reject(e); });
  });
  const v = await Promise.race([
    window.fetchAssetToDataUrl("https://example.com/hang.jpg"),
    new Promise((r) => setTimeout(() => r("STILL_HANGING"), 500)),
  ]);
  assert.equal(v, null, "挂起资源应超时放弃返回 null（不无限拖住抓取）");
});

test("T-css: rewriteCssUrls 并发拉取 url() 且按原文保序 + 相同绝对 URL 去重只 fetch 一次", async () => {
  const { window } = makeWin(pageHtml());
  // fetch mock：返回一个由「所请求绝对 URL」派生的唯一 data URL（用于区分顺序/去重）
  const calls = {};
  window.fetch = async (url) => { calls[url] = (calls[url] || 0) + 1; return { ok: true, status: 200, headers: { get: () => null }, blob: async () => ({ size: 4, marker: url }) }; };
  window.FileReader = class { result = null; onloadend = null; readAsDataURL(blob) { this.result = "data:;base64," + Buffer.from(blob.marker).toString("base64"); if (this.onloadend) this.onloadend(); } };
  const base = "https://x.com/css/";
  const css = `a{background:url('i1.png')}b{background:url(i2.png)}c{background:url("i1.png")}d{background:url(data:image/png;base64,AA)}`;
  const budget = window.createBudget(css);
  const out = await window.rewriteCssUrls(css, base, budget);
  const enc = (s) => "data:;base64," + Buffer.from(s).toString("base64");
  const absI1 = new URL("i1.png", base).href, absI2 = new URL("i2.png", base).href;
  const dI1 = enc(absI1), dI2 = enc(absI2);
  assert.equal(out.split(dI1).length - 1, 2, "i1 两处引用都替换为同一 data URL（去重共用）");
  assert.ok(out.includes(dI2), "i2 被替换");
  assert.ok(out.indexOf(dI1) < out.indexOf(dI2), "保序：按原文顺序 i1 的替换在 i2 之前");
  assert.match(out, /data:image\/png;base64,AA/, "data: 引用保留原样");
  assert.equal(calls[absI1] || 0, 1, "相同绝对 URL 去重，i1 只 fetch 1 次");
  assert.equal(calls[absI2] || 0, 1, "i2 fetch 1 次");
});

// ---- C-08: captureProgress IPC 节流 ----

test("C-08: reportCaptureProgress 对高频 styles/images 节流（120ms），始终放行阶段切换、done===0 与 done===total", () => {
  const { window, progressEvents } = makeWin(pageHtml(0));
  assert.equal(window.PROGRESS_THROTTLE_MS, 120, "默认节流间隔 120ms");
  window.reportCaptureProgress("serialize", {});
  window.reportCaptureProgress("images", { done: 0, total: 100 });
  for (let i = 1; i <= 100; i++) {
    window.reportCaptureProgress("images", { done: i, total: 100 });
  }
  window.reportCaptureProgress("postprocess", {});

  const imgEvents = byStage(progressEvents, "images");
  assert.ok(imgEvents.length <= 5, `100 次极速 images 进度应被节流折叠（实测 ${imgEvents.length} 条）`);
  assert.equal(imgEvents[0].done, 0, "done===0 必放行");
  assert.equal(imgEvents[imgEvents.length - 1].done, 100, "done===total 必放行");
  assert.equal(imgEvents[imgEvents.length - 1].total, 100);
  // 阶段切换必立刻放行
  const s = stages(progressEvents);
  assert.equal(s[0], "serialize");
  assert.equal(s[s.length - 1], "postprocess");
});

// ---- X-02: 直连 Port 进度通道（绕过 background.js） ----

test("X-02: captureProgress 端口连接时经 port.postMessage 投递（不走 sendMessage）；断开后回落 sendMessage", () => {
  const { window, progressEvents, onConnectHandler } = makeWin(pageHtml(0));
  window.PROGRESS_THROTTLE_MS = 0;
  assert.equal(typeof onConnectHandler, "function", "应注册 chrome.runtime.onConnect 监听");

  // 忽略其他名称的端口
  const otherPosted = [];
  onConnectHandler({ name: "unrelated", postMessage: (m) => otherPosted.push(m), onDisconnect: { addListener() {} } });
  window.reportCaptureProgress("serialize", {});
  assert.equal(otherPosted.length, 0, "非 captureProgress 端口不接收进度");
  assert.equal(progressEvents.length, 1, "无 captureProgress 端口时走 sendMessage");

  // 连接 captureProgress 端口
  const portPosted = [];
  let disconnectCb = null;
  onConnectHandler({
    name: "captureProgress",
    postMessage: (m) => portPosted.push(m),
    onDisconnect: { addListener(fn) { disconnectCb = fn; } },
  });
  progressEvents.length = 0;
  window.reportCaptureProgress("images", { done: 2, total: 5 });
  assert.equal(portPosted.length, 1, "端口已连接时走 port.postMessage");
  assert.deepEqual(JSON.parse(JSON.stringify(portPosted[0])), { action: "captureProgress", stage: "images", detail: { done: 2, total: 5 } });
  assert.equal(progressEvents.length, 0, "端口投递时不得再调 chrome.runtime.sendMessage");

  // 端口断开后自动回落 sendMessage
  disconnectCb();
  window.reportCaptureProgress("done", { bytes: 123 });
  assert.equal(portPosted.length, 1, "断开后不再向旧端口 postMessage");
  assert.equal(progressEvents.length, 1, "断开后回落 chrome.runtime.sendMessage");
  assert.equal(progressEvents[0].stage, "done");
});

// ---- C-02: 共享并发信号量 + 原子预算准入 + processImages 有界化 ----

test("C-02: 嵌套 inlineStylesheets → rewriteCssUrls 共享信号量，在途并发峰值严格 ≤6（无 6×4=24 扇出且无死锁）", async () => {
  const links = Array.from({ length: 6 }, (_, i) => `<link rel="stylesheet" href="https://example.com/s${i}.css">`).join("");
  const { window } = makeWin(`<!DOCTYPE html><html><head>${links}</head><body><p>hi</p></body></html>`);
  let active = 0, peak = 0, totalFetches = 0;
  window.fetch = async (url) => {
    active++; peak = Math.max(peak, active); totalFetches++;
    await new Promise((r) => setTimeout(r, 4));
    active--;
    if (String(url).endsWith(".css")) {
      const m = String(url).match(/s(\d+)\.css$/);
      const id = m ? m[1] : "0";
      const css = Array.from({ length: 4 }, (_, j) => `.c${j}{background:url("https://cdn.example.com/s${id}_i${j}.png")}`).join("\n");
      return { ok: true, status: 200, headers: { get: () => String(css.length) }, text: async () => css };
    }
    return { ok: true, status: 200, headers: { get: () => "4" }, blob: async () => ({ size: 4 }) };
  };
  const doc = window.document;
  const budget = window.createBudget(doc.documentElement.outerHTML);
  await window.inlineStylesheets(doc, "https://example.com/", budget);
  assert.equal(totalFetches, 6 + 24, "6 份 CSS + 24 个子资源全部拉取完成（无死锁）");
  assert.ok(peak <= CONCURRENCY, `全局并发峰值 ${peak} 必须 ≤${CONCURRENCY}（杜绝 6×4=24 扇出）`);
  assert.ok(peak > 1, `应真实并发（峰值 ${peak} > 1）`);
});

test("C-02: fetchAssetToDataUrl 在 content-length*1.34 > budget.left 时提前拒收（不读 blob）", async () => {
  const { window } = makeWin(pageHtml(0));
  let blobCalled = false;
  window.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === "content-length" ? "1000" : null) },
    blob: async () => { blobCalled = true; return { size: 1000 }; },
  });
  const budget = { left: 1000, exhausted() { return this.left <= 0; }, spend(n) { this.left -= n; } };
  const res = await window.fetchAssetToDataUrl("https://cdn.example.com/too-big.png", { budget });
  assert.equal(res, null, "1000 * 1.34 = 1340 > budget.left(1000) 应提前拒绝");
  assert.equal(blobCalled, false, "超预算时不应调用 resp.blob()");
});

test("C-02: rewriteCssUrls / embedImages / inlineStylesheets 原子预算扣减，绝不超支", async () => {
  const { window } = makeWin(`<!DOCTYPE html><html><head>
    <link id="big-link" rel="stylesheet" href="https://cdn.example.com/big.css">
    <link id="small-link" rel="stylesheet" href="https://cdn.example.com/small.css">
  </head><body>
    <img id="i1" src="https://cdn.example.com/p1.png">
    <img id="i2" src="https://cdn.example.com/p2.png">
  </body></html>`);
  const payload = "data:image/png;base64," + "A".repeat(200); // length 222
  window.FileReader = class { result = null; onloadend = null; readAsDataURL() { this.result = payload; if (this.onloadend) this.onloadend(); } };
  let bigTextCalled = false;
  window.fetch = async (url) => {
    if (String(url).endsWith("big.css")) {
      return { ok: true, status: 200, headers: { get: () => "5000" }, text: async () => { bigTextCalled = true; return "x".repeat(5000); } };
    }
    if (String(url).endsWith("small.css")) {
      return { ok: true, status: 200, headers: { get: () => "20" }, text: async () => "body{color:#1111111}" }; // 20 chars
    }
    return { ok: true, status: 200, headers: { get: () => "50" }, blob: async () => ({ size: 50 }) };
  };

  // 1) inlineStylesheets：big.css 超 content-length 拒收（不调 text），small.css 内联并扣减 budget
  const styleBudget = { left: 100, exhausted() { return this.left <= 0; }, spend(n) { this.left -= n; } };
  await window.inlineStylesheets(window.document, "https://example.com/", styleBudget);
  assert.equal(bigTextCalled, false, "big.css content-length 超 budget.left 不调 resp.text()");
  assert.ok(window.document.querySelector("#big-link"), "超预算 link 保留");
  assert.equal(window.document.querySelector("#small-link"), null, "小 CSS link 替换为 <style>");
  assert.equal(styleBudget.left, 80, "small.css 长度 20 已从 budget 扣减");

  // 2) rewriteCssUrls：两处引用同一 URL，预算仅够嵌入 1 处（added = 222 - 6 = 216）
  const cssBudget = { left: 250, exhausted() { return this.left <= 0; }, spend(n) { this.left -= n; } };
  const cssOut = await window.rewriteCssUrls(`a{background:url(a1.png)}b{background:url(a1.png)}`, "https://cdn.example.com/", cssBudget);
  assert.equal(cssOut.split(payload).length - 1, 1, "预算仅够 1 处时只内嵌第 1 处，第 2 处保留原引用");
  assert.ok(cssOut.includes("url(a1.png)"), "第 2 处保留原始 url(a1.png)");
  assert.ok(cssBudget.left >= 0, `budget.left(${cssBudget.left}) 不得为负`);

  // 3) embedImages：2 张并发图，预算仅够 1 张（added = 222 - 30 = 192）
  const imgBudget = { left: 220, exhausted() { return this.left <= 0; }, spend(n) { this.left -= n; } };
  await window.embedImages(window.document, "https://example.com/", imgBudget);
  const embedded = Array.from(window.document.querySelectorAll("img")).filter((im) => im.getAttribute("src").startsWith("data:"));
  assert.equal(embedded.length, 1, "并发下预算仅够 1 张图，严格原子准入只内嵌 1 张");
  assert.ok(imgBudget.left >= 0, `embedImages 后 budget.left(${imgBudget.left}) 不得为负`);
});

test("C-02: processImages 改走 runPool 限流（峰值 ≤6）、支持取消短路并受 3.5MB 预算约束", async () => {
  const { window, onMsgHandler } = makeWin(pageHtml(0));
  let active = 0, peak = 0;
  const bigDataUrl = "data:image/png;base64," + "B".repeat(1024 * 1024); // 1MB data URL
  window.FileReader = class { result = null; onloadend = null; readAsDataURL() { this.result = bigDataUrl; if (this.onloadend) this.onloadend(); } };
  window.fetch = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 3));
    active--;
    return { ok: true, status: 200, headers: { get: () => "100" }, blob: async () => ({ size: 100 }) };
  };
  const imgs = Array.from({ length: 12 }, (_, i) => `<img src="https://cdn.example.com/pic${i}.png">`).join("");
  const outHtml = await window.processImages(`<html><body>${imgs}</body></html>`);
  assert.ok(peak <= CONCURRENCY, `processImages 并发峰值 ${peak} 必须 ≤${CONCURRENCY}`);
  const embeddedCount = (outHtml.match(/data:image\/png;base64,/g) || []).length;
  assert.ok(embeddedCount >= 1 && embeddedCount <= 3, `3.5MB 预算下 1MB 图最多内嵌 3 张（实测 ${embeddedCount} 张）`);

  // 取消后短路不再发起 fetch
  let callsAfterAbort = 0;
  window.fetch = async () => { callsAfterAbort++; return { ok: true, status: 200, headers: { get: () => null }, blob: async () => ({ size: 4 }) }; };
  onMsgHandler({ action: "captureAbort" }, {}, () => {});
  await window.processImages(`<html><body><img src="https://cdn.example.com/after-abort.png"></body></html>`);
  assert.equal(callsAfterAbort, 0, "captureAbort 后 processImages 不再发起 fetch");
});

// ---- C-04: 跨阶段 URL 去重缓存 + 智能重试短路 + 真实 AbortController 中止 ----

test("C-04: captureFullPage 跨 CSS/img/inline-bg 共享去重缓存（命中与失败均缓存），且每次插入均独立扣减预算", async () => {
  const sharedUrl = "https://cdn.example.com/shared.png";
  const missUrl = "https://cdn.example.com/missing.png";
  const html = `<!DOCTYPE html><html><head>
    <style>.a{background:url("${sharedUrl}")}.b{background:url("${missUrl}")}</style>
  </head><body>
    <img id="i1" src="${sharedUrl}">
    <img id="i2" src="${missUrl}">
    <div id="bg" style="background-image:url('${sharedUrl}')">x</div>
  </body></html>`;
  const { window } = makeWin(html);
  const counts = {};
  window.fetch = async (url) => {
    counts[url] = (counts[url] || 0) + 1;
    if (url === sharedUrl) return { ok: true, status: 200, headers: { get: () => "4" }, blob: async () => ({ size: 4 }) };
    return { ok: false, status: 404, headers: { get: () => null } };
  };
  const res = await window.captureFullPage(true);
  assert.equal(counts[sharedUrl], 1, "同一 URL 在 style/img/inline-bg 三处仅 fetch 1 次");
  assert.equal(counts[missUrl], 1, "404 失败 URL 同样被缓存，跨阶段仅 fetch 1 次");
  assert.equal(res.html.split("data:text/plain;base64,QUJD").length - 1, 3, "三处均成功内嵌 data URL");
});

test("C-04: 智能重试短路——404/400/500 立即返回 null（0 重试 0 background）；403 重试；TypeError 直跳 background", async () => {
  const { window } = makeWin(pageHtml(0));
  let bgCalls = [];
  window.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action === "fetchAsset") bgCalls.push(msg.url);
    return { success: true, dataUrl: "data:image/png;base64,Qkc=" };
  };

  // 1) 400 / 404 / 410 / 500：仅 1 次 fetch，0 次 background
  for (const status of [400, 404, 410, 500, 503]) {
    let fetchCount = 0;
    bgCalls = [];
    window.fetch = async () => { fetchCount++; return { ok: false, status }; };
    const r = await window.fetchAssetToDataUrl(`https://cdn.example.com/e${status}.png`);
    assert.equal(r, null, `HTTP ${status} 返回 null`);
    assert.equal(fetchCount, 1, `HTTP ${status} 不得重试其他 referrer 策略（实测 ${fetchCount} 次）`);
    assert.equal(bgCalls.length, 0, `HTTP ${status} 不得回落 background.js`);
  }

  // 2) 403：尝试 3 套 referrer 策略后才回落 background
  let fetchCount403 = 0;
  bgCalls = [];
  window.fetch = async () => { fetchCount403++; return { ok: false, status: 403 }; };
  const r403 = await window.fetchAssetToDataUrl("https://cdn.example.com/hotlink.png");
  assert.equal(r403, "data:image/png;base64,Qkc=", "403 最终由 background 兜底成功");
  assert.equal(fetchCount403, 3, "403 允许重试全部 3 套 referrer 策略");
  assert.equal(bgCalls.length, 1, "403 失败后回落 1 次 background");

  // 3) TypeError（CORS / redirect:'error'）：跳出剩余 referrer 重试，直走 background（总计 1 fetch + 1 background = 2 次）
  let fetchCountCors = 0;
  bgCalls = [];
  window.fetch = async () => { fetchCountCors++; throw new TypeError("Failed to fetch"); };
  const rCors = await window.fetchAssetToDataUrl("https://cdn.example.com/cors.png");
  assert.equal(rCors, "data:image/png;base64,Qkc=", "TypeError 走 background 兜底成功");
  assert.equal(fetchCountCors, 1, "TypeError 跳过剩余 referrer 重试（仅 1 次直连 fetch）");
  assert.equal(bgCalls.length, 1, "TypeError 立即走 1 次 background");
});

test("C-04: captureAbort 经 per-capture AbortController 立即中止挂起中的 fetchWithTimeout 与 background 兜底", async () => {
  const { window, onMsgHandler } = makeWin(pageHtml(0));
  window.ASSET_FETCH_TIMEOUT_MS = 5000; // 足够长，证明是 captureAbort 而非超时触发中止
  let abortedObserved = false;
  window.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      abortedObserved = true;
      const e = new Error("aborted");
      e.name = "AbortError";
      reject(e);
    }, { once: true });
  });

  const t0 = Date.now();
  const pending = window.fetchAssetToDataUrl("https://cdn.example.com/slow.jpg");
  setTimeout(() => onMsgHandler({ action: "captureAbort" }, {}, () => {}), 15);
  const res = await pending;
  const elapsed = Date.now() - t0;
  assert.equal(res, null, "captureAbort 后挂起 fetch 应返回 null");
  assert.equal(abortedObserved, true, "in-flight fetch 的 AbortSignal 应收到 abort 事件");
  assert.ok(elapsed < 500, `应在毫秒级立即中止而非等待 5s 超时（实测 ${elapsed}ms）`);
});
