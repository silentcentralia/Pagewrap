// 内容提取去噪测试：编辑器画板结构删除（G1）/ 过度免疫守卫（G2）/ JS 轮播线性化（G3）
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

// 复刻 Knowable 场景：CMS 编辑器把"插入块"画板打进发布页 DOM，且其 class 含 "article" 子串
const KNOWABLE_LIKE = `<!DOCTYPE html><html lang="en"><head><title>x</title></head><body>
<div id="content">
  <div class="article-layout-mode-menu"><h4>LAYOUT MENU</h4>
    <div class="article-layout-mode-menu__menu-grid">
      <div class="article-layout-mode-menu__menu-grid-item">
        <span data-id="insertParagraph" class="js-insert-html-block">Insert PARAGRAPH</span>
        <select name="insertParagraph"><option value="-full-width">full width</option></select>
      </div>
    </div>
  </div>
  <div class="comic-layout-mode-menu"><h4>LAYOUT MENU</h4>
    <span data-id="insertAside" class="js-insert-html-block">Insert SIDEBAR</span></div>
  <article class="article-body">
    <p>This is the real article. It has multiple sentences with punctuation.</p>
    <p>Another substantive paragraph about the subject itself being discussed here at length.</p>
    <p>And a final concluding thought that wraps up the whole narration nicely for readers.</p>
  </article>
</div>
</body></html>`;

test("G1/G2: 编辑器画板（layout-mode-menu / js-insert / data-id=insert / <select>）不进入主内容；正文保留", () => {
  const win = makeWindow(KNOWABLE_LIKE);
  const art = win.extractArticleContent();
  const html = art.content;
  for (const kw of ["LAYOUT MENU", "Insert PARAGRAPH", "Insert SIDEBAR", "js-insert-html-block", "layout-mode-menu", "insertParagraph"]) {
    assert.ok(!html.includes(kw), `编辑画板信号应被移除: ${kw}`);
  }
  assert.equal((html.match(/<select/g) || []).length, 0, "布局 <select> 控件应清零");
  assert.ok(html.includes("This is the real article"), "真实正文段落应保留");
});

test("G2: isLikelyContent 不再把含 'article' 子串的编辑器画板当内容（过度免疫修复）", () => {
  const win = makeWindow(KNOWABLE_LIKE);
  const menu = win.document.querySelector(".article-layout-mode-menu");
  assert.ok(menu, "前置：页面里有 editor 画板");
  assert.equal(win.isLikelyContent(menu), false, "editor 画板不应被判为很可能的内容");
  // 对照组：真实正文容器 class 含 "article" 仍应免疫（不受守卫影响）
  const body = win.document.querySelector(".article-body");
  assert.equal(win.isLikelyContent(body), true, ".article-body 正常免疫，守卫不应误伤真实内容");
});

test("G3: linearizeSliders 打断 height:100% 膨胀链并把轮播改纵向换行堆叠", () => {
  const HTML = `<!DOCTYPE html><html><head></head><body>
<div class="swiper">
  <div class="swiper-wrapper" style="height:100%;overflow:hidden;">
    <div class="swiper-slide" style="position:absolute;height:100%;"><img src="a.jpg"></div>
    <div class="swiper-slide" style="position:absolute;height:100%;"><img src="b.jpg"></div>
  </div>
</div>
</body></html>`;
  const win = makeWindow(HTML);
  win.linearizeSliders(win.document);
  const track = win.document.querySelector(".swiper-wrapper");
  assert.match(track.getAttribute("style"), /flex-wrap\s*:\s*wrap/i, "滑轨改为换行堆叠");
  assert.match(track.getAttribute("style"), /height\s*:\s*auto/i, "滑轨高度复位");
  assert.match(track.getAttribute("style"), /overflow\s*:\s*visible/i, "解除 overflow:hidden 裁剪");
  for (const slide of win.document.querySelectorAll(".swiper-slide")) {
    const st = slide.getAttribute("style");
    assert.doesNotMatch(st, /height\s*:\s*100%/i, "幻灯片 height:100% 应被复位");
    assert.match(st, /position\s*:\s*static/i, "幻灯片恢复流式定位");
    assert.match(st, /flex\s*:\s*0\s*0\s*auto/i, "幻灯片取消挤压");
  }
});

