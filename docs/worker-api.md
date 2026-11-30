# Worker API 参考

> 何时阅读本文：修改 `worker/src/worker.js`、调试接口、或需要了解存储结构时。

P1 起 Worker 进入多用户模式（可选）。代码组织见 `worker/src/`：`worker.js`（路由）、`auth.js`（会话/认证）、`share.js`（分享 CRUD + 首页）、`assets.js`（图片）、`admin.js`（管理后台 API）、`settings.js`（用户 LLM 设置 + AI 字段类型）、`summarize.js`（结构化摘要）、`llm.js`（LLM 配置解析、JSON Schema 结构化输出与解析合并）、`pages.js`（`/register` `/login` `/admin` `/app` 页面 + `/settings` 废弃提示页）、`util.js`（公共工具）。

## 认证模型

三种身份：

- **admin**：唯一，由 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 环境变量播种，首次请求 `/api/login` 时写入 D1（`ensureAdminSeeded`）。admin 不可使用扩展剪辑接口（`/api/share`、`/api/upload`、`/api/upload-asset` 一律 403，`requireUser` 强制 `role === 'user'`），仅用于管理后台。
- **user**：自助注册后处于 `pending`，admin 审批为 `approved` 后才可登录拿 token；`disabled` 永久拒绝登录。token 用于调写接口与剪辑库。
- **公开访客**：访问短链接 `GET /{shortId}` 与 `GET /assets/{filename}` 无需登录（这两个路径由**内容域**服务，见下节）。

## 内容域隔离（F43）

用户上传/抓取的 HTML 与账户界面必须**不同源**：wrapped 通道的分享页是原样流式返回的上传内容（服务端不做消毒），若与 `/app`、`/admin` 同源，一段 `<script>` 就能读走同源 `localStorage` 里的 `ws_user_token` / `ws_admin_token`。

| 域 | 服务内容 | 说明 |
|---|---|---|
| 账户域（`ACCOUNT_HOST`，生产 `account.example.com`） | `/`、`/api/*`、`/app`、`/admin`、`/login`、`/register`、`/settings`、`/privacy`、`/robots.txt` | 短链接 `/{shortId}` 与资产 `/assets/*` **302 到内容域**（分享内容一律在内容域渲染） |
| 内容域（`CONTENT_HOST`，生产 `share.example.com`） | `/{shortId}`（10-14 位合法 ID）、`/assets/*`、`/privacy`、`/robots.txt`（禁爬，仅放行 `/privacy`） | 账户页面（`/`、`/app`、`/login`、`/admin`、`/register`、`/settings`）**302 回账户域**（老书签/老配置友好）；`/api/*` 与未知路径一律 **404** |

