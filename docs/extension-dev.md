# 自研扩展开发指南

> 何时阅读本文：修改 `extension/` 下的代码、构建发布包、或调试抓取逻辑时。

## 核心文件

> **F51（2026-09-22）模块拆分**：`content.js`（1686 行）/ `popup.js`（1668 行）/ `llm-client.js`（969 行）三个大文件已按域拆成 19 个文件，加载顺序由 `extension/modules.json`（唯一清单）驱动。**改动前先读下面的「模块清单与边界规则」**——跨文件共享符号的写法和加载顺序都有硬约束，守卫测试会拦。

### 内容脚本组（`manifest.content_scripts[0].js`，isolated world）

- `content-runtime.js` — 运行时：`onMessage` 路由（`capture` / `captureAbort` / `jumpToAnchor`（带面板候选链 `candidates`，逐条试、命中即滚） / `getSelection`）+ `handleCapture` 主流程（三模式分流 → 消毒 → charset/锚点 → 元数据）+ 进度上报 `reportCaptureProgress` + 取消标志（**模块私有**，对外只暴露 `isCaptureAborted()` / `throwIfCaptureAborted()`）+ 并发池 `runPool`
- `content-domfix.js` — DOM 净化与布局修复（完整页保真）：`stripExecutableScripts` / `stripNoScripts` / `deFillImages` / `linearizeSliders`（剥脚本后轮播按原始长宽比堆叠）/ `recontainAbsoluteMedia`（绝对定位 fill 媒体找回 containing block）/ `neutralizeHeightChains`（百分比高度链）/ `overlayPlaceholderMedia`（aspect 占位盒）/ `bakeInlineSvgSizes`
- `content-anchor.js` — `withDoctype` / `ensureCharsetMeta`（须在 DOMPurify 之后补 `<meta charset>`）/ `injectHeadingAnchors`（`ws-anc-N`）/ `injectParagraphAnchors`（`ws-par-N`）/ `findHeadingByText`、`findParagraphByText`（live 跳转按**原文文本**匹配，共用 `findBlockByText` 三级容差：全等 → 双向前缀 → 双向包含，后两级两侧 ≥12 字）/ `resolveLiveAnchor`（面板跳转目标解析：**id 优先** → 文本容差兜底；见「大纲锚点跳转」小节）/ `freezeRootFontSize`（根字号钉 live 实测 px）
- `content-extract.js` — 正文抽取：`flattenImmersive`（沉浸式翻译 open shadow root 子节点移入宿主）/ `findMainContent` + `scoreContent` + `isLikelyContent` + `scoreNonContentBlock`（defuddle 风格自研评分）/ `cleanNoiseBlocks` / `isStructuralJunk` / `removeEmptyContainers` / `extractArticleContent`
- `content-build.js` — `buildArticleHtml` / `buildSelectionHtml`（抓取结果 HTML 组装）
- `content-assets.js` — 资源内嵌：`processImages` / `fetchAssetToDataUrl` / `createBudget`（**48MB** 预算、单张 **25MB**、每页 **100** 张）/ `rewriteCssUrls` / `inlineStylesheets`（CSS/字体）/ `embedImages`（src/srcset/picture/懒加载）/ `embedInlineBackgrounds`；并发 4–6 路、单请求 8s 超时
- `content-capture.js` — 三条管线：`captureFullPage`（序列化 → 克隆 → 内嵌 → 剥脚本 → 保真修正）/ `captureMainContent`（自研）/ `captureMainContentReadability`（Mozilla Readability，默认；null 自动回落自研 → 完整页）/ `captureSelection` + `applyLayoutFixes` / `postProcessArticleHtml` / `sanitizeCapturedHtml`（DOMPurify 全消毒 + 大 `<style>` 占位符暂存回填）
- `content-meta.js` — `getSelectedContent` + `extractMetadata`（title/url/author/description/published/site/image/language/capturedAt，meta/OG 优先、JSON-LD 兜底）

### LLM 客户端组（popup / sidepanel / options 共用；对外只有 `window.LLMClient`）

- `llm-config.js` — 存储读写（`chrome.storage.local['llm']`）、字段清洗、端点能力记忆（`llmCapabilities`）、`DEFAULT_FIELDS` 与 6 版历史种子 + 一次性迁移
- `llm-prompt.js` — schema 组装（`buildCombinedSchema`）、合并提示词（`buildCombinedPrompt`）、锚点清单占位符（`{{headings}}` / `{{paragraphs}}`）
- `llm-http.js` — `buildChatUrl` / OpenCode 会话头 `chatHeaders` / `callLLM`（非流式）/ `callStructured`（降级链）/ `callLLMStream`（SSE）
- `llm-parse.js` — 围栏剥离、宽松 JSON 修复与抢救、`parseCombinedResponse` / `parseFieldValue` / `validateField`
- `llm-api.js` — `summarize` / `chat` / `testConnection` + **兼容门面 `window.LLMClient`（28 键，与拆分前逐一相同）**

### 面板脚本组（`popup.html` 与 `sidepanel.html` 共用）

- `popup-core.js` — 共享底座：**per-tab 面板状态容器（F57：`panelTabId` + `panelUiTabs`，见下「面板状态按 tab 隔离」）**、模块级状态（`currentCapture`/`currentSummary`/`currentQa`…）、服务器与隐私配置（`DEFAULT_SERVER_URL`/`effectiveServerUrl`）、**全部 DOM 元素引用**、进度机（`progBegin/progShow/progAppend/progFinalize/progElapsed` + `captureProg`/`summaryProg`/`qaProg` 门面）×3、状态徽章写入（`setStatusBar`/`clearStatusBar`/`setStatusTitle`）、抓取方式选中态（`applyCaptureSelection`）、忙标记（`setTabBusy`/`applyBusyDom`）、结果链接（`setShareResult`）、切页铺回（`stashPanelUi`/`applyPanelUiState`）
- `popup-render.js` — 纯渲染：Markdown/字段渲染器（`esc`/`renderMarkdown`/`renderField`/`renderFields`）+ full 分享页外壳（`assembleFullShareHtml` 等，**与 `worker/src/util.js` 逐字同源**）
- `popup-capture.js` — 抓取流程与预览（`capturePage` / `handleCaptureProgress` / `fitPreview` / `jumpLiveTabToAnchor` + `collectAnchorCandidates` 候选链）
- `popup-share.js` — 上传分享（`saveShare`/`uploadToServer`）、状态提示（`setStatusBar`/`showCaptureStatus`/`showSummaryStatus`；抓取/摘要为标题栏 Toast，成功 3 秒隐藏、错误常驻）、结果与复制、账户态（`renderAccountState`/`handleAuthExpired`）
- `popup-summary.js` — 字段快捷勾选（`renderFieldChips`）、`generateSummary`、阶段进度与错误分类（`handleSummaryStage`/`llmErrorText`）
- `popup-qa.js` — 网页问答（`askQa` / `renderQaTurns` / 多对话 / 流式节流 / 逐轮勾选上传）
- `popup-shell.js` — **唯一有顶层副作用**的模块：单开手风琴（`setAccordion`/`setFrameCollapsible`/`expandFrame`/`wireFrame`）、全部 `addEventListener` 接线、`DOMContentLoaded` 初始化
- `sidepanel.html` / `sidepanel.js` — 侧栏面板：复用上面整组 + `tabCache` 切页恢复（**只存内容**：抓取/摘要/问答/字段勾选/折叠状态；LRU ≤10 / 40MB 双预算）+ `activatePanelTab`（切页 = stash 旧 tab + 换 `panelTabId` + 恢复内容 + `applyPanelUiState` 铺回该 tab 的 UI 状态）+ `tabs.onRemoved` 丢弃状态

### 其它

- `background.js` — Service Worker：右键菜单（分享此页面/分享选中内容）、安装初始化、上传、跨域资清代抓兜底（`fetchAssetForEmbed` + `isSafeAssetUrl` 私网 SSRF 防护）
- `options.html` / `options.js` — 设置页：服务器/账户 + 摘要字段编辑器 + LLM 连接 + 抓取设置
- `modules.json` — **脚本加载清单（唯一真相）**：组（background/content/llm/popup/sidepanel/options）+ `extends` 继承 + harness 排除项
- `build.js` / `overlayscrollbars-init.js` — 构建与滚动条初始化

## 模块清单与边界规则（F51，2026-09-22）

拆分的目的是「按域定位改动」，代价是多个文件共享同一个全局词法环境——所以规则必须显式、且由测试钉住。

### 单一清单：`extension/modules.json`

```json
"popup": { "extends": "llm", "files": ["vendor/...", "overlayscrollbars-init.js",
                                       "popup-render.js", "popup-core.js", "popup-capture.js",
                                       "popup-share.js", "popup-summary.js", "popup-qa.js", "popup-shell.js"] }
```

三处消费者，全部从这份清单派生（**不要手写文件列表**）：

| 消费者 | 用法 |
|--------|------|
| `node build.js` | `EXT_FILES` 由清单派生（并断言清单文件都存在）；`node build.js check` 按清单逐文件 `node --check` |
| `test/setup.mjs` | `loadGroup(env, 'popup')` / `loadLlmClient` / `loadSidepanel`… 按清单**拼接后单次 eval** |
| `test/module-boundary.test.mjs` | 断言各 HTML 的 `<script src>` 与 `manifest.content_scripts` 与清单**逐字同序** |

### 四条边界规则（守卫测试自动拦）

