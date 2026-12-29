# 扩展开发指南（v2 ESM + esbuild + 按需 SingleFile）

> 何时阅读本文：修改 `extension/` 下的源码、构建扩展包、或调试抓取 / 导出 / 侧栏逻辑时。

## 架构概览

v2 扩展全面迁至 **ES Modules（`extension/package.json` `"type": "module"`）+ `esbuild` 统一打包**，废弃旧版扁平全局 `var` 脚本、`modules.json`、手工 `content-assets.js` / `content-domfix.js` 及「选中内容」模式。

### 6 个构建入口（唯一真相：`extension/build.js` `BUNDLE_ENTRIES`）

| 源入口 | 产物 | 格式 | 注入/加载时机 | 职责 |
|--------|------|------|--------------|------|
| `src/background.js` | `background.js` | ESM | MV3 Service Worker / Firefox module background | 侧栏行为、按需注入 SingleFile / content.js、F44 SSRF 跨域资源桥 `fetchAssetRaw` |
| `src/content/index.js` | `content.js` | IIFE | `document_idle` 常驻（~80 KB） | 仅处理 `ping`、「主要内容」抓取（Readability / 自研回退）与面板大纲 `jumpToAnchor` |
| `src/content/singlefile-frames.js` | `singlefile-frames.js` | IIFE | **按需注入**（点击「完整页面」时 `allFrames: true`） | SingleFile 子 iframe 通信脚本，顶层跳过且幂等防重复注入 |
| `src/content/singlefile-capture.js` | `singlefile-capture.js` | IIFE | **按需注入**（点击「完整页面」时 `allFrames: false`） | SingleFile 完整页抓取引擎、锚点注入与 8 MB Port 分片回传 |
| `src/panel/sidepanel.js` | `sidepanel.js` | IIFE | `sidepanel.html` 单 `<script>` | 侧栏 UI、手风琴、抓取协调、AI 摘要、纯本地问答、分享下拉与离线导出、per-tab LRU 缓存 |
| `src/options/index.js` | `options.js` | IIFE | `options.html` 单 `<script>` | 服务器与单密码登录、多平台 LLM 配置、提取算法、`embedSummary` 开关与字段编辑器 |

### 目录分工（`extension/src/`）

- `shared/`
  - `ssrf.js` — F44 SSRF 防护（`isSafeAssetUrl`，仅放行公网 `https:`，拦截回环/私网/链路本地/单标签内网名/DNS 反射域/IPv6 私网）
  - `upload.js` — `validateServerUrl`、`MAX_ONLINE_SHARE_BYTES`（50 MB）、`uploadShareToServer`（Sidepanel 直连 `POST /api/upload`，绕过 64 MB background IPC 与 SW 30s 空闲终止）、`revokeServerSession`
  - `render.js` — 白名单安全 Markdown 与 8 种摘要字段渲染器（先 `esc()` 再白名单替换，零任意 HTML 解析）
  - `share-html.js` — 成品 HTML 组装：
    - `buildFullPageShareHtml`：未生成总结或 `embedSummary === false` 时返回 **100% 原样 SingleFile HTML**；否则在顶层最后一个 `</body>` 前注入脱离文档流的 **Declarative Shadow DOM（`<template shadowrootmode="open">`）右侧悬浮抽屉**（默认收起、纯 CSS checkbox + label 切换、零 `<script>` / `on*` 事件，兼容 `script-src 'none'` 与离线 `file://`）
    - `buildMainShareHtml`：主要内容在线分享清爽阅读页（轻量来源栏 + 可选内联 AI 总结卡片，无旧固定绿顶栏）
  - `markdown-export.js` — 基于 `turndown` + `turndown-plugin-gfm` 的 Markdown 离线导出：YAML frontmatter 安全转义、可选 AI 总结（原文有正文标题时将大纲锚点重写为通用 GFM `#slug` 并转为嵌套列表防止同名标题冲突；原文无标题及所有段落/死锚点自动清理为纯文案）、GFM 表格与代码块语言、相对 URL 绝对化、双语翻译段落自动分行、`sanitizeDownloadFilename`
- `llm/` — `providers.js` / `config.js` / `prompt.js` / `http.js` / `parse.js` / `index.js`（`LLMClient` 门面）
- `content/` — `anchor.js` / `extract.js` / `build.js` / `meta.js` / `sanitize.js`（npm `dompurify`）/ `capture.js` / `index.js` / `singlefile-frames.js` / `singlefile-capture.js`
- `panel/` — `state.js` / `capture.js` / `share.js` / `summary.js` / `qa.js` / `shell.js` / `sidepanel.js`
- `options/` — `index.js`

## 关键机制说明

### 1. 按需加载 SingleFile 与跨域资源桥