- 内容域响应统一补 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow`（页面克隆类工具的反滥用对冲；`/privacy` 例外，不加 noindex）。wrapped 分享最大 50MB，补头走 `new Response(resp.body, resp)`，保持流式不缓冲。
- `shareUrl`（`/api/share`、`/api/upload`、`/api/me/shares`）与 `assetUrl`（`/api/upload-asset`）统一由 `util.contentOrigin(request, env)` 生成——配置了 `CONTENT_HOST` 的生产请求指向内容域；`util.accountOrigin(request, env)` 是反向（内容域 → 账户域）用于账户页面回跳。
- **未配置 `CONTENT_HOST`、或请求来自开发/预览**（`http:` 协议，或 hostname 为 localhost / 127.0.0.1 / `*.workers.dev`）时**隔离不生效**：`shareUrl` 回落请求自身 origin，`/{shortId}` 直接渲染不跳转（本地开发与集成测试行为与隔离前完全一致）。协议是必需信号——`wrangler dev` 会把 `request.url` 重写成第一条 custom domain 路由（hostname 与请求 Host 无关），协议为 `http:`。
- 未做（记录在案）：对 wrapped 响应加 `Content-Security-Policy: sandbox`（opaque origin，读不到 localStorage）——origin 隔离已消除 token 提权面，沙箱 CSP 属叠加加固，留待需要时再评估（需实测锚点/排序脚本不受影响）。

**会话**：登录返回 `token`（UUID，30 天过期，不做滑动续期）；客户端以 `Authorization: Bearer <token>` 携带；D1 `sessions` 表只存 `sha256(token)`，不存明文。

**开放模式（向后兼容）**：当且仅当 `DB` / `ADMIN_USERNAME` / `ADMIN_PASSWORD` 三者未齐备（`isMultiUserEnabled === false`，如本地开发未配 admin）时——

- 写接口 `/api/share`、`/api/upload`、`/api/upload-asset` **免认证放行**（不写 D1，与单用户历史行为一致）；`/api/summarize` 同样免认证，但仅走全局 env 配置（无用户设置，无用户 key 优先）。
- 多用户接口（`/api/register`、`/api/login`、`/api/logout`、`/api/me/shares`、`/api/me/settings`、`/api/admin/*`、`DELETE /api/me/shares/*`）一律 **503** 提示「多用户模式未启用」。

三者齐备后，全部写接口要求 approved user token，admin token 调写接口 403。

## POST /api/register

注册新用户（pending）。多用户模式未启用返回 503。

请求：
```json
{ "username": "alice_01", "password": "secret123" }
```

- `username`：3–32 位字母、数字、下划线或连字符（`^[A-Za-z0-9_-]{3,32}$`），不区分大小写唯一。
- `password`：≥ 6 位。

响应：
- `200` `{"success": true, "message": "注册成功，等待管理员审批"}`
- `400` 用户名非法 / 密码不足 / 非 JSON
- `409` 用户名已被注册
- `503` 开放模式

## POST /api/login

登录换取 token。多用户模式未启用返回 503；首次请求会自动播种 admin 凭据入 D1。

请求：
```json
{ "username": "alice_01", "password": "secret123" }
```

响应：
- `200` `{"success": true, "token": "<uuid>", "username": "alice_01", "role": "user"}`
- `401` 用户名或密码错误
- `403` `{"error": "账号待管理员审批"}`（pending）或 `{"error": "账号已被禁用"}`（disabled）
- `429` `{"error": "尝试次数过多，请稍后再试"}`——**登录防爆破**：同一用户名或同一 IP 在窗口内连续失败达上限（默认 15 分钟内 5 次，`MAX_LOGIN_ATTEMPTS`/`LOGIN_WINDOW_MS` 可覆盖）即锁定，即使密码正确也 429；成功登录清空两个维度的失败计数
- `503` 开放模式

## POST /api/logout

注销当前 token。带 `Authorization: Bearer <token>`；按 token_hash 删除 D1 sessions 行。无 token 也返回 200。多用户模式未启用返回 503。

响应：`{"success": true}`

## GET /api/me/settings

> **2026-08-15（F29）已搁置**：扩展摘要改直连 LLM，LLM 配置（base/key/model/摘要字段）存 `chrome.storage.local['llm']`、**不再同步本端点**；代码与测试保留（仅 Cloudflare Workers AI 免费额度方案可能启用）。

读取当前用户的 LLM 与摘要字段设置（P2 F24）。多用户模式未启用返回 503；非 approved user 401/403。

请求头：`Authorization: Bearer <token>`

响应（**明文 key 永不出现在 GET 响应**，只回 `hasApiKey` 布尔）：
```json
{
  "success": true,
  "settings": {
    "llmApiBase": "",
    "llmModel": "",
    "hasApiKey": false,
    "globalLlmConfigured": false,
    "fields": {
      "summary":      { "label": "摘要",       "prompt": "...", "outputType": "rich_text",    "enabled": true },
      "outline":      { "label": "大纲",       "prompt": "...", "outputType": "outline",      "enabled": true },
      "key_points":   { "label": "关键观点",   "prompt": "...", "outputType": "bullet_list",  "enabled": true },
      "action_items": { "label": "行动建议",   "prompt": "...", "outputType": "task_list",    "enabled": true },
      "data":         { "label": "数据",       "prompt": "...", "outputType": "table",        "enabled": false },
      "quotes":       { "label": "原文摘录",   "prompt": "...", "outputType": "quote_list",   "enabled": false }
    }
  }
}
```

未保存过设置的用户返回默认字段集（`settings.js` 的 `DEFAULT_FIELDS`，**2026-09-10 起三字段种子**：summary(摘要) / key_points(要点) / outline(大纲)，按此序且全部启用）。每个字段为 `{label, prompt, outputType, enabled}`，`outputType` 枚举：`rich_text` / `outline` / `bullet_list` / `task_list` / `table` / `quote_list` / `markdown` / `text`（markdown/text 为回退类型）。存量字段无 `outputType` 时按旧键迁移补默认（summary→rich_text、keypoints→rich_text、tags→text、outline→markdown）。

## PUT /api/me/settings

> **2026-08-15（F29）已搁置**：扩展不再调本端点（LLM 配置本地化）；保留供脚本/手动调用与 Workers AI 方案。

保存当前用户的 LLM 与摘要字段设置。多用户模式未启用 503；非 approved user 401/403。**fields 为全量替换语义**（扩展 options 字段编辑器整表 PUT）；仅 LLM 配置变更（不带 `fields`）时保留既有字段。

请求：
```json
{
  "llmApiBase": "https://api.openai.com/v1",
  "llmApiKey": "sk-xxx",
  "llmModel": "gpt-4o-mini",
  "fields": { "summary": { "prompt": "自定义 {{content}}", "outputType": "rich_text", "enabled": true } }
}
```

- `llmApiKey` 留空（`""`）或省略表示**不修改**原 key；`llmApiBase` 必须为 http(s) URL 否则 400。
- `fields` 每项 `{label?, prompt, outputType?, enabled?}`：`prompt` 必填非空（否则该字段被丢弃）；`outputType` 非枚举时回退（存量值 → 旧键迁移映射 → 默认字段定义 → `markdown`）；`label` ≤ 30 字符、`prompt` ≤ 2000 字符；字段 key 需匹配 `^[A-Za-z0-9_-]{1,32}$`，单次上限 12 个字段。`{{content}}` 占位符在请求时被页面文本替换。
- 响应与 GET 一致（`hasApiKey` 指示当前是否有 key）。
- `400` 非法 JSON / API Base 非 http(s)；`503` 开放模式。

## POST /api/me/llm-test

> **2026-08-15（F29）已搁置**：扩展「测试连接」改本地直连 LLM 端点（`extension/llm-api.js` testConnection），不再调本端点；代码与测试保留。

测试 LLM 连接（options 页「测试连接」按钮，2026-08-05）。**多用户模式下要求 approved user token（admin 403）；开放模式免认证。**

请求：
```json
{ "llmApiBase": "https://api.openai.com/v1", "llmModel": "gpt-4o-mini", "llmApiKey": "sk-..." }
```

- 三字段均**可选**：表单值优先，缺省回落用户已存设置，再回落全局 env（`LLM_API_BASE/KEY/MODEL`）。`llmApiKey` 仅上行用于测试，**永不出现在任何 GET 响应**。
- 行为：worker 发一条**最小 chat 请求**（prompt `"ping"`，20s 超时），**不展示对话内容**——"测试成功" = 端点接受 base/key/model 且返回合法 chat 响应（含 `choices[0].message.content`）。
- 响应：`{ "success": true }` 或 `{ "success": false, "error": "LLM HTTP 401..." / "LLM 请求超时（20000ms）" / "LLM 配置不完整..." }`（多用户认证失败返回 401/403；业务结果恒 200，`success` 区分）。`401/403` = key 错、`404` = 地址/端点错、`400` = 模型名错、超时 = 端点挂起。
- **OpenCode Go/Zen 会话头（F38，2026-09-18）**：base 落在 `opencode.ai` 时自动附带 `x-opencode-session`（厂商自 2026-09-06 起要求每条会话一个稳定 id，缺失即 `400 MissingSessionID`）；本端点每次调用现生成一个（一次性 ping，无跨轮稳定需求）。与 `extension/llm-http.js` 同源，见 `worker/src/llm.js chatHeaders`。
- **安全（2026-08-05 评审修复）**：调用方/存量设置提供了 base 或 model 时视为"自配端点"，key 必须同源（调用方或存量），**绝不把全局 `LLM_API_KEY` 附带到调用方指定的 base**（防窃取）；仅当调用方/存量都没给端点时才全走全局 env。

## POST /api/summarize

> **2026-08-15（F29）已搁置**：扩展摘要改直连 LLM（`extension/llm-api.js` 多字段合并单次调用），不再调本端点；端点代码与测试保留（仅 Cloudflare Workers AI 免费额度方案可能启用）。以下描述为端点既有行为，仍有效。

无状态结构化摘要（P2 F20 / F26 新契约）：只过手 LLM，服务端零存储。多用户模式下要求 approved user token（admin 403）；开放模式免认证，仅走全局 env 配置。

请求：
```json
{ "text": "页面主内容纯文本", "title": "可选标题", "url": "可选来源 URL" }
```

- `text` 必填非空（空返回 400），上限 500KB（超出 400）。**必须为主内容纯文本（非 HTML）**——元数据与 HTML 只用于存储展示，不进 LLM 上下文。
- **prompt 与 LLM key 解析顺序**（`llm.js resolveConfig`）：①用户已配 key 且能解析出 base/model → 用用户 base/model + 用户 key（base/model 缺省回落全局 env）；②否则全局 `LLM_API_BASE/KEY/MODEL`（OpenAI 兼容）；③否则 `AI` binding（Workers AI）。三者皆无 → 501。
- 字段来自用户设置中 `enabled` 的字段，每字段独立一次调用：按 `outputType` 生成 JSON Schema（OpenAI 兼容走 `response_format.json_schema` 结构化输出，4xx 自动降级 instruction 模式重试一次），**全文一次发送**（不分块、不 map-reduce——`text` 是主内容纯文本非 HTML，≤500KB，由调用方保证模型上下文足够；2026-08-05 用户指令取消分块）。
- **LLM 调用超时（2026-08-05 修复，2026-08-10 上调至 120s）**：每次 LLM 调用有 120s 超时（`AbortController`/`Promise.race`，环境变量 `LLM_TIMEOUT_MS` 可覆盖），LLM 端点挂起时 `/api/summarize` 返回 502 并带「LLM 请求超时」原因——杜绝"端点挂起 → 请求无限挂起 → 客户端永远 loading 无报错"。多字段勾选/长文全文一次发送时慢端点单次生成可达数十秒，60s 易被误触发（2026-08-10 上调）。
- **字符串类字段的 JSON 优雅降级（2026-08-05 修复）**：`rich_text`/`markdown`/`text` 字段若模型返回 JSON 对象/数组（未按字符串 schema 输出），`parseFieldValue` 经 `jsonToReadable` 提取可读文本（对象取首个非空字符串值、数组逐项递归换行拼接），而非把 `{"type":"essay"}` 原样渲染；`bullet_list` 元素为对象时同样取可读值（避免 `[object Object]`）。
- **字符串类字段指令硬化（2026-08-05）**：`shapeHint` 对字符串 schema 改用"直接输出文本值，不要 JSON/字段名/schema 类型"提示（避免弱模型把 `summary`/`string` 当内容回显）；结构化 schema 仍用 `Output JSON shape` 提示。

响应（F26 新契约）：
```json
{
  "success": true,
  "fields":  { "summary": "…", "key_points": ["观点一"], "outline": "## 背景\n- 本节小结\n### 子节\n- 子节小结" },
  "formats": { "summary": "rich_text", "outline": "outline", "key_points": "bullet_list" },
  "labels":  { "summary": "摘要", "key_points": "要点", "outline": "大纲" }
}
```

- **`outline` 自 2026-09-10 起是 Markdown 字符串**（`## 标题` + `- 小结`，≤3 层、从 `##` 起），不再返回 `{title,children}` 树；渲染直接走 Markdown 渲染器（extension/popup-render.js 与 worker/src/util.js 两镜像同步改）。存量分享里的数组大纲仍由渲染器的数组分支兼容。
- **大纲锚点链接（F36，2026-09-15，试验性；迭代三加段落锚点）**：outline 提示词（v5）含 `{{headings}}` 与 `{{paragraphs}}` 占位符——扩展 summarize 时注入抓取阶段生成的标题清单（`- ws-anc-N | hN | 标题`，截断 200 条/每条 80 字/整块 6000 字）与段落清单（`- ws-par-N | 段落开头字符`，只收叶子文本块，截断 120 条/每条 60 字/整块 8000 字；收集范围=full 模式下 findMainContent 主内容，防侧栏装饰标题混入），模型据此输出 `[标题](#ws-anc-N)` / `[小结](#ws-par-N)` 页内链接。**worker 侧契约**：`/api/summarize` 无页面上下文，`llm.js buildPrompt` 会把两个占位符都剥掉 → worker 通道大纲退化为无链接纯标题（规则 4 兜底，不产生死锚点）；`{headings}` 数据只在扩展本地（`saveShare` 上传前剥除，不随分享上传）。渲染层两镜像把 `(#id)` fragment 渲染成页内链接，分享页脚本（`ANCHOR_SCRIPT`↔`SHARE_ANCHOR_SCRIPT` 逐字同源）click 委托拦截 `a[href^="#"]`——保留源页 `<base>` 的 wrapped 页面必须拦（死锚点默认导航会逃逸到 base 域），命中才 `scrollIntoView + scrollBy(0,-60)`。
- `fields` 键 = 启用字段 key；值 = 按 outputType 结构化的值。字符串类（rich_text/markdown/text）为字符串；结构化类为数组/对象；单字段解析失败时该字段回退（`{error:"解析失败"}` 标记被合并阶段过滤，可能产生空数组/空对象），其他字段正常返回（部分成功）。
- `formats` / `labels` = key → outputType / 显示名映射（渲染器据此渲染，无需信任客户端传 format）。这三个对象在保存时整体随 `summaryJson` 落 R2/D1（`summaryJson = {fields, formats, labels}`）。
- `501` LLM 未配置（提示去扩展设置配置 LLM）
- `502` LLM 调用失败（含用户 key 指向不可达 base）
- `401` 无 token（多用户模式）；`403` admin 调用；`400` 空 text

> **向后兼容说明**：F26 起响应形态由 `{fields: {summary:"…", keypoints:"…"}}`（全字符串）变更为 `{fields, formats, labels}`（结构化值 + 类型/标签映射）。仅内部消费方（扩展 popup、分享页渲染器）使用，已同步升级；旧四字段对象形态的 `summary_json` 分享页仍走 `tlDrBlock` 兼容渲染。

## POST /api/share

上传 HTML 生成分享链接。认证模式下要求 approved user token（admin 403）；开放模式放行且不写 D1。

请求：
```json
{
  "html": "页面HTML",
  "title": "标题",
  "url": "原始URL",
  "meta": { "author": "作者", "description": "描述", "published": "2026-08-04", "site": "站点", "image": "https://…/cover.png", "language": "zh-CN", "capturedAt": "2026-08-04T00:00:00Z" },
  "bilingual": [{ "original": "原文", "translated": "译文" }],
  "summaryJson": { "fields": { "summary": "**要点**", "key_points": ["一", "二"] },
                   "formats": { "summary": "rich_text", "key_points": "bullet_list" },
                   "labels":  { "summary": "摘要", "key_points": "关键观点" } },
  "qaJson": { "version": 1, "turns": [{ "q": "这篇文章讲了什么？", "a": "讲了 **要点**" }] }
}
```

- HTML 最大 5MB（按 UTF-8 字节计，超出返回 400）；meta 与 summaryJson 为请求体附加字段，不单独计限。
- `meta`（F26）：可选网页元数据对象，**白名单键**（title/url/author/description/published/site/image/language/capturedAt），非白名单键忽略、值仅接受非空白字符串并按各键上限截断（宽松存储，不 400）。
- `summaryJson`（F26 新契约）：可选 `{fields, formats, labels}`；整对象存 R2 自包含对象 + D1 `shares.summary_json`；`shares.summary`（剪辑库预览）取 `fields` 首个值（字符串类取原文、结构化类 `JSON.stringify`，截 200 字符）。
- `qaJson`（F37 网页问答）：可选 `{version, turns:[{q,a}]}`，`sanitizeQa` 白名单清洗（q≤2000 / a≤20000 字符、≤20 轮、q/a 空白的轮次丢弃、全无效 → null 不存）；**注意这里的 20 轮是静默 `break`**——扩展侧 `buildQaJson` 按同一上限先截断（拍平多个对话的勾选轮次后取前 20）并在提示行明说「分享页只保留前 20 轮」，避免用户勾了却看不到（多对话模型下累积很容易超）；只存 R2 自包含对象（**不建 D1 列**——`summary_json` 列是为兼容旧分享，新字段无此需求）；分享页摘要区之后渲染**只读**问答区（`renderQaSection`），访客不可追问。
- 认证模式下写入 D1 `shares` 行（`user_id`、`meta` 列、`r2_key = shortId`）。R2 对象自包含：`{html, title, url, meta, summaryJson, qaJson, bilingual, views}`——分享页渲染只读 R2，开放模式与多用户模式行为一致。

响应：`{"success": true, "shortId": "abc123X", "shareUrl": "https://share.example.com/abc123X"}`（配置 `CONTENT_HOST` 时指向**内容域**，见「内容域隔离」；本地开发回落请求 origin）

## POST /api/upload

HTML 文件上传（FormData 的 `file` 字段），语义同 `/api/share`：认证模式要求 approved user token（admin 403），开放模式放行。仅接受 `text/html` / `.html`。响应同 `/api/share`。

**两条路径（2026-08-08 wrapped 流式协议）**：

- **wrapped（扩展 full 成品）**：表单带 `wrapped="1"` → `file.stream()` **流式直写 R2**（multipart 原生解析不吃 CPU），`customMetadata` 落 `wrapped:"1"` / `title` / `sourceUrl` / `createdAt`；meta/summaryJson 由扩展烘进 HTML，D1 仅作剪辑库预览（title / summary / meta）。上限 **50MB**（env `MAX_HTML_BYTES` 可覆盖）。
- **非 wrapped（历史路径）**：读文本 → 提取 `<title>` → JSON 包装存 R2（`file.text()` + `JSON.stringify` 吃 CPU），上限维持 **5MB**。

请求（wrapped）：
```
FormData:
  file        (Blob, text/html, 必填)
  wrapped     "1"
  title       可选，截 100 字符（缺省取 file.name）
  url         可选，截 500 字符
  meta        可选 JSON（白名单键，见 /api/share）
  summaryJson 可选 JSON（{fields, formats, labels}）
  qaJson      可选 JSON（{version, turns:[{q,a}]}，F37——问答区已由扩展烘进 page.html，此字段仅随存供回溯）
```
`GET /{shortId}` 对 `customMetadata.wrapped==="1"` 的对象**原样返回 object.body**（零 CPU，信息栏/字段区已由扩展烘进 HTML），不再走 JSON 包装 + 拼壳路径。

> **wrapped 信任模型（2026-08-08）**：wrapped 上传**绕过 view 时的执行面收口**——`GET /{shortId}` 原样返回 `object.body`，`neutralizeExecutableSurface`（`util.js`，剥 on*/script/meta refresh、中性化执行型 URL、剥 iframe srcdoc/object/embed/base）只在非 wrapped 的 JSON 路径执行。因此**可执行脚本的剥离责任在生产端**：扩展 full 模式在抓取时已剥（`content-domfix.js` `stripExecutableScripts` + DOMPurify 消毒 + 烘外壳），但该协议本身不校验内容。认证方面：多用户模式下 POST `/api/upload` 要求 approved user token（admin 403）；**开放模式（OPEN，无 `ADMIN_USERNAME`/`ADMIN_PASSWORD`）免认证匿名放行**——任何人都可 POST `wrapped="1"` 携带任意 HTML，并在分享域上原样服务（含脚本）。若开放模式部署在公网，需自行加一层信任边界（如网关鉴权/关闭开放模式），或仅接受受信生产端上传。

