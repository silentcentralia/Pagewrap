// worker/test/render.test.mjs
// F26 Task 4：renderMarkdown/renderField/renderFieldsSection/metaBlock/wrapHtmlContent 渲染器单元测试。
// 实现输出带内联样式（分享页需独立成文），断言按「标签存在 + 文本正确」匹配，而非无样式精确串。
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, renderField, renderFieldsSection, metaBlock, wrapHtmlContent, stripExecutableScripts } from "../src/util.js";

test("renderMarkdown: 转义原始 HTML + 支持标题/粗体/斜体/行内代码/链接/列表", () => {
  const html = renderMarkdown("# 标题\n\n**粗体** 与 *斜体* 与 `代码`\n\n<script>alert(1)</script>");
  assert.match(html, /<h1[^>]*>标题<\/h1>/, "标题渲染为 h1");
  assert.ok(html.includes("<strong>粗体</strong>"));
  assert.ok(html.includes("<em>斜体</em>"));
  assert.match(html, /<code[^>]*>代码<\/code>/, "行内代码渲染为 code");
  assert.ok(!html.includes("<script>"), "原始 HTML 被转义");
  assert.ok(html.includes("&lt;script&gt;"));
});

test("renderMarkdown: 带缩进的嵌套列表按层级渲染（子项挂在父 li 内层 ul，不再是平坦段落的裸 -）", () => {
  const html = renderMarkdown("- 苹果\n  - 红富士\n  - 嘎啦\n- 香蕉\n    1. 第一\n    2. 第二");
  assert.match(html, /<li[^>]*>红富士<\/li>/, "缩进子项渲染为 li 而非裸 - 段落");
  assert.ok(!html.includes(">  - 红富士</p>"), "子项不再落到 <p> 裸文本");
  // 父 item 内应嵌套子列表（li > ul）
  assert.match(html, /<li[^>]*>苹果<ul[^>]*><li[^>]*>红富士/, "子项挂在父 li 的内层 ul，形成层级缩进");
  assert.match(html, /<li[^>]*>香蕉<ol[^>]*><li[^>]*>第一/, "带缩进的有序子列表同样嵌套（子项是有序 → 内层 ol）");
});

test("renderMarkdown: 清单被非列表行打断后再续不崩溃（回归 closeList 不同步清 listType）", () => {
  // 修复前：第一个 - item 后紧跟段落触发 closeList() 只清 list、留 listType='ul'，
  // 再遇到清单首项时跳过重置直接 list.push(null) → "can't access property 'push', list is null"。
  const html = renderMarkdown("- 甲\n- 乙\n\n中间段落\n\n- 丙");
  assert.doesNotThrow(() => renderMarkdown("- a\n\n段落\n\n- b"), "中断后恢复不抛错");
  assert.match(html, /<li[^>]*>甲<\/li>/, "第一段清单渲染");
  assert.match(html, /<li[^>]*>丙<\/li>/, "中断后恢复的清单也渲染");
  assert.ok(html.includes("中间段落"), "段落保留");
});

test("renderField: 各类型输出", () => {
  assert.ok(renderField("hello **world**", "rich_text").includes("<strong>world</strong>"));
  const bl = renderField(["a", "b"], "bullet_list");
  assert.match(bl, /<ul/, "bullet_list 渲染为 ul");
  assert.match(bl, /<li[^>]*>a<\/li>/, "bullet_list 含条目 a");
  assert.ok(renderField([{ title: "A", children: [{ title: "B", children: [] }] }], "outline").includes("<details>"));
  assert.ok(renderField([{ text: "t", done: true }], "task_list").includes("checked"));
  const tb = renderField({ columns: ["c"], rows: [["1"]] }, "table");
  assert.ok(tb.includes("<table"), "table 渲染为 table");
  assert.match(tb, /<th[^>]*>c/, "table 表头含列名");
  const ql = renderField([{ quote: "q", reason: "r" }], "quote_list");
  assert.ok(ql.includes("<blockquote"), "quote_list 渲染为 blockquote");
  assert.ok(ql.includes(">q<") && ql.includes("— r"), "quote_list 含引用与理由");
  assert.ok(renderField("<script>", "text").includes("&lt;script&gt;"), "text 转义");
  assert.ok(renderField({ error: "解析失败" }, "outline").includes("解析失败"), "error 字段渲染提示");
  assert.ok(renderField(null, "rich_text") === "", "空值不渲染");
});