test("G3: 纯文本 carousel（无 <img>）不受线性化影响（守卫）", () => {
  const HTML = `<!DOCTYPE html><html><head></head><body>
<div class="carousel"><div class="carousel-item"><p>only text</p></div></div>
</body></html>`;
  const win = makeWindow(HTML);
  const before = win.document.querySelector(".carousel-item").outerHTML;
  win.linearizeSliders(win.document);
  assert.equal(win.document.querySelector(".carousel-item").outerHTML, before, "无媒体轮播不被改动");
});

// ---- C-05: 单次自底向上子树统计、O(N) 空壳清理、findMainContent 去重与 full 模式免重复 live 抽取 ----

test("C-05: computeSubtreeStats 精确统计跨标签拉丁词边界、CJK、段落/链接/媒体等子树指标", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div id="box">
      <p><span>hel</span><span>lo</span> world, 你好，世界。</p>
      <a href="https://example.com/x">link text</a>
      <img src="a.png">
      <figure><pre>code</pre></figure>
      <ul><li>item one</li></ul>
      <h2>Heading</h2>
    </div>
  </body></html>`);
  const box = win.document.getElementById("box");
  const map = win.computeSubtreeStats(box);
  const s = map.get(box);
  assert.ok(s, "box 指标已缓存");
  assert.equal(s.wordCount, win.countWords(box.textContent || ""), "跨 span 词边界 + CJK 词数与 countWords 完全一致");
  assert.equal(s.commaCount, 2, "ASCII 与全角逗号共 2 个");
  assert.equal(s.pCount, 1);
  assert.equal(s.liCount, 1);
  assert.equal(s.ulOlCount, 1);
  assert.equal(s.imgCount, 1);
  assert.equal(s.aCount, 1);
  assert.equal(s.linkTextLen, "link text".length);
  assert.equal(s.headingCount, 1);
  assert.equal(s.hasMedia, true);
});

test("C-05: cleanNoiseBlocks 跳过已被祖先移除的后代节点且准确剔除噪声块", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div id="root">
      <div id="noise" class="sidebar nav">
        <div id="nested-noise" class="related">
          <a href="/1">Sign in</a> <a href="/2">Register</a> <a href="/3">Subscribe</a> <a href="/4">Menu</a>
        </div>
      </div>
      <div id="article-p">
        <p>This is substantive article prose with plenty of words, commas, and punctuation so it is preserved cleanly.</p>
        <p>Second paragraph of real article content discussing engineering optimizations and browser performance.</p>
      </div>
    </div>
  </body></html>`);
  const root = win.document.getElementById("root");
  let scoredIds = [];
  const origScore = win.scoreNonContentBlock;
  win.scoreNonContentBlock = function (el, statsMap) {
    scoredIds.push(el.id);
    return origScore.call(this, el, statsMap);
  };
  win.cleanNoiseBlocks(root);
  assert.equal(win.document.getElementById("noise"), null, "噪声祖先应被移除");
  assert.ok(scoredIds.includes("noise"), "外层噪声被评分并移除");
  assert.ok(!scoredIds.includes("nested-noise"), "外层移除后，其内部后代不再被重复评分");
  assert.ok(win.document.getElementById("article-p"), "真实正文保留");
});

