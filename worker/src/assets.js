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