test("renderMarkdown: 代码围栏平衡且内容不做 markdown 解析", () => {
  const out = renderMarkdown("前文\n\n```js\n# 不是标题\nconst a = 1;\n```\n\n后文");
  const opens = (out.match(/<pre>/g) || []).length;
  const closes = (out.match(/<\/pre>/g) || []).length;
  assert.equal(opens, closes, "pre 开闭平衡");
  assert.equal(opens, 1, "恰好一个代码块");
  assert.ok(!out.includes("<h1>"), "围栏内 # 行不变成标题");
  assert.ok(out.includes("# 不是标题"), "围栏内内容原样保留");
  assert.ok(out.includes("const a = 1;"), "围栏内代码行保留");
});

test("renderMarkdown: 未闭合围栏兜底补 </pre> 保持平衡", () => {
  const out = renderMarkdown("```js\nconst x = 1;");
  const opens = (out.match(/<pre>/g) || []).length;
  const closes = (out.match(/<\/pre>/g) || []).length;
  assert.equal(opens, closes, "未闭合围栏也保持 pre 平衡");
});

test("renderFieldsSection: 新形态 {fields,formats,labels} 渲染带标题；空对象返回空串", () => {
  const html = renderFieldsSection({
    fields: { summary: "s", key_points: ["a"] },
    formats: { summary: "rich_text", key_points: "bullet_list" },
    labels: { summary: "摘要", key_points: "关键观点" },
  });
  assert.ok(html.includes("摘要"), "含字段标签");
  assert.ok(html.includes("<li") && html.includes("a"), "含列表条目");
  assert.equal(renderFieldsSection(null), "");
  assert.equal(renderFieldsSection({ fields: {}, formats: {}, labels: {} }), "");
});

test("metaBlock: 有值渲染；无 meta/全空不渲染", () => {
  const html = metaBlock({ site: "示例站", author: "张三", capturedAt: "2026-08-04T00:00:00Z", image: "https://example.com/i.png" });
  assert.ok(html.includes("示例站") && html.includes("张三"));
  assert.ok(html.includes("<img"), "含 image 时渲染缩略图");
  assert.equal(metaBlock(null), "");
  assert.equal(metaBlock({ empty: "   " }), "");
});

test("XSS 回归: metaBlock image 与 markdown 链接 href 引号转义，封堵属性逃逸", () => {
  // meta.image 攻击载荷：闭合 src 双引号属性注入 onerror 处理器
  const mb = metaBlock({ image: 'x" onerror="alert(1)' });
  assert.ok(mb.includes("&quot;"), "meta.image 引号被转义为 &quot;");
  assert.ok(!mb.includes('" onerror="alert'), "无原始引号边界构成可执行 onerror 属性");

  // markdown 链接 URL 攻击载荷：闭合 href 双引号属性注入 onclick 处理器
  const md = renderMarkdown('[x](https://a.com/"onclick=alert(1))');
  assert.ok(md.includes("&quot;"), "链接 URL 引号被转义为 &quot;");
  assert.ok(!md.includes('"onclick='), "href 内无原始引号边界构成 onclick 属性");
});

test("wrapHtmlContent: 完整 HTML 分支在 body 后插入 metaBlock + 摘要区", () => {
  const summaryBlock = renderFieldsSection({ fields: { s: "x" }, formats: { s: "rich_text" }, labels: { s: "摘要" } });
  const out = wrapHtmlContent("<html><head></head><body><p>内容</p></body></html>",
    { title: "t", meta: { author: "a" } }, "abc", summaryBlock);
  assert.ok(out.includes("a"), "metaBlock 含作者");
  assert.ok(out.includes("摘要"), "摘要区含字段标签");
});

test("stripExecutableScripts: 移除内联/外链可执行脚本与 meta refresh，保留 JSON-LD 数据脚本", () => {
  const html = `<html><head>
<meta http-equiv="refresh" content="0; url=https://evil.example">
<meta property="og:title" content="t">
<script>if (window.location.host !== 'x.co') { window.location.href = 'https://x.co' }</script>
<script src="https://x.co/app.js"></script>
<script id="prevent-mirroring" data-nscript="afterInteractive">location.href = 'https://x.co'</script>
<script type="application/ld+json">{"@type":"Article"}</script>
</head><body><p>正文</p></body></html>`;
  const out = stripExecutableScripts(html);
  assert.ok(!out.includes("location.href"), "内联可执行脚本被移除");
  assert.ok(!out.includes("app.js"), "外链脚本被移除");
  assert.ok(!out.includes("prevent-mirroring"), "防镜像脚本被移除");
  assert.ok(!out.includes("http-equiv"), "meta refresh 被移除");
  assert.ok(out.includes('application/ld+json') && out.includes('"@type":"Article"'), "JSON-LD 数据脚本保留");
  assert.ok(out.includes('<p>正文</p>') && out.includes('og:title'), "正文与普通 meta 保留");
});

