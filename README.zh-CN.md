# Pagewrap

[English](README.md) | 简体中文

一个基于浏览器扩展与单人自托管 Cloudflare Worker 的网页抓取、AI 总结、本地问答、离线导出与短链接分享工具（原生支持沉浸式翻译双语页面）。

## 主要功能

- **两种网页抓取模式**
  - **完整页面**：基于**按需加载的 `single-file-core`**（通过 `chrome.scripting.executeScript` 仅在点击「完整页面」时注入，日常浏览零额外内存与性能开销）。保留样式、字体、Shadow DOM（含沉浸式翻译双语）、子 iframe 及**原画质无损图片**，并启用无损瘦身（移除未用 CSS/字体/冗余响应式图、CSS 变量去重重复图片、HTML 压缩）。
  - **主要内容**：默认使用 Mozilla Readability 提取干净正文（可在设置页切换内置提取算法），保留原始远程图片链接。
- **顶栏「分享 ▾」下拉：在线生成链接 & 离线导出文件**
  - **生成链接**：上传成品单 HTML 到自建 Cloudflare Worker（`POST /api/upload`，上限 **50 MB**），生成公开短链接。
  - **导出文件（100% 本地离线）**：**无需配置服务器、无需登录、无需 `downloads` 权限**——「完整页面」导出单个 `.html` 文件，「主要内容」导出干净 `.md` 文件（含 YAML Frontmatter、GFM 表格/代码块与沉浸式翻译双语自动换行）。
- **AI 总结与无侵入式嵌入**
  - 扩展直连用户自行配置的 OpenAI 兼容端点（内置多平台预设、`/models` 拉取与 `models.dev` 参考目录，API Key 仅存于本地 `chrome.storage.local`）。
  - 在线分享与离线导出**仅嵌入 AI 总结**（可在设置页关闭「分享与导出时嵌入 AI 总结」，默认开启）。
  - **完整页面 HTML** 采用**脱离文档流的 Declarative Shadow DOM（`<template shadowrootmode="open">`）右侧悬浮抽屉**承载 AI 总结：默认收起为右侧小标签，纯 CSS 开关与遮罩，零 JavaScript、零样式污染，完美兼容内容域 `script-src 'none'` CSP 与离线 `file://` 打开；未生成总结或关闭嵌入时输出 100% 纯净原样 SingleFile HTML。
- **纯本地网页问答**：基于当前抓取页面进行多轮、多对话流式问答（支持平台联网搜索）。问答始终仅保存在本地侧栏，不随分享上传或导出。
- **单人自托管后端**：精简 Cloudflare Worker + R2 + D1，单一管理员密码（`ADMIN_PASSWORD`）fail-closed 认证、双轨会话（Web `/app` 使用 `HttpOnly; Secure; SameSite=Strict` Cookie；扩展上传使用 Bearer Token）、`ACCOUNT_HOST` / `CONTENT_HOST` 严格双域隔离、分享内容页强制 `script-src 'none'` CSP。

> 说明：完整页面/主要内容抓取、离线导出 `.html`/`.md`、AI 摘要与网页问答均完全在本地运行，无需部署或登录后端；只有在使用「分享 → 生成链接」和「我的剪辑（`/app`）」时才需要自建 Cloudflare Worker。

## 目录结构

```text
pagewrap/
├── extension/              # 浏览器扩展（Manifest V3，ES Modules + esbuild）
│   ├── manifest.json       # 扩展基础清单（Chrome / Edge / Firefox）
│   ├── build.js            # esbuild 多入口打包与 zip 构建脚本（输出至 dist/）
│   ├── sidepanel.html      # 侧栏主界面
│   ├── options.html        # 设置页界面
│   ├── src/
│   │   ├── background.js   # 按需 SingleFile 注入、SSRF 防护跨域资源桥
│   │   ├── content/        # 轻量主要内容脚本 + 按需 SingleFile 抓取脚本
│   │   ├── llm/            # 本地直连 LLM 客户端（多平台/流式/结构化输出）
│   │   ├── panel/          # 侧栏控制器与 per-tab LRU 状态隔离
│   │   ├── options/        # 设置页逻辑
│   │   └── shared/         # SSRF 防护、直连上传、DSD 抽屉 HTML 与 Markdown 导出
│   ├── vendor/             # Readability (Apache-2.0) 及第三方许可说明
│   └── test/               # ESM 单元与流程测试
├── worker/                 # 单人自托管 Cloudflare Worker 后端
│   ├── src/                # 路由、认证、上传与查看、/login & /app 页面、工具
│   ├── schema.sql          # 精简三表 D1 结构（sessions、shares、login_attempts）
│   ├── wrangler.toml       # Cloudflare 部署配置
│   └── test/               # Worker 单元测试与集成测试
└── docs/                   # 部署指南、Worker API 与扩展开发文档
```

