/**
 * 静态资源处理 - 图片上传与访问
 */

import { jsonResponse, corsHeaders, contentOrigin, generateUniqueId } from "./util.js";
import { requireWriteAccess } from "./auth.js";

/**
 * Handle asset upload (images) - receives FormData with file
 */
export async function handleUploadAsset(request, env) {
  try {
    // 认证门控：多用户模式要求 approved user；开放模式须显式 ALLOW_OPEN_MODE=true，否则 fail-closed 503
    const gate = await requireWriteAccess(request, env);
    if (!gate.ok) return gate.response;

    const formData = await request.formData();
    const file = formData.get("file");

    if (!file) {
      return jsonResponse({ error: "No file uploaded" }, 400);
    }

    // Validate image types
    const allowedTypes = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"];
    if (!allowedTypes.includes(file.type)) {
      return jsonResponse({ error: "Unsupported image type: " + file.type }, 400);
    }

    // Check size (2MB max)
    if (file.size > 2 * 1024 * 1024) {
      return jsonResponse({ error: "Image too large (max 2MB)" }, 400);
    }

    // Determine file extension from content type
    const extMap = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/gif": "gif",
      "image/webp": "webp",
      "image/svg+xml": "svg"
    };
    const ext = extMap[file.type] || "bin";

    // Generate unique ID
    const id = generateUniqueId(12);
    const key = `images/${id}.${ext}`;

    // Read file as ArrayBuffer
    const buffer = await file.arrayBuffer();

    // Store in R2
    await env.SHARE_BUCKET.put(key, buffer, {
      httpMetadata: { contentType: file.type },
      customMetadata: {
        sourceUrl: (formData.get("sourceUrl") || "").toString().substring(0, 500),
        uploadedAt: new Date().toISOString()
      }
    });

    // 资产与分享内容同域（内容域隔离 F43），否则内容页上的相对/绝对资产 URL 会跨域回账户域
    const assetUrl = `${contentOrigin(request, env)}/assets/${id}.${ext}`;

    return jsonResponse({
      success: true,
      assetUrl: assetUrl,
      key: key
    });

  } catch (error) {
    console.error("Upload asset error:", error);
    return jsonResponse({ error: error.message }, 500);
  }
}

/**
 * Serve stored image assets from R2
 */
const VALID_ASSET_FILE_RE = /^[A-Za-z0-9_-]{1,64}\.(?:png|jpg|jpeg|gif|webp|svg)$/;
const HTML_ASSET_REF_RE = /\/assets\/([A-Za-z0-9_-]{1,64}\.(?:png|jpg|jpeg|gif|webp|svg))(?![A-Za-z0-9_.-])/g;
export const MAX_TRACKED_ASSETS = 500;
const ASSET_BATCH_CHUNK_SIZE = 50;
const ASSET_SCAN_OVERLAP_CHARS = 128;

function isMissingTableError(err) {
  const msg = String((err && (err.message || err)) || "").toLowerCase();
  return msg.includes("no such table");
}

function collectAssetKeysFromText(text, keySet) {
  if (typeof text !== "string" || !text || keySet.size >= MAX_TRACKED_ASSETS) return;
  HTML_ASSET_REF_RE.lastIndex = 0;
  let match;
  while ((match = HTML_ASSET_REF_RE.exec(text)) !== null) {
    keySet.add(`images/${match[1]}`);
    if (keySet.size >= MAX_TRACKED_ASSETS) break;
  }
}

/**
 * 从 HTML 中提取唯一 `/assets/<file>` 引用，映射为 R2 `images/<file>` 键（上限 MAX_TRACKED_ASSETS）。
 */
export function extractAssetKeysFromHtml(html) {
  if (typeof html !== "string" || !html) return [];
  const keys = new Set();
  collectAssetKeysFromText(html, keys);
  return Array.from(keys);
}

/**
 * 流式扫描 TransformStream：边转发原始字节边提取 `/assets/<file>`（保留跨块重叠窗口防截断），
 * 用于 wrapped 大文件流式直写 R2 场景（零整文件缓冲）。
 */
export function createAssetScanningTransform(keySet) {
  const decoder = new TextDecoder();
  let tail = "";
  return new TransformStream({
    transform(chunk, controller) {
      if (keySet.size < MAX_TRACKED_ASSETS) {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        const combined = tail + text;
        // 留出最后 1 字符待下块或 flush 判定，避免 chunk 结尾误通过负向前瞻
        if (combined.length > 1) {
          collectAssetKeysFromText(combined.slice(0, -1), keySet);
        }
        tail = combined.length > ASSET_SCAN_OVERLAP_CHARS
          ? combined.slice(-ASSET_SCAN_OVERLAP_CHARS)
          : combined;
      }
      controller.enqueue(chunk);
    },
    flush() {
      const remaining = tail + decoder.decode();
      if (remaining && keySet.size < MAX_TRACKED_ASSETS) {
        collectAssetKeysFromText(remaining, keySet);
      }
      tail = "";
    }
  });
}

/**
 * 惰性拉取扫描 ReadableStream（无 FixedLengthStream 的运行环境/测试兜底）：
 * 仅在下游读取时才消费 sourceStream，转发原始块并收集资产键。
 */