1. **R1 跨文件共享符号只能是 `var` / `function` / 命名空间对象**。原因：真实浏览器里多个 `<script>` 共享全局词法环境（`const` 跨文件可见），但 jsdom harness 用 `window.eval`（间接 eval），其 `let`/`const`/箭头函数**不跨文件**——不统一口径就会出现「测试红、浏览器绿」。`popup-core.js` 的共享状态与 DOM 引用因此统一用 `var`；LLM 组用 `LLMConfig`/`LLMPrompt`/`LLMHttp`/`LLMParse` 命名空间。
2. **R2 顶层 `const`/`let` 不得跨文件重名**。浏览器里第二个文件会 `SyntaxError: Identifier 'x' has already been declared` → **整个文件不执行**，且页面上无声无息。
3. **R3 副作用集中**：只有 `popup-shell.js` 有顶层 `addEventListener`/初始化；内容脚本组只有 `content-runtime.js` 注册消息监听。其余文件「声明即全部」——这样加载顺序不会变成隐藏依赖。

> **没有行数硬限**（2026-09-25 取消了原先的 R4「单文件 ≤400 行」棘轮）：拆不拆按**职责**判断，不按行数——行数是结果不是目标。

### 新增一个脚本文件要做的事

1. 写文件；2. 加进 `modules.json` 对应组（内容脚本同时更新 `manifest.content_scripts[0].js`，或直接让它与清单一致）；3. 页面脚本加进对应 HTML 的 `<script src>`（顺序与清单一致）；4. `node build.js check && node --test test/*.test.mjs`。

### 验证命令

```bash
cd extension
node build.js check                   # 按清单做语法检查（新增文件自动纳入）
node --test test/*.test.mjs           # 347 条；含 11 条边界守卫
node build.js pack                    # 三端 zip
cd .. && ./init.sh                    # 全链路（worker 单测 + 语法 + 清单校验 + 三端构建）
```

守卫测试里两条「真加载」测试值得知道：`R3 真实 <script src> 加载 popup/sidepanel/options.html`（jsdom `fromFile` + `resources:'usable'`，按 HTML 里真实的 `<script src>` 顺序求值）与 `R3 内容脚本按 manifest 顺序逐个注入同一 realm`（`vm.runInContext` 逐文件，模拟 MV3 注入模型）——它们能抓到拼接 eval 抓不到的「单文件语法错 / 两文件顶层重名」。

## 面板 UI：单开手风琴（F53，2026-09-23）

侧栏/popup 的三个 frame（**网页抓取 / AI 摘要 / 网页问答**）**同屏常显**，但**至多一个展开**。

**每张卡的结构（三块，顺序固定）**：

```
.section.accordion
├── .acc-header           标题栏（唯一折叠开关，内含 .acc-arrow 与可选 .acc-toast）
├── .acc-static           控件区（抓取的按钮 / 摘要字段+生成按钮）——问答卡没有这一块（用 #qaCompose）
└── .acc-body#xxxBody     可折叠内容（抓取的网页预览 / 生成的摘要 / 问答历史）
```

硬约束（改这一块前务必遵守，守卫测试 `test/popup.test.mjs` A1–A7 + TO1/TO3 盯着）：

1. **折叠体里不放控件，控件区常驻显示（F60，2026-11-24 推翻 F55 的折叠隐藏）**——抓取按钮、字段 chips、生成摘要、问答输入框都在 `.acc-static`（问答是 `#qaCompose`）里，**不在** `.acc-body` 内。
   抓取与 AI 摘要的 `.acc-static` **无论卡片折叠还是展开、有无内容都常驻显示**，方便网页内容变化后直接重新抓取和重新总结；
   单开手风琴自动收起/隐藏的只是各自的具体内容体（`#captureBody` 网页预览 / `#summaryBody` AI 摘要正文 / `#qaBody` 问答历史）。
   `setFrameCollapsible` 仍切换卡片的 `has-content` 类，用于驱动折叠箭头显隐与标题栏可点性。
2. **无可折叠内容 → 不显示箭头且标题栏点击 no-op**：抓取前（无预览）、未生成摘要时（既无摘要、也不在生成中）都隐藏箭头；显隐由
   `setFrameCollapsible(header, bool)` 统一管理（置 false 时顺带把展开中的折叠体收起）。调用点：抓取成功/`showCapturedContent`（摘要卡走 `popup-summary.js` 的 `renderSummaryFrame()` 单一口径：**有摘要 or 摘要在生成中** → 可折叠）、`renderQaTurns`（问答按轮次数）、侧栏 `resetPanelForNewTab`。
3. **单开不变量在 `setAccordion(header, body, true)` 内部保证**——任何展开路径都先收起其他 frame，不依赖调用方（调
   `expandFrame(header)` 或直接调 `setAccordion` 都一样）。折叠分支**不动**其他 frame。
4. **展开/折叠只由标题栏触发**（F55，2026-09-24 用户反馈）：`wireFrame` 给每张卡的 `.section` 挂 click 监听器——**只有**点标题栏
   （`.acc-header`，含其内文本）才切换本 frame；点 frame 内其它元素（控件/字段/对话/Toast）一律不展开也不收起（旧行为「点任何元素
   都把它变成唯一展开项」会在点控件时跳变）。标题栏是 `div[role=button][tabindex=0]`（Toast 里要放「取消」按钮，`<button>` 不能嵌
   `<button>`），Enter/Space 由 `wireFrame` 的 keydown 处理；原生 `<button>` 标题栏（网页问答）不挂 keydown（避免一次按键切换两次）。
5. **内容产生时自动展开**（除标题栏外的唯一几个展开入口）：抓取完成（`showCapturedContent` 末尾）→ 抓取 frame；**点「生成摘要」立刻 → 摘要 frame**（F58，2026-10-10：`beginSummaryFrame` 在生成期间把摘要卡按「有内容」处理，正文区放一行 `.summary-pending`「正在生成摘要…」占位，否则「不展开空 body」的守卫会挡下；生成中状态存 per-tab 场景令牌 `summaryPendingCapture`，`endSummaryFrame` 在成功时保持展开、失败/取消且无摘要时撤回占位并退回抓取 frame）；摘要生成成功 → 摘要 frame；新提问（`askQa`）→ 问答 frame。
   顺序敏感处：`showCapturedContent` 把抓取 frame 的展开放在**最后**（前面的 `renderQaTurns` 可能展开问答，最终以抓取为准）；侧栏切回时 `restoreExpandedFrame` 必须在 `showCapturedContent` **之后**（那里会先展开抓取 frame）。
6. **三个 frame 常显**：`#captureSection`/`#summarySection`/`#qaSection` 都不再靠 `style.display` 显隐（侧栏切到无缓存 tab 也只清内容 + 收起折叠体）。
7. **双写契约**：`popup.html` 与 `sidepanel.html` 的这部分 CSS/DOM 必须逐字一致（只有页面宽度、`html/body` 高度与 `<script src>` 不同），守卫测试 A6/A7 抽出
   `.acc-static` / `#captureBody.expanded, #summaryBody.expanded` / `#previewPane` / `.container` 等规则比对。

样式要点（2026-09-25 F56 现代化改版后）：三个 frame 是**扁平分区**，不是圆角卡片——`.section{background:transparent;padding:15px;margin:0;border-top:1px solid var(--border)}`
（首帧 `.account-strip + .section{border-top:none}` 与账户条的去重线二选一），`.section.accordion{border-radius:0}`，标题栏 `background:var(--bg)` + 底部一条细线；
`.acc-static` 自带 `padding: 4px 14px 14px`（不论折叠或展开都常驻显示，同时承担收起态卡片底距与展开态内容体上方留白）；
`#captureBody.expanded, #summaryBody.expanded { padding-top: 0 }` 避免与上面的 15px 叠加；折叠态 `visibility:hidden`。

**设计令牌与深色模式（F56，2026-09-25）**：`:root` 声明 `color-scheme: light dark`，品牌保留奶绿，中性/状态色全部走 `light-dark()`——
`--bg/--surface/--surface-2/--surface-3/--text-1..3/--border/--border-strong/--ok-*/--err-*/--warn-*`，品牌浅底上的文字用 `--brand-ink-soft`
（深色模式转浅，避免深绿字压在深绿底上）。`popup.html` / `sidepanel.html` / `options.html` 三处同值；分享页外壳另有一份**只给浅色值**的 `SHARE_TOKENS`
（`worker/src/util.js` 与 `extension/popup-render.js`），因为分享页包着用户抓取的浅色内容，跟随深色会割裂。共用渲染器（`renderField`/`renderMarkdown`/`metaBlock`/
`shareFieldsSection`/`shareQaSection`）的内联样式一律写 `var(--…)`，在面板解析成深色值、在分享页解析成浅色值。

**状态提示：标题栏内的极简 Toast（F55，2026-09-24）**——抓取与 AI 摘要不再用卡片内状态栏（不占卡片垂直高度）：

```html
<div class="acc-header" id="captureHeader" role="button" tabindex="0" aria-expanded="false">
  <span class="acc-title"><span class="acc-icon" aria-hidden="true">…svg…</span>网页抓取</span>
  <span class="acc-toast" id="captureStatus" style="display:none;">
    <span id="captureStatusText" class="sb-text"></span>
    <button id="captureCancelBtn" type="button" class="acc-toast-cancel" style="display:none;">取消</button>
  </span>
  <span class="acc-arrow" style="display:none">…</span>
</div>
```

- **零垂直占位**：`.acc-toast` 绝对定位居中（`left:50%; top:50%; transform:translate(-50%,-50%)`），不参与 header 的 flex 流
  （实测 header 45→45px、section 112→112px）。
