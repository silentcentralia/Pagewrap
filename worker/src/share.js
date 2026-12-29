/**
 * 分享处理（v2 单人版）：
 * - 唯一写接口 POST /api/upload（multipart/form-data，仅认扩展 Bearer Token，接收扩展端成品单 HTML）
 * - 列表 GET /api/me/shares、删除 DELETE /api/me/shares/:id（Cookie 同源鉴权 / Bearer Token）
 * - 公开查看 GET /{shortId}（只读 R2 原样流式返回，零 D1 读写）
 */

import {
  jsonResponse,
  contentOrigin,
  generateUniqueId,
  isValidId,
  htmlError,
  htmlNotFound,
  staticErrorHeaders
} from "./util.js";
import { requireAuth } from "./auth.js";

const MAX_UPLOAD_HTML_BYTES = 50 * 1024 * 1024;
const SUMMARY_PREVIEW_MAX_LEN = 200;

const META_LIMITS = {
  title: 100,
  url: 500,
  author: 100,
  description: 500,
  published: 50,
  site: 100,
  image: 500,
  language: 20,
  capturedAt: 40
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
  if (typeof s !== "string" || !s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function safeParseMeta(s) {
  const v = safeParseJson(s);
  return v && typeof v === "object" && !Array.isArray(v) ? sanitizeMeta(v) : {};
}

function extractSummaryPreview(formData) {
  const rawSummary = formData.get("summary");
  if (typeof rawSummary === "string" && rawSummary.trim()) {
    return rawSummary.trim().slice(0, SUMMARY_PREVIEW_MAX_LEN);
  }
  const rawSummaryJson = formData.get("summaryJson");
  const parsed = safeParseJson(rawSummaryJson);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.fields && typeof parsed.fields === "object") {
    const first = Object.values(parsed.fields)[0];
    if (first != null) {
      const str = typeof first === "string" ? first : JSON.stringify(first);
      if (str.trim()) return str.trim().slice(0, SUMMARY_PREVIEW_MAX_LEN);
    }
  }
  return null;
}

function isUploadedFile(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof value.stream === "function" &&
    typeof value.size === "number"
  );
}

/**
 * POST /api/upload — 唯一写接口（仅认 Bearer Token，接收扩展端成品单 HTML）
 */
