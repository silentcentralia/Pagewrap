/**
 * 工具函数 - 通用响应、ID 生成、域名隔离配置与安全响应头（v2 单人版）
 */

export const SHARE_PAGE_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
  "img-src data: https: blob:; font-src data:; media-src data: https: blob:; " +
  "frame-src 'self' data: https:; object-src 'none'; base-uri 'none'; form-action 'none'";

/**
 * 生成唯一短 ID（12 位 URL 安全无歧义字符）
 */
export function generateUniqueId(length = 12) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);

  let id = "";
  for (let i = 0; i < length; i++) {
    id += chars[randomValues[i] % chars.length];
  }
  return id;
}

/**
 * 验证短 ID 格式（10-14 位 URL 安全字符）
 */
export function isValidId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{10,14}$/.test(id);
}

/**
 * HTML 实体转义（含单引号）
 */
export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * API CORS 响应头：不开启 Access-Control-Allow-Credentials，确保浏览器不会携带 Cookie 跨源访问 API。
 */
export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With"
  };
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...corsHeaders(),
      ...extraHeaders
    }
  });
}

export function normalizeHost(hostname) {
  return String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * 显式本地/预览主机名判定（不再用 protocol !== "https:" 放行，避免生产明文 HTTP 绕过隔离）。
 */
export function isDevHost(hostname) {
  const h = normalizeHost(hostname).replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "0.0.0.0" || h === "::1" || h.endsWith(".workers.dev");
}

export function isDevModeEnabled(env) {
  const flag = String((env && env.DEV_MODE) || "").trim().toLowerCase();
  return flag === "true" || flag === "1";
}

/**
 * 非生产本地开发判定：仅认显式 DEV_MODE=true 开关或本地/workers.dev 主机名。
 */
export function isLocalRequest(request, env = null) {
  if (isDevModeEnabled(env)) return true;
  const u = new URL(request.url);
  return isDevHost(u.hostname);
}

/**
 * 解析双域名隔离配置：
 * - 本地开发模式：不启用双域隔离；
 * - 生产模式：ACCOUNT_HOST 与 CONTENT_HOST 必须同时配齐且互不相同，
 *   漏配其一或配成相同时返回 error（由路由层显式返回 500，避免静默失配或死循环）。
 */
export function getDomainConfig(request, env) {
  if (isLocalRequest(request, env)) {
    return { isolated: false, error: null, accountHost: "", contentHost: "" };
  }
  const accountHost = normalizeHost(env && env.ACCOUNT_HOST);
  const contentHost = normalizeHost(env && env.CONTENT_HOST);
  if (!accountHost && !contentHost) {
    return { isolated: false, error: null, accountHost: "", contentHost: "" };
  }
  if (!accountHost || !contentHost || accountHost === contentHost) {
    return {
      isolated: false,
      error: "ACCOUNT_HOST and CONTENT_HOST must both be configured and distinct",
      accountHost,
      contentHost
    };
  }
  return { isolated: true, error: null, accountHost, contentHost };
}

/**
 * 分享链接使用的内容域 origin（无尾部斜杠）。
 */
export function contentOrigin(request, env) {
  const origin = new URL(request.url).origin;
  if (isLocalRequest(request, env)) return origin;
  const host = normalizeHost(env && env.CONTENT_HOST);
  return host ? `https://${host}` : origin;
}

/**
 * 账户管理域 origin（无尾部斜杠）。
 */
export function accountOrigin(request, env) {
  const origin = new URL(request.url).origin;
  if (isLocalRequest(request, env)) return origin;
  const host = normalizeHost(env && env.ACCOUNT_HOST);
  return host ? `https://${host}` : origin;
}

/**
 * 内容域安全响应头：分享页启用 script-src 'none' 严格 CSP，阻断被抓网页中的任意脚本执行。
 */
export function contentSecurityHeaders({ noindex = true, isSharePage = false } = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
  if (noindex) headers["X-Robots-Tag"] = "noindex, nofollow";
  if (isSharePage) headers["Content-Security-Policy"] = SHARE_PAGE_CSP;
  return headers;
}

export function staticErrorHeaders() {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
}

export function htmlError(message, title = "出错了") {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f7fa; color: #1f2329; }
    .box { background: #fff; padding: 36px 40px; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,.08); text-align: center; max-width: 420px; }
    h1 { font-size: 20px; margin: 0 0 10px; color: #b91c1c; }
    p { margin: 0; color: #4e5969; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

export function htmlNotFound() {
  return htmlError("该分享链接不存在或已被删除", "页面未找到");
}