- **点击穿透**：`.acc-toast{pointer-events:none}` + `.acc-toast-cancel{pointer-events:auto}`——点标题栏仍能折叠，只有「取消」可点。
- **显隐语义**（`popup-core.js` 的 `statusBaseClass`/`clearStatusHide`/`scheduleStatusHide` + `popup-share.js` 的 `setStatusBar`）：
  进度常驻（`createProgress.show`）；成功/信息（`type` 为 `''`/`success`）3 秒后自动隐藏（`STATUS_TOAST_MS`，测试可覆写）；错误常驻到
  下一次操作。问答 frame 仍用卡片内 `.status-bar`（`statusBaseClass` 按元素区分，问答不自动隐藏）。

**尺寸与滚动模型（F54，2026-09-23 二轮）**——“其他 frame 永远可见，只有展开的那个在内部滚，整栏不整体滚”：

```css
html, body { height: 100% }                          /* 仅 sidepanel：高度钉死为窗口 */
.container       { display:flex; flex-direction:column; box-sizing:border-box; overflow-y:auto }
.container       { max-height: 600px }               /* 仅 popup：保持自适应，以弹窗上限封顶 */
.section.accordion { flex: 0 0 auto }                /* 收起态：自然高、不收缩 */
.section.accordion:has(> .acc-body.expanded) { display:flex; flex-direction:column;
                                               flex: 1 1 auto; min-height: 300px; overflow: hidden }
.section.accordion:has(> .acc-body.expanded) > :not(.acc-body) { flex: 0 0 auto }   /* 头部/控件区永不收缩 */
.section.accordion:has(> .acc-body.expanded) > .acc-body.expanded { flex:1 1 auto; min-height:0; overflow-y:auto }
```

8. **只有展开 frame 的内容体是滚动容器**；`.container` 的 `overflow-y:auto` 只是兜底（仅当「账户条 + 三张卡（展开那张 ≥300px）」装不下时才滚，正常侧栏尺寸下永不滚）。
9. **展开的 frame 吃掉剩余空间**（`flex:1 1 auto`）而不是“按内容高”——切 frame 时其余卡片位置不跳。`min-height:300px` 是地板：
   标题栏(45) + 最高的控件区(抓取卡 142) 已占 ~187，没这块地板内容区会被压成一条缝（宁可容器兜底滚）。
10. **不再用 `max-height` 动画**：`setAccordion` 只切 class/aria（不写内联 `max-height`、不测 `scrollHeight`、无 `setTimeout`）——
    flex 模型下沿用旧动画会与算出的高度打架、且展开瞬间滚动条位置抽动；改用 CSS `opacity` 淡入。
11. **popup 与侧栏的差异**：popup 只有 320×600，三张不可折叠的控件区已占 ~540 → 展开态必然超出 600 →
    走兜底整列滚动（2026-09-23 用户裁定：popup 保持随内容自适应 + 允许兜底）；侧栏（主场景）正常尺寸下永不整体滚。

## 侧栏（Chrome sidePanel / Firefox sidebar_action）

popup 点别处即关、状态清空，故新增**常驻侧栏**（2026-08-13，F28）：

- **Chrome**：原生 `side_panel`（manifest `side_panel.default_path` + `sidePanel` 权限）。background.js 在 SW 模块顶层 `setPanelBehavior({openPanelOnActionClick:true})`——action 图标点击直接开侧栏（**替代 popup**）。
- **Firefox**：`sidebar_action`（manifest `sidebar_action.default_panel` + `commands._execute_sidebar_action` 快捷键 Alt+Shift+W 开/关）。**点图标也开侧栏**——Firefox 构建去掉 `action.default_popup`，background 监听 `browser.action.onClicked` → `sidebarAction.toggle()`（与 Chrome 点图标开侧栏行为一致）。注意快捷键不能用 Alt+Shift+S（Firefox 截图键，`suggested_key` 冲突则不被分配）。
- **统一窗口级单实例面板**：两浏览器共用 `sidepanel.html`（保留 popup 全部 DOM id，仅宽度改流体 `width:100%`）。Chrome 不用 per-tab `setOptions({tabId})`（原因见下节与 `DECISIONS.md` 2026-09-28）。

## 面板状态按 tab 隔离（F57，2026-09-28）

侧栏是**每窗口单实例**：切标签页复用同一个面板 DOM。**共享 DOM ≠ 共享状态**——面板上每一处可见内容都归属于某个 tab，因此状态按 tabId 分开存：

| 层 | 存在哪 | 内容 |
|---|---|---|
| 内容 | `sidepanel.js` 的 `tabCache` | 抓取（含整页 HTML）、摘要、问答、字段勾选、展开的卡片；LRU ≤10 条 / 40MB 双预算 |
| UI | `popup-core.js` 的 `panelUiTabs` | 状态徽章文案与色调、进度机（含「已等待」计时基准与失败详情历史）、取消按钮状态与 `AbortController` 句柄、抓取方式选中态、问答输入草稿、按钮忙标记、结果链接、摘要用时；`panelTabId` = 面板此刻展示的 tab（popup 恒为 null = 单 tab 模式）|

**两条铁律**（改面板写入时先问这两句）：

1. **状态槽位一定写、DOM 只在展示时写**：所有写入用 `setStatusBar(kind, msg, type, tabId)` / `progShow/progAppend/progFinalize` / `setTabBusy` / `setTabAbort` / `setShareResult` / `setCaptureTabId` / `applyCaptureSelection` / `setQaDraft`，内部都是「写 `panelUiOf(tabId)` + `panelShows(tabId)` 才动 DOM」。**不要**直接写 `captureStatus.style.display` / `qaInput.value` / `summaryBtn.disabled` 这类跨 tab 的共享节点。
2. **异步任务必须带 owner**：`capturePage` 给抓取对象盖 `ownerTabId` 章（`capture.ownerTabId`），摘要/问答/上传沿用它（`captureOwnerTabId(capture)`，无章的旧对象回落到面板当前 tab）；完成时若 `!panelShows(owner)` 就**只归档**（`archiveCaptureToOrigin` / `archiveSummaryToOrigin` / `archiveQaToOrigin`），不渲染当前面板。进度计时器只在展示中的 tab 上跑，切回按 `startMs` 继续算。

**切页流程**（`sidepanel.js` 的 `activatePanelTab`，顺序敏感）：`stashPanelUi(prev)`（只捞 DOM-only 的两项：输入草稿、抓取方式选中态）→ `stopAllProgTickers()` → `panelTabId = tabId` → 内容按 `tabCache` 恢复或 `resetPanelForNewTab()` → `applyPanelUiState(tabId)`（**必须在内容渲染之后**，内容渲染会改按钮与折叠状态）。

**生命周期与清理**：关 tab → `tabs.onRemoved` 记 `closedTabIds` + 删内容 + `dropPanelUiState`（内部**先停该 tab 的计时器再删槽位**——计时器每 100ms 写一次，不停表会把刚删的槽位重建回来）；内容被 LRU 逐出时也一并丢 UI 槽位（否则徽章与内容不自洽）。UI 槽位另有 `PANEL_UI_MAX_TABS = 20` 兜底。

**窗口级配置不进容器**：`configCache`/serverUrl/登录态/LLM 配置与字段/设置页选项全局共享（设置的语义就是全局）。

**回归用例**：`test/tab-isolation.test.mjs`（jsdom 页面测试 9 条：抓取完成时已切走 / 摘要进度不串页 + 切回续算 / 草稿与选中态 per-tab / 取消归属 / 流转式问答 / 上传结果归档 / 字段按钮异步渲染竞态 / 内容被逐出 / 关 tab 停表）；真机 E2E 脚本与产物见 `.superpowers/sdd/2026-09-28-tab-isolation/`。
- **复用面板脚本组零重写**：`sidepanel.html` 先加载整组 popup 脚本（`popup-core.js` → `popup-render.js` → `popup-capture.js` → `popup-share.js` → `popup-summary.js` → `popup-qa.js` → `popup-shell.js`），再加载 `sidepanel.js`（顺序见 `modules.json`，守卫测试断言）。顶层 `function`/`var` 挂 window，sidepanel.js 直接读写作同一份状态，**只补 popup 没有的事**——按 tabId 归属内容与 UI 状态：`tabs.onActivated` → `activatePanelTab`（无缓存 tab 走 `resetPanelForNewTab` 回到空白就绪态）、`tabs.onRemoved` → 丢该 tab 的状态。**不再监听 `tabs.onUpdated`**（黏滞捕获：页面在 tab 内导航不自动清空，是否重抓由用户决定）。
- **构建剥离**：`build.js` 按浏览器剥离互斥键——Chrome 去 `sidebar_action`（用 `side_panel`），Firefox 去 `side_panel`/`sidePanel` 权限（用 `sidebar_action`）。两 dist 均含 sidepanel.html/sidepanel.js。
- 详情与决策背景见 `DECISIONS.md` 2026-08-13 侧栏条目。

## 构建

```bash
cd extension
node build.js          # 构建 Chrome + Firefox + Edge
node build.js chrome   # 仅 Chrome
node build.js firefox  # 仅 Firefox
node build.js check    # 按 modules.json 清单逐文件 node --check（init.sh 用的语法检查）
node build.js pack     # 三端构建 + 打 zip（dist/web-share-{chrome,edge,firefox}.zip）
```

输出到 `extension/dist/`（已 gitignore）。随包分发的文件清单由 `modules.json` 派生（不再手写），构建期会硬失败于「清单里的文件不存在」。

### Firefox 构建的 manifest 差异与上架合规键（F47）

`build.js` 按浏览器剥离互斥键（断言在 `test/build.test.mjs`）：Firefox 去 `side_panel`/`sidePanel` 权限、后台改 `background.scripts`、去 `action.default_popup`（点图标开侧栏）、加 `_execute_sidebar_action` 快捷键；Chrome 去 `sidebar_action`/`browser_specific_settings`。

