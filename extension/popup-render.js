/**
 * popup-render.js — 面板端渲染器（纯函数，零 DOM 交互）
 *
 * 由 popup.js 按域拆出（F51 模块拆分，2026-09-22）。两部分：
 *   1. Markdown / 字段渲染器：LLM 输出 → 白名单安全 HTML（esc 先转义，不解析任意 HTML）
 *   2. full 自包含分享页外壳：抓取 HTML + meta + 摘要 + 问答 → 最终分享页（镜像 worker/src/util.js）
 *
 * 与 worker/src/util.js 有「逐字同源」的片段（SORT_SCRIPT / ANCHOR_SCRIPT / frag 链接正则 /
 * 大纲引导线与字号阶梯），由 worker/test/render.test.mjs、qa.test.mjs 的同源守卫测试盯着——
 * 这些守卫直接读本文件，改名会同时打断两侧。
 *
 * 加载顺序见 extension/modules.json（本文件在 popup.js 之前加载）。对外符号沿用扁平全局函数
 * （popup.test.mjs 直接调 window.renderMarkdown / window.assembleFullShareHtml，sidepanel.js 也复用），
 * 故不额外套命名空间。
 */
// ---- 扩展端渲染器（与 worker/src/util.js 同契约：白名单安全渲染，LLM 输出先转义）----

