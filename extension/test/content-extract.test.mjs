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