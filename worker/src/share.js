/**
 * 分享处理 - 保存/上传/查看分享页面，以及首页
 */

import {
  jsonResponse,
  corsHeaders,
  contentOrigin,
  generateUniqueId,
  isValidId,
  htmlError,
  htmlNotFound,
  wrapHtmlContent,
  renderFieldsSection,
  renderQaSection,
  tlDrBlock
} from "./util.js";
import { isMultiUserEnabled, requireUser, requireWriteAccess } from "./auth.js";
import {
  extractAssetKeysFromHtml,
  createAssetScanningTransform,
  createAssetScanningStream,
  recordShareAssets,
  cleanupShareAssets
} from "./assets.js";

// JSON 路径（/api/share）保持 5MB——JSON.parse 大 body 逼近免费套餐 10ms CPU 墙
const MAX_JSON_HTML_BYTES = 5 * 1024 * 1024;
// 上传路径（/api/upload）放宽到 50MB，env MAX_HTML_BYTES 可覆盖；multipart 原生解析不吃 CPU
const MAX_UPLOAD_HTML_BYTES = 50 * 1024 * 1024;

/**
 * 网页元数据白名单与各键长度上限。非白名单键忽略；值仅接受非空白字符串并截断到上限。
 */
const META_LIMITS = {
  title: 100, url: 500, author: 100, description: 500, published: 50,
  site: 100, image: 500, language: 20, capturedAt: 40,
};

export function sanitizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const out = {};
  for (const [k, limit] of Object.entries(META_LIMITS)) {
    const v = meta[k];
    if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, limit);
  }
  return out;
}

function safeParseJson(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}
function safeParseMeta(s) {
  const v = safeParseJson(s);
  return v && typeof v === "object" && !Array.isArray(v) ? sanitizeMeta(v) : {};
}
function renderSummaryBlock(summary) {
  return summary && typeof summary === "object" && "fields" in summary
    ? renderFieldsSection(summary)
    : tlDrBlock(summary && typeof summary === "object"
      ? { summary: summary.summary, keypoints: summary.keypoints, tags: summary.tags, outline: summary.outline }
      : summary);
}

// 网页问答（F37）白名单清洗：只收 {version, turns:[{q,a}]}，逐项截断 + 轮次上限防滥用
// （/api/share 是任意登录用户可写面，超长 q/a 会直接撑爆分享页与 R2 对象）。
const QA_MAX_TURNS = 20;
const QA_MAX_Q_CHARS = 2000;
const QA_MAX_A_CHARS = 20000;
export function sanitizeQa(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.turns)) return null;
  const turns = [];
  for (const t of v.turns) {
    if (!t || typeof t !== "object") continue;
    const q = typeof t.q === "string" ? t.q.trim().slice(0, QA_MAX_Q_CHARS) : "";
    const a = typeof t.a === "string" ? t.a.trim().slice(0, QA_MAX_A_CHARS) : "";
    if (q && a) turns.push({ q, a });
    if (turns.length >= QA_MAX_TURNS) break;
  }
  return turns.length ? { version: 1, turns } : null;
}

/**
 * 处理分享请求 - 接收HTML内容并存储
 */