## POST /api/upload-asset

上传图片资源（扩展/clipper 调用）。认证门控同 `/api/share`（approved user；admin 403；开放模式放行）。

请求（FormData）：
- `file`：图片文件（PNG/JPEG/GIF/WebP/SVG，最大 2MB）
- `sourceUrl`：图片原始 URL（可选，记录来源）

响应：
```json
{
  "success": true,
  "assetUrl": "https://share.domain.com/assets/abc123X.png",
  "key": "images/abc123X.png"
}
```

## GET /{shortId}

访问分享页面。公开，无需登录，行为与单用户时代一致。短 ID 格式非法返回 400；不存在返回 404；命中返回 `text/html`（带 `Cache-Control: public, max-age=3600`）。页面布局：顶部 info bar → **元数据卡**（`meta`，如 author/description/published/site/image，有值才渲染）→ **摘要字段区**（`summaryJson` 新形态 `{fields,formats,labels}` 按类型渲染；旧四字段字符串对象走 `tlDrBlock` 兼容分支）→ 内容。无 `meta`/摘要则对应区块不渲染。

> **wrapped 对象原样返回（2026-08-08）**：`customMetadata.wrapped === "1"` 的分享（扩展 full 模式成品）**直接返回 object.body**——信息栏/meta 卡/字段区/排序脚本已由扩展烘进 HTML，view 零字符串处理（零 CPU，与正文大小无关）。非 wrapped 分享仍走上面的 JSON 包装 + 拼壳路径。