上架元数据（F48，写在基础 `manifest.json`，双端都带）：`content_security_policy.extension_pages = "script-src 'self'; object-src 'none'"`（比 MV3 默认更严，评审无需推断安全基线；扩展页因此**不得有内联脚本或内联事件处理器**，`test/build.test.mjs` 有守卫）与 `minimum_chrome_version: "114"`（sidePanel API 下限；Chrome 专属键，Firefox 构建会剔除，否则 web-ext lint 报 unsupported key）。

Firefox 专属合规键（写在 `manifest.json` 的 `browser_specific_settings.gecko`，Chrome/Edge 构建会被剔除）：

- `id: web-share-helper@example.com`——AMO 用它绑定签名，**发布后不可更改**。
- `strict_min_version: 142.0`——内置数据收集同意界面（`data_collection_permissions`）桌面 140+ / Android 142+，取 142 作统一下限（否则 web-ext lint 报 `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`）。
- `data_collection_permissions.required: [websiteContent, browsingActivity, authenticationInfo]`——AMO 自 2025-11-03 起对新扩展强制声明，缺失直接拒收。三项对应真实外传：抓取的页面内容（→ 自配分享服务器 / 自配 AI 端点）、页面 URL、账号凭据与 token。本扩展无遥测，故不声明 `technicalAndInteraction`（且该值只能 optional）。

上架前本地自检（AMO 官方 linter）：

```bash
cd extension && node build.js && npx --yes web-ext@latest lint --source-dir=dist/firefox
# 期望：0 errors；剩余 warning 为静态分析误报（见下方说明）
```

已知 warning（不修，但需在 AMO 提交说明里解释）：`UNSUPPORTED_API` ×2 = `background.js` 里 `chrome.sidePanel.setPanelBehavior` 被 `typeof` 守卫、Firefox 下不执行；`UNSAFE_VAR_ASSIGNMENT` ×8 = 4 处在自有渲染器（`renderMarkdown` 入口即 `esc()`，LLM 输出无法注入 HTML）+ 4 处在 vendor 上游文件。

## 安装

Chrome / Edge：
1. 打开 `chrome://extensions/`（Edge: `edge://extensions/`）
2. 开启开发者模式
3. 加载已解压的扩展程序，选择 `dist/chrome`

Firefox：
1. 打开 `about:debugging#/runtime/this-firefox`
2. 「临时载入附加组件...」→ 选择 `dist/firefox/manifest.json`

## 调试

- Popup: 右键扩展图标 → 检查弹出内容
- Content Script: 页面 DevTools → Sources → Content Scripts
- Background: 扩展管理页 → Service Worker → 检查（Chrome）/ 调试（Firefox）

## 跨浏览器兼容要点

- Chrome 使用 `service_worker` 作为后台
- Firefox 使用 `background.scripts` 数组（兼容 Firefox 109+）
- Firefox Service Worker 不支持 `navigator.clipboard`，已做降级处理

## 沉浸式翻译内容保留（shadow flatten）

沉浸式翻译使用 `<immersive-translate-wrap>` 自定义元素 + Shadow DOM（open）。F26 起**取消「双语对照」快照模式**，主内容模式改为直接保留译文：

```html
<immersive-translate-wrap>
  #shadow-root (open)
    <span class="immersive-translate-original">原文</span>
    <span class="immersive-translate-target">译文</span>
</immersive-translate-wrap>
```

`captureMainContent` 序列化前调用 `flattenImmersive(node)`：对原文元素做 `cloneNode(true)` 后，把原节点各 wrap 的 shadow 子节点**按序写入 clone 的对应 wrap**，再取 clone 的 `innerHTML`——对 live DOM 零副作用（`ShadowRoot.cloneNode(true)` 会抛 `NotSupportedError`，须逐子节点 clone 后 `appendChild`）。范围仅限该自定义元素，避免误伤其他 Web Components。已存分享的 `bilingual` 字段在 R2 保留（旧数据兼容），分享页不渲染它。

> **这个结构是「大纲锚点跳转」文本口径差异的根源**（2026-09-23 修复轮）：抓取走 `main`/Readability 时先 flatten 再序列化，锚点清单里的标题文本是**「原文+译文」**，而点跳转时读 live 页 **light DOM** 拿到的是**「原文」**——两侧只差译文后缀。故 live 匹配必须容忍这种前缀差异（见下节），不能只做全等。

## 大纲锚点跳转（F36）

链路：抓取时 `injectHeadingAnchors`（`ws-anc-N`）/ `injectParagraphAnchors`（`ws-par-N`）给快照元素注 id 并带回两份清单 → `{{headings}}`/`{{paragraphs}}` 喂给提示词 → 模型输出 `[标题](#ws-anc-N)` / `- [小结](#ws-par-N)` → 两镜像渲染器（`popup-render.js` ↔ `worker/src/util.js`）渲染成页内链接 → 点击跳转。

**面板（popup/侧栏）点击**：`popup-shell.js` 的事件委托拦 `a[href^="#"]`（必须 `preventDefault`，否则侧栏自己导航）→ `jumpLiveTabToAnchor(id, candidates)` 向抓取所在 tab 发 `{action:'jumpToAnchor', id, text, candidates}` → 内容脚本 `content-runtime.js` 逐条试候选链，用 `resolveLiveAnchor` 解析：

1. **id 优先**：源页自带合法 id 的锚点在 live 页同 id 存在（`inject*Anchors` 保留原 id）→ `getElementById` 精确命中，不依赖任何文本；
2. **文本容差**：`findHeadingByText` / `findParagraphByText`（共用 `findBlockByText`）——全等 → 双向前缀 → 双向包含，后两级**两侧都须 ≥12 字**（空块会让 `target.startsWith('')` 恒真）；
3. 整条链都解析不到 → `ok:false` → 面板**无反应**（2026-09-15 用户裁定不回落预览快照）。

**候选链 `candidates`**（`collectAnchorCandidates`）：被点锚点排第一，其后是它在面板大纲里的后继页内锚点（文档序、按 id 去重、上限 12、带抓取清单里的原文文本）——被点目标解析不到时落到该死小节里第一个可解析锚点，**与分享页 `ANCHOR_SCRIPT` 的「向后找第一个可解析锚点」同语义**。为什么必须两侧对齐：模型偶尔给出清单外/不存在的 id，而面板此前对清单外 id **连消息都不发** → 点了毫无反应（2026-09-23 修复的用户报告）。

**分享页（wrapped 烘焙 + worker 非 wrapped）**：同文档纯 id 跳转，`SHARE_ANCHOR_SCRIPT` ↔ `ANCHOR_SCRIPT` 无条件 `preventDefault`（`<base>` 页面里死锚点默认导航会逃逸到 base 域）后 `scrollIntoView` + `scrollBy(0,-60)`。**不受上面的文本口径差异影响**（id 就在同一份 HTML 里）——这也是 2026-09-17 只修分享页没能解决面板问题的原因。

**已知边界**：容差后两级要求两侧文本都 ≥12 字，极短标题（如「前言」）在译文页上会退回候选链的段落落点；沉浸式翻译若切到「只译文、原文移除」或浏览器原生翻译直接替换文本，则任何文本匹配都失效，只能靠候选链落到该小节的其它锚点。

## 跨域图片

full 模式（2026-08-08 起）由 content script `fetch` 抓取跨域图片转 data URL 内嵌（manifest `host_permissions` 授权，不受页面 CORS 限制；fetch 失败以 `no-referrer` 重试一次，仍失败保留原链接）。旧 clipper 通道的"background 下载 → 上传 Worker `/assets` 替换 URL"路径见 [clipper-remote-push.md](clipper-remote-push.md)（该通道已于 2026-08-03 废弃）。

## 设置页（options.html）

F23 起登录/服务器设置迁入专用设置页（popup 不再承载登录表单）；F26 起设置 UI 完全落扩展（网页 `/settings` 废弃）；F29 起 AI 字段编辑器 + LLM 连接改**本地存储**（不再同步 worker）；F31 起加**抓取设置**：

- `options.html` / `options.js`：五个区块——服务器设置（serverUrl、includeImages）、账户（登录/退出、已登录用户名、注册跳转、管理我的剪辑）、**抓取设置**（「抓取主内容」算法下拉：readability 默认 / custom 自研，切换即时保存，存 `chrome.storage.local['extractionMethod']`）、**摘要字段**（字段列表：label / prompt textarea / outputType 下拉 / enabled 开关 / 删除按钮；「+ 添加字段」；上下移动排序）、**LLM 连接**（API Base URL、Model、API Key 密码框 +「👁 显示/🙈 隐藏」切换 +「🧪 测试连接」按钮，本地直连验证配置，显示"✅ 连接成功"或具体错误，不展示对话内容）。**API Base URL 填根地址即可（如 `https://api.openai.com/v1`，输入框下方有提示），扩展自动追加 `/chat/completions`；已填完整端点也能识别不重复拼接（`llm-http.js buildChatUrl`）。OpenCode Go 订阅填 `https://opencode.ai/zen/go/v1`（会话头扩展自动带，见「摘要流程」第 10 条）**。
- **本地存储（F29）**：任何字段/LLM 配置变更 → **debounce 0.8s `LLMClient.saveConfig` → `chrome.storage.local['llm']`**（`{apiBase, model, apiKey, fields}`，apiKey 明文本地、回读不清空——不同步 worker）；`llmSaveStatus` 显示"保存中…/已保存 HH:MM:SS"。打开 options 时从 `storage.local` 读回渲染。
- 打开方式：popup「设置」按钮 → `chrome.runtime.openOptionsPage()`；也可扩展管理页「详情 → 扩展选项」。
- 登录支持 user / admin 两种凭据；注册按钮 `tabs.create(serverUrl + '/register')`。
- token 与 serverUrl 存 `chrome.storage.local`（`authToken`/`authUsername`/`serverUrl`/`includeImages`）。
- popup 的账户状态条（`accountState` + 「我的剪辑」+「设置」）由 `renderAccountState()` 读取同一份 config 渲染，不再有登录表单。

