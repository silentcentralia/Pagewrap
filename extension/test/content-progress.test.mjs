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
  window.chrome = {
    runtime: {
      onMessage: { addListener(fn) { onMsgHandler = fn; } },
      sendMessage: async (msg) => { progressEvents.push(msg); return { success: true }; },
    },
  };
  window.fetch = fetchImpl || (async () => ({ ok: false }));
  window.TextEncoder = TextEncoder;
  // 让 blobToDataUrl 确定性产出 data URL（不依赖真实 Blob 序列化）
  window.FileReader = class { result = null; onloadend = null; readAsDataURL() { this.result = "data:text/plain;base64,QUJD"; if (this.onloadend) this.onloadend(); } };
  window.location.href = "https://example.com/post/123";
  vm.runInContext(src, dom.getInternalVMContext());
  return { window, progressEvents, onMsgHandler };
}

const stages = (events) => events.filter(m => m.action === "captureProgress").map(m => m.stage);
const byStage = (events, stage) => events.filter(m => m.action === "captureProgress" && m.stage === stage).map(m => m.detail);

test("C1: captureFullPage 发射阶段序列 serialize→styles→images→postprocess，k/N 计数精确收敛", async () => {
  const { window, progressEvents } = makeWin(pageHtml());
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
