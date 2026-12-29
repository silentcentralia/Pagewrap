# Worker API 参考（v2 单人自托管架构）

> 何时阅读本文：修改 `worker/src/`、排查鉴权/路由/存储问题，或对接自托管分享后端时。

## 代码组织（`worker/src/`）

- `worker.js` — 入口路由、双域隔离守卫、CORS 与异常兜底
- `auth.js` — 单人密码验证（PBKDF2/恒时比较）、`pwd_epoch` 会话轮换、双轨认证（Cookie / Bearer）、同站子域 CSRF 防护、按 IP 防爆破
- `share.js` — 唯一写接口 `POST /api/upload`、公开查看 `GET /{shortId}`、列表 `GET /api/me/shares`、删除 `DELETE /api/me/shares/{id}`
- `pages.js` — Web 静态页面（`/login`、`/app`、`/privacy`），内联脚本带每请求随机 CSP nonce
- `util.js` — 双域 origin 推导、安全响应头（`script-src 'none'` 等）、`sanitizeMeta`、工具函数

## 认证与安全模型

### 1. Fail-Closed 单人认证

- 不再存在多用户注册（`/register`）、管理后台（`/admin`）、服务端设置同步（`/api/me/settings`）与服务端 LLM 代理（`/api/summarize`），上述旧路径全部返回 `404`。
- 必须同时配置 `env.DB`、`env.SHARE_BUCKET` 与非空 `env.ADMIN_PASSWORD`（`isAuthConfigured`）；缺任一项时，所有登录与写接口 **fail-closed 返回 `503`**。
- 每个会话在 D1 `sessions` 表仅存 `token_hash = sha256(token)` 与 `pwd_epoch = sha256(ADMIN_PASSWORD)`（30 天过期）；更换 `ADMIN_PASSWORD` 后全部历史会话立即失效。

### 2. 双轨会话 + CSRF 防护

- **Web 端（`/login` → `/app`）**：`POST /api/login` 传入 `{ password, mode: "cookie" }`，下发 `HttpOnly; Secure; SameSite=Strict` Cookie（不返回明文 token）。对携带 Cookie 的写/敏感请求强制校验同源 `Origin` 与 `X-Requested-With` 头，阻断来自同站子域（如 `share.example.com`）的 CSRF。
- **扩展端（`options.js` → `POST /api/upload`）**：`POST /api/login` 传入 `{ password, mode: "token" }`，返回 `{ success: true, token }`，不下发 `Set-Cookie`。`POST /api/upload` **只接受 `Authorization: Bearer <token>`**（即使带 Web Cookie 也会返回 `401`）。

### 3. 严格双域隔离

| 域 | 配置变量 | 允许路径 | 行为 |
|----|---------|---------|------|
| 账户域 | `ACCOUNT_HOST` | `/`（→ 302 `/app`）、`/login`、`/app`、`/privacy`、`/robots.txt`、`/api/*` | 访问短链接 `/{shortId}` 或未知路径一律 **`404`**（不跳转到内容域） |
| 内容域 | `CONTENT_HOST` | `/{shortId}`（10–14 位合法 ID）、`/privacy`、`/robots.txt` | 访问 `/`、`/app`、`/login`、`/api/*` 一律 **`404`**（不跳转到账户域） |

- 配置缺失或两域配置相同时返回 `500` 配置错误，防误配死循环。
- 仅在显式 `DEV_MODE=true` 或本地回环主机（`localhost` / `127.0.0.1` / `[::1]`）允许单域开发模式；生产明文 `http:` 不绕过隔离。
- 内容域 `GET /{shortId}` 强制返回：
  - `Content-Type: text/html; charset=utf-8`
  - `Content-Security-Policy: script-src 'none'; object-src 'none'; base-uri 'none'`（兼容扩展生成的纯 CSS Declarative Shadow DOM 悬浮抽屉，彻底阻断任何脚本执行）
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `X-Robots-Tag: noindex, nofollow`

## 接口清单

### `POST /api/login`

单密码登录。按客户端 IP 做防爆破限流（15 分钟内连续失败 5 次锁定并返回 `429`，登录成功清零）。

- 请求体：`{ "password": "...", "mode": "cookie" | "token" }`（默认 `"cookie"`）
- 响应：
  - `mode: "cookie"`：`200 { "success": true }` + `Set-Cookie`
  - `mode: "token"`：`200 { "success": true, "token": "<uuid>" }`
  - 错误：`400` 非法输入、`401` 密码错误、`429` 限流、`503` 未配置完成

### `POST /api/logout`

撤销当前会话（删除 D1 `sessions` 记录；若为 Cookie 模式同时清 Cookie）。支持 Bearer 或同源 Cookie 鉴权。

- 响应：`200 { "success": true }`

### `POST /api/upload`

唯一内容上传接口。**仅接受 `Authorization: Bearer <token>`**。直接把扩展生成的成品单 HTML 流式写入 R2，并记录索引到 D1 `shares` 表；若 D1 写入失败会补偿删除 R2 对象，避免孤儿文件。

- 请求格式：`multipart/form-data`
  - `file`：必填，`File/Blob`（`text/html`），UTF-8 大小 `1 B ~ 50 MB`（`MAX_HTML_BYTES` 可覆盖）
  - `title`：可选字符串，截断 100 字符
  - `url`：可选字符串，截断 500 字符
  - `meta`：可选 JSON 字符串（白名单字段过滤：`title`/`url`/`author`/`description`/`published`/`site`/`image`/`language`/`capturedAt`）
  - `summaryJson`：可选 JSON 字符串，仅抽取首个启用字段前 200 字存入 `shares.summary` 供 `/app` 剪辑列表预览（分享页渲染完全来自成品 `file`）
- 响应：`200 { "success": true, "shortId": "<12位ID>", "shareUrl": "https://<CONTENT_HOST>/<shortId>" }`
- 错误：`400` 校验失败/超 50 MB、`401` 未认证或仅带 Cookie、`500` 存储错误（不泄露内部异常细节）、`503` 未配置

### `GET /{shortId}`

公开访问分享页（仅在内容域或本地开发模式可用）。直接流式返回 R2 对象内容（零字符串重写、零服务端拼接）并附加 `script-src 'none'` 安全头。

- 响应：`200 text/html; charset=utf-8`、`400` 非法 ID、`404` 不存在、`500` 读取失败

### `GET /api/me/shares`

列出全部已保存分享（按 `created_at DESC` 排序）。接受 Cookie（同源）或 Bearer 鉴权。

- 响应：
  ```json
  {
    "success": true,
    "shares": [
      {
        "shortId": "abc123456789",
        "title": "页面标题",
        "url": "https://origin.example.com/post",
        "createdAt": "2026-12-29T07:00:00.000Z",
        "summary": "摘要预览...",
        "meta": { "site": "Example", "author": "Alice" },
        "shareUrl": "https://share.example.com/abc123456789"
      }
    ]
  }
  ```

### `DELETE /api/me/shares/{shortId}`

删除指定分享：先删 R2 对象，再删 D1 `shares` 行。接受同源 Cookie（带 `X-Requested-With`）或 Bearer 鉴权。

- 响应：`200 { "success": true }`、`400` 非法 ID、`404` 不存在

## D1 表结构（`worker/schema.sql`）

- `sessions(token_hash PK, pwd_epoch, expires_at)`
- `shares(short_id PK, title, url, created_at, summary, meta, r2_key)`
- `login_attempts(key PK, count, expires_at)`

## 测试命令

```bash
cd worker
npm test
```