export async function handleUpload(request, env) {
  try {
    if (!env || !env.SHARE_BUCKET) {
      return jsonResponse({ error: "服务存储未配置完成" }, 503);
    }
    const gate = await requireAuth(request, env, { allowCookie: false, allowBearer: true });
    if (!gate.ok) return gate.response;

    let formData;
    try {
      formData = await request.formData();
    } catch {
      return jsonResponse({ error: "Invalid multipart form data" }, 400);
    }

    const file = formData.get("file");
    if (!isUploadedFile(file)) {
      return jsonResponse({ error: "No file uploaded" }, 400);
    }

    const fileType = typeof file.type === "string" ? file.type.toLowerCase() : "";
    const fileName = typeof file.name === "string" ? file.name : "";
    if (!fileType.includes("html") && !fileName.toLowerCase().endsWith(".html")) {
      return jsonResponse({ error: "Only HTML files allowed" }, 400);
    }

    const maxBytes = Number(env.MAX_HTML_BYTES) || MAX_UPLOAD_HTML_BYTES;
    if (!Number.isFinite(file.size) || file.size <= 0) {
      return jsonResponse({ error: "Empty HTML file" }, 400);
    }
    if (file.size > maxBytes) {
      return jsonResponse({ error: `File too large (max ${Math.max(1, Math.round(maxBytes / 1048576))}MB)` }, 400);
    }

    const rawTitle = formData.get("title");
    const rawUrl = formData.get("url");
    if (rawTitle !== null && typeof rawTitle !== "string") {
      return jsonResponse({ error: "Invalid title" }, 400);
    }
    if (rawUrl !== null && typeof rawUrl !== "string") {
      return jsonResponse({ error: "Invalid url" }, 400);
    }

    const title = ((rawTitle && rawTitle.trim()) || fileName || "Shared Page").slice(0, 100);
    const sourceUrl = (rawUrl ? rawUrl.trim() : "").slice(0, 500);
    const rawMeta = formData.get("meta");
    const meta = safeParseMeta(typeof rawMeta === "string" ? rawMeta : null);
    const metaStr = Object.keys(meta).length ? JSON.stringify(meta) : null;
    const summaryText = extractSummaryPreview(formData);

    const shortId = generateUniqueId(12);
    const createdAt = new Date().toISOString();

    await env.SHARE_BUCKET.put(shortId, file.stream(), {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
      customMetadata: {
        title,
        wrapped: "1",
        createdAt,
        sourceUrl: sourceUrl.slice(0, 200)
      }
    });

    try {
      await env.DB.prepare(
        "INSERT INTO shares (short_id, title, url, created_at, summary, meta, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(shortId, title, sourceUrl, createdAt, summaryText, metaStr, shortId).run();
    } catch (dbErr) {
      console.error("Upload D1 insert failed, rolling back R2 object:", dbErr);
      try {
        await env.SHARE_BUCKET.delete(shortId);
      } catch (delErr) {
        console.error("Rollback R2 delete failed:", delErr);
      }
      return jsonResponse({ error: "保存失败，请稍后重试" }, 500);
    }

    const shareUrl = `${contentOrigin(request, env)}/${shortId}`;
    return jsonResponse({ success: true, shortId, shareUrl });
  } catch (error) {
    console.error("Upload error:", error);
    return jsonResponse({ error: "上传失败，请稍后重试" }, 500);
  }
}

/**
 * GET /api/me/shares — 列出分享（按创建时间倒序）
 */
export async function handleMyShares(request, env) {
  try {
    const gate = await requireAuth(request, env, { allowCookie: true, allowBearer: true });
    if (!gate.ok) return gate.response;

    const { results } = await env.DB.prepare(
      "SELECT short_id, title, url, created_at, summary, meta FROM shares ORDER BY created_at DESC"
    ).all();

    const origin = contentOrigin(request, env);
    return jsonResponse({
      success: true,
      shares: (results || []).map(r => ({
        shortId: r.short_id,
        title: r.title,
        url: r.url,
        createdAt: r.created_at,
        shareUrl: `${origin}/${r.short_id}`,
        summary: r.summary || null,
        meta: safeParseJson(r.meta)
      }))
    });
  } catch (error) {
    console.error("List shares error:", error);
    return jsonResponse({ error: "加载分享列表失败" }, 500);
  }
}

/**
 * DELETE /api/me/shares/:id — 删除分享（先删 R2 再删 D1，防止产生孤儿对象）
 */
export async function handleDeleteMyShare(request, env, rawId) {
  try {
    if (!env || !env.SHARE_BUCKET) {
      return jsonResponse({ error: "服务存储未配置完成" }, 503);
    }
    const gate = await requireAuth(request, env, { allowCookie: true, allowBearer: true });
    if (!gate.ok) return gate.response;

    let shortId;
    try {
      shortId = decodeURIComponent(rawId);
    } catch {
      return jsonResponse({ error: "无效的分享 ID" }, 400);
    }
    if (!isValidId(shortId)) {
      return jsonResponse({ error: "无效的分享 ID" }, 400);
    }

    const row = await env.DB.prepare("SELECT r2_key FROM shares WHERE short_id = ?").bind(shortId).first();
    if (!row) {
      return jsonResponse({ error: "分享不存在" }, 404);
    }

    await env.SHARE_BUCKET.delete(row.r2_key);
    await env.DB.prepare("DELETE FROM shares WHERE short_id = ?").bind(shortId).run();
    return jsonResponse({ success: true });
  } catch (error) {
    console.error("Delete share error:", error);
    return jsonResponse({ error: "删除失败，请稍后重试" }, 500);
  }
}

/**
 * GET /{shortId} — 公开分享页查看（纯 R2 流式读取，零 D1 读写）
 */
export async function handleView(shortId, env) {
  try {
    if (!isValidId(shortId)) {
      return new Response(htmlError("无效的链接 ID"), {
        status: 400,
        headers: staticErrorHeaders()
      });
    }
    if (!env || !env.SHARE_BUCKET) {
      return new Response(htmlError("服务存储未配置"), {
        status: 503,
        headers: staticErrorHeaders()
      });
    }

    const object = await env.SHARE_BUCKET.get(shortId);
    if (!object) {
      return new Response(htmlNotFound(), {
        status: 404,
        headers: staticErrorHeaders()
      });
    }

    return new Response(object.body, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600"
      }
    });
  } catch (error) {
    console.error("View error:", error);
    return new Response(htmlError("页面加载失败，请稍后重试"), {
      status: 500,
      headers: staticErrorHeaders()
    });
  }
}