## popup 结构（popup.html + popup-*.js 六件套）

```
account-strip  ─ accountState（未登录/已登录：用户名）+「我的剪辑」+「设置」，position:sticky 吸顶常驻
captureSection ─「网页抓取」折叠栏（F42，acc-header 吸顶 + acc-body，默认展开）：
                 三个横向按钮 captureFull / captureMain / captureSelection（仅短标签，无 logo 栏、无 emoji）
                 + #includeImages checkbox（卡片 body 首行右对齐）
                 + captureStatus 抓取状态栏（#captureStatusText + 取消按钮；抓取/保存/上传/复制/登录过期流）
                 + captureProgress 失败详情盒（默认隐藏）
                 + previewPane 网页预览（F42 并入本卡，**不再是独立折叠栏**）：
                   iframe 渲染的**整体缩放缩略页**，sandbox=allow-same-origin，1280px 视口；
                   pointer-events:none 不可交互；设 srcdoc 前注入页面原 URL 为 <base>；
                   小标题「网页预览 · 缩放 N%」（.preview-head/#previewInfo）+ 1px 分隔线
summarySection ─「AI 摘要」折叠栏（acc-header 吸顶 + acc-body，抓取成功后才显示，网页抓取卡片之后）：
                 summaryBtn「生成摘要」+ summaryStatus 状态栏（#summaryStatusText + 取消；摘要/LLM/超时/取消流）
                 + summaryFields 结果区（按类型渲染）
qaSection     ─ 「网页问答」折叠栏（F37，摘要卡片之后、页面最后一张卡）：
                 qaMessages 多对话 frame（每个 .qa-conversation = 单外框 + 轮间内部分隔线；
                 轮 = [勾选框] 问题(奶绿底) + 回答(Markdown)；活动对话加 .active 品牌色描边）
                 + `#qaCompose` 输入区（**回流内，在 #qaSection 卡片内部 .acc-body 之后**，不再是 fixed dock）：
                   qaStatus 状态栏（取消）+ qaInput textarea（Enter 发送/Shift+Enter 换行/IME 组词不触发）
                   + 「新对话」「提问」按钮 + 动态提示行（已勾选 N 轮；超 20 轮转红）
#bottomBar    ─ **悬浮底部栏**（position:fixed bottom，不透明底，#saveBtn「保存并生成链接」）：
                 抓取完成后才出现；分享成功后把「保存」替换为「分享链接+复制」（#resultLink）+ 上方 #shareStatus「分享成功！」
                 上传中按钮自身 textContent='正在上传…'+disabled
```

- **F33/F33d UI 改版（2026-08-29）**：①去顶部「网页分享助手」logo 渐变栏；②抓取按钮改**横向一等宽**（仅短标签），「包含图片」checkbox 移到标题行右侧右对齐；③「保存并生成链接」**抓取后出现 + 常驻悬浮底部**（`#bottomBar` fixed、高 z-index、不透明，不被展开的摘整遮挡）；④单一状态栏拆成 `#captureStatus`（抓取框架内下方）与 `#summaryStatus`（摘要框架内下方）两个，**初始均隐藏**、按流路由（抓取/保存/上传/复制/登录过期 → 抓取栏；摘要/LLM/取消/超时 → 摘要栏）；`popup-share.js` 里 `showStatus` 拆为 `setStatusBar`/`showCaptureStatus`/`showSummaryStatus`；⑤去全部 emoji。**Flat 全宽扁平**——`.container` 左右留白去 0、全部 frame/按钮 `border-radius:0`、body 统一实色浅灰 `#f5f7fa`、账户条与折叠标题栏 `.acc-header` 均 `position:sticky` 吸顶（共享 `--strip-h` 变量贴合不露缝）。F33d 把运行阶段文本+「已等待 Ns」计时直接写进各自状态栏（`*StatusText`），取消按钮移入状态栏，原详细进度盒（`#captureProgress`/`#summaryProgress`）改**失败专属**——默认隐藏、仅失败/取消才显示红底阶段日志。分享成功不再写抓取栏，改释出到悬浮底栏链接上方 `#shareStatus`。
- **单滚动容器 + 折叠面板（2026-08-20；滚动部分已被 2026-09-23 二轮模型取代，见「面板 UI：单开手风琴」）**：整个面板（popup 窗口 / sidepanel 窗格）是**唯一滚动容器**——`#summaryFields`、`#captureProgress` 等均移除 `max-height`/固定 `height` 与 `overflow:auto`（改 `overflow:visible`），内容随实际高度自然撑开，由窗口整体滚动（对标 Notion/Linear/Arc 侧栏连续阅读）。`fitPreview` 预览高度=`缩放后整页高度`（不再 `Math.min(sh,320)` 截断内滚），并加 resize 接线：**ResizeObserver 监听 `#previewWrap` + 宽度守卫**（仅 `clientWidth` 真正变化才重算；`fitPreview` 自写 height 会触发 RO，若不守卫会自触成死循环。jsdom 回退 `window.resize`）。**桌面宽结构视图**（v3，用户要结构/完整性、不读字）：`fitPreview` 让 iframe 视口**恒 1280**，抓取页按真实桌面布局渲染，再**等比缩放铺满预览宽**（不 reflow 到预览宽——字体/结构会失真、整页变超高）。三个预览渲染层修补（运行时注入 iframe doc，不改 srcdoc 字符串/保存内容）：**①** 左右大段空白 → 先按 1280 量 body 自身宽，若比 1280 窄（`buildArticleHtml` `max-width:800` 文章）收窄视口→body 铺满；knowable 类站点正文还带内层 inline `max-width/margin:0 auto` 容器在 body 内再居中成窄列 → **主内容（mode='main'）**再注入 `wsPreviewFullWidth`，文本块 `max-width:none!important;margin-l/r:0!important` 铺满 body（媒体保持居中），**全页不注入**、保留真实多栏布局；**②** Next.js fill 图拉伸 → 对 iframe img 去 `position/inset/height`（保留 width）；**③** 结尾大段空白 → 注入 `html,body{min-height:0!important}` 中和 `min-height:100vh` 疯涨 + fitPreview 先 `previewFrame.style.height='0px'` 归零再量（否则上页残留 iframe 高度污染 scrollHeight）。标题栏/卡片保持与其他栏目一致的常宽。「网页抓取（含预览）」「AI 摘要」「网页问答」三栏都是 **Accordion**（`.section.accordion`：`.acc-header` 可点击标题栏 + `.acc-body` 内容体，默认展开；`popup-shell.js` `setAccordion`/`wireAccordion` 驱动 max-height 过渡——展开先量 `scrollHeight` 作过渡终点、过渡完清内联 `max-height:none` 防大内容裁剪；折叠先回写实测高度 + 强制 reflow 再动画到 0；箭头 `▾` 折叠时 `rotate(-90deg)` 变 `▸`；`aria-expanded` 同步）。**折叠态无残留**：`.acc-body` 折叠时 `visibility:hidden`（Chrome 的 `max-height:0` 只裁剪内容盒、不折叠 border-box padding，故另去底部 padding）+ 展开 `visibility:visible`。摘要可读性：`#summaryFields` 字体 14px、大纲 `<details open>` 默认展开。新 id（summaryHeader/summaryBody/captureHeader/captureBody）popup.html 与 sidepanel.html **必须同步**（F28：sidepanel 复用面板脚本组的顶层 DOM 引用；F51 后这些引用集中在 popup-core.js）。
- **F42 网页抓取卡片化（2026-09-21）**：抓取区由普通 `.section` 改 `.section.accordion`并改名「网页抓取」（`选择抓取方式` 文案废弃）；原独立「网页预览」折叠栏整体删除，`#previewPane` 降为卡内区块（夹在抓取控件与状态行之后）——**保留 `previewPane` id**，故 `popup-capture.js showCapturedContent()` 与 `sidepanel.js resetPanelForNewTab()` 的 `style.display` 读写零改动；`#previewHeader`/`#previewBody` 与 `#previewBody.expanded{padding:0}` 删除；「包含图片」勾选框移到卡内首行右对齐（`.section-head` 改 `justify-content: flex-end`，标题栏是整条 `<button>` 不能内嵌 input）；面板底部「版本 1.0.0」footer 与 `border-top` 分隔线在 popup.html 与 sidepanel.html 双双删除。新顺序 = 网页抓取(含预览) → AI 摘要 → 网页问答。

- 抓取逻辑在 content 脚本组（`content-runtime.js` 起，见「模块清单与边界规则」）；popup 通过 `sendMessage` 向 background 发消息（带 token）。
- 抓取后**不自动上传**：存 `currentCapture` → 缩略预览 iframe 载入抓取 HTML（`fitPreview` 按页面 `scrollWidth/scrollHeight` 整体 `transform:scale` 适配 popup 宽度，只缩小不放大）→ 显示「AI 摘要」栏目 → 启用「保存并生成链接」和「生成摘要」（摘要需先有抓取，`generateSummary` 内另有 `!currentCapture` 守卫）。保存时：**full 模式**先 `assembleFullShareHtml` 拼外壳成最终 HTML，走 multipart `/api/upload`（`wrapped="1"`，见「full 全页自包含抓取」）；**main/selection 模式** `POST /api/share`（带 `meta` + `summaryJson`）。**缩略预览只预览不参与保存**——`saveShare` 仍用 `currentCapture.html` 原样上传。
- 预览防串入扩展页（2026-08-15）：`srcdoc` iframe 会继承侧栏页的 base URL（`chrome-extension://<id>/sidepanel.html`），抓取内容里的 `#`/空/相对链接点击会把预览导航进扩展页（嵌套侧栏）、相对资源解析到扩展页 404。`capturePage` 设 srcdoc 前用 `injectPreviewBase(html, url)` 注入页面原始 URL 为 `<base>`，且预览 iframe 加 `pointer-events:none`/`tabindex="-1"` 使其纯缩略图不可交互（2026-08-20 起预览无独立滚动，整页由窗口整体滚动）。
- background `uploadToServer` 带 `Authorization: Bearer <token>`；401 抛错回传 `authExpired=true`。

