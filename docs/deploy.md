# 部署指南（v2 单人自托管架构）

> 如果你只使用扩展的**本地抓取、离线导出（HTML / Markdown）、AI 总结与网页问答**，完全不需要部署后端，直接跳过第二节看第三节即可。

## 一、准备工作

- [Cloudflare 账号](https://dash.cloudflare.com/sign-up)（免费额度即可满足个人使用）
- 自定义域名（托管在 Cloudflare，用于配置独立的账户域与内容域）
- Node.js 18+ 与 npm
- Chrome / Edge 114+ 或 Firefox 142+

## 二、部署 Cloudflare Worker（在线分享后端）

v2 Worker 采用**单人自托管、fail-closed 安全架构**：不再提供公开开放模式、多用户注册与管理后台，必须同时配置 `R2`、`D1` 和 `ADMIN_PASSWORD` 才启用认证与写接口（缺任一项返回 `503`）。

### 步骤 1：安装依赖并登录 Wrangler

```bash
cd worker
npm install
npx wrangler login
```

### 步骤 2：创建 R2 存储桶与 D1 数据库

```bash
# 1. 创建 R2 存储桶
npx wrangler r2 bucket create web-share-storage

# 2. 创建 D1 数据库（记录输出的 database_id）
npx wrangler d1 create web-share-db
```

### 步骤 3：配置 `worker/wrangler.toml`

编辑 `worker/wrangler.toml`，替换为你的 `account_id`、`database_id` 以及两个独立的自定义域名：

```toml
name = "web-share"
main = "src/worker.js"
compatibility_date = "2024-01-01"
account_id = "你的-account-id"

# 账户域：/app、/login、/privacy、/api/*（Cookie 与管理接口所在域）
[[routes]]
pattern = "account.yourdomain.com"
custom_domain = true

# 内容域：只服务公开分享页 /{shortId}、/privacy、/robots.txt（与账户域彻底隔离、互不跳转）
[[routes]]
pattern = "share.yourdomain.com"
custom_domain = true

[[r2_buckets]]
binding = "SHARE_BUCKET"
bucket_name = "web-share-storage"

[vars]
ACCOUNT_HOST = "account.yourdomain.com"
CONTENT_HOST = "share.yourdomain.com"

[[d1_databases]]
binding = "DB"
database_name = "web-share-db"
database_id = "步骤2生成的-database-id"
```

> **为什么必须双域隔离？** 分享页承载第三方网页 HTML，放在独立内容域并强制 `Content-Security-Policy: script-src 'none'`，即使浏览器存在未知解析差异也与账户域 Cookie 完全隔离。生产环境下两域严格隔离且**互不 302 跳转**（跨域访问无关路径一律返回 `404`）。

### 步骤 4：初始化 D1 表结构

v2 D1 仅需 3 张表（`sessions`、`shares`、`login_attempts`）：

```bash
# 生产远程库
npx wrangler d1 execute web-share-db --remote --file=schema.sql

# 本地开发库（miniflare）
npx wrangler d1 execute web-share-db --local --file=schema.sql
```

### 步骤 5：设置管理员密码并部署

密码通过 Wrangler Secret 存储，**绝不写入 `wrangler.toml`**：

```bash
# 生产部署
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

> 轮换密码提示：随时重新运行 `npx wrangler secret put ADMIN_PASSWORD` 更换密码后，由于每个会话都绑定了 `pwd_epoch`（当前密码派生指纹），所有旧会话会立即失效。

### 本地开发

创建 `worker/.dev.vars`（已加入 `.gitignore`，不会入库）：

```env
ADMIN_PASSWORD=your-dev-password
DEV_MODE=true
```

然后运行：

```bash
npx wrangler dev
```

本地开发模式（`localhost` / `127.0.0.1` 或显式 `DEV_MODE=true`）允许单域访问所有路径，且分享页依然强制开启 `script-src 'none'` CSP。

## 三、构建并加载浏览器扩展

### 步骤 1：构建扩展

```bash
cd extension
npm install
npm run build
```

会在 `extension/dist/` 下产出：
- `extension/dist/chrome/`
- `extension/dist/edge/`
- `extension/dist/firefox/`

如需生成上传 zip 包，运行 `npm run pack`。

### 步骤 2：加载到浏览器

**Chrome / Edge (114+)**：
1. 打开 `chrome://extensions/`（或 `edge://extensions/`）。
2. 开启 **开发者模式** → **加载已解压的扩展程序** → 选择 `extension/dist/chrome`（或 `dist/edge`）。
3. 固定扩展到工具栏，点击图标打开侧栏。

**Firefox (142+)**：
1. 打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…** → 选择 `extension/dist/firefox/manifest.json`。
3. 点击工具栏图标或按 `Alt+Shift+W` 切换侧栏。

### 步骤 3：配置扩展

打开侧栏 → 点击右上角齿轮进入设置页：
- **服务器与账户**（仅在线分享需要）：填写账户域地址（如 `https://account.yourdomain.com`，生产强制 HTTPS），输入 `ADMIN_PASSWORD` 登录。
- **AI 提供商**（可选）：选择主流平台预设或自定义 OpenAI 兼容接口，配置 Model 与 API Key（仅存本机）。
- **抓取与摘要**：
  - 选择「主要内容」提取算法（默认 Readability）。
  - 勾选/关闭 **「分享与导出时嵌入 AI 总结」**（默认开启）。
  - 自定义摘要字段与提示词。

## 四、使用流程

1. 点击工具栏图标打开侧栏，选择 **完整页面** 或 **主要内容** 抓取当前页（完整页面按需注入 SingleFile，原生支持沉浸式翻译双语 Shadow DOM）。
2. （可选）点击 **生成摘要** 获得 AI 总结，或在底部 **网页问答** 进行本地多轮对话。
3. 点击顶栏 **分享 ▾**：
   - **导出文件**：离线保存单 `.html`（完整页面）或 `.md`（主要内容），无需服务器与登录。
   - **生成链接**：上传至自建 Worker（单文件上限 50 MB，超出自动提示改用导出文件）。
   - 若开启了嵌入 AI 总结且已生成总结，完整页面 HTML 会在右下/右侧以默认收起的 Declarative Shadow DOM 悬浮抽屉展示 AI 总结，零脚本、零样式破坏。

## 五、常见问题

- **登录后访问 `/app` 与扩展登录是否共享会话？**
  两者独立签发会话：Web `/login` 走 `HttpOnly; Secure; SameSite=Strict` Cookie，扩展设置页走 Bearer Token，互相独立且均支持单独退出登录。
- **为什么超过 50 MB 不能生成链接？**
  单次在线分享上传上限为 50 MB（兼顾 Worker 请求体与移动端打开体验）；超过 50 MB 时可直接选择 **分享 → 导出文件** 将完整 SingleFile HTML 保存到本地（本地抓取安全上限 100 MB）。
- **部署后访问接口返回 503？**
  检查 `wrangler.toml` 中是否已正确绑定 `DB`（D1）与 `SHARE_BUCKET`（R2），以及是否已执行 `wrangler secret put ADMIN_PASSWORD`。