> **执行面收口（2026-08-30 起，S1）**：`GET /{shortId}` 对**非 wrapped** 路径统一经 `util.js` 的 `neutralizeExecutableSurface` 收口可执行面（`wrapHtmlContent` 入口调用，替代早先裸的 `stripExecutableScripts`）——剥 `on*` 事件处理器属性 + `<script>` + `<meta http-equiv="refresh">`；把 `javascript:` / `vbscript:` / 非图片 `data:` URL 中性化（**保留 `data:image/*`** 内嵌图）；移除 `<iframe srcdoc="">`、`<object>`、`<embed>`、`<base>`（保留 JSON-LD 等数据脚本）。覆盖 JSON `/api/share`、非 wrapped `/api/upload`、以及首页粘贴 HTML 生成分享链接等**所有写入者**的路径——服务端在分享 view 时统一收口，不信任客户端已消毒。这是对早先 `stripExecutableScripts` 纯正则（仅剥 `<script>`）可被 `<img onerror>`/`<svg onload>`/`srcdoc` 绕过导致的**存储型 XSS** 的修复。客户端扩展抓取的 DOMPurify 源头消毒（F31）仍是首要防线，此为新加的 worker 侧兜底。正则收口非 DOMPurify 完整替代；`wrapped` 完整页路径（扩展产物已消毒 + 烘外壳）**保持原样流式返回不变**。