export function createAssetScanningStream(sourceStream, keySet) {
  const decoder = new TextDecoder();
  let tail = "";
  const reader = sourceStream.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        const remaining = tail + decoder.decode();
        if (remaining && keySet.size < MAX_TRACKED_ASSETS) {
          collectAssetKeysFromText(remaining, keySet);
        }
        tail = "";
        controller.close();
        return;
      }
      if (keySet.size < MAX_TRACKED_ASSETS) {
        const text = typeof value === "string" ? value : decoder.decode(value, { stream: true });
        const combined = tail + text;
        if (combined.length > 1) {
          collectAssetKeysFromText(combined.slice(0, -1), keySet);
        }
        tail = combined.length > ASSET_SCAN_OVERLAP_CHARS
          ? combined.slice(-ASSET_SCAN_OVERLAP_CHARS)
          : combined;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

/**
 * 将分享引用的 R2 图片键批量写入 `share_assets`（未迁移旧库缺表时静默降级）。
 */
export async function recordShareAssets(env, shortId, assetKeys) {
  if (!env?.DB || !shortId || !Array.isArray(assetKeys) || assetKeys.length === 0) return;
  const uniqueKeys = [];
  const seen = new Set();
  for (const key of assetKeys) {
    if (typeof key !== "string" || !key.startsWith("images/") || seen.has(key)) continue;
    seen.add(key);
    uniqueKeys.push(key);
    if (uniqueKeys.length >= MAX_TRACKED_ASSETS) break;
  }
  if (uniqueKeys.length === 0) return;

  try {
    for (let i = 0; i < uniqueKeys.length; i += ASSET_BATCH_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + ASSET_BATCH_CHUNK_SIZE);
      const stmts = chunk.map(key =>
        env.DB.prepare("INSERT OR IGNORE INTO share_assets (short_id, r2_key) VALUES (?, ?)").bind(shortId, key)
      );
      if (typeof env.DB.batch === "function") {
        await env.DB.batch(stmts);
      } else {
        for (const stmt of stmts) await stmt.run();
      }
    }
  } catch (err) {
    if (isMissingTableError(err)) return;
    throw err;
  }
}

/**
 * 清理分享关联的 R2 `images/*` 资产：
 * 1. 查出该分享在 `share_assets` 中的候选 `r2_key`
 * 2. 删除该分享在 `share_assets` 中的关联记录
 * 3. 检查是否仍有其他分享引用同一 `r2_key`
 * 4. 仅删除已无任何分享引用的 `images/*` R2 对象（`Promise.allSettled`）
 * 若未迁移旧库缺失 `share_assets` 表，静默降级返回空结果，不阻断分享删除。
 */
export async function cleanupShareAssets(env, shortId) {
  if (!env?.DB || !shortId) return { deleted: [], retained: [] };

  let candidates;
  try {
    const res = await env.DB.prepare("SELECT r2_key FROM share_assets WHERE short_id = ?").bind(shortId).all();
    const rows = res && Array.isArray(res.results) ? res.results : [];
    candidates = Array.from(new Set(
      rows.map(r => r && r.r2_key).filter(k => typeof k === "string" && k.startsWith("images/"))
    ));
    if (candidates.length === 0) return { deleted: [], retained: [] };

    await env.DB.prepare("DELETE FROM share_assets WHERE short_id = ?").bind(shortId).run();

    const stillReferenced = new Set();
    for (let i = 0; i < candidates.length; i += ASSET_BATCH_CHUNK_SIZE) {
      const chunk = candidates.slice(i, i + ASSET_BATCH_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const refRes = await env.DB.prepare(
        `SELECT DISTINCT r2_key FROM share_assets WHERE r2_key IN (${placeholders})`
      ).bind(...chunk).all();
      const refRows = refRes && Array.isArray(refRes.results) ? refRes.results : [];
      for (const row of refRows) {
        if (row && typeof row.r2_key === "string") stillReferenced.add(row.r2_key);
      }
    }

    const toDelete = [];
    const retained = [];
    for (const key of candidates) {
      if (stillReferenced.has(key)) retained.push(key);
      else toDelete.push(key);
    }

    if (toDelete.length > 0 && env.SHARE_BUCKET) {
      await Promise.allSettled(toDelete.map(key => env.SHARE_BUCKET.delete(key)));
    }
    return { deleted: toDelete, retained };
  } catch (err) {
    if (isMissingTableError(err)) return { deleted: [], retained: [] };
    throw err;
  }
}

export async function handleAssetView(pathname, env, request) {
  try {
    // Extract the asset identifier: /assets/abc123.jpg -> images/abc123.jpg
    const assetFile = pathname.slice("/assets/".length);

    if (!assetFile || !VALID_ASSET_FILE_RE.test(assetFile)) {
      return new Response("Bad Request", { status: 400 });
    }

    const key = `images/${assetFile}`;
    const object = await env.SHARE_BUCKET.get(key);

    if (!object) {
      return new Response("Not Found", { status: 404 });
    }

    return new Response(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType || "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        // 沙箱隔离：<img> 嵌入展示完全不受影响；直接打开 SVG 链接时彻底禁止脚本执行且剥离同源权限
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        ...corsHeaders()
      }
    });

  } catch (error) {
    console.error("Asset view error:", error);
    return new Response("Internal Error", { status: 500 });
  }
}