// HTML 转义（顺序敏感：& 必须先转）
function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 行内 Markdown（白名单：链接/页内锚点/行内代码/粗体/斜体）
// 输入已由 renderMarkdown 预转义，此处不再转义（与 worker 同契约，避免 & 等二次转义显示错误）。
// 页内锚点分支（F36）：[标题](#ws-anc-N) → 同文档跳转链接，字符类白名单挡掉 javascript: 等；
// 样式 color:inherit——锚点链接只出现在大纲标题行里，用默认蓝会在整片深色标题中跳出来
// （2026-09-15 用户反馈），改继承所在标题的颜色，只留下划线标记可点。
// 与 worker util.js INLINE.frag 同源（正则与替换逐字一致）。
const MD_FRAG_RE = /\[([^\]]+)\]\(#([A-Za-z0-9_-]+)\)/g;
function mdInline(s) {
  return s
    .replace(MD_FRAG_RE, '<a href="#$2" style="color:inherit;text-decoration:underline">$1</a>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code style="background:var(--surface-2);padding:1px 4px;border-radius:3px">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

// 标题字号阶梯（相对字段正文字号的 em，故 popup 14px / 分享页 13px 两种基准都适用）。
// 浏览器默认 h2=1.5em(=21px) / h3=1.17em 在侧栏里会压过整块摘要，改用贴近正文的阶梯：
// 只留 1px 级的层次差，靠加粗维持「这是标题」（2026-09-10 用户实测反馈：标题字体过大）。
// 与 worker util.js HEADING_SIZE 同源。
const HEADING_SIZE = { 1: 1.15, 2: 1.07, 3: 1, 4: 0.93, 5: 0.9, 6: 0.9 };

// 大纲层级缩进（px，非 em——em 会按各元素自身字号解析，标题(1.07em)与列表(1em)会算出不同值，
// 台阶就对不齐了）。每深一级由一层引导线包裹层提供：border 2px + padding 10px = HEADING_INDENT；
// 紧随标题的列表再相对该标题右移 LIST_BASE。
// 为什么层级必须靠缩进而不是靠字号：字号阶梯一级只差 1px（15/14/13px），实测在那个尺度下
// 完全看不出来，用户看到的是一整片加粗文本（2026-09-10 实测：三级标题都渲染成了同一片灰）。
// 横向位置是唯一能一眼数出层级的线索。与 worker util.js 同源。
const HEADING_INDENT = 12;
const LIST_BASE = 18;

// 标题上间距（下间距固定 3px）：上 > 下才谈得上「这个标题领着自己下面那组条目」的邻近性分组。
// 首个标题取 0——字段标签已经把它与上一个字段隔开了，再加一份只会让大纲比别的字段多出一截空档
// （2026-09-11 实测截图：标签→首标题 37.8px，而摘要 27.5 / 要点 28.0）。
// 12→8 是同日第二次收：12px 时大纲的纵向节奏在 23.8/27.5/35.8 之间跳，其它字段却是一路 23.8 均速，
// 这是「大纲跟别的字段不像一家人」的主因——标题外边距贡献的空档是行距差（1.7 vs 1.6）的 2.6 倍。
// 层级本身由缩进承担，标题上下 8:3 仍是不对称的，分组不丢。
const HEADING_TOP = 8;

// 标题下间距 3 → 2px，同时把列表的上外边距 2px 收成 0（2026-09-11 用户要求「略微减少标题与其下
// 无序列表正文之间的间距」）。实测墨迹空档：标题→首条目 16.17 → 13.17px。
// 用户的约束是「不小于无序列表条目之间的间距」——大纲条目的 li 没有外边距，条目间墨迹空档 = 行距
// 减字面高 ≈ 10.78px，13.17 ≥ 10.78 成立，所以不需要动用兜底方案（先减条目间距）。
const HEADING_BOTTOM = 2;

// 大纲的左侧引导线：每深一级套一层竖线（2026-09-11 用户要求「第二、三层级也有引导线，
// 用从深到浅的主题色」——此前只有最外面那一条）。`railStyle(depth)` 同时提供缩进与线本身，
// 所以标题不再自己带 padding-left（见 HEADING_INDENT）。
//
// 颜色由深到浅取品牌色阶：--brand-5(#c2d9b2) → --brand-2(#d6e6cd) → --brand-1(#eaf2e6)。
// 越往里越浅是有意的——层级越深，线越退让，不与正文抢注意力；反过来（外浅内深）会让最里层最重，
// 而最里层恰恰是内容最少、最不需要强调的一层。
// 最深用 --brand-5 而不是品牌色阶里最深的 --brand-7(#97b981)：后者是字段名/激活态的颜色，
// 2px 竖线用它会在整块大纲里跳出来，正好与「细淡的引导线」相反。
// 写死色值而非 var(--brand-5)：渲染结果会被烘进分享页 HTML，那里没有扩展的 :root 令牌，
// var() 解析失败会退化成继承色（同 renderFields 里字段名品牌绿的处理）。
// 超出第三级（模型没守「≤3 层」）沿用最浅那色，只继续缩进不再加深新的色。
const RAIL_WIDTH = 2;
const RAIL_PAD = HEADING_INDENT - RAIL_WIDTH; // 10：与 RAIL_WIDTH 相加必须正好等于 HEADING_INDENT
const RAIL_COLORS = ['#c2d9b2', '#d6e6cd', '#eaf2e6'];
const railStyle = (depth) => `border-left:${RAIL_WIDTH}px solid ${RAIL_COLORS[Math.min(depth, RAIL_COLORS.length - 1)]};padding-left:${RAIL_PAD}px`;

// 最外层那条（深度 0）：把整块大纲框成「一个结构体」，与摘要/要点的普通散文段区分开。
// 2026-09-11 前这里是用户指定的 #edf2f7（细淡蓝灰，让正文不贴线）；加了二、三级引导线后
// 按用户「从深（中间的品牌色）到浅（最浅的品牌色）」的要求统一进品牌色阶，它成了色阶最深的一级。
// 与 worker util.js OUTLINE_RAIL 同源。
const OUTLINE_RAIL = railStyle(0);

// 极简 Markdown 渲染（白名单子集）：代码块/标题/引用/无序/有序/行内样式/表格
// 表格（F37，2026-09-17 用户实测补）：模型在自由散文里会输出 markdown 表格（摘要字段的提示词禁表格，
// 问答没有这条约束），旧渲染器只认标题/列表，表格整块落成字面竖线段落。视觉沿用摘要「表格」字段的样式
// （表头浅灰底、数据行仅上边框、无竖线），与产品内已有表格外观一致。与 worker/src/util.js 同源（守卫测试盯住）。
// 成表条件：本行含竖线 **且下一行是分隔行**（|---|:--:|）——散文里偶见的竖线不会被吞；围栏/引用分支优先级更高。
// 单元格下限 6em（=72px@12px）：中文可任意断行，自动布局下浏览器会把短标签列压到 1 字宽
// （实测「中国模型」竖排成 4 行，2026-09-17 Playwright 复现）；给每列一个下限后首列恢复 1 行且不溢出。
const MD_TABLE_CELL = 'padding:5px 8px;min-width:6em';
// 分隔行：每个单元格只由 - 与可选 : 组成（至少一个 -），外层竖线可选
const MD_TABLE_SEP_RE = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
function isMdTableSeparator(line) {
  const s = String(line).trim();
  return s.includes('-') && MD_TABLE_SEP_RE.test(s);
}
// 拆行：去掉首尾可选竖线后按 | 切分并 trim（模型常省略外层竖线）
function splitMdTableRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}
function renderMdTable(header, rows, inlineFn) {
  const th = `<th style="${MD_TABLE_CELL};background:var(--surface-2);text-align:left;font-size:12px">`;
  const td = `<td style="${MD_TABLE_CELL};border-top:1px solid var(--border);font-size:12px">`;
  const head = header.map((c) => `${th}${inlineFn(c)}</th>`).join('');
  const body = rows.map((r) => `<tr>${header.map((_, i) => `${td}${inlineFn(r[i] ?? '')}</td>`).join('')}</tr>`).join('');
  return `<table style="border-collapse:collapse;width:100%;margin:6px 0"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function renderMarkdown(text) {
  const lines = esc(text).split('\n');
  const out = [];
  let inCode = false;
  // 标题层级归一化：以全文最浅的标题为 0 级。提示词要求大纲从 ## 起，但模型有时从 #（当文档标题）
  // 或直接 ### 起——不做归一化时 lv=1 被夹到 0、真正的一级反而顶格，整个台阶就是错的。
  let minLevel = 7;
  for (let i = 0, fence = false; i < lines.length; i++) {
    if (/^```/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const m = lines[i].match(/^\s*(#{1,6})\s+/);
    if (m && m[1].length < minLevel) minLevel = m[1].length;
  }
  if (minLevel === 7) minLevel = 0; // 全文无标题
  // 已打开的引导线包裹层数（1..railDepth，恒连续）。层级现在由**包裹层**表达：
  // 每深一级套一层 railStyle，标题/列表本身不再带层级偏移——同一个容器里的东西天然同层，
  // 「这条列表归上面那个标题」也不再靠算出来的数字，而是靠它在谁的包裹层里（结构即归属）。
  let railDepth = 0;
  const closeRailsTo = (d) => { while (railDepth > d) { out.push('</div>'); railDepth--; } };
  const openRailsTo = (d) => { while (railDepth < d) { railDepth++; out.push(`<div style="${railStyle(railDepth)}">`); } };
  // 缓冲中的列表条目 {indent, ol, text, anchor}——与 worker util.js renderMarkdown 同源：
  // 连续列表条目按前导空格缩进合并成嵌套 <ul>/<ol>；被非列表行打断即整体刷新。
  // anchor（F36 迭代三恢复）：该条目所属章节的锚点 id——小结没有模型给的链接时，渲染器把整条
  // 包成所属章节的跳转链接（确定性兜底；模型按提示词 v5 会给小结链段落锚点，那种自带链接不包）。
  let items = null;
  // 当前章节锚点：从标题行里的 [标题](#id) 提取（h[2] 已整体 esc 过，但 frag 正则的
  // 字符都不在 esc 转义集里，直接匹配安全）。标题没带链接 → null。
  let curAnchor = null;
  const renderList = (children) => {
    const childOl = children.length > 0 && children.every((c) => c.ol);
    const tag = childOl ? 'ol' : 'ul';
    const lis = children.map((c) => {
      // 小结自带链接（模型链的段落/标题/http）时不嵌套 <a>（HTML 不允许 a 嵌 a，浏览器会拆开排版）
      // 兜底链接与 frag 分支同款样式（color:inherit + 下划线）——不带样式会落 UA 默认蓝，
      // 同一屏里「模型链过的小结黑、兜底小结蓝」（2026-09-15 用户实测截图）
      const linked = c.anchor && !/\]\((?:https?:|#)[^)]*\)/.test(c.text);
      const body = linked ? `<a href="#${c.anchor}" style="color:inherit;text-decoration:underline">${mdInline(c.text)}</a>` : mdInline(c.text);
      return `<li>${body}${c.children.length ? renderList(c.children) : ''}</li>`;
    }).join('');
    // 列表上外边距 2px → 0：让标题与它下面那组条目更紧（见 HEADING_BOTTOM）。
    // 列表内条目之间的间距不动——那正是「标题→列表」不许低于的下限。
    // 不再有 offset 参数：列表整段的层级偏移由它所在的引导线包裹层提供（原来那个
    // curLevel-minLevel 的乘法是扁平输出时代替包裹层用的）。
    const style = childOl ? `margin:0 0 2px;padding-left:24px;list-style:decimal` : `margin:0 0 2px;padding-left:${LIST_BASE}px;list-style:disc`;
    return `<${tag} style="${style}">${lis}</${tag}>`;
  };
  const flushList = () => {
    if (!items) return;
    const root = { children: [] };
    const stack = [];
    for (const it of items) {
      while (stack.length && stack[stack.length - 1].indent >= it.indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].node : root;
      const node = { ol: it.ol, text: it.text, anchor: it.anchor, children: [] };
      parent.children.push(node);
      stack.push({ indent: it.indent, node });
    }
    out.push(renderList(root.children));
    items = null;
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (/^```/.test(line)) {
      flushList();
      if (inCode) { out.push('</pre>'); inCode = false; }
      else { out.push('<pre style="background:var(--surface-2);padding:6px;overflow-x:auto">'); inCode = true; }
      continue;
    }
    // 围栏内：原始转义行按纯文本保留，不跑标题/引用/列表/表格解析（保证 </pre> 收尾与内容原样）
    if (inCode) { out.push(`${line}\n`); continue; }
    // 表格（F37）：本行含竖线（且本身不是分隔行）+ 下一行是分隔行 → 成表，连续竖线行并入本表（空行终止）
    if (line.includes('|') && !isMdTableSeparator(line) && li + 1 < lines.length && isMdTableSeparator(lines[li + 1])) {
      flushList();
      const header = splitMdTableRow(line);
      const rows = [];
      let ri = li + 2;
      while (ri < lines.length && lines[ri].trim() && lines[ri].includes('|') && !isMdTableSeparator(lines[ri])) {
        rows.push(splitMdTableRow(lines[ri]));
        ri++;
      }
      out.push(renderMdTable(header, rows, mdInline));
      li = ri - 1; // 跳过已消费的数据行（循环自增补回 1）
      continue;
    }
    // 容忍前导空白：模型常把标题也缩进，旧正则只认顶格 # 会把 "  ## 标题" 渲染成字面井号（2026-09-10）
    const h = line.match(/^\s*(#{1,6})\s+(.*)/);
    if (h) {
      flushList();
      const lv = h[1].length;
      // 首个标题上间距 0（与摘要/要点「标签→首行」的空档对齐，见 HEADING_TOP）。
      // 必须在 push 包裹层之前算：包裹层的 <div> 也会进 out，会把首个标题误判成「不是首个」。
      const top = out.length ? HEADING_TOP : 0;
      const depth = Math.max(0, lv - minLevel);
      closeRailsTo(depth); // 先收掉比本级更深的层，再补开不足的层（标题跳级时中间层也补上）
      openRailsTo(depth);
      // F36：更新当前章节锚点（供其下小结兜底链接）；本标题没带链接则清空（后续小结不链接）
      const am = h[2].match(/\[([^\]]*)\]\(#([A-Za-z0-9_-]+)\)/);
      curAnchor = am ? am[2] : null;
      // 标题自身不再带 padding-left：层级偏移完全由包裹层提供，加了就翻倍
      out.push(`<h${lv} style="margin:${top}px 0 ${HEADING_BOTTOM}px;font-size:${HEADING_SIZE[lv] || 0.9}em;font-weight:700">${mdInline(h[2])}</h${lv}>`);
      continue;
    }
    const q = line.match(/^&gt;\s?(.*)/);
    if (q) { flushList(); out.push(`<blockquote style="border-left:3px solid var(--border-strong);padding-left:8px;color:var(--text-2)">${mdInline(q[1])}</blockquote>`); continue; }
    const lm = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (lm) {
      const indent = lm[1].replace(/\t/g, '  ').length;
      if (!items) items = [];
      items.push({ indent, ol: /^\d+\./.test(lm[2]), text: lm[3], anchor: curAnchor });
      continue;
    }
    flushList();
    if (line.trim()) out.push(`<p>${mdInline(line)}</p>`);
  }
  flushList();
  closeRailsTo(0); // 收尾：把还开着的引导线包裹层全部合上（未闭合的标签会把后面的字段吞进大纲）
  return out.join('');
}

// 归一化大纲里偶发漏写 `#` 的锚点链接（如 `## [标题](ws-anc-0)` / `## [标题](h-add-more-agents)`），
// 与 worker/src/util.js 同源（跨文件守卫测试盯住）：只动白名单 `[A-Za-z0-9_-]+`，跳过围栏与行内反引号。
function normalizeOutlineAnchors(text) {
  const s = String(text == null ? '' : text);
  if (!s || !s.includes('](')) return s;
  const BARE_LINK_RE = /\[([^\]]+)\]\(\s*(#?)\s*([A-Za-z0-9_-]+)\s*\)/g;
  const WHOLE_BULLET_RE = /^\s*(?:[-*]|\d+\.)\s+\[[^\]]+\]\(\s*#?\s*[A-Za-z0-9_-]+\s*\)\s*[。.]?\s*$/;
  const WS_ID_RE = /^ws-(?:anc|par)-/;
  const lines = s.split('\n');
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode || !line.includes('](')) continue;
    const isHeading = /^\s*#{1,6}\s+/.test(line);
    const isWholeBullet = !isHeading && WHOLE_BULLET_RE.test(line);
    const parts = line.split(/(`[^`]*`)/);
    let changed = false;
    for (let pi = 0; pi < parts.length; pi += 2) {
      const seg = parts[pi];
      if (!seg || !seg.includes('](')) continue;
      const next = seg.replace(BARE_LINK_RE, (whole, label, hash, id, offset) => {
        if (hash === '#' && whole === `[${label}](#${id})`) return whole;
        const prevCh = offset > 0 ? seg[offset - 1] : '';
        if (/[A-Za-z0-9_$]/.test(prevCh)) return whole;
        if (hash === '#' || WS_ID_RE.test(id) || isHeading || isWholeBullet) {
          changed = true;
          return `[${label}](#${id})`;
        }
        return whole;
      });
      if (next !== seg) parts[pi] = next;
    }
    if (changed) lines[i] = parts.join('');
  }
  return lines.join('\n');
}

// 按字段格式渲染单个值；未知格式回退通用文本；值为 null 返回空串
function renderField(value, format) {
  if (value == null) return '';
  if (value && value.error) return `<div style="color:var(--text-3)">（解析失败：${esc(value.error)}）</div>`;
  switch (format) {
    case 'rich_text': case 'markdown':
      return `<div style="line-height:1.7">${renderMarkdown(value)}</div>`;
    case 'text':
      return `<div>${esc(value)}</div>`;
    case 'bullet_list':
      // 行高与 rich_text / outline 对齐（1.7）：此前要点是 1.6（继承 #summaryFields），同一张面板里
      // 两个无序列表却有两种行距——2026-09-11 用户反馈「大纲与其他字段行间距不一致」实测到的正是这处
      return `<ul style="line-height:1.7;padding-left:18px">${(Array.isArray(value) ? value : []).map(i => `<li style="margin:3px 0">${esc(i)}</li>`).join('')}</ul>`;
    case 'outline': {
      // 2026-09-10 起大纲默认是 Markdown 字符串（## 分级标题 + "- " 小结），直接走 Markdown 渲染。
      // 数组分支只服务存量分享与仍回传 {title,children} 的旧模型（两个分支同挂引导线，字段外观不分裂）。
      if (!Array.isArray(value)) return `<div style="line-height:1.7;${OUTLINE_RAIL}">${renderMarkdown(normalizeOutlineAnchors(String(value)))}</div>`;
      // 第一层级(顶层)节点标题加粗，便于扫结构；子级保持常规字重（2026-08-31，镜像 worker util.js）
      // 每个嵌套的 <ul>（depth ≥ 1）自带一条引导线，颜色按深度取色阶——与 Markdown 分支同一套，
      // 存量分享里的大纲不因为换了数据形态就换外观。
      const walk = (n, depth) => `<ul style="${depth ? railStyle(depth) : 'padding-left:14px'};list-style:none">${n.map(x => {
        const weight = depth === 0 ? ';font-weight:bold' : '';
        return `<li><details open><summary style="cursor:pointer${weight}">${esc(x.title)}</summary>${(x.children || []).length ? walk(x.children, depth + 1) : ''}</details></li>`;
      }).join('')}</ul>`;
      return `<div style="${OUTLINE_RAIL}">${walk(value, 0)}</div>`;
    }
    case 'task_list':
      return `<ul style="list-style:none;padding-left:2px">${(Array.isArray(value) ? value : []).map(i => `<li><label><input type="checkbox" disabled${i.done ? ' checked' : ''}> ${esc(i.text)}</label></li>`).join('')}</ul>`;
    case 'table':
      // data-i 用 map 的下标而非 columns.indexOf(c)：重复列名时 indexOf 会给两列同一个下标，
      // 点第二列实际排的是第一列（排序塌缩）。不写内联 onclick——MV3 CSP（script-src 'self'）
      // 会拦掉内联事件处理器，面板内点表头只会报 CSP 错误、毫无反应；改由本文件的事件委托驱动。
      return value && Array.isArray(value.columns) && Array.isArray(value.rows) ? `<table style="border-collapse:collapse;width:100%"><thead><tr>${value.columns.map((c, i) => `<th data-i="${i}" style="cursor:pointer;padding:4px 8px;background:#eef1f6;text-align:left">${esc(c)} ⇅</th>`).join('')}</tr></thead><tbody>${value.rows.map(r => `<tr>${value.columns.map((_, i) => `<td style="padding:4px 8px;border-top:1px solid #eee">${esc(r[i] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '';
    case 'quote_list':
      return (Array.isArray(value) ? value : []).map(q => `<blockquote style="border-left:3px solid var(--brand-7);padding:6px 10px;background:var(--surface-2);margin:6px 0">${esc(q.quote)}${q.reason ? `<div style="color:var(--text-3);font-size:11px;margin-top:3px">— ${esc(q.reason)}</div>` : ''}</blockquote>`).join('');
    default:
      return `<div>${esc(typeof value === 'string' ? value : JSON.stringify(value))}</div>`;
  }
}

// 渲染摘要字段区：按声明顺序渲染每个字段，标签优先用 labels
function renderFields(s) {
  const { fields, formats, labels } = s;
  if (!fields || !Object.keys(fields).length) return '<p style="color:var(--text-3)">无摘要结果</p>';
  return Object.keys(fields).map(k => {
    const html = renderField(fields[k], (formats && formats[k]) || 'markdown');
    if (!html) return '';
    // 字段名比正文稍大、加粗，作为栏目标题，且**大于大纲内的 h2**（1.15em≈16px vs 1.07em≈15px），
    // 否则「字段名」和「大纲里的一级标题」同号会分不清层级（2026-09-10：原与正文同为 14px，层级不明显）
    // 品牌绿与分享页同值（worker util.js renderFieldsSection / 本文件 shareFieldsSection）——三处同色由
    // 单测 T3 守卫，改动一处会被测出来（2026-09-11 用户要求插件与分享页的字段名统一成品牌色）
    // 字段间距 6→10px（2026-09-11 用户要求「略微增大各字段之间的间距」）：大纲加了左侧引导线后
    // 字段块的边界更硬，6px 时相邻两字段几乎贴在一起。与 worker 的 12px 保持同样的 +4px 增幅。
    return `<div style="margin:10px 0"><b style="font-size:1.15em;color:var(--brand-7)">${esc((labels && labels[k]) || k)}</b><div style="margin-top:2px">${html}</div></div>`;
  }).join('');
}

// ---- full 自包含抓取：拼分享页外壳（镜像 worker/src/util.js，字段渲染复用本文件 renderField）----

// 与 worker/src/util.js SORT_SCRIPT 同步（逐字同源，跨文件守卫测试盯住）：表格排序脚本。
// 表头带 data-i（列下标），点击按列排序；用**事件委托**而非内联 onclick="sortTable(this)"——
// 内联事件处理器在扩展页（MV3 CSP script-src 'self'）会被拦掉，委托写法面板与分享页两端都生效。
const SHARE_SORT_SCRIPT = `<script>
function sortTable(th){var t=th.closest('table'),i=+th.dataset.i,b=t.querySelector('tbody'),rows=[].slice.call(b.rows);rows.sort(function(a,c){var av=a.cells[i].textContent.trim(),cv=c.cells[i].textContent.trim(),n=parseFloat(av),m=parseFloat(cv);if(!isNaN(n)&&!isNaN(m))return n-m;return av.localeCompare(cv)});rows.forEach(function(r){b.appendChild(r)})}
document.addEventListener('click',function(ev){var th=ev.target&&ev.target.closest?ev.target.closest('th[data-i]'):null;if(th)sortTable(th)},false);
</script>`;

// 分享页锚点跳转脚本（与 worker/src/util.js ANCHOR_SCRIPT 逐字同源，跨文件守卫测试盯住）——
// 拦截 a[href^="#"]，无条件 preventDefault（<base> 页面里死锚点默认导航会逃逸到 base 域，Playwright 实测），
// 命中才 scrollIntoView + scrollBy(0,-60)（抵消固定信息栏）。
// 死锚点兜底（2026-09-17，F36）：模型给大纲标题外推成页面不存在的 ws-anc/ws-par id 时不再静默无反应，
// 按文档序从被点链接向后找第一个可解析的自锚点（该小节子小结 ws-par / 紧随真实标题 ws-anc）滚过去；
// 仅对自建 ws- 命名空间生效，源页自带死片段链接保持原 no-op 行为。
const SHARE_ANCHOR_SCRIPT = `<script>
(function(){document.addEventListener('click',function(ev){var a=ev.target&&ev.target.closest?ev.target.closest('a[href^="#"]'):null;if(!a)return;ev.preventDefault();var id;try{id=decodeURIComponent((a.getAttribute('href')||'').slice(1))}catch(e){return}var el=document.getElementById(id);if(!el){if(id.indexOf('ws-anc')===0||id.indexOf('ws-par')===0){var as=Array.prototype.slice.call(document.querySelectorAll('a[href^="#"]'));for(var k=as.indexOf(a)+1;k<as.length;k++){var tid;try{tid=decodeURIComponent(as[k].getAttribute('href').slice(1))}catch(e2){continue}el=document.getElementById(tid);if(el)break}}}if(!el)return;el.scrollIntoView();window.scrollBy(0,-60);},false)})();
</script>`;

// 面板内的表格排序实现：与 SHARE_SORT_SCRIPT 里那份同体（分享页内由烘进 HTML 的脚本生效，
// 面板里由下面 summaryFields 的事件委托调用它——扩展页 CSP 不允许内联 onclick）。
function sortTable(th) {
  var t = th.closest('table'), i = +th.dataset.i, b = t.querySelector('tbody'), rows = [].slice.call(b.rows);
  rows.sort(function (a, c) {
    var av = a.cells[i].textContent.trim(), cv = c.cells[i].textContent.trim(), n = parseFloat(av), m = parseFloat(cv);
    if (!isNaN(n) && !isNaN(m)) return n - m;
    return av.localeCompare(cv);
  });
  rows.forEach(function (r) { b.appendChild(r); });
}

// 与 worker/src/util.js metaBlock 同步
function shareMetaBlock(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const bits = [];
  if (meta.site) bits.push(`<span style="font-weight:600">${esc(meta.site)}</span>`);
  if (meta.author) bits.push(`<span>👤 ${esc(meta.author)}</span>`);
  if (meta.published) bits.push(`<span>🗓 ${esc(meta.published)}</span>`);
  if (meta.capturedAt) { try { bits.push(`<span>⏱ ${new Date(meta.capturedAt).toLocaleString()}</span>`); } catch { bits.push(`<span>⏱ ${esc(meta.capturedAt)}</span>`); } }
  const img = meta.image ? `<img src="${esc(meta.image)}" style="max-width:80px;max-height:80px;border-radius:6px;margin-right:10px" onerror="this.style.display='none'">` : '';
  const desc = meta.description ? `<div style="margin-top:4px;color:var(--text-2);font-size:12px">${esc(meta.description)}</div>` : '';
  if (!img && !bits.length && !desc) return '';
  return `<div style="font-family:system-ui;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:12px 0;display:flex;align-items:flex-start;font-size:13px;color:var(--text-1);gap:4px">${img}<div style="display:flex;flex-direction:column;gap:2px">${bits.join('')}${desc}</div></div>`;
}

// 与 worker/src/util.js renderFieldsSection 同步（复用本文件 renderField）
function shareFieldsSection(summaryJson) {
  if (!summaryJson || typeof summaryJson !== 'object') return '';
  const { fields, formats, labels } = summaryJson;
  if (!fields || typeof fields !== 'object') return '';
  const keys = Object.keys(fields);
  if (!keys.length) return '';
  const body = keys.map(k => {
    const label = (labels && labels[k]) || k;
    const html = renderField(fields[k], (formats && formats[k]) || 'markdown');
    if (!html) return '';
    return `<div style="margin:8px 0"><div style="font-weight:600;color:var(--brand-7);font-size:15px;margin-bottom:2px">${esc(label)}</div>${html}</div>`;
  }).join('');
  if (!body) return '';
  return `<div id="web-share-fields" style="font-family:system-ui,-apple-system,sans-serif;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin:12px 0">${body}</div>`;
}

// 与 worker/src/util.js renderQaSection 同步（F37 网页问答）：分享页只读问答区——
// 逐轮「问题（奶绿底）+ 回答（Markdown 白名单渲染）」，访客不可追问（key 不出客户端，F29）。
// 只渲染有效轮次（q/a 均非空），qaJson 形态由 worker 侧 sanitizeQa 保证、这里兜底过滤。
function shareQaSection(qaJson) {
  if (!qaJson || typeof qaJson !== 'object' || !Array.isArray(qaJson.turns)) return '';
  const turns = qaJson.turns.filter((t) => t && t.q && t.a);
  if (!turns.length) return '';
  const body = turns.map((t) =>
    `<div style="margin:10px 0">` +
      `<div style="font-weight:600;color:var(--brand-ink-soft);background:var(--brand-1);border-radius:6px;padding:6px 10px;font-size:13px">Q：${esc(t.q)}</div>` +
      `<div style="font-size:13px;line-height:1.7;margin-top:4px;padding:0 4px">${renderMarkdown(t.a)}</div>` +
    `</div>`
  ).join('');
  return `<div id="web-share-qa" style="font-family:system-ui,-apple-system,sans-serif;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin:12px 0"><div style="font-weight:600;color:var(--brand-7);font-size:15px;margin-bottom:2px">网页问答</div>${body}</div>`;
}

// 分享页外壳设计令牌（2026-09-25 现代化改版，镜像 worker/src/util.js 的 SHARE_TOKENS）：
// 与扩展面板同名的语义令牌，只给浅色值（分享页包着用户抓取的浅色内容，外壳跟随深色会割裂）。
// 定义在这里是为了让 renderField/renderMarkdown 等共用的内联 var(--*) 在 wrapped 分享页能解析。
const SHARE_TOKENS = ':root{--brand-1:#eaf5ee;--brand-7:#176b4b;--brand-ink-soft:#176b4b;--surface:#fff;--surface-2:#f4f6f4;--text-1:#1c211e;--text-2:#4a544d;--text-3:#747d77;--border:#e5e9e6;--border-strong:#d1d8d3}';

// 与 worker/src/util.js wrapHtmlContent（完整 HTML 分支）同步：把外壳烘进最终 HTML
function assembleFullShareHtml(contentHtml, meta, summaryJson, title, qaJson) {
  const infoBar = `<div class="web-share-bar" id="web-share-info-bar" style="position:fixed;top:0;left:0;right:0;background:#c2d9b2;color:#294a2e;padding:10px 20px;font-size:14px;font-family:system-ui,sans-serif;z-index:2147483647;display:flex;justify-content:space-between;align-items:center;box-shadow:0 2px 10px rgba(0,0,0,.2)"><span><strong>${esc(title || 'Shared Page')}</strong></span><div><a href="/privacy" style="color:#294a2e;font-size:12px;opacity:.75;margin-right:10px;text-decoration:none">隐私政策</a><button onclick="this.parentElement.parentElement.style.display='none'" style="background:rgba(41,74,46,.16);border:none;color:#294a2e;padding:5px 15px;border-radius:6px;cursor:pointer">关闭</button></div></div>`;
  const style = `<style>${SHARE_TOKENS}body{margin-top:52px}</style>`;
  let html = contentHtml.replace(/<head[^>]*>/i, (m) => m + style);
  html = html.replace(/<body[^>]*>/i, (m) => m + infoBar + shareMetaBlock(meta) + shareFieldsSection(summaryJson) + shareQaSection(qaJson));
  html = html.replace(/<\/body>/i, SHARE_SORT_SCRIPT + SHARE_ANCHOR_SCRIPT + '</body>');
  return html;
}