## GET /api/me/shares

列出当前登录用户本人的分享（按 `created_at` 倒序）。多用户模式未启用返回 503；非 approved user 返回 401/403。

请求头：`Authorization: Bearer <token>`

响应：
```json
{
  "success": true,
  "shares": [
    { "shortId": "abc123X", "title": "...", "url": "...", "createdAt": "...",
      "summary": "文本摘要预览", "meta": { "author": "...", "description": "..." },
      "shareUrl": "https://.../abc123X" }
  ]
}
```

`summary` 为 `shares.summary` 列（随 summaryJson 写入的首个启用字段文本预览），剪辑库列表可预览；无摘要时为 `null`。`meta` 为 `shares.meta` 列解析后的 JSON（无则 `null`），剪辑库可预览作者/描述等（F26）。

## DELETE /api/me/shares/{shortId}

删除本人分享。多用户模式未启用返回 503；要求 approved user token。

- `200` `{"success": true}`（删 D1 行 + R2 对象）
- `403` 该分享不归属本人
- `404` 分享不存在

## GET /api/admin/users

admin 专有。列全部用户及每用户分享数（`share_count` 子查询），按 `created_at` 倒序。多用户模式未启用 503；非 admin 401/403。

响应：
```json
{
  "success": true,
  "users": [
    { "id": 1, "username": "alice", "status": "approved",
      "createdAt": "...", "approvedAt": "...", "shareCount": 3 }
  ]
}
```