test("wrapHtmlContent: 完整 HTML 分支剥离源站脚本，仍注入排序脚本", () => {
  const out = wrapHtmlContent(`<html><head></head><body><p>内容</p><script>window.location.href='https://x.co'</script></body></html>`,
    { title: "t", meta: {} }, "abc", "");
  assert.ok(!out.includes("location.href"), "源站重定向脚本被剥离");
  assert.ok(out.includes("sortTable"), "注入的表格排序脚本保留");
  assert.ok(out.includes("web-share-bar"), "信息栏保留");
  assert.ok(out.includes("<p>内容</p>"), "可见正文保留");
});

// ---- 2026-09-21：doctype 兜底 + 表格排序改事件委托 ----
test("wrapHtmlContent: 完整文档分支缺 <!DOCTYPE html> 时补回（幂等；防分享页跑 quirks mode）", () => {
  const noDoctype = wrapHtmlContent("<html><head></head><body><p>x</p></body></html>", { title: "t" }, "sid", null);
  assert.match(noDoctype, /^<!DOCTYPE html>\n<html/, "缺 doctype 时前置补回");
  const withDoctype = wrapHtmlContent("<!DOCTYPE html><html><head></head><body><p>x</p></body></html>", { title: "t" }, "sid", null);
  assert.equal(withDoctype.match(/<!DOCTYPE/gi).length, 1, "已有 doctype 不重复添加（幂等）");
});

test("renderField('table')：表头带 data-i 且无内联 onclick（CSP 兼容）；排序脚本改 th[data-i] 事件委托", () => {
  const html = renderField({ columns: ["价格", "规格"], rows: [["9.9", "S"]] }, "table");
  assert.ok(html.includes('data-i="0"') && html.includes('data-i="1"'), "表头带列下标");
  assert.ok(!html.includes("onclick"), "无内联 onclick（扩展面板侧会被 MV3 CSP 拦掉）");
  // 重复列名回归：data-i 必须用列下标（曾用 columns.indexOf(c)，两列共用下标 → 点第二列排的是第一列）
  const dup = renderField({ columns: ["价格", "价格"], rows: [["9.9", "1.1"]] }, "table");
  assert.ok(dup.includes('data-i="0"') && dup.includes('data-i="1"'), "重复列名也各得一个下标");
  const wrapped = wrapHtmlContent("<html><head></head><body><p>x</p></body></html>", { title: "t" }, "sid", null);
  assert.ok(/closest\('th\[data-i\]'\)/.test(wrapped), "排序脚本用 th[data-i] 事件委托");
});

test("跨文件守卫：SORT_SCRIPT（worker）与 SHARE_SORT_SCRIPT（popup）逐字同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const w = workerSrc.match(/const SORT_SCRIPT = `([\s\S]*?)`;/);
  const p = popupSrc.match(/const SHARE_SORT_SCRIPT = `([\s\S]*?)`;/);
  assert.ok(w && p, "两侧都能定位到脚本模板字面量");
  assert.equal(w[1], p[1], "脚本逐字同源（两端一条真相）");
  assert.ok(w[1].includes("closest('th[data-i]')"), "委托选择器两端一致");
});

// ---- 大纲排版（2026-09-10）：标题 em 阶梯 + 字段名比正文稍大 ----
test("renderMarkdown: 标题用贴近正文的 em 阶梯（不再浏览器默认 1.5em）", () => {
  const html = renderMarkdown("## 一级\n\n### 二级\n\n#### 三级");
  assert.match(html, /<h2[^>]*font-size:1\.07em[^>]*>一级<\/h2>/, "h2 = 1.07em");
  assert.match(html, /<h3[^>]*font-size:1em[^>]*>二级<\/h3>/, "h3 = 1em（与正文同级，靠加粗区分）");
  assert.match(html, /<h4[^>]*font-size:0\.93em[^>]*>三级<\/h4>/, "h4 = 0.93em");
  assert.ok(!html.includes("1.5em"), "不再使用浏览器默认字号");
});

test("renderFieldsSection: 字段名 15px（比正文 13px 稍大，也大于大纲 h2 的 1.07em）", () => {
  const html = renderFieldsSection({ fields: { s: "x" }, formats: { s: "rich_text" }, labels: { s: "摘要" } });
  assert.match(html, /font-size:15px[^>]*>摘要</, "字段名 15px");
});