export async function handleShare(request, env) {
  try {
    // 认证门控：多用户模式要求 approved user；开放模式须显式 ALLOW_OPEN_MODE=true，否则 fail-closed 503
    const gate = await requireWriteAccess(request, env);
    if (!gate.ok) return gate.response;
    const userId = gate.userId;

    const data = await request.json();

    if (!data.html) {
      return jsonResponse({ error: "HTML content required" }, 400);
    }

    // 限制内容大小（最大 5MB，按 UTF-8 字节计）
    if (new TextEncoder().encode(data.html).byteLength > MAX_JSON_HTML_BYTES) {
      return jsonResponse({ error: "Content too large (max 5MB)" }, 400);
    }

    // 解析可选摘要与元数据：summaryJson 整对象存 D1 summary_json，summary 列存 fields 首个值预览（剪辑库），meta 列存白名单后的 JSON
    const meta = sanitizeMeta(data.meta);
    const summaryJson = data.summaryJson && typeof data.summaryJson === "object" && !Array.isArray(data.summaryJson)
      ? data.summaryJson
      : null;
    let summaryText = null, summaryJsonStr = null, metaStr = null;
    if (summaryJson) {
      summaryJsonStr = JSON.stringify(summaryJson);
      const first = summaryJson.fields ? Object.values(summaryJson.fields)[0] : undefined;
      if (first != null) summaryText = (typeof first === "string" ? first : JSON.stringify(first)).slice(0, 200);
    }
    if (Object.keys(meta).length) metaStr = JSON.stringify(meta);

    // 生成唯一短ID（12字符，碰撞概率极低）
    const shortId = generateUniqueId();
    const title = typeof data.title === "string" && data.title ? data.title : "Shared Page";
    const sourceUrl = typeof data.url === "string" ? data.url : "";
    const createdAt = new Date().toISOString();
    const qaJson = sanitizeQa(data.qaJson); // 网页问答（F37）：勾选轮次白名单清洗后在写入时渲染进最终 HTML

    // 写入时一次性完成可执行面消毒（wrapHtmlContent 入口调 neutralizeExecutableSurface）、摘要/问答渲染与外壳包装；
    // 存入 R2 并标记 wrapped="1"，读路径 GET /{shortId} 直接流式返回 object.body（零读取期缓冲/CPU 开销）。
    const summaryBlock = renderSummaryBlock(summaryJson);
    const qaBlock = renderQaSection(qaJson);
    const wrappedHtml = wrapHtmlContent(
      data.html,
      {
        title,
        url: sourceUrl,
        bilingual: data.bilingual || [],
        views: 0,
        meta,
        summaryJson
      },
      shortId,
      summaryBlock,
      qaBlock
    );

    // 存储到 R2
    await env.SHARE_BUCKET.put(shortId, wrappedHtml, {
      httpMetadata: {
        contentType: "text/html; charset=utf-8"
      },
      customMetadata: {
        title: title.substring(0, 100),
        wrapped: "1",
        createdAt,
        sourceUrl: sourceUrl.substring(0, 200)
      }
    });

    // 多用户模式：写入 D1 元数据（开放模式跳过，与历史行为一致）
    if (isMultiUserEnabled(env)) {
      await env.DB.prepare(
        "INSERT INTO shares (short_id, user_id, title, url, created_at, summary, summary_json, meta, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(shortId, userId, title, sourceUrl, createdAt, summaryText, summaryJsonStr, metaStr, shortId).run();
      await recordShareAssets(env, shortId, extractAssetKeysFromHtml(wrappedHtml));
    }

    // 构建分享链接（内容域隔离 F43：配置 CONTENT_HOST 时指向内容域）
    const shareUrl = `${contentOrigin(request, env)}/${shortId}`;

    return jsonResponse({
      success: true,
      shortId: shortId,
      shareUrl: shareUrl,
      message: "页面已成功保存"
    });

  } catch (error) {
    console.error("Share error:", error);
    return jsonResponse({ error: error.message }, 500);
  }
}

/**
 * 处理文件上传（可选功能）
 */
export async function handleUpload(request, env) {
  try {
    // 认证门控：多用户模式要求 approved user；开放模式须显式 ALLOW_OPEN_MODE=true，否则 fail-closed 503
    const gate = await requireWriteAccess(request, env);
    if (!gate.ok) return gate.response;
    const userId = gate.userId;

    const formData = await request.formData();
    const file = formData.get("file");
    if (!file) {
      return jsonResponse({ error: "No file uploaded" }, 400);
    }
    if (!file.type.includes("html") && !file.name.endsWith(".html")) {
      return jsonResponse({ error: "Only HTML files allowed" }, 400);
    }

    const shortId = generateUniqueId(12);
    const createdAt = new Date().toISOString();
    const wrapped = formData.get("wrapped") === "1";

    if (wrapped) {
      // wrapped（扩展 full 模式）：流式直写 R2，不 file.text()/JSON.stringify 大 HTML；
      // 元数据走表单字段。meta/summaryJson 已由扩展烘进 HTML，D1 仅作剪辑库预览。
      const maxBytes = Number(env.MAX_HTML_BYTES) || MAX_UPLOAD_HTML_BYTES;
      if (file.size > maxBytes) {
        return jsonResponse({ error: `File too large (max ${Math.round(maxBytes / 1048576)}MB)` }, 400);
      }
      const title = (formData.get("title") || file.name).substring(0, 100);
      const sourceUrl = (formData.get("url") || "").substring(0, 500);
      const meta = safeParseMeta(formData.get("meta"));
      const summaryJson = safeParseJson(formData.get("summaryJson"));
      const multiUser = isMultiUserEnabled(env);
      const assetKeys = new Set();
      if (multiUser && file.size > 0) {
        if (typeof FixedLengthStream === "function" && Number.isInteger(file.size)) {
          const fls = new FixedLengthStream(file.size);
          const scanTransform = createAssetScanningTransform(assetKeys);
          const pipePromise = file.stream().pipeThrough(scanTransform).pipeTo(fls.writable);
          const putPromise = env.SHARE_BUCKET.put(shortId, fls.readable, {
            httpMetadata: { contentType: "text/html" },
            customMetadata: { title, wrapped: "1", createdAt, sourceUrl }
          });
          await Promise.all([putPromise, pipePromise]);
        } else {
          await env.SHARE_BUCKET.put(shortId, createAssetScanningStream(file.stream(), assetKeys), {
            httpMetadata: { contentType: "text/html" },
            customMetadata: { title, wrapped: "1", createdAt, sourceUrl }
          });
        }
      } else {
        await env.SHARE_BUCKET.put(shortId, file.stream(), {
          httpMetadata: { contentType: "text/html" },
          customMetadata: { title, wrapped: "1", createdAt, sourceUrl }
        });
      }
      if (multiUser) {
        const first = summaryJson?.fields ? Object.values(summaryJson.fields)[0] : undefined;
        const summaryText = first != null
          ? (typeof first === "string" ? first : JSON.stringify(first)).slice(0, 200)
          : null;
        await env.DB.prepare(
          "INSERT INTO shares (short_id, user_id, title, url, created_at, summary, summary_json, meta, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(shortId, userId, title, sourceUrl, createdAt, summaryText,
          summaryJson ? JSON.stringify(summaryJson) : null,
          Object.keys(meta).length ? JSON.stringify(meta) : null,
          shortId).run();
        await recordShareAssets(env, shortId, Array.from(assetKeys));
      }
    } else {
      // 非 wrapped：写入时一次性完成消毒（wrapHtmlContent 入口调 neutralizeExecutableSurface）、
      // 摘要/问答渲染与外壳包装，存 R2 并标 wrapped="1"；读路径 GET /{shortId} 直接流式直出。
      // 该路径仍需把 HTML 读进 JS 字符串并执行消毒/包装——free 套餐 10ms CPU 墙，
      // 故 gate 保持 5MB（与 /api/share JSON 路径一致），大文件必须走 wrapped 流式。
      if (file.size > MAX_JSON_HTML_BYTES) {
        return jsonResponse({ error: `File too large (max ${Math.round(MAX_JSON_HTML_BYTES / 1048576)}MB)` }, 400);
      }
      const htmlContent = await file.text();
      const titleMatch = htmlContent.match(/<title[^>]*>([^<]*)<\/title>/i);
      const rawTitle = formData.get("title");
      const title = (typeof rawTitle === "string" && rawTitle) ? rawTitle : (titleMatch ? titleMatch[1] : (file.name || "Shared Page"));
      const rawUrl = formData.get("url");
      const sourceUrl = typeof rawUrl === "string" ? rawUrl : "";
      const meta = safeParseMeta(formData.get("meta"));
      const rawSummary = safeParseJson(formData.get("summaryJson"));
      const summaryJson = rawSummary && typeof rawSummary === "object" && !Array.isArray(rawSummary) ? rawSummary : null;
      const qaJson = sanitizeQa(safeParseJson(formData.get("qaJson")));
      const summaryBlock = renderSummaryBlock(summaryJson);
      const qaBlock = renderQaSection(qaJson);
      const wrappedHtml = wrapHtmlContent(
        htmlContent,
        { title, url: sourceUrl, meta, summaryJson, views: 0 },
        shortId,
        summaryBlock,
        qaBlock
      );
      await env.SHARE_BUCKET.put(shortId, wrappedHtml, {
        httpMetadata: { contentType: "text/html; charset=utf-8" },
        customMetadata: {
          title: title.substring(0, 100),
          wrapped: "1",
          createdAt,
          sourceUrl: sourceUrl.substring(0, 200),
          originalName: file.name || ""
        }
      });
      if (isMultiUserEnabled(env)) {
        const first = summaryJson?.fields ? Object.values(summaryJson.fields)[0] : undefined;
        const summaryText = first != null
          ? (typeof first === "string" ? first : JSON.stringify(first)).slice(0, 200)
          : null;
        await env.DB.prepare(
          "INSERT INTO shares (short_id, user_id, title, url, created_at, summary, summary_json, meta, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          shortId, userId, title, sourceUrl, createdAt, summaryText,
          summaryJson ? JSON.stringify(summaryJson) : null,
          Object.keys(meta).length ? JSON.stringify(meta) : null,
          shortId
        ).run();
        await recordShareAssets(env, shortId, extractAssetKeysFromHtml(wrappedHtml));
      }
    }

    const shareUrl = `${contentOrigin(request, env)}/${shortId}`;
    return jsonResponse({ success: true, shortId, shareUrl });
  } catch (error) {
    return jsonResponse({ error: error.message }, 500);
  }
}

/**
 * 用户剪辑库：列出本人分享（按创建时间倒序）
 */
export async function handleMyShares(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireUser(request, env);
  if (!gate.ok) return gate.response;
  const { results } = await env.DB.prepare(
    "SELECT short_id, title, url, created_at, summary, meta FROM shares WHERE user_id = ? ORDER BY created_at DESC"
  ).bind(gate.user.id).all();
  const origin = contentOrigin(request, env);
  return jsonResponse({
    success: true,
    shares: results.map(r => ({
      shortId: r.short_id, title: r.title, url: r.url,
      createdAt: r.created_at, shareUrl: `${origin}/${r.short_id}`,
      summary: r.summary || null,
      meta: (() => { try { return r.meta ? JSON.parse(r.meta) : null; } catch { return null; } })(),
    }))
  });
}

/**
 * 用户剪辑库：删除本人分享（D1 行 + R2 对象）
 */
export async function handleDeleteMyShare(request, env, shortId) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireUser(request, env);
  if (!gate.ok) return gate.response;
  const row = await env.DB.prepare("SELECT user_id, r2_key FROM shares WHERE short_id = ?").bind(shortId).first();
  if (!row) return jsonResponse({ error: "分享不存在" }, 404);
  if (row.user_id !== gate.user.id) return jsonResponse({ error: "无权删除他人的分享" }, 403);
  await cleanupShareAssets(env, shortId);
  await env.DB.prepare("DELETE FROM shares WHERE short_id = ?").bind(shortId).run();
  await env.SHARE_BUCKET.delete(row.r2_key);
  return jsonResponse({ success: true });
}