## 摘要流程（F26 新契约 + F29 直连 LLM）

1. popup 点「生成摘要」→ 需先有抓取（`currentCapture` 守卫 + `summaryBtn` disabled）→ `currentCapture.text`（`extractPlainText()` 主内容纯文本/选中文本，原始 HTML 不进 LLM）。
2. **F29 起扩展直连 LLM**（不再 POST `/api/summarize`）：`LLMClient.loadConfig()` 从 `chrome.storage.local['llm']` 读配置，未配置 → 提示「请先在设置页配置 LLM」；已配置 → `LLMClient.summarize(llm, text)` 直接 fetch `{apiBase}/chat/completions`（Bearer apiKey）。
3. **多字段合并单次调用（方案 A）**：全文内容只发一次，单响应是一个 JSON 对象、每启用字段一个键。合并 prompt = 全文注入一次 + 每字段一条指令（字段 prompt 去 `{{content}}` 占位符）；合并 JSON Schema（strict，所有字段必填、禁额外键；**大纲自 2026-09-10 起是 Markdown 字符串**，故不再有递归 `$defs`）。降级链：`response_format.json_schema`（**400/422 格式被拒**，DeepSeek/Qwen 类端点）→ `json_object` → 纯文本；**其余错误码（429 限流 / 401·403 鉴权 / 5xx / 超时 / 网络）不降级、直接上抛**（重试只会翻倍等待，且会把端点能力记错）；单字段解析失败只降级该字段为 `{error}`，不影响其余。

   **响应信封宽容化（2026-09-10）**：`parseCombinedResponse` 按「宽容解析 → 逐字段抢救 → 旧整包降级」三级处理，不再是「顶层 `JSON.parse` 一失败就所有字段一起降级」——`extractBalanced` 抽首个配平 JSON 片段（取代「围栏必须包住整个响应」的 `stripFences`）、`sanitizeLooseJson` 修字符串内裸控制字符与字符串外尾随逗号、`salvageFields` 按 `"key":` 逐字段配平扫描做到「只有坏的那个字段降级」。`callLLM` 读 `finish_reason`，`length` 时结构化字段的失败文案改为「输出被长度上限截断」（此前与「模型不守格式」无法区分）。

   **字段类型与渲染（2026-09-10）**：默认字段集 = 摘要(rich_text) / 要点(bullet_list) / 大纲(outline)。`outline` **保留类型名但载荷是 Markdown 字符串**（`## 标题` + `- 小结`，≤3 层，从 `##` 起），`renderField("outline")` 直接走 `renderMarkdown`——**不做任何结构解析**，模型输出什么就渲染什么；数组分支保留给存量分享与仍回传 `{title,children}` 的弱模型。`renderMarkdown` 标题正则容许前导空白（`^\s*(#{1,6})\s+`），否则模型缩进标题时会把字面 `##` 渲染给用户。**层级缩进即左侧引导线（2026-09-11）**：`railStyle(depth)` 每深一级套一层 `<div style="border-left:2px solid 色;padding-left:10px">`（`border+padding` 正好 = `HEADING_INDENT`，标题/列表自身不带层级偏移），颜色按品牌色阶由深到浅 `#c2d9b2` → `#d6e6cd` → `#eaf2e6`（超出三级沿用最浅色）；`OUTLINE_RAIL = railStyle(0)` 即最外层那条，数组分支的嵌套 `<ul>` 同挂。色值是**字面量**：输出会被烘进分享页 HTML，那里没有扩展的 `:root` 令牌。**表格分支（2026-09-17，F37 修复轮）**：`renderMarkdown` 支持 markdown 表格（`renderMdTable(header, rows, inlineFn)`，两镜像同形 + 跨文件守卫）——成表条件「本行含竖线 **且** 本身不是分隔行 **且** 下一行是分隔行（`|---|:--:|`）」三条件缺一不可（散文里的偶见竖线／孤立分隔行／围栏内表格都不误判）；外层竖线可省、单元格走行内渲染、空行终止；视觉沿用摘要「表格」字段（表头 `#eef1f6`、数据行仅上边框、12px），单元格 `min-width:6em` 保证短标签列不被中文断行压成 1 字宽；不支持列对齐与表头排序（摘要表格字段才有排序，问答里是散文内容）。
4. 返回 `{fields, formats, labels}`：popup 用扩展端 `renderField(value, format)`（契约同 worker `util.js`）按类型渲染进 `summaryFields`（预览上方），字段值先 `escapeHtml`/白名单 markdown 转义防 XSS。
5. 三出口：「复制摘要」（仅复制 summary 文本）、「保存并生成链接」（`POST /api/share` 附带 `meta` + `summaryJson = currentSummary = {fields, formats, labels}`，不重复调 LLM；成功后底部展示链接 + 复制按钮 + 点击新标签页打开）、关闭 popup。
6. **错误与超时**：`LLMClient.summarize` 超时默认 120s（AbortController，`LLM_TIMEOUT_MS` 类同 worker 语义），popup 传 `summaryTimeoutMs`（默认 150s）覆盖，超时提示「摘要生成超时，请检查 LLM 配置」；LLM 401 直接显示错误、**不清 worker token**（直连无服务器认证）。无抓取直接调 `generateSummary` 会提示「请先抓取内容」。
7. **总结过程诊断（2026-08-20）**：生成期间 `#summaryProgress` 进度区（`summaryBtn` 与 `summaryFields` 之间，popup/sidepanel 两 HTML 同 id）分阶段显示——`LLMClient.summarize` 的 `onStage(stage, detail)` 回调（`pack`→`llm`→`retry`→`parse`→`done`）：打包页面文本字节数与字段数、正在调用哪个 model（尝试 N/3 · 模式）、json_schema/json_object/纯文本降级切换、「已等待 Ns」计时（100ms interval）。**取消按钮**：`generateSummary` 每次新建外部 `AbortController` 传入 `opts.signal`，`callLLM` 监听外部 signal 转发到内部 controller（不用 `AbortSignal.any`，Firefox 109+ 兼容），取消抛 `{canceled:true, message:'已取消'}`。**失败分类** `summarizeErrorText`：取消/超时/网络（Failed to fetch 等）/HTTP 4xx（检查 Key·Base·模型）/5xx（服务端）/其它。**耗时明细**：成功后状态条「摘要已生成 · LLM 用时 Xs」（客户端 done 阶段上报 `llmMs`）。生成中 `summaryBtn` 置 disabled 防重复点击。
8. **端点能力探测 + 历史展开/折叠（2026-08-20 补充）**：
   - **端点能力探测**：某 `base|model` 的 json_schema 被 **400/422** 拒绝一次后记入 `chrome.storage.local['llmCapabilities']`（`rememberJsonSchemaRejected` 同步更新内存缓存 + fire-and-forget 持久化），后续该端点 `callStructured` 跳过 json_schema 直接从 json_object 开始（尝试链 `[json_object, plain]`，显示「尝试 1/2」）——修掉 DeepSeek 类端点每次「尝试 1/3 被 400 瞬拒 → 2/3」的困惑显示（400 是格式校验拒绝、毫秒级不做推理，记忆不省实际等待、只消除困惑与多余请求）。能力按 `base|model` 隔离（换模型不跳过）；已知取舍：记了「拒 json_schema」后该端点即使支持 json_schema 也一直走 json_object（仍产出合法 JSON，可接受降级）。**触发条件只认 400/422**（2026-09-10 收紧，此前 `/^LLM HTTP 4/` 会把 429/401 也当成格式拒绝——既重试翻倍等待，又把一次 429 永久记成「不支持 json_schema」而静默降质）。
   - **历史展开/折叠**：`#summaryProgress` 内 `#summaryHistoryBtn`（展开↔折叠，默认折叠只显示当前状态行）+ `#summaryHistory`（隐藏列表，每阶段/结果/错误一行带 `[HH:MM:SS]` 时间戳）。任务结束后进度区**保留**（`finalizeSummaryProgress`：当前状态行=最终结果/错误、取消按钮隐藏）供展开回看本次全部进度与错误；新任务重置历史并默认折叠（`summaryHistory.innerHTML=''` + `setSummaryHistoryExpanded(false)`）。