## 加载未发布浏览器扩展

### 1. 安装依赖并构建

需要 Node.js 18 及以上版本：

```bash
cd extension
npm install
npm run build
```

构建产物位于 `extension/dist/`：

- `extension/dist/chrome/`
- `extension/dist/edge/`
- `extension/dist/firefox/`

如需同时打出可上传的 zip 包：

```bash
npm run pack
```

### 2. 在 Chrome / Edge（114+）中加载

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择 `extension/dist/chrome`（Edge 选 `extension/dist/edge`）。
4. 将扩展固定到工具栏，点击图标即可打开侧栏。

### 3. 在 Firefox（142+）中加载

1. 打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…**，选择 `extension/dist/firefox/manifest.json`。
3. 点击工具栏图标或按 `Alt+Shift+W` 打开/关闭侧栏。

## 使用方法

1. 点击工具栏扩展图标打开侧栏（首次使用会显示数据使用说明）。
2. 在 **网页抓取** 卡片选择「完整页面」或「主要内容」。
3. （可选）在 **设置 → AI 提供商** 配置 OpenAI 兼容接口，即可使用 **AI 摘要** 与 **网页问答**。
4. 点击顶栏 **分享 ▾**：
   - **导出文件**：直接离线下载 `.html`（完整页面）或 `.md`（主要内容）。
   - **生成链接**：上传到自建 Worker 并生成短链接（需先在设置页填写服务地址并用 `ADMIN_PASSWORD` 登录）。

## 自部署后端（Cloudflare Worker）

先在 `worker/wrangler.toml` 中替换为自己的 `account_id`、自定义域名路由（`ACCOUNT_HOST`、`CONTENT_HOST`）和 D1 `database_id`，然后执行：

```bash
cd worker
npm install
npx wrangler login
npx wrangler r2 bucket create web-share-storage
npx wrangler d1 create web-share-db
# 将生成的 database_id 填入 worker/wrangler.toml
npx wrangler d1 execute web-share-db --remote --file=schema.sql
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

> 安全说明：生产环境必须配置独立的 `ACCOUNT_HOST` 与 `CONTENT_HOST`（两域严格隔离、互不跳转）；缺少 `DB` / `SHARE_BUCKET` / `ADMIN_PASSWORD` 时认证与写接口 fail-closed 返回 `503`；分享内容页强制附加 `Content-Security-Policy: script-src 'none'`。完整步骤见 [docs/deploy.md](docs/deploy.md)。

## 大小与限制

- 在线分享上传上限（`POST /api/upload`）：**50 MB**（超出时前端自动拦截并引导改用「分享 → 导出文件」）。
- 本地完整页面抓取安全上限：**100 MB**；单个内嵌资源上限：**25 MB**（单请求 15s 超时）。
- 分享短链接 ID：12 位去除易混淆字符的随机串。

## 开发与测试

```bash
# 扩展语法检查、构建与单测
cd extension
npm install
npm run check
npm run build
npm test

# Worker 单测与本地开发
cd ../worker
npm install
npm test
npx wrangler dev
```

更多文档：

- [docs/deploy.md](docs/deploy.md) — 部署与双域名配置指南
- [docs/extension-dev.md](docs/extension-dev.md) — 扩展架构与开发说明
- [docs/worker-api.md](docs/worker-api.md) — Worker API 与存储参考

## 开源协议

本项目基于 **GNU Affero General Public License v3.0 (AGPL-3.0)** 发布，详见 [LICENSE](LICENSE) 与 [extension/vendor/README.md](extension/vendor/README.md)。
