# Pagewrap

[English](README.md) | 简体中文

一个基于浏览器扩展与 Cloudflare Worker 的网页快照保存和分享工具。用于将当前浏览的网页（包括经沉浸式翻译处理后的双语页面）保存为可访问的短链接，并支持可选的本地直连 LLM 摘要与网页问答。

## 主要功能

- **三种网页抓取模式**
  - **完整页面**：将页面及其引用的样式、字体、图片尽量内嵌为自包含 HTML，同时去除可执行脚本。
  - **主要内容**：提取网页正文，默认使用 Mozilla Readability，可在设置页切换为内置提取逻辑，并按需选择是否内嵌图片。
  - **选中内容**：仅保存当前页面中选中的部分。
- **AI 摘要**：由扩展直接调用用户自行配置的 OpenAI 兼容接口（API 地址、模型与 Key 仅保存在本地浏览器，不经过分享服务器）。默认提供摘要、要点、大纲三个字段，支持在设置页自定义字段及提示词、在面板中按当前页临时勾选字段；大纲条目支持点击跳转到对应正文位置。
- **网页问答**：基于已抓取的页面内容进行多轮流式问答，支持新建多个对话；可勾选需要的问答轮次随分享页一并保存。
- **短链接分享与多用户管理**：后端运行于 Cloudflare Workers + R2（+ 可选 D1）。分享链接可直接公开访问，接收方无需安装扩展或登录。未配置管理员凭据时以开放模式运行；配置 D1 与管理员凭据后启用多用户模式，包含注册审批、管理后台（`/admin`）、登录防爆破、个人剪辑库（`/app`）及分享内容与账户域的独立子域隔离。


> 说明：仅使用本地网页抓取、缩略预览及直连 LLM 的摘要/问答功能时，无需登录或自建后端；只有在需要保存网页并生成在线分享链接时，才依赖 Cloudflare Worker 后端。

## 目录结构

```text
pagewrap/
├── extension/        # 浏览器扩展源码（Manifest V3，支持 Chrome / Edge / Firefox）
│   ├── manifest.json # 扩展基础清单
│   ├── modules.json  # 脚本加载与构建清单
│   ├── build.js      # 构建与打包脚本（输出到 extension/dist/）
│   ├── vendor/       # 随包分发的第三方库（Readability、DOMPurify、OverlayScrollbars）
│   └── test/         # 扩展单元测试
├── worker/           # Cloudflare Worker 后端
│   ├── src/          # 路由、认证、分享、管理后台、页面渲染与工具模块
│   ├── schema.sql    # D1 数据库表结构
│   ├── wrangler.toml # Cloudflare 部署配置
│   └── test/         # Worker 单元测试与集成测试
└── docs/             # 部署指南、API 说明与开发文档
```

## 加载未发布浏览器扩展

目前扩展尚未上架浏览器官方商店，可从源码构建后在本地加载。

### 1. 构建扩展

需要 Node.js 18 及以上版本（构建脚本仅使用 Node 内置模块，无需安装额外依赖）：

```bash
cd extension
node build.js
```

执行后会在 `extension/dist/` 下生成对应浏览器的目录：

- `extension/dist/chrome/`
- `extension/dist/firefox/`
- `extension/dist/edge/`

如需打包成 zip 文件，可运行：

```bash
node build.js pack
```

### 2. 在 Chrome / Edge 中加载

版本要求：Chrome 114 及以上（或对应版本的 Edge 等 Chromium 内核浏览器）。

1. 在地址栏打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）。
2. 开启页面右上角的 **开发者模式**。
3. 点击左上角的 **加载已解压的扩展程序**。
4. 选择构建生成的 `extension/dist/chrome` 目录（Edge 可选择 `extension/dist/edge`）。
5. 加载完成后，可在工具栏扩展菜单中将「网页分享助手」固定到工具栏，点击图标即可打开侧栏。