9. **F33d 合并重组（2026-08-29）**：运行阶段文本 +「已等待 Ns」计时改**直接写进摘要状态栏** `#summaryStatus`（`#summaryStatusText`，取消按钮移入状态栏）；**删除「展开」按钮**与成功/运行态的可展开历史；原 `#summaryProgress` 详细盒改**失败专属**——默认隐藏、仅 `finalizeSummaryProgress({failed:true})`（摘要失败/取消）才显示红底阶段日志供诊断；端点 base 回显 title 移到状态栏。抓取侧 `#captureStatus` 同构改造（F33d，见 popup 结构节）。
10. **OpenCode Go / Zen 会话头（F38，2026-09-18）**：`opencode.ai/zen`（Go 订阅端点 = 报错文本里的 "Console Go"，base `https://opencode.ai/zen/go/v1`）自 2026-09-06 起要求每个推理请求带 `x-opencode-session`（**每条会话一个稳定 id**），缺失即 `LLM HTTP 400 ... MissingSessionID`（"Request is missing x-opencode-session and cannot be routed efficiently"）——症状是配置全对却连设置页「测试连接」都失败。`llm-http.js` 的 `chatHeaders(base, key, sessionId)` 只对 opencode 主机（`/(^|\.)opencode\.ai$/i`；`opencode.ai.evil.com` 这类后缀伪装不算，别把会话 id 送给第三方）注入该头，值是不含页面/用户信息的 opaque 随机串（`newSessionId()`）。语义是**「任何一次请求都不裸奔」**：调用方没给 id 就现生成一个——缺 id 只少占厂商的路由/前缀缓存优化，缺头才是硬 400。稳定 id 的两条传递链：①`summarize` 一次调用共用一个（覆盖 json_schema→json_object→纯文本的整条降级链）；②网页问答把 id 存在**对话对象**上（`currentQa.conversations[i].sessionId`，`askQa` 首次建对话时 `LLMClient.newSessionId()`），同一对话各轮一致、点「新对话」换新，`chat` 的流式请求与其非流式回落也共用（否则回落那次会被厂商当成另一条对话）。`worker/src/llm.js` 同源镜像同一 `chatHeaders` 与主机正则（供已搁置的 `/api/me/llm-test`、`/api/summarize` 复用），两镜像的字面量由 `worker/test/llm.test.mjs` 的跨端守卫比对。厂商另一项要求「客户端自报 User-Agent」在浏览器 fetch 里不可达（UA 是禁止修改的请求头），只有 `x-opencode-session` 这一项是客户端能补也必须补的。
11. **字段快捷选择（F39，2026-09-20，per-tab）**：`#summaryBtn` 正下方新增 `#fieldQuick`——抓取后把设置页已配置的全部字段渲染成 `#fieldChips` 里的 `.field-chip` 圆角按钮（**只显示 `label` 字段名称，不显示类型**），默认勾选 = 设置页「勾选启用」，点击切换（未勾选灰底 ↔ 勾选品牌奶绿 `brand-5` 底 + `brand-ink` 字），`flex-wrap` 自适应换行。状态与机制：`currentFieldSel`（`null`=跟随设置页，`{key:bool}`=本页覆盖）由 `renderFieldChips()` 在 `showCapturedContent` 末尾异步渲染时按设置页字段集合对齐初始化（新增字段补默认、已删字段裁掉）；**仅对当前 tab 生效**——sidepanel 的 `tabCache` 条目带 `fieldSel`（切走缓存、切回先写回再渲染、无缓存 tab 重置为 null 并隐藏快捷栏），popup 单页每次打开恒跟随设置页；`generateSummary` 在 LLM 配置守卫后用 `currentFieldSel` 重建 `llm.fields` 的 `enabled`（只影响本次调用、不改 `chrome.storage.local['llm']`），取消勾选的字段不进合并提示词，全部取消走 `LLMClient.summarize` 既有「没有启用的摘要字段」报错。

## 网页问答流程（F37，2026-09-16）

抓取后在「网页问答」面板针对页面内容多轮提问，浏览器直连插件 LLM（F29 同源，key 不出客户端）。**支持多个对话并存**（各自一份上下文与 opencode 会话 id，可互相切换）；**仅文本**——LLM 不支持图片输入，问答 = 页面文本 + 当前对话历史。

1. **守卫**：需「已抓取 + LLM 已配置」（同 `generateSummary` 守卫）；`currentCapture.text` 作页面 context。
2. **messages 构造**（`buildQaMessages`）：`system`（QA 契约：只依据网页内容作答、不知道就说不知道、中文 Markdown）+ 首条 `user`（标题/URL/全文，**全文只发一次**，沿用 F29「全文一次发送」）+ 一条 `assistant` 确认 + 每轮 q/a 追加。**只含当前活动对话**的轮次（各对话上下文隔离）；单个对话内轮次上限 **20**（多轮 token 线性涨，超限提示点「新对话」继续）。
3. **流式调用**（`LLMClient.chat`）：POST `stream:true`，`callLLMStream` 行缓冲解析 SSE（跨网络分片半截 JSON 拼齐、[DONE]/注释行跳过、`finish_reason` 透传——`length` 标记截断）；**回落**：端点 400/422 拒 stream、非 event-stream、空流且未吐 delta → 回落一次非流式 `callLLM`；取消/超时/429/401 不回落（重试翻倍等待）；已吐 delta 后失败不回落（防重复渲染）。与 `callLLM` 同款超时/外部 signal 取消/错误分类（Firefox 109 兼容，不用 `AbortSignal.any`）。
4. **渲染**：`renderQaTurns` 把每个对话渲染成一个 `.qa-conversation` frame（单外框 + 轮间内部分隔线；轮 = 「[勾选框] 问题 esc 纯文本奶绿底」+ 回答 `renderMarkdown` 白名单，**无「第 N 轮」标签**），活动对话加 `.active` 品牌色描边、点任一对话 frame 即切过去（`switchConversation`，点勾选框不触发切换）；流式期间 `scheduleQaStreamRender` **80ms 节流**增量重渲染流式那一轮（按 `qaStreamRef{conv,turn}` 定位——用户中途切走/新开对话时答案仍落回发起它的对话）；`isComposing` 的 Enter 不发送（中文输入法回车是选字）。**消息区不自建滚动容器**（`max-height`/`overflow` 一律不加）——滚动发生在**展开 frame 的内容体**（`#qaBody`，2026-09-23 二轮模型：整个侧栏不再整体滚，见「面板 UI：单开手风琴」），长回答随内容自然撑开并留在同一滚动层里；提问后 `scrollQaTurnIntoView` 把新轮次滚进视野（`scrollIntoView({block:'start'})` 会连带滚动可滚祖先，**流式期间不跟随滚动**）。2026-09-17 修复：早前版本的 `max-height:360px` 会把长回答齐腰截断且不可滚（Playwright 实测隐藏 455px），有源码守卫盯住。
5. **状态（多对话模型）**：`currentQa = {sceneCapture, conversations:[{sessionId, turns:[{q,a,include,truncated?}]}], activeIndex}`（场景令牌 = 发起抓取对象）；重抓取 = 新对象 → 整组对话作废、从头开始；失败/取消轮次移除、问题退回输入框；「**新对话**」追加一个对话并设为活动——**旧对话保留在页面上**，点任一对话 frame（`switchConversation`）即可切回它继续追问；在途提问不被「新对话」取消（`sceneConv` 闭包引用让答案写回发起它的那条对话）。
6. **per-tab 保留**：侧栏 `tabCache` 条目带 `qa`（与 capture/summary 同生命周期：切 tab 恢复、关侧栏丢弃、LRU/字节预算同口径 `entryBytes`）；流式期间切走 → 完成时 `archiveQaToOrigin(sceneCapture, sceneQa)` 归档回原 tab（**闭包引用**，全局 currentQa 已被切页重置）。
7. **随分享上传**：每轮勾选框（默认勾选）→ `buildQaJson()` **拍平所有对话**里勾选且有回答的轮次（按对话序→轮次序；流式空轮不上传；全未勾选 = null 不上传），并截断到 `QA_MAX_UPLOAD_TURNS=20`（= worker `sanitizeQa` 的 `QA_MAX_TURNS`；服务端是**静默 break**，故客户端先截断并由提示行明说「分享页只保留前 20 轮」）；JSON 路径随 `data.qaJson`，wrapped 路径 background FormData 加 `qaJson` 字段且 `assembleFullShareHtml` 把只读问答区（`shareQaSection`，与 worker `renderQaSection` 同源守卫）烘进 HTML。

## full 全页自包含抓取（wrapped 上传，2026-08-08）

full 模式产出**分享级自包含 HTML**（CSS/字体/图片全 data URL，无远程依赖、无可执行脚本），分享页由扩展**拼外壳**后 multipart 上传，worker 流式直写、view 原样返回：

1. **抓取**（content-capture.js `captureFullPage(includeImages)`）：`document.documentElement.outerHTML` → DOMParser 克隆（不碰 live 页面）→ `inlineStylesheets` 内嵌 CSS/字体（link/style → `url()`/`@font-face` 转 data URL，`<link rel=stylesheet>` 替换为 `<style>`）→ `includeImages` 时 `embedImages` 内嵌图片（src/srcset/picture/懒加载 data-src/data-original/data-lazy-src，取最高分辨率；内嵌成功清 data-* 与 loading）→ `stripExecutableScripts` 剥可执行 `<script>`（无 type/JS type）与 `<meta http-equiv=refresh>`（保留 JSON-LD 数据脚本，防分享页跳回源站）。
2. **内嵌预算**：`MAX_EMBED_BUDGET = 48MB`（成品 HTML 字节记账，base64 膨胀计入；初始=序列化字节，spend 每个内嵌 data URL 相对原引用的净增）；`MAX_ASSET_BYTES = 25MB`（单张源字节，超限跳过保留远程）；`MAX_EMBED_IMAGES = 100`（每页最多处理张数）。content script `fetch`（manifest `host_permissions` 授权跨域）拉资源，失败以 `no-referrer` 重试一次（防热链），仍失败保留原 URL。
3. **拼外壳**（`popup-share.js saveShare` 对 `mode==='full'` 调 `popup-render.js assembleFullShareHtml`）：把信息栏（`web-share-info-bar`）+ meta 卡（`shareMetaBlock`）+ 字段区（`shareFieldsSection`，按 `{fields,formats,labels}` 渲染）+ 问答区（`shareQaSection`，F37 逐轮勾选的只读问答）+ 排序脚本（`SHARE_SORT_SCRIPT`）**烘进最终 HTML**——渲染镜像 worker `util.js`（改渲染逻辑须两端同步）。full 分享页外壳在**创建时定型**，之后 worker 渲染改动不回溯已生成分享。
4. **上传**（background.js `uploadToServer` 对 `data.wrapped` 走 multipart）：`FormData` 带 `file`（最终 HTML）+ `wrapped="1"` + `title`/`url`/`meta`(JSON)/`summaryJson`(JSON)/`qaJson`(JSON，F37)，`POST /api/upload`。worker 流式直写 R2（`customMetadata.wrapped="1"`），`GET /{shortId}` 原样返回零包装。`includeImages` 存储默认 `true`（full 默认自包含）。