// ---- 大纲可读性（2026-09-10 二）：层级只能靠缩进表达——字号阶梯一级差 1px，实测看不见 ----
// 2026-09-11 起层级改由「引导线包裹层」承担（每深一级套一层 border+padding），
// 所以这里改为断言**结构**（每个标题/列表被哪几层引导线包着、每层的颜色），而不是扁平输出时代的 padding-left 数字。
// 用最小栈扫 HTML：带引导线的 div/ul 是「容器」（入栈记色），其余 div/ul 与 h*/都算「层级元素」（报出自己头上的容器链）。
const railChains = (html) => {
  const stack = [];
  const res = [];
  for (const m of html.matchAll(/<(\/?)(div|ul|h[1-6])\b([^>]*)>/g)) {
    const [, closing, tag, attrs] = m;
    if (closing) {
      if (tag === "div" || tag === "ul") stack.pop();
      continue;
    }
    if (/^h[1-6]$/.test(tag)) { res.push([tag, stack.filter(Boolean)]); continue; }
    const rail = (attrs.match(/border-left:2px solid (#[0-9a-f]{6})/i) || [])[1] || null;
    if (rail) { stack.push(rail); continue; } // 引导线容器自己不算层级元素
    res.push([tag, stack.filter(Boolean)]);
    stack.push(null); // 普通 ul/div 也入栈，闭合时才对得上
  }
  return res;
};

test("renderMarkdown: 层级由引导线包裹层表达——每深一级多一层，颜色由深到浅（品牌色阶）", () => {
  const html = renderMarkdown("## 一级\n- a\n### 二级\n- b\n#### 三级\n- c");
  assert.deepEqual(railChains(html), [
    ["h2", []], ["ul", []],
    ["h3", ["#d6e6cd"]], ["ul", ["#d6e6cd"]],
    ["h4", ["#d6e6cd", "#eaf2e6"]], ["ul", ["#d6e6cd", "#eaf2e6"]],
  ], "二级裹 #d6e6cd、三级再裹 #eaf2e6；标题与它下面的列表同层（结构即归属）");
  // 每级 12px 的台阶 = 引导线自身（border 2 + padding 10），不再由标题的 padding-left 叠加
  assert.equal([...html.matchAll(/<div style="border-left:2px solid #[0-9a-f]{6};padding-left:(\d+)px">/gi)].length, 2,
    "renderMarkdown 自己只开二级/三级两层（最外那层由 renderField 的包裹提供，见下一组用例）");
  assert.ok(!/<h\d[^>]*padding-left/.test(html), "标题不再自带层级偏移（否则与包裹层叠加成双倍缩进）");
});

test("renderMarkdown: 超出三级不再加深颜色、仍继续缩进（模型没守「≤3 层」时不崩）", () => {
  const html = renderMarkdown("## A\n### B\n#### C\n##### D\n- d");
  const chains = railChains(html);
  assert.deepEqual(chains[chains.length - 2], ["h5", ["#d6e6cd", "#eaf2e6", "#eaf2e6"]], "第四级沿用最浅那色");
  assert.deepEqual(chains[chains.length - 1], ["ul", ["#d6e6cd", "#eaf2e6", "#eaf2e6"]], "其下列表同层");
});

test("renderMarkdown: 层级归一化——模型从 ### 起时最浅那级仍顶格", () => {
  const html = renderMarkdown("### 甲\n- a\n#### 乙\n- b");
  assert.deepEqual(railChains(html), [
    ["h3", []], ["ul", []], ["h4", ["#d6e6cd"]], ["ul", ["#d6e6cd"]],
  ], "以全文最浅标题为 0 级，不因字面写成 ### 就整体多裹一层");
});

test("renderMarkdown: 围栏内的 # 不参与层级归一化、也不渲染成标题", () => {
  const html = renderMarkdown("```\n# 注释\n```\n## 真标题\n- a");
  assert.deepEqual(railChains(html), [["h2", []], ["ul", []]], "最浅标题仍是 ##（围栏里的 # 不算），且不带任何包裹层");
  assert.ok(!html.includes("<h1"), "围栏内 # 行按纯文本保留");
});

test("renderMarkdown: 标题上 8px > 下 2px；首个标题不留上间距；列表上外边距收成 0", () => {
  const html = renderMarkdown("## 一级\n- a\n## 二级\n- b");
  const tops = [...html.matchAll(/<h\d[^>]*margin:(\d+)px 0 2px/g)].map(m => Number(m[1]));
  assert.deepEqual(tops, [0, 8], "首个标题上间距 0，其后 8px；下间距恒 2px");
  assert.match(html, /<ul style="margin:0 0 2px;/, "列表上外边距 0");
});

test("renderField: 两个无序列表行距一致——bullet_list 与大纲列表同为 1.7", () => {
  assert.match(renderField(["a", "b"], "bullet_list"), /<ul style="margin:4px 0;padding-left:20px;line-height:1\.7">/, "bullet_list 行高 1.7");
  assert.match(renderField("## T\n- a", "outline"), /line-height:1\.7/, "大纲容器行高 1.7");
  assert.match(renderField("正文", "rich_text"), /<div style="font-size:13px;line-height:1\.7;color:var\(--text-1\)">/, "富文本行高 1.7");
});

test("renderField: 大纲引导线——最外层 #c2d9b2（中间品牌色），嵌套层 #d6e6cd → #eaf2e6，其它字段不挂", () => {
  const outer = "border-left:2px solid #c2d9b2";
  const md = renderField("## T\n- a", "outline");
  assert.ok(md.includes(outer), "Markdown 大纲的最外层引导线");
  assert.deepEqual(railChains(md)[0], ["h2", ["#c2d9b2"]], "一级被最外那条裹着");
  const arr = renderField([{ title: "A", children: [{ title: "B", children: [{ title: "C", children: [] }] }] }], "outline");
  assert.deepEqual(railChains(arr)[0], ["ul", ["#c2d9b2"]], "存量数组分支的顶层 UL 在最外那条引导线里");
  const arrRails = [...arr.matchAll(/<ul style="margin:2px 0;(?:border-left:2px solid (#[0-9a-f]{6});padding-left:10px|padding-left:16px);list-style:none">/g)].map(m => m[1] || "无");
  assert.deepEqual(arrRails, ["无", "#d6e6cd", "#eaf2e6"],
    "嵌套 <ul> 按深度取色，字段外观不因数据形态与 Markdown 分支分裂");
  assert.ok(!renderField("正文", "rich_text").includes(outer), "富文本不挂");
  assert.ok(!renderField(["a"], "bullet_list").includes(outer), "要点列表不挂");
});

test("renderField: 引导线每级台阶 = HEADING_INDENT（RAIL_PAD 必须由 HEADING_INDENT 派生，不能被写死）", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  assert.match(src, /const HEADING_INDENT = 12;/, "HEADING_INDENT 仍是 12（改它等于改层级台阶）");
  assert.match(src, /const RAIL_PAD = HEADING_INDENT - RAIL_WIDTH;/, "RAIL_PAD 由 HEADING_INDENT 派生，防止写死后与台阶脱钩");
  assert.ok(railChains(renderMarkdown("## A\n### B\n- b")).some(([, c]) => c.length),
    "样式表里带引导线的层级确实存在（否则上面两条守卫都空转）");
});

test("renderFieldsSection: 字段间距 8→12px", () => {
  const html = renderFieldsSection({ fields: { a: "x", b: "y" }, formats: { a: "rich_text", b: "rich_text" }, labels: { a: "A", b: "B" } });
  assert.equal([...html.matchAll(/<div style="margin:12px 0">/g)].length, 2, "每个字段上下 12px");
  assert.ok(!html.includes('margin:8px 0"><div style="font-weight:600'), "不再是 8px");
});

// ---- F36：页内锚点链接（大纲 → 原文跳转）----
test("renderMarkdown: [标题](#ws-anc-1) 渲染为页内锚点链接（无 target/_blank）", () => {
  const html = renderMarkdown("## [第一节](#ws-anc-1)\n- [小结](#ws-anc-2)");
  assert.match(html, /<h2[^>]*><a href="#ws-anc-1" style="color:inherit;text-decoration:underline">第一节<\/a><\/h2>/, "标题渲染为锚点链接（继承色+下划线）");
  assert.match(html, /<a href="#ws-anc-2" style="color:inherit;text-decoration:underline">小结<\/a>/, "列表项同样渲染");
  assert.ok(!html.includes('target="_blank"'), "同文档跳转不带 target");
});

test("renderMarkdown: 锚点白名单外的写法不产生链接（注入向量）", () => {
  const cases = [
    ["[x](javascript:alert(1))", "javascript: 不匹配任何分支"],
    ["[x](#a b)", "空格断类，不产生链接"],
    ["[x](#)", "空 id 不产生链接"],
    ['[x](#a"onmouseover="alert(1))', "引号不在白名单字符类内"],
  ];
  for (const [src, why] of cases) {
    const html = renderMarkdown(src);
    assert.ok(!html.includes('<a href="'), `${why}: ${src}`);
    assert.ok(html.includes("[x]("), `原文保留为纯文本: ${src}`);
  }
});

test("renderMarkdown: http 链接行为不变；存量数组大纲分支不产生页内锚点", () => {
  const http = renderMarkdown("[外站](https://a.com/x)");
  assert.match(http, /<a href="https:\/\/a.com\/x" target="_blank" rel="noopener noreferrer">外站<\/a>/);
  const tree = renderField([{ title: "T", children: ["a"] }], "outline");
  assert.ok(!tree.includes('<a href="#'), "树形分支标题是 esc 纯文本，无锚点概念");
});

test("F36 跨文件守卫：frag 正则与替换在 popup-render.js（扩展面板/烘焙外壳）与 worker util.js（分享页）逐字同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const w = workerSrc.match(/frag: (\/[^\n]*\/g),/);
  const p = popupSrc.match(/MD_FRAG_RE = (\/[^\n]*\/g);/);
  assert.ok(w && p, "两侧都能定位到 frag 正则字面量");
  assert.equal(w[1], p[1], "frag 正则逐字同源");
  const wRep = workerSrc.match(/\.replace\(INLINE\.frag, ("(?:[^"]|\\.)*")\)/);
  const pRep = popupSrc.match(/\.replace\(MD_FRAG_RE, ('(?:[^']|\\.)*')\)/);
  assert.ok(wRep && pRep, "两侧都能定位到替换串");
  // worker 是双引号字面量（JSON 可解析）、popup 是单引号字面量——解出真实值再比，而非比对源码字面
  assert.equal(JSON.parse(wRep[1]), pRep[1].slice(1, -1), "替换串同值（color:inherit + 下划线的锚点链接）");
});

test("F36 跨文件守卫：renderList 小结兜底链接串（含继承色样式）在 popup-render.js 与 worker util.js 逐字同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const needle = '<a href="#${c.anchor}" style="color:inherit;text-decoration:underline">';
  assert.ok(workerSrc.includes(needle), "worker 兜底链接带继承色样式");
  assert.ok(popupSrc.includes(needle), "popup 兜底链接带继承色样式（缺样式会落 UA 默认蓝，同屏黑白混杂）");
});

// ---- F36：分享页锚点跳转脚本（ANCHOR_SCRIPT）----
test("wrapHtmlContent: 两个分支都在 </body> 前注入锚点跳转脚本", () => {
  const full = wrapHtmlContent("<html><head></head><body><h2 id=\'ws-anc-0\'>T</h2><p>x</p></body></html>",
    { title: "t", url: "https://a/" }, "sid", { fields: { outline: "## A" }, formats: { outline: "outline" }, labels: { outline: "大纲" } });
  assert.ok(full.includes("a[href^=\"#\"]"), "完整文档分支含锚点脚本");
  assert.ok(full.indexOf("a[href^=\"#\"]") < full.lastIndexOf("</body>"), "脚本在 </body> 之前");
  const frag = wrapHtmlContent("<p>片段</p>", { title: "t", url: "https://a/" }, "sid", null);
  assert.ok(frag.includes("a[href^=\"#\"]"), "片段分支含锚点脚本");
});

test("F36 跨文件守卫：ANCHOR_SCRIPT（worker）与 SHARE_ANCHOR_SCRIPT（popup）逐字同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const w = workerSrc.match(/const ANCHOR_SCRIPT = `([\s\S]*?)`;/);
  const p = popupSrc.match(/const SHARE_ANCHOR_SCRIPT = `([\s\S]*?)`;/);
  assert.ok(w && p, "两侧都能定位到脚本模板字面量");
  assert.equal(w[1], p[1], "脚本逐字同源（两端一条真相）");
  // Playwright 实测回归：<base> 页面里死锚点的默认导航会逃逸到 base 域，preventDefault
  // 必须无条件先于 getElementById 命中判定（命中才拦 = 死锚点逃逸）。
  assert.ok(w[1].includes("if(!a)return;ev.preventDefault();"), "preventDefault 无条件且在命中判定之前");
  // F36 死锚点兜底（2026-09-17）：缺失的 ws-anc/ws-par 目标不要再静默 no-op，向后找第一个
  // 可解析自锚点；但回退仅作用于自建 ws- 命名空间（id.indexOf('ws-anc')===0||...），
  // 源页自带死片段链接保持原行为——这两处结构标记必须两镜像同存（anchor-fallback.test.mjs 跑行为）。
  assert.ok(w[1].includes("if(id.indexOf('ws-anc')===0||id.indexOf('ws-par')===0)"), "兜底存在且限定 ws- 命名空间");
});

// ---- F36 迭代三（2026-09-15）：小结自动链接恢复（段落锚点 ws-par + 章节锚点兜底）----
test("F36 worker 锚点链接：无链接小结包当前章节锚点；模型自带锚点/http 链接不嵌套 <a>", () => {
  const html = renderMarkdown(
    "## [Gate control theory](#ws-anc-3)\n- 小结甲\n- 看[这篇](https://a.com)文章\n- 详见[闸门机制](#ws-par-7)\n" +
    "## 纯标题\n- 小结丙"
  );
  assert.ok(html.includes('<a href="#ws-anc-3" style="color:inherit;text-decoration:underline">'), "标题锚点链接继承色 + 下划线");
  assert.ok(html.includes('>Gate control theory</a>'), "链接文本是大纲标题自身");
  assert.ok(/<li[^>]*><a href="#ws-anc-3" style="color:inherit;text-decoration:underline">小结甲<\/a><\/li>/.test(html), "无链接小结 → 渲染器包当前章节锚点（与 frag 分支同款继承色，防 UA 默认蓝）");
  assert.ok(/<li[^>]*>看<a href="https:\/\/a\.com"/.test(html), "小结自带的 http 链接正常渲染");
  assert.ok(/<li[^>]*>详见<a href="#ws-par-7"/.test(html), "小结自带的段落锚点链接按 frag 分支渲染（继承色）");
  assert.ok(!/<a href="#ws-anc-3"[^>]*>小结甲<\/a>\s*<\/a>/.test(html), "无 a-in-a 嵌套");
  const plain = renderMarkdown("## [Gate control theory](#ws-anc-3)\n- 看[这篇](https://a.com)文章\n- 详见[闸门机制](#ws-par-7)");
  assert.ok(!plain.includes('<a href="#ws-anc-3">看') && !plain.includes('<a href="#ws-anc-3">详见'), "自带任何页内/http 链接的小结不叠加章节锚点包裹");
  const noAnchor = renderMarkdown("## 纯标题\n- 小结丙");
  assert.ok(/<li[^>]*>小结丙<\/li>/.test(noAnchor) && !noAnchor.includes('<a href="#'), "章节无锚点 → 小结保持纯文本");
});

test("F36 worker 锚点链接：旧分享（无锚点纯标题大纲）零回归", () => {
  const html = renderMarkdown("## 背景\n- 小结甲");
  assert.ok(!html.includes('<a href="#'), "无锚点 → 不产生页内链接");
});

// ---- F37 修复（2026-09-17）：renderMarkdown 表格分支（镜像 extension/popup-render.js）----
test("F37 表格：markdown 表格渲染为 table（表头 th + 数据行 td）；字面竖线不再进正文", () => {
  const html = renderMarkdown([
    "### 价格维度",
    "| 方面 | 网页所述 |",
    "|------|---------|",
    "| 中国模型 | 仍然更便宜 |",
    "| 美国模型 | 单 token 更贵 |",
  ].join("\n"));
  assert.match(html, /<table[^>]*border-collapse:collapse/, "渲染为 table");
  assert.match(html, /<th[^>]*>方面<\/th>/, "表头单元格");
  assert.match(html, /<td[^>]*>中国模型<\/td>/, "数据单元格");
  assert.ok(!html.includes("| 方面 |"), "字面竖线不出现");
  assert.ok(!html.includes("|---"), "分隔行不渲染");
  assert.match(html, /<h3[^>]*>价格维度<\/h3>/, "表格前标题正常");
});

test("F37 表格：单元格走行内渲染 + 外层竖线可省 + 表格后段落照常 + 围栏内不解析", () => {
  const html = renderMarkdown([
    "方面 | 网页所述",
    "--- | ---",
    "结论 | 应按 **每任务成本** 比较",
    "",
    "表格后的段落。",
  ].join("\n"));
  assert.match(html, /<table/, "无外层竖线也识别");
  assert.match(html, /<strong>每任务成本<\/strong>/, "单元格内粗体生效");
  assert.match(html, /<p[^>]*>表格后的段落。<\/p>/, "表格后段落正常");
  // 误判防护：散文竖线 / 孤立分隔行 / 围栏内
  assert.ok(!renderMarkdown("选项 A | 选项 B 都是可以的。").includes("<table"), "散文竖线不误判");
  assert.ok(!renderMarkdown("|---|\n|------|").includes("<table"), "孤立分隔行不产生表格");
  const fenced = renderMarkdown("```\n| a | b |\n|---|---|\n| 1 | 2 |\n```");
  assert.ok(!fenced.includes("<table"), "围栏内不渲染表格");
  assert.match(fenced, /<pre/, "围栏仍渲染为 pre");
  // 单元格内容仍被转义（原始 HTML 不注入）
  const xss = renderMarkdown("| a |\n|---|\n| <img src=x onerror=1> |");
  assert.ok(!xss.includes("<img"), "单元格内原始 HTML 被转义");
  assert.ok(xss.includes("&lt;img"), "转义可见");
});

test("F37 跨文件守卫：表格辅助函数与样式在 popup-render.js 与 worker util.js 同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const extract = (src) => {
    const fn = src.match(/function renderMdTable\(header, rows, inlineFn\) \{[\s\S]*?\n\}/);
    assert.ok(fn, "renderMdTable 函数体可定位");
    // 双引号字面量（worker）与单引号字面量（popup）解出真实值再比——同 F36 守卫按值比对的思路
    const styles = (fn[0].match(/style="([^"]*)"/g) || []).map((s) => s.slice(7, -1));
    const body = fn[0].replace(/["']/g, "");
    return { styles, body, cell: src.match(/MD_TABLE_CELL = ["']([^"']*)["']/)[1], sep: src.match(/MD_TABLE_SEP_RE = (\/[^\n]*?\/);/)[1] };
  };
  const w = extract(workerSrc);
  const p = extract(popupSrc);
  assert.deepEqual(w.styles, p.styles, "表格/表头/单元格 style 逐值同源");
  assert.equal(w.body, p.body, "函数体（去引号后）逐字同源");
  assert.equal(w.cell, p.cell, "MD_TABLE_CELL 同源");
  assert.equal(w.sep, p.sep, "分隔行正则同源");
});

test("F36 大纲渲染兜底：缺 # 的大纲标题/小结在 worker renderField('outline') 中自动渲染为页内锚点链接", () => {
  const md = [
    "## [Earendil 推出 Pi Roam](ws-anc-0)",
    "- 无链接小结应继承章节锚点",
    "## [Pi Roam：长期运行智能体的协作平台](h-add-more-agents)",
    "- [小结缺井号](ws-par-0)",
    "- 恶意 [x](javascript:alert(1)) 与代码 handlers[k](v)",
  ].join("\n");
  const html = renderField(md, "outline");
  assert.match(html, /<h2[^>]*><a href="#ws-anc-0" style="color:inherit;text-decoration:underline">Earendil 推出 Pi Roam<\/a><\/h2>/, "缺 # 的 ws-anc-0 标题渲染为可点链接");
  assert.match(html, /<h2[^>]*><a href="#h-add-more-agents" style="color:inherit;text-decoration:underline">Pi Roam：长期运行智能体的协作平台<\/a><\/h2>/, "缺 # 的源页 id 标题渲染为可点链接");
  assert.ok(!html.includes("(ws-anc-0)") && !html.includes("(h-add-more-agents)"), "不再裸露原始 Markdown 括号语法");
  assert.match(html, /<li[^>]*><a href="#ws-anc-0" style="color:inherit;text-decoration:underline">无链接小结应继承章节锚点<\/a><\/li>/, "标题补齐 # 后 curAnchor 正常工作");
  assert.match(html, /<li[^>]*><a href="#ws-par-0" style="color:inherit;text-decoration:underline">小结缺井号<\/a><\/li>/, "缺 # 的小结渲染为可点链接");
  assert.ok(!html.includes('href="javascript:'), "注入向量不产生链接");
  assert.ok(html.includes("handlers[k](v)"), "不误改代码数组调用");
});

test("F36 跨文件守卫：normalizeOutlineAnchors 在 popup-render.js 与 worker util.js 逐字同源", async () => {
  const fs = await import("node:fs");
  const workerSrc = fs.readFileSync(new URL("../src/util.js", import.meta.url), "utf8");
  const popupSrc = fs.readFileSync(new URL("../../extension/popup-render.js", import.meta.url), "utf8");
  const w = workerSrc.match(/function normalizeOutlineAnchors\(text\) \{[\s\S]*?\n\}/);
  const p = popupSrc.match(/function normalizeOutlineAnchors\(text\) \{[\s\S]*?\n\}/);
  assert.ok(w && p, "两侧都能定位到 normalizeOutlineAnchors 函数体");
  assert.equal(w[0], p[0], "normalizeOutlineAnchors 逐字同源");
});