/**
 * 处理页面查看
 */
export async function handleView(shortId, env, request) {
  try {
    // 验证 ID 格式
    if (!isValidId(shortId)) {
      return new Response(htmlError("无效的链接ID"), {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    // 从 R2 读取
    const object = await env.SHARE_BUCKET.get(shortId);

    if (!object) {
      return new Response(htmlNotFound(), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    // wrapped（扩展 full 模式成品，以及写入时已完成消毒与包装的 /api/share 与非 wrapped /api/upload）：
    // 原样流式返回，零字符串处理（免费版 CPU）
    if (object.customMetadata && object.customMetadata.wrapped === "1") {
      return new Response(object.body, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          ...corsHeaders()
        }
      });
    }

    // 兼容历史非 wrapped 对象（旧 JSON 封装或裸 HTML）：只消费一次 object.text()，
    // 避免 R2ObjectBody 先调 object.json() 失败后再调 object.text() 触发二次消费异常。
    const rawText = await object.text();
    let htmlContent;
    let pageInfo = {};
    let parsedQaJson = null; // R2 自包含问答（F37），供 renderQaSection 只读渲染

    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.html === "string") {
        htmlContent = parsed.html;
        parsedQaJson = parsed.qaJson || null;
        pageInfo = {
          title: parsed.title,
          url: parsed.url || "",
          bilingual: parsed.bilingual,
          views: parsed.views,
          meta: parsed.meta || null,
          summaryJson: parsed.summaryJson || null
        };
      } else {
        htmlContent = rawText;
      }
    } catch {
      // 如果不是JSON，直接作为原始 HTML 走消毒与包装
      htmlContent = rawText;
    }

    // 摘要解析：优先用 R2 自包含的 summaryJson；R2 无且多用户模式时回退读 D1 summary_json（旧分享兼容）
    let summary = pageInfo.summaryJson;
    if (!summary && isMultiUserEnabled(env)) {
      const row = await env.DB.prepare("SELECT summary_json FROM shares WHERE short_id = ?").bind(shortId).first();
      if (row?.summary_json) { try { summary = JSON.parse(row.summary_json); } catch {} }
    }

    // 渲染摘要块：{fields,formats,labels} 新形态走 renderFieldsSection，旧版四字段对象走 tlDrBlock
    const summaryBlock = renderSummaryBlock(summary);

    // 问答块（F37）：R2 自包含 qaJson 只读渲染（wrapped 通道已在写入端烘进 HTML，不至此分支）
    const qaBlock = renderQaSection(parsedQaJson);

    const wrappedHtml = wrapHtmlContent(htmlContent, pageInfo, shortId, summaryBlock, qaBlock);

    // 返回HTML页面
    return new Response(wrappedHtml, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        ...corsHeaders()
      }
    });

  } catch (error) {
    console.error("View error:", error);
    return new Response(htmlError(error.message), {
      status: 500,
      headers: { "Content-Type": "text/html; charset=utf-8" }
    });
  }
}