> **与旧 full 模式对比**：旧模式把源站 HTML 原样上传、view 端 JSON 包装拼壳（5MB 上限、CPU 随正文增长）；新流程自包含 + 流式直写（50MB 上限、view 零 CPU）。`/api/share` 与扩展 main/selection 模式仍走旧 JSON 路径。

### full 抓取过程诊断 + 并发提速 + 取消（2026-08-23，F32）

完整页抓取跑在 content script，改进前中途静默（popup 只收到 `sendResponse` 晚到的结果）。F32（镜像 LLM 总结的 F30）：

- **进度通道**：content script 各阶段 `chrome.runtime.sendMessage({action:'captureProgress',stage,detail})` 广播（火并忘、`.catch` 静默）；popup/sidepanel 注册 `runtime.onMessage` captureProgress 监听 → `handleCaptureProgress`，更新 `#captureProgress` 状态区（`captureProgressText`/`Elapsed` 计时/`HistoryBtn` 历史展开折叠/`CancelBtn`）。流程：serialize →（`inlineStylesheets` 报 `styles k/total`）→（`embedImages` 报 `images k/N`）→ postprocess → sanitize → done。**k/N 是「已完成计数」，并发下仍精确**。
- **并发提速**：`embedImages`/`inlineStylesheets` 从 `for...of` 串行 fetch 改为 `runPool(items, worker, onProgress)`（`CAPTURE_CONCURRENCY=6` 路并发）——串行 ≤100 图 × ≤4 次抓取尝试的几十上百个 RTT 是完整页慢的主因。
- **取消**：popup「取消」→ `chrome.tabs.sendMessage(tab.id,{action:'captureAbort'})` → content 的 `onMessage` 置模块级 `captureAbortRequested` → 池/循环短路新调度，`throwIfCaptureAborted()` 抛「已取消」（尽力而为：丢弃本次，不回滚已完成内嵌）。必须用 `tabs.sendMessage` 定向（`runtime.sendMessage` 广播无法定向到发起抓取的 tab 的 content script）。
- **约束**：F28 双 HTML 的 `#captureProgress` id 必须同步；`captureAbort` 分支同步 `sendResponse`、不 `return true`；预算并发越界有界（≤6 在途），48MB 预算相对 50MB 上传上限留余量。

### full 保真加固（2026-08-23，用户实测 blog.cloudflare.com）

- **视频 iframe（任意 https）**：DOMPurify 默认全剥 `<iframe>` → 视频（cloudflarestream/YouTube 等）消失 + 绝对定位容器塌成空白。用户裁定向后 `sanitizeCapturedHtml` 放行**任意 https iframe**：先用 DOMParser 预清洁——保留 `src` 存在且 `https:` 的 iframe（含协议相对 `//host`）、剥无 src/`about:blank`/`http:`/`data:`/`javascript:`/`srcdoc`——再 `DOMPurify.sanitize({WHOLE_DOCUMENT, ADD_TAGS:['iframe'], ADD_ATTR:[allow/allowfullscreen/loading/referrerpolicy/width/height/title/scrolling/frameborder]})`。注：DOMPurify `uponSanitizeElement` hook 里 `node.remove()` 在官方 re-serialize 时不生效，故用预清洁。**安全取舍**：重新打开 iframe 载体面（用户明确接受），仍挡 http:/data:/javascript:/about:blank/srcdoc、剥 on*/script。
- **子资源 8s 超时**：`fetchWithTimeout(url,opts,ASSET_FETCH_TIMEOUT_MS=8000)`（AbortController+signal）用于 `fetchAssetToDataUrl` 每个尝试、`inlineStylesheets` 的 CSS fetch；background 兜底 `sendMessage` 用 `Promise.race` 限时。AbortError=超时直接放弃不重试（重试大概率还是慢）。
- **CSS url() 并发/去重/保序**：`rewriteCssUrls` 按**唯一绝对 URL 去重**后经 `runPool(…, 4)` 并发拉取，再按原文 index 保序拼接——修「一份 stylesheet 串行拉几十上百 url() 卡 30s」（配合 8s 超时）。同一 url 只 fetch 1 次。

### full 保真与去噪（"脚本/CSS 提供布局一剥就失效"族）

完整页自包含后脚本被剥、CSS 失去运行时级联，一批**类级通用**修正（都只作用克隆 DOM、零 live 副作用，接入 `captureFullPage` 与/或 `postProcessArticleHtml`）：

- **`linearizeSliders`（2026-08-21）**——JS 轮播（Swiper/图集，含 `<img>`）剥脚本后 `height:100%` 在 auto 祖先上报胀成巨值（实测撑到 45,209px）：壳复位 `height:auto/overflow:visible`，滑轨改 `flex-wrap` 让图按原始长宽比换行堆叠。
- **`recontainAbsoluteMedia`（2026-08-23）**——绝对定位 fill 媒体（`position:absolute`+`width:100%`+`height:100%` 或 `inset:0`）无任一祖先 inline 定位时回退到视口铺满页首（Cloudflare 视频逃逸）：把最近带尺寸信号盒设 `position:relative` 锚回。**detached 克隆 `getComputedStyle` 返回空串，必须纯内联判定**。幂等（已有定位祖先不动）。
- **`bakeInlineSvgSizes`（2026-08-23）**——内联 `<svg>`（有 viewBox、无 width/height）全凭 CSS 类定尺寸（Tailwind `h-[26px]`），剥脚本后类规则缺失就按 viewBox 被撑满宽：在 live 读每个 svg 实测渲染盒，把宽高冻结成 inline style 到克隆。
- **`ensureCharsetMeta`（2026-08-23）**——产物缺 `<meta charset>` 时无 charset HTTP 头按默认编码解 → 中文乱码。**必须在 `sanitizeCapturedHtml` 之后补**（DOMPurify 默认剥 `<meta>`）。
- **`sanitizeCapturedHtml` 大 `<style>` 占位符回填（2026-08-23 系统性根因）**——完整页把主 Tailwind 工具类 css（116KB）内联成巨型 `<style>` 后，DOMPurify 对大型复杂 `<style>` 整段丢弃/截断 → `.flex/.grid` 等工具类全失、nav/header 塌列。修复：把每个 `<style>` 的 CSS 原文**暂存进占位 `<style data-ws-s>` → DOMPurify 只清 HTML 元素层 → 消毒后填回**（CSS 文本不是 HTML 型 XSS 面），script/on*/iframe 策略零改动。
- **`freezeRootFontSize`（2026-08-25）**——序列化 DOM 里常带组件作用域块的裸 `html,body{font-size:62.5%}`（V2EX 顶栏 Vue），做成独立自包含页后作用域没了、规则全局生效：根 10px、继承取字塌到 ~9px（剪辑后字体过小）。在 live 读 `html`/`body` 计算字号 px，向克隆 head 首插 `html{font-size:Npx !important} body{font-size:Npx !important}` 钉在线上实测值（`pxOf` 只认 `^\d+px$`，读不出即安全跳过）。
- **内容去噪（2026-08-21）**——结构层删 CMS 编辑器画板（`layout-mode-menu`/`block-inserter`/`insert-palette`/`[data-id^="insert"]`/`js-insert-html-block`，在评分去噪**之前**——双语下词数失真）+ `isLikelyContent` 免疫加否定守卫（class 含 `layout|editor|palette|toolbar|builder|insert` 不再免疫，因 `article-layout-mode-menu` 的 "article" 子串曾让画板误免疫）。

这些与 preview 层修补（桌面宽缩略、fill 图去拉伸等，见 popup 结构节）同源，但 preview 只作用渲染层、保真函数作用**保存内容**。换滤镜/框架只需维持类级规则，"脚本/CSS 提供布局"的后续崩溃大概率被以上规则覆盖，不再逐一打补丁。

### 侧栏切页缓存（2026-08-25，会话内存级）

`sidepanel.js` 切走再切回恢复上一页抓取+摘要：per-tab `tabCache`（tabId→{url,capture,summary}，LRU 上限 + 40MB 字节预算双重逐出最旧，2026-08-30 加字节预算防常驻侧栏持有数百 MB）。仅当「缓存 url == 该 tab 当前 url」才恢复，否则判陈旧删除回空白就绪态（防串页误存保证不变）；onUpdated 活动页导航无效化缓存。`popup-capture.js` 把 capturePage 成功尾段抽成共享 `showCapturedContent()` 供 capturePage 与切页恢复共用渲染。

## 401 引导设置页

任一请求返回 401（token 过期/未登录）时，`handleAuthExpired()`：清空 `authToken` → 状态条回落「未登录」→ 提示「登录已过期，请到设置页重新登录」→ `chrome.runtime.openOptionsPage()` 打开设置页。

## Firefox：options_ui 双浏览器一致

`manifest.json` 用 `options_ui: { page: "options.html", open_in_tab: true }`（MV3 标准字段，Chrome/Firefox 均支持）。构建脚本 `build.js` 把 `options.html`/`options.js` 一并打入 Chrome 与 Firefox 两个 dist；Firefox 端保留 `background.scripts` + `browser-specific-settings.gecko`。改 options 后必须双构建验证：`cd extension && node build.js` 后检查两个 dist 均含 options 文件。