## POST /api/admin/users/{id}/{approve|disable|delete}

admin 专有用户管理。多用户模式未启用 503；非 admin 401/403；目标不存在 404；目标是 admin 400。

- `approve`：`status → approved`，写 `approved_at`。
- `disable`：`status → disabled`，并删除该用户全部 sessions（强制下线）。
- `delete`：**保留其分享为无主**（`shares.user_id` 置 `NULL`，不删 R2——admin 可在分享管理里再删），删 sessions 与 users 行。

响应：`{"success": true}`；未知 action 400。

## GET /api/admin/shares

admin 专有。列全部分享（含无主存量，`LEFT JOIN users` 取 owner 用户名），按 `created_at` 倒序。`owner` 为 `null` 表示无主存量。多用户模式未启用 503；非 admin 401/403。

## DELETE /api/admin/shares/{shortId}

admin 删除任意分享。删 D1 行 + R2 对象。多用户模式未启用 503；非 admin 401/403；不存在 404。

## POST /api/admin/migrate-shares

admin 专有存量迁移。把 R2 中**早于多用户模式**存在的、未在 D1 `shares` 表登记的对象补建为 `user_id = NULL` 的行，使其在 `/api/admin/shares` 列表可见、可由 admin 删除。多用户模式未启用 503；非 admin 401/403。