/**
 * 首页 HTML
 */
export function handleHomePage() {
  return new Response(htmlHomePage(), {
    headers: { "Content-Type": "text/html; charset=utf-8" }
  });
}

function htmlHomePage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>网页分享系统</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      max-width: 900px;
      margin: 0 auto;
      padding: 40px 20px;
      background: #f5f7fa;
      min-height: 100vh;
    }
    .container {
      background: white;
      border-radius: 16px;
      padding: 40px;
      box-shadow: 0 10px 40px rgba(0,0,0,0.1);
    }
    h1 {
      color: #1f2329;
      text-align: center;
      margin-bottom: 10px;
      font-size: 28px;
    }
    .subtitle {
      text-align: center;
      color: #4e5969;
      margin-bottom: 30px;
    }
    textarea {
      width: 100%;
      height: 300px;
      font-family: monospace;
      padding: 15px;
      border: 2px solid #e5e8ed;
      border-radius: 8px;
      font-size: 14px;
      resize: vertical;
      transition: border-color 0.3s;
    }
    textarea:focus {
      border-color: #97b981;
      outline: none;
    }
    .button-group {
      display: flex;
      gap: 10px;
      margin-top: 20px;
    }
    button {
      background: #c2d9b2;
      color: #294a2e;
      padding: 14px 28px;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      font-size: 16px;
      font-weight: 600;
      font-family: inherit;
      transition: transform 0.2s, box-shadow 0.2s;
    }
    button:hover {
      transform: translateY(-2px);
      box-shadow: 0 5px 20px rgba(151,185,129,0.4);
    }
    button.secondary {
      background: #f0f0f0;
      color: #333;
      font-weight: 400;
    }
    button.secondary:hover {
      background: #e8ecf1;
      box-shadow: 0 5px 20px rgba(0,0,0,0.1);
    }
    .result {
      margin-top: 25px;
      padding: 20px;
      background: #e8f5e9;
      border-radius: 8px;
      display: none;
    }
    .result.show { display: block; }
    .result a {
      color: #97b981;
      font-size: 18px;
      font-weight: 600;
      word-break: break-all;
      display: block;
      margin-top: 10px;
    }
    .error {
      background: #ffebee;
      color: #c62828;
    }
    .features {
      margin-top: 40px;
      padding-top: 30px;
      border-top: 1px solid #e5e8ed;
    }
    .features h2 {
      color: #1f2329;
      margin-bottom: 20px;
      font-size: 20px;
    }
    .features ul {
      list-style: none;
    }
    .features li {
      padding: 10px 0;
      color: #4e5969;
      display: flex;
      align-items: center;
    }
    .features li::before {
      content: "✓";
      color: #97b981;
      font-weight: bold;
      margin-right: 10px;
    }
    .stats {
      display: flex;
      justify-content: center;
      gap: 30px;
      margin-top: 20px;
      flex-wrap: wrap;
    }
    .stat-item {
      text-align: center;
    }
    .stat-number {
      font-size: 24px;
      color: #97b981;
      font-weight: bold;
    }
    .stat-label {
      color: #86909c;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>网页分享系统</h1>
    <p class="subtitle">保存网页内容，生成短链接，一键分享</p>

    <textarea id="htmlInput" placeholder="在这里粘贴你的HTML代码，或使用浏览器扩展直接抓取网页..."></textarea>

    <div class="button-group">
      <button onclick="shareHtml()">生成分享链接</button>
      <button class="secondary" onclick="clearInput()">清空</button>
    </div>

    <div id="result" class="result">
      <strong>分享成功！</strong>
      <a id="shareLink" href="" target="_blank"></a>
      <small style="color: #4e5969; margin-top: 10px; display: block;">点击链接查看，或复制分享给朋友</small>
    </div>

    <div id="error" class="result error" style="display: none;"></div>

    <p style="text-align:center;margin-top:22px;font-size:12.5px"><a href="/privacy" style="color:#8a9199;text-decoration:none">隐私政策</a></p>

    <div class="features">
      <h2>功能特点</h2>
      <ul>
        <li>支持保存完整网页HTML，包括翻译后的内容</li>
        <li>自动提取双语对照内容（配合沉浸式翻译）</li>
        <li>生成简短易记的分享链接</li>
        <li>接收者无需安装任何软件即可查看</li>
        <li>基于Cloudflare全球网络，访问快速</li>
      </ul>

      <div class="stats">
        <div class="stat-item">
          <div class="stat-number">免费</div>
          <div class="stat-label">基础使用</div>
        </div>
        <div class="stat-item">
          <div class="stat-number">5MB</div>
          <div class="stat-label">单页上限</div>
        </div>
        <div class="stat-item">
          <div class="stat-number">全球</div>
          <div class="stat-label">CDN加速</div>
        </div>
      </div>
    </div>
  </div>

  <script>
    async function shareHtml() {
      const html = document.getElementById('htmlInput').value.trim();
      if (!html) {
        showError('请输入HTML内容');
        return;
      }

      hideResult();
      hideError();

      try {
        // 提取标题
        const titleMatch = html.match(/<title[^>]*>([^<]*)<\\/title>/i);
        const title = titleMatch ? titleMatch[1] : 'Shared Page';

        const response = await fetch('/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            html: html,
            title: title
          })
        });

        const data = await response.json();

        if (data.success) {
          document.getElementById('shareLink').href = data.shareUrl;
          document.getElementById('shareLink').textContent = data.shareUrl;
          showResult();
        } else {
          showError(data.error || '分享失败');
        }
      } catch (e) {
        showError('请求失败: ' + e.message);
      }
    }

    function clearInput() {
      document.getElementById('htmlInput').value = '';
      hideResult();
      hideError();
    }

    function showResult() {
      document.getElementById('result').classList.add('show');
    }

    function hideResult() {
      document.getElementById('result').classList.remove('show');
    }

    function showError(msg) {
      const el = document.getElementById('error');
      el.textContent = msg;
      el.style.display = 'block';
    }

    function hideError() {
      document.getElementById('error').style.display = 'none';
    }
  </script>
</body>
</html>`;
}