> 提示：请勿删除或移动 `extension/dist/chrome` 目录。更新代码并重新运行 `node build.js` 后，在 `chrome://extensions/` 页面点击该扩展的刷新按钮即可生效。

### 3. 在 Firefox 中加载

版本要求：Firefox 142 及以上。

1. 在地址栏打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…**（Load Temporary Add-on…）。
3. 选择 `extension/dist/firefox/manifest.json` 文件（需选中 `manifest.json` 本身）。
4. 加载完成后，点击工具栏扩展图标或使用快捷键 `Alt+Shift+W` 即可打开/关闭侧栏。

> 注意：Firefox 正式版不允许直接持久化安装未签名扩展，通过 `about:debugging` 载入的扩展会在浏览器重启后移除，下次使用需重新载入。

## 使用方法

1. 点击浏览器工具栏中的扩展图标打开侧栏（首次使用时会显示数据使用说明）。
2. 在 **网页抓取** 区域选择「完整页面」「主要内容」或「选中内容」抓取当前页面，完成后可在下方查看缩略预览。
3. （可选）在设置页填写 OpenAI 兼容的 API Base URL、模型和 API Key 后，可在面板中使用 **AI 摘要** 与 **网页问答**。
4. （可选）如需生成在线分享链接，在设置页配置分享服务器地址（多用户模式下需先注册并通过管理员审批后登录），再点击顶栏 **保存并生成链接**。链接生成后可直接打开或复制。


### 右键菜单

- 页面空白处右键 → **分享此页面**
- 选中文字后右键 → **分享选中内容**

## 自部署后端（Cloudflare Worker）

如需搭建自己的分享服务，先在 `worker/wrangler.toml` 中将 `account_id`、自定义域名路由（`[[routes]]`、`CONTENT_HOST`、`ACCOUNT_HOST`）以及 D1 `database_id` 替换为自己的配置，再执行部署：

```bash
cd worker
npm install
npx wrangler login
npx wrangler r2 bucket create web-share-storage
```

- **开放模式（免登录）**：直接运行 `npx wrangler deploy` 即可，所有写接口免认证放行。
- **多用户模式（注册审批）**：创建并初始化 D1 数据库，再设置管理员密码：

```bash
npx wrangler d1 create web-share-db
# 将输出的 database_id 填入 worker/wrangler.toml
npx wrangler d1 execute web-share-db --remote --file=schema.sql
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

部署完成后，在扩展设置页的「分享服务地址」中填入你的 Worker 地址（如启用了双域名隔离，填写账户域地址）。更完整的配置说明与既有库迁移命令见 [docs/deploy.md](docs/deploy.md)。

> 安全建议：生产环境建议按 [docs/deploy.md](docs/deploy.md) 配置独立的账户域（`ACCOUNT_HOST`）与内容域（`CONTENT_HOST`），使分享页面与账户管理界面不同源。

## 大小与数量限制

- 完整页面自包含上传上限为 **50 MB**（流式直写 R2）；非自包含 JSON 接口上限为 **5 MB**。
- 扩展本地内嵌预算为 **48 MB**（含 base64 体积增长），单张资源源文件不超过 **25 MB**，单页最多内嵌 **100** 张图片。
- 随分享附带的网页问答最多保留 **20** 轮。
- 分享短链接 ID 为 12 位随机字符（去除易混淆字符）。

## 开发与测试

```bash
# 扩展语法检查与测试
cd extension
node build.js check
npm install
npm test

# Worker 单元测试与本地开发
cd ../worker
npm install
node --test test/*.test.mjs
npx wrangler dev
```

更多细节可参考：

- [docs/deploy.md](docs/deploy.md) — 部署与域名配置说明
- [docs/extension-dev.md](docs/extension-dev.md) — 扩展模块结构与开发说明
- [docs/worker-api.md](docs/worker-api.md) — Worker 接口与存储结构说明
