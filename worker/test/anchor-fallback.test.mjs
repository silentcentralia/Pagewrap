// worker/test/anchor-fallback.test.mjs
// F36 死锚点兜底（2026-09-17）：模型给大纲标题外推成页面不存在的 ws-anc/ws-par id 时，
// 分享页锚点脚本不再静默无反应——按文档序从被点链接向后找**第一个可解析的自锚点**
// （该小节子小结的 ws-par，或紧随其后真实标题的 ws-anc）滚到它所在的内容。
// 仅对自建 ws- 命名空间生效，源页自带死片段链接保持原 no-op 行为。
// 极简 DOM 桩驱动真实 ANCHOR_SCRIPT，验证点击分派逻辑（非 jsdom，纯 node）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function extractAnchorScript() {
  const src = readFileSync(fileURLToPath(new URL("../src/util.js", import.meta.url)), "utf8");
  const m = src.match(/const ANCHOR_SCRIPT = `([\s\S]*?)`;/);
  assert.ok(m, "能定位 ANCHOR_SCRIPT 模板字面量");
  return m[1].replace(/^<script>/, "").replace(/<\/script>$/, "");
}

// 满足脚本所需三个面的最小 DOM 桩：document（getElementById/querySelectorAll/addEventListener）、
// window（scrollBy）、锚点（getAttribute/closest）。滚动目标元素记 SCROLL:<id>，preventDefault 记 PREVENT。
function makeHarness({ ids = {}, anchors = [] } = {}) {
  const log = [];
  const elements = new Map();
  for (const id of Object.keys(ids)) {
    elements.set(id, { __id: id, text: ids[id], scrollIntoView() { log.push("SCROLL:" + id); } });
  }
  const anchorObjs = anchors.map((href) => ({
    href,
    getAttribute(n) { return n === "href" ? this.href : null; },
    closest(sel) { return sel === 'a[href^="#"]' && this.href.startsWith("#") ? this : null; },
  }));
  let handler = null;
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    querySelectorAll() { return anchorObjs; },
    addEventListener(type, fn) { if (type === "click") handler = fn; },
  };
  const window = { scrollBy() { log.push("SCROLLBY"); } };
  const click = (anchor) => handler({ target: anchor, preventDefault() { log.push("PREVENT"); } });
  global.document = document;
  global.window = window;
  return { log, click, anchorObjs, clean() { delete global.document; delete global.window; } };
}

test("死锚点逗底：大纲标题外推的 ws-anc 不存在 → 滚到该小节第一个可解析自锚点（子小结 ws-par）", () => {
  const h = makeHarness({
    ids: { "ws-par-0": "段落甲", "ws-anc-1": "真实第二节标题" },
    anchors: ["#ws-anc-9", "#ws-par-0", "#ws-anc-1"],
  });
  eval(extractAnchorScript());
  h.click(h.anchorObjs[0]); // 死标题
  assert.deepEqual(h.log, ["PREVENT", "SCROLL:ws-par-0", "SCROLLBY"], "死标题滚到它子小结 ws-par-0");
  h.clean();
});

test("命中锚点不受影响：真实存在的标题仍直接滚（不触发兜底）", () => {
  const h = makeHarness({
    ids: { "ws-par-0": "段落甲", "ws-anc-1": "真实第二节标题" },
    anchors: ["#ws-anc-9", "#ws-par-0", "#ws-anc-1"],
  });
  eval(extractAnchorScript());
  h.click(h.anchorObjs[2]); // 存在的标题
  assert.deepEqual(h.log, ["PREVENT", "SCROLL:ws-anc-1", "SCROLLBY"], "存在的标题直接命中滚动");
  h.clean();
});

test("连子小结也死、无任何可解析后继 → 兜底仍 no-op（不抛不滚，仅拦默认）", () => {
  const h = makeHarness({ ids: {}, anchors: ["#ws-anc-99"] });
  eval(extractAnchorScript());
  h.click(h.anchorObjs[0]);
  assert.deepEqual(h.log, ["PREVENT"], "无 resolvable 后继 → 停在原 no-op 语义");
  h.clean();
});

test("作用域守卫：源页自带的非 ws- 死片段链接保持原 no-op（不误触发兜底）", () => {
  const h = makeHarness({
    ids: { "ws-par-0": "段落甲" },
    anchors: ["#foo", "#ws-par-0"], // #foo 后虽有可解析锚点，但 id 非 ws- 命名空间
  });
  eval(extractAnchorScript());
  h.click(h.anchorObjs[0]);
  assert.deepEqual(h.log, ["PREVENT"], "非 ws- 死链接不回退（行为不变）");
  h.clean();
});

test("死标题的子小结也死 → 继续向后找下一个可解析自锚点（邻近真实内容）", () => {
  const h = makeHarness({
    ids: { "ws-par-1": "段落乙" },
    anchors: ["#ws-anc-9", "#ws-par-0", "#ws-par-1"],
  });
  eval(extractAnchorScript());
  h.click(h.anchorObjs[0]);
  assert.deepEqual(h.log, ["PREVENT", "SCROLL:ws-par-1", "SCROLLBY"], "跳过也死的子小结，落到下一个可解析锚点");
  h.clean();
});