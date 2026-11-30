# 部署指南

## 一、准备工作

### 1.1 需要的账号

- [Cloudflare 账号](https://dash.cloudflare.com/sign-up)（免费）
- 域名（可选，可使用 Cloudflare 提供的免费子域名）

### 1.2 需要的工具

- Node.js 18+
- npm 或 pnpm
- Chrome 或 Edge 浏览器

## 二、部署 Cloudflare Worker

### 步骤 1：安装 Wrangler CLI

```bash
cd worker
npm install
```

### 步骤 2：登录 Cloudflare

```bash
wrangler login
```

这会打开浏览器让你授权。

### 步骤 3：创建 R2 存储桶

```bash
wrangler r2 bucket create web-share-storage
```

如果提示 bucket 已存在，说明之前创建过，可以继续使用。

### 步骤 4：获取 Account ID

在 Cloudflare Dashboard 右侧可以看到你的 Account ID，复制它。

编辑 `wrangler.toml`，添加你的 account_id：

```toml
name = "web-share"
main = "src/worker.js"
compatibility_date = "2024-01-01"
account_id = "你的-account-id"  # 替换这里

[[r2_buckets]]
binding = "SHARE_BUCKET"
bucket_name = "web-share-storage"
```

### 步骤 5：本地测试

```bash
wrangler dev
```

会启动本地开发服务器，访问 `http://localhost:8787` 测试。

### 步骤 6：部署

```bash
wrangler deploy
```

部署成功后，你会获得一个 URL，如：
```
https://web-share.your-subdomain.workers.dev
```

### 步骤 7：配置自定义域名（可选）

如果你有自己的域名托管在 Cloudflare：

**两个域**（F43 起）：账户域（`/app`、`/admin`、`/api`、登录）与**内容域**（分享页与资产）。用户上传/抓取的 HTML 只在内容域渲染，与账户 token 所在的 localStorage 不同源。仓库默认：账户域 `account.example.com`、内容域 `share.example.com`（分享链接短、像品牌域名）。

方法一：在 wrangler.toml 中配置（仓库已内置这两条 + `CONTENT_HOST` 变量，改成自己的域名即可）
```toml
[[routes]]
pattern = "account.yourdomain.com"  # 账户域
custom_domain = true

[[routes]]
pattern = "share.yourdomain.com"    # 内容域
custom_domain = true

[vars]
CONTENT_HOST = "share.yourdomain.com"    # 必须与内容域一致；留空/不配 = 不隔离
ACCOUNT_HOST = "account.yourdomain.com"  # 内容域上访问 /app 等页面时 302 回来用
```

方法二：在 Cloudflare Dashboard 中配置
1. 进入 Workers & Pages
2. 选择你的 Worker
3. 点击 "Settings" → "Domains & Routes"
4. 添加自定义域名（两个都要加）

> **本地开发注意**：`wrangler dev` 会把 `request.url` 重写成**第一条 custom domain 路由**（实测无论请求 Host 是什么，hostname 恒为该路由，协议为 `http:`）。故本地无法用 Host 头模拟两个域，且隔离在本地不生效（`http:` 即判为非生产，见 `util.isLocalRequest`）；想本地验证内容域，需临时注释 `[[routes]]` 并用 `--local-protocol https`，再用 `curl -k -H "Host: share.yourdomain.com"`。

### 步骤 8：配置 D1 数据库（多用户模式，可选）

多用户模式需要 D1 数据库存储 users/sessions/shares/user_settings/login_attempts 五张表。**不配置 admin 凭据时 Worker 保持开放模式（无需登录，与旧版行为一致）**，可跳过本步骤。

#### 8.1 创建 D1 数据库

```bash
cd worker
wrangler d1 create web-share-db
```

命令输出类似：

```
✅ Successfully created DB 'web-share-db'
[[d1_databases]]
binding = "DB"
database_name = "web-share-db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

把输出的 `database_id` 回填到 `wrangler.toml` 的 `[[d1_databases]]` 块（仓库里现为本地开发占位值，非生产 ID）。

#### 8.2 执行 schema 建表

```bash
# 生产（远程）：
wrangler d1 execute web-share-db --remote --file=schema.sql

# 本地开发（miniflare 模拟，不触达真实资源）：
wrangler d1 execute web-share-db --local --file=schema.sql
```

验证表已创建：

```bash
wrangler d1 execute web-share-db --remote --command="SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
# 应看到 users、sessions、shares、user_settings、login_attempts 五张表
```

#### 8.2.1 既有库迁移（仅旧库需要）

`schema.sql` 全部用 `CREATE TABLE IF NOT EXISTS`，只会补**缺失的表**，不会给已存在的表补列。若生产库是 F26 之前建的，`shares` 表缺新增列，按缺失情况补（补已存在的列会报 duplicate column，忽略即可；**全新库跳过本小节**）：

```bash
# 查当前 shares 表的列
wrangler d1 execute web-share-db --remote --command="SELECT name FROM pragma_table_info('shares');"

# 缺哪列补哪列（P2 起加 summary/summary_json，F26 起加 meta）
wrangler d1 execute web-share-db --remote --command="ALTER TABLE shares ADD COLUMN summary TEXT;"
wrangler d1 execute web-share-db --remote --command="ALTER TABLE shares ADD COLUMN summary_json TEXT;"
wrangler d1 execute web-share-db --remote --command="ALTER TABLE shares ADD COLUMN meta TEXT;"
```

#### 8.3 配置 admin 凭据

`wrangler.toml` 的 `[vars]` 已包含 `ADMIN_USERNAME = "admin"`（明文配置即可，不是机密）。

admin 密码是机密，必须用 secret 配置，**不要写进 wrangler.toml**：

```bash
# 生产：
wrangler secret put ADMIN_PASSWORD

# 本地开发：创建 worker/.dev.vars（已在 .gitignore 中，不会入库）
echo 'ADMIN_PASSWORD=你的密码' > worker/.dev.vars
```

#### 8.4 模式判定

Worker 启动时按以下规则判定运行模式（`worker/src/auth.js` 的 `isMultiUserEnabled`）：

| env.DB | ADMIN_USERNAME | ADMIN_PASSWORD | 模式 |
|--------|----------------|----------------|------|
| ✔ | ✔ | ✔ | 多用户模式（需登录） |
| 任一缺失 | — | — | 开放模式（无需登录） |

## 三、安装浏览器扩展

### 步骤 1：生成 PNG 图标

Chrome 扩展需要 PNG 格式的图标。

**方法一：使用在线工具**
访问 [CloudConvert](https://cloudconvert.com/svg-to-png) 或类似服务，将 SVG 转换为 PNG。

**方法二：使用 ImageMagick（需要安装）**
```bash
# macOS 安装 ImageMagick
brew install imagemagick

# 转换图标
cd extension/icons
convert icon16.svg icon16.png
convert icon48.svg icon48.png
convert icon128.svg icon128.png
```

**方法三：使用 Node.js 脚本**
```bash
cd extension
npm install sharp
node generate-icons.js
```

### 步骤 2：加载扩展

1. 打开 Chrome 扩展管理页面：`chrome://extensions/`
2. 开启右上角的"开发者模式"
3. 点击"加载已解压的扩展程序"
4. 选择 `extension` 目录

### 步骤 3：配置服务器与账户

1. 点击扩展图标打开侧栏（Chrome 点图标即开侧栏；Firefox 同理），点「设置」进入扩展设置页（options）
2. 在**服务器设置**输入你的 Worker URL；多用户模式下用批准的账户登录
3. 配好的服务器地址存 `chrome.storage.local`，抓取/保存时自动带 `Authorization: Bearer <token>` 头

## 四、使用方法

### 4.1 基本使用

1. 打开要分享的网页
2. 点击扩展图标（打开常驻侧栏）
3. 在「网页抓取」卡片选抓取方式（完整页面 / 主要内容 / 选中内容）并点击；抓取完预览直接在该卡片下方显示（卡片可点标题栏折叠）
4. 抓取后可选「生成摘要」（需先在设置页配置 LLM），再点「保存并生成链接」

### 4.2 配合沉浸式翻译

1. 先使用沉浸式翻译插件翻译页面
2. 等待翻译完成（页面显示双语对照）
3. 点击本扩展，用「**主要内容**」模式抓取——译文会被自动保留进分享页（原「双语对照」快照模式已取消）

### 4.3 右键菜单

- 页面右键 → "分享此页面"
- 选中文本右键 → "分享选中内容"

## 五、常见问题

### Q: 部署时提示 "Error: Authentication error"

重新登录：
```bash
wrangler logout
wrangler login
```

### Q: 上传失败，提示 "Network error"

检查 Worker URL 是否正确配置。确保 URL 以 `https://` 开头。

### Q: 无法提取翻译内容

确保：
1. 页面已使用沉浸式翻译完成翻译
2. 翻译内容已加载完成
3. 尝试等待几秒后再抓取

### Q: 图片无法显示 / 未内嵌

- **完整页面**模式会把图片优先内嵌为 data URL（跨域经扩展 `host_permissions` 抓取，失败保留原链接）；若仍显示远程图片，是单张超 25MB、每页超 100 张、抓取失败或未勾选「包含图片」所致。
- **主要内容**模式若保留远程图片链接，属正常——完整自包含只有「完整页面」模式才做。

### Q: 分享页面打不开

检查：
1. Worker 是否正常运行
2. R2 存储桶是否正确绑定
3. 短链接 ID 是否正确（12 字符）

## 六、成本说明

Cloudflare 免费额度：

| 项目 | 免费限额 |
|------|---------|
| Worker 请求数 | 100,000 次/天 |
| R2 存储 | 10 GB |
| R2 Class A 操作 | 100 万次/月 |
| R2 Class B 操作 | 1000 万次/月 |

对于个人使用完全免费。假设：
- 每天分享 50 个页面（每个 50KB）
- 每天有 500 次访问

计算：
- 存储：50 × 50KB × 30天 = 75MB（远小于 10GB）
- Worker 请求：550 次/天（远小于 10万）
- R2 操作：完全在免费额度内

## 七、安全建议

1. 不要分享敏感内容（密码、私人信息等）
2. 定期清理旧的分享（在 Cloudflare Dashboard 中管理 R2）
3. 如需保护分享，可考虑添加密码功能（需自行开发）
4. **务必配置内容域**（`CONTENT_HOST` + 第二条 custom domain，见步骤 7）：不配时分享内容与账户界面同源，已登录用户上传的 HTML 里若有可执行脚本，可读走同源 `localStorage` 里的账户 token。配置后分享链接落在内容域，账户界面留在账户域。

---

更多问题请查看 [README.md](README.md) 或提交 Issue。