行为（幂等）：

- 分页扫 `SHARE_BUCKET.list({ limit: 1000, cursor, include: ["customMetadata"] })`（`include` 必传——compat ≥ 2022-08-04 起 `list` 默认不返回 customMetadata）。
- 跳过 `images/` 前缀（图片资源）。
- 按 `short_id` 去重：D1 已有则跳过。
- 补建行：`title`/`url` 取自 R2 `customMetadata`（截断 100/200），`created_at` 取自 `customMetadata.createdAt` 或 R2 `uploaded`，`r2_key = obj.key`。

响应：`{"success": true, "migrated": <n>}`。重复调用第二次返回 `migrated: 0`。

## 页面路由

`GET /register`、`/login`、`/admin`、`/app`（Worker 直接返回 `text/html` 静态页 + 原生 JS）。`/app` 从 URL fragment 读取 token 存 localStorage 后清除地址栏 fragment（fragment 不随 HTTP 请求发往服务器、不进日志）；扩展「管理我的剪辑」入口打开 `/app#<token>`。

`GET /settings` **已废弃**（F26）：设置 UI 迁入浏览器扩展 options 页（AI 字段编辑器 + LLM 连接，自动同步 `/api/me/settings`），本页仅渲染提示页"设置已迁移到浏览器扩展"，不再提供编辑表单。