test("C-05: removeEmptyContainers O(N) 自底向上移除空壳并保留含文本/媒体/svg 的容器", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <div id="root">
      <div id="empty-nested"><span>  </span><hr></div>
      <div id="empty-p-wrap"><p>   </p></div>
      <div id="keep-text"><p>hello</p></div>
      <div id="keep-img"><p><img src="x.png"></p></div>
      <div id="keep-svg"><svg></svg></div>
      <div id="keep-fig"><figure></figure></div>
    </div>
  </body></html>`);
  const root = win.document.getElementById("root");
  win.removeEmptyContainers(root);
  assert.equal(root.querySelector("#empty-nested"), null, "空嵌套 div/span/hr 被移除");
  assert.equal(root.querySelector("#empty-p-wrap"), null, "仅含空白 <p> 的空壳 div 被移除");
  assert.ok(root.querySelector("#keep-text"), "含文本的容器保留");
  assert.ok(root.querySelector("#keep-img"), "含 <img> 的容器保留");
  assert.ok(root.querySelector("#keep-svg"), "含 <svg> 的容器保留");
  assert.ok(root.querySelector("#keep-fig"), "含 <figure> 的容器保留");
});

test("C-05: findMainContent 对命中多个入口选择器的元素按 Set 去重", () => {
  const win = makeWindow(`<!DOCTYPE html><html><body>
    <main>
      <article id="post" class="post article-content entry-content">
        <p>${"Main article prose word ".repeat(30)}</p>
      </article>
    </main>
  </body></html>`);
  const scoredEls = [];
  const origScore = win.scoreContent;
  win.scoreContent = function (el, statsMap) {
    scoredEls.push(el);
    return origScore.call(this, el, statsMap);
  };
  const mc = win.findMainContent(win.document);
  assert.equal(mc.id, "post", "命中最高优先级主内容容器");
  const postCount = scoredEls.filter((e) => e.id === "post").length;
  assert.equal(postCount, 1, "同一元素命中多个 ENTRY_POINT_SELECTORS 仅评分 1 次（Set 去重）");
});

test("C-05: handleCapture('full') 复用 cdoc 的 findMainContent 产出 data.text，不在 live DOM 重复跑 extractArticleContent", async () => {
  const win = makeWindow(`<!DOCTYPE html><html><head><title>FullText</title></head><body>
    <nav>Nav links only</nav>
    <article id="post">
      <h1>主标题</h1>
      <p>第一段正文内容足够长以跨过五十字符的摘要提取阈值，验证 full 模式复用消毒克隆的主内容节点。</p>
      <p>第二段正文继续补充说明，不触碰 live DOM 且不重复执行全量抽取。</p>
    </article>
  </body></html>`);
  win.fetch = async () => ({ ok: false, status: 404 });
  let extractCalls = 0;
  let findCalls = 0;
  const origExtract = win.extractArticleContent;
  const origFind = win.findMainContent;
  win.extractArticleContent = function (...args) { extractCalls++; return origExtract.apply(this, args); };
  win.findMainContent = function (...args) { findCalls++; return origFind.apply(this, args); };

  const data = await win.handleCapture("full", false);
  assert.equal(extractCalls, 0, "full 模式不应在 live DOM 上再跑 extractArticleContent");
  assert.equal(findCalls, 1, "full 模式仅在 cdoc 上调用 1 次 findMainContent");
  assert.ok(data.text.includes("第一段正文内容"), "data.text 正确从 cdoc 主内容派生");
  assert.ok(!data.text.includes("Nav links only"), "data.text 取自 article 主内容而非整页 nav");
  assert.ok(win.document.querySelector("nav"), "live DOM 未被修改");

  // 主内容过短（<=50 字）时回落到 body
  const winShort = makeWindow(`<!DOCTYPE html><html><head><title>Short</title></head><body>
    <div id="extra">这里是页面其他区域的补充说明文字，用于验证主内容过短时正确回落到 body 提取文本。</div>
    <article><p>短文</p></article>
  </body></html>`);
  winShort.fetch = async () => ({ ok: false, status: 404 });
  const shortData = await winShort.handleCapture("full", false);
  assert.ok(shortData.text.includes("这里是页面其他区域的补充说明文字"), "主内容 <=50 字时回落 body 提取 text");
});