- `manifest.json` 声明 `scripting` 权限；`content_scripts` 仅含轻量 `content.js`，日常浏览不加载任何 SingleFile 代码。
- 点击「完整页面」时：
  1. 侧栏向 `background.js` 发 `prepareSingleFile(tabId)`，先以 `allFrames: true` 注入 `singlefile-frames.js`（内置 `window !== window.top && !globalThis.__pwSingleFileFramesLoaded` 延迟 `require` 守卫），再以 `allFrames: false` 注入 `singlefile-capture.js`（同样幂等守卫）。
  2. 侧栏建立 `chrome.tabs.connect(tabId, { name: 'pwSingleFileCapture' })` 长连接接收实时进度、元数据与 **8 MB 分片 HTML**（绕过 Chrome 64 MB `sendMessage` 限制）；点击「取消」立即触发 `processor.cancel()` 与 `AbortController.abort()`。
  3. **资源抓取策略**（`createSingleFileFetch`）：先在页面上下文直连 `fetch`（命中浏览器缓存，跨域强制 `credentials: 'omit'` + `redirect: 'error'`）；CORS 拦截后经 `isSafeAssetUrl` 校验，由 `background.js` `fetchAssetRaw` 代抓（不传跨站 Referer、`redirect: 'error'`、`credentials: 'omit'`、15s 超时、25 MB 单资源上限、保留完整 `content-type` 编码参数）。
  4. **无损瘦身 + 图片不压缩**：启用 `blockScripts/Videos/Audios`、`removeUnusedStyles/Fonts`、`removeAlternativeImages/Fonts/Medias`、`groupDuplicateImages`（纯 CSS 变量去重）、`compressHTML`、`maxResourceSize: 25` MB、`networkTimeout: 15000`；显式关闭 `groupDuplicateStylesheets: false`（避免注入 `onload`/`<script>` 破坏零 JS 约束）。
  5. **锚点注入**：在 `processor.run()` 之后、`processor.getPageData()` 之前，直接在内存 `processor.runner.getDocument()` 剥除 `<base>` / `<meta refresh>` / `<script>` 并注入 `ws-anc-*` / `ws-par-*` 锚点，零 live DOM 副作用且避免二次解析数十 MB 字符串。

### 2. 分享下拉与纯本地导出

- 顶栏按钮为 **分享 ▾**（`#shareMenuBtn` + `#shareMenu`）：
  - **生成链接**：检查 `serverUrl` 与 50 MB 上限，Sidepanel 直连 `POST /api/upload`，结果条渲染于顶栏下方（不遮挡「分享 ▾」，生成链接后仍可继续离线导出）。
  - **导出文件**：纯本地 `Blob + URL.createObjectURL + <a download>`，无需服务器/登录/额外权限；`full` → `.html`，`main` → `.md`。
- 分享与导出均**只嵌入 AI 总结**（遵循设置项 `embedSummary`，默认 `true`），网页问答彻底本地化，不再提供逐轮勾选与上传提示。

### 3. 侧栏 per-tab 状态隔离

- 侧栏是窗口级单实例：`src/panel/sidepanel.js` 维护 `tabCache`（LRU ≤ 10 标签页 / 80 MB 字节预算），`src/panel/state.js` 维护按 `tabId` 分槽的 `panelUiTabs`（状态徽章、进度机、取消句柄、选中模式、草稿、结果链接）。
- 切换标签页时只归档后台任务结果回发起 tab，绝不串写当前展示面板；关闭标签页（`tabs.onRemoved`）立即停表并释放缓存与槽位。

### 4. 大体积预览保护

- 完整页 HTML 超过 **15 MB** 时自动跳过侧栏缩略 `iframe.srcdoc` 渲染（提示体积并保持分享/导出可用），避免巨型 base64 导致侧栏卡顿。

## 构建与测试命令

```bash
cd extension
npm install
npm run check         # 对 build.js 与 src/**/*.js 执行 node --check
npm run build         # 构建 dist/{chrome,edge,firefox}
npm run build:demo    # 重新构建单 HTML 交互演示页 docs/index.html（改动界面后同步执行）
npm run pack          # 构建三端并产出 dist/web-share-{chrome,edge,firefox}.zip
npm test              # 运行全部 ESM 单元与流程测试（node --test test/*.test.mjs）
```

> 界面同步约定：凡修改 `extension/sidepanel.html`、`extension/options.html`、`extension/src/panel/*`、`extension/src/options/*`、`extension/src/shared/*` 或 `worker/src/pages.js` 等界面与导出逻辑后，均应执行 `cd extension && npm run build:demo` 同步更新 `docs/index.html`（如涉及新增 UI 元素、交互流程或文案变化，同步调整 `demo/` 下的模拟数据或入口胶水代码）。

### 双端 manifest 差异（`build.js`）

- **Chrome / Edge**：保留 `side_panel`、`sidePanel` 权限、`minimum_chrome_version: "114"`、`background.service_worker`，剔除 `sidebar_action` 与 `browser_specific_settings`。
- **Firefox**：保留 `sidebar_action`、`browser_specific_settings.gecko`（`strict_min_version: "142.0"` 与 `data_collection_permissions`）、`_execute_sidebar_action` 快捷键（`Alt+Shift+W`），`background` 改为 `{ scripts: ["background.js"], type: "module" }`，剔除 `side_panel`、`minimum_chrome_version` 与 `sidePanel` 权限。

## 开源许可

扩展因引入 `single-file-core`（AGPL-3.0-or-later），整个仓库遵循 **GNU AGPL-3.0**（根目录 `LICENSE`），第三方依赖清单见 `extension/vendor/README.md`。