## GET /assets/{filename}

访问已上传的图片。返回二进制数据，带 `Cache-Control: public, max-age=31536000, immutable` 和 CORS 头。

## GET /api/list — 已移除

**公开 `GET /api/list` 在 P1 已移除**（PRD v0.2 Q9 / FR-SHARE-06）：未鉴权暴露全部分享不可接受。管理列表由认证端点 `/api/me/shares`（本人）与 `/api/admin/shares`（全部）替代。

`worker.js` 路由表对 `/api` 或 `/api/*` 中未匹配的路径一律返回 404，不落入短 ID 兜底路由——故 `GET /api/list` 现返回 404。

## 大小限制

- HTML 最大 **50MB**（按 UTF-8 字节计，`wrapped` 流式上传路径；非 wrapped `/api/upload` 与 `/api/share` JSON 路径保持 **5MB**，超出返回 400）
- 扩展自包含抓取嵌入预算 **48MB** 成品 HTML（base64 膨胀计入）、单张资源源字节 **25MB**、每页最多 **100** 张，嵌入顺序 CSS→字体→图片
- 单张图片 `/api/upload-asset` 最大 **2MB**（不变）

## D1 表结构

多用户模式启用后，`web-share-db`（D1 binding `DB`）五张表：

```sql
users
  id, username (UNIQUE 不区分大小写), password_hash,
  role ('admin' | 'user'), status ('pending' | 'approved' | 'disabled'),
  created_at, approved_at

sessions
  token_hash (sha256(token)), user_id, expires_at   -- 不存明文 token

user_settings
  user_id (PK), llm_api_base, llm_api_key, llm_model,
  fields (TEXT — 任意字段 JSON，含 outputType), updated_at   -- F26：字段自定义 + 类型；明文 key 不出 GET

shares
  short_id, user_id (NULLABLE — 无主存量), title, url,
  created_at, summary (TEXT), summary_json (TEXT), meta (TEXT), r2_key
  -- summary: 首个启用字段文本预览；summary_json: {fields, formats, labels} 结构化对象；
  -- meta: 网页元数据 JSON（白名单）；r2_key 指向 R2 对象 key（与 short_id 一致）

login_attempts
  key (PK — 'user:<username>' 或 'ip:<ip>'), count, expires_at   -- 登录防爆破失败计数（F27）
```

`shares.user_id` 允许 `NULL`：P1 之前的存量分享、以及 admin 删除用户时其分享被置为无主。无主分享仅 admin 可见、可删。

**既有库迁移**：`shares` 新增 `meta` 列需执行 `ALTER TABLE shares ADD COLUMN meta TEXT`（幂等；全新库 `schema.sql` 已含列）。

## Cloudflare 配置

`worker/wrangler.toml` 关键配置：

```toml
name = "web-share"
main = "src/worker.js"
compatibility_date = "2024-01-01"

[[r2_buckets]]
binding = "SHARE_BUCKET"
bucket_name = "web-share-storage"

[[d1_databases]]
binding = "DB"
database_name = "web-share-db"
database_id = "<在 Cloudflare 账号下创建后填入>"
```

R2 创建：`wrangler r2 bucket create web-share-storage`
D1 创建：`wrangler d1 create web-share-db`（把返回的 `database_id` 填入 wrangler.toml）
Admin 凭据：`wrangler secret put ADMIN_USERNAME` 和 `wrangler secret put ADMIN_PASSWORD`（本地 dev 用 `--var` 或 `.dev.vars`）。
LLM 环境变量（用户未自配时全局回退；`/api/summarize` 走 ①用户设置 → ②全局 env → ③Workers AI）：`LLM_API_BASE` / `LLM_API_KEY` / `LLM_MODEL`；`LLM_TIMEOUT_MS`（可选，默认 120000）控制单次 LLM 调用超时。
**API Base URL 填法（2026-08-05）**：填 API 根地址（如 `https://api.openai.com/v1`）即可，worker 自动追加 `/chat/completions`；若已填完整端点 `.../chat/completions`（Obsidian clipper 惯例）也能识别，不会重复拼接（`llm.js buildChatUrl`）。

免费额度：Worker 10 万请求/天；R2 存储 10GB、读取 1000 万次/月、写入 100 万次/月。D1 免费额度 5GB 存储、500 万行读/天。