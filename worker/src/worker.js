import { corsHeaders, accountOrigin, contentOrigin, contentSecurityHeaders, isLocalRequest, isValidId } from "./util.js";
import { handleHomePage, handleShare, handleUpload, handleView, handleMyShares, handleDeleteMyShare } from "./share.js";
import { handleUploadAsset, handleAssetView } from "./assets.js";
import { handleRegister, handleLogin, handleLogout } from "./auth.js";
import { handleAdminUsers, handleAdminUserAction, handleAdminShares, handleAdminDeleteShare, handleAdminMigrateShares } from "./admin.js";
import { handleGetSettings, handlePutSettings, handleLlmTest } from "./settings.js";
import { handleSummarize } from "./summarize.js";
import { handlePage } from "./pages.js";

/**
 * 内容域隔离（F43）——路由分两层（域角色见 wrangler [vars]）：
 *
 *  账户域（ACCOUNT_HOST，生产 account.example.com）：/api、/app、/admin、/login、/register、/settings、/。
 *  内容域（CONTENT_HOST，生产 share.example.com）：分享查看 /{shortId} 与 /assets/*（+ /privacy、/robots.txt）。
 *
 * 目的：用户上传/抓取的 HTML（wrapped 通道原样流式返回，服务端不做消毒）与账户界面的
 * localStorage token 必须不同源。
 *
 * 跨域跳转（两边都是 302，历史链接与老书签都不失效）：
 *  - 账户域上的短链接 / 资产 URL → 内容域（分享内容一律在内容域渲染）
 *  - 内容域上的账户页面（/、/app、/login、/admin、/register、/settings）→ 账户域
 * 内容域的 /api/* 仍返回 404（不给接口调用留「跟重定向」的坑），其余未知路径 404。
 * 内容域响应加 nosniff/no-referrer/noindex 并 robots 禁爬（页面克隆类工具的反滥用对冲）。
 */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
    const path = url.pathname;

    const contentHost = String(env.CONTENT_HOST || "").trim().toLowerCase();
    // 隔离只在生产（https + 非 localhost/workers.dev）生效——wrangler dev 会把 url 重写成
    // 第一条 custom domain 路由，必须靠协议区分（见 util.js isLocalRequest）
    const isolated = Boolean(contentHost) && !isLocalRequest(request);

    // ---- 内容域：只有分享查看与静态资产 ----
    if (isolated && url.hostname.toLowerCase() === contentHost) {
      // 隐私政策页在两个域都可达（分享页信息栏用相对链接 /privacy）且不 noindex——
      // 商店要求政策 URL 可公开访问、可被索引
      return withContentHeaders(await handleContentRequest(request, env, path), { noindex: path !== "/privacy" });
    }

    // ---- 账户域（含本地开发/预览）----
    if (path === "/robots.txt" && request.method === "GET") return handleRobotsTxt(false);

    if (path === "/" && request.method === "GET") return handleHomePage();
    if (path === "/api/register" && request.method === "POST") return handleRegister(request, env);
    if (path === "/api/login" && request.method === "POST") return handleLogin(request, env);
    if (path === "/api/logout" && request.method === "POST") return handleLogout(request, env);
    if (path === "/api/share" && request.method === "POST") return handleShare(request, env);
    if (path === "/api/upload" && request.method === "POST") return handleUpload(request, env);
    if (path === "/api/upload-asset" && request.method === "POST") return handleUploadAsset(request, env);
    if (path === "/api/me/shares" && request.method === "GET") return handleMyShares(request, env);
    if (path.startsWith("/api/me/shares/") && request.method === "DELETE")
      return handleDeleteMyShare(request, env, path.slice("/api/me/shares/".length));
    if (path === "/api/admin/users" && request.method === "GET") return handleAdminUsers(request, env);
    if (path.startsWith("/api/admin/users/") && request.method === "POST") {
      const [userId, action] = path.slice("/api/admin/users/".length).split("/");
      return handleAdminUserAction(request, env, userId, action);
    }
    if (path === "/api/admin/shares" && request.method === "GET") return handleAdminShares(request, env);
    if (path.startsWith("/api/admin/shares/") && request.method === "DELETE")
      return handleAdminDeleteShare(request, env, path.slice("/api/admin/shares/".length));
    if (path === "/api/admin/migrate-shares" && request.method === "POST") return handleAdminMigrateShares(request, env);
    if (path === "/api/me/settings" && request.method === "GET") return handleGetSettings(request, env);
    if (path === "/api/me/settings" && request.method === "PUT") return handlePutSettings(request, env);
    if (path === "/api/me/llm-test" && request.method === "POST") return handleLlmTest(request, env);
    if (path === "/api/summarize" && request.method === "POST") return handleSummarize(request, env);
    if (["/register", "/login", "/admin", "/app", "/settings", "/privacy"].includes(path) && request.method === "GET")
      return handlePage(path, env);

    // 资产：隔离生效时账户域一律 302 到内容域（旧分享 HTML 里存的是账户域绝对资产 URL，
    // 图片跟随重定向照常显示，同时避免 SVG 等用户资产在账户域被当作文档执行）。
    if (path.startsWith("/assets/")) {
      if (isolated) return redirectToContent(request, env, path);
      return handleAssetView(path, env, request);
    }

    // API 命名空间密封：未匹配的 /api/* 一律 404，不落入短 ID 路由（如已移除的 /api/list）
    if (path === "/api" || path.startsWith("/api/")) return new Response("Not Found", { status: 404 });

    const shortId = path.slice(1);
    if (shortId && request.method === "GET") {
      if (isolated) return redirectToContent(request, env, path);
      return handleView(shortId, env, request);
    }
    return new Response("Not Found", { status: 404 });
  }
};

/** 账户域上可被 302 回跳的页面路径（浏览器可见页面；/api/* 不在此列，保持 404） */
const ACCOUNT_PAGE_PATHS = new Set(["/", "/app", "/admin", "/login", "/register", "/settings"]);

/**
 * 内容域：只服务分享查看 /{shortId}、/assets/*、/privacy、/robots.txt。
 * 账户页面路径 302 回账户域（对老书签与「serverUrl 仍填旧地址」的扩展配置友好）；
 * /api/* 与其余未知路径一律 404（隔离边界明确）。
 */
async function handleContentRequest(request, env, path) {
  if (path === "/robots.txt" && request.method === "GET") return handleRobotsTxt(true);
  if (path === "/privacy" && request.method === "GET") return handlePage("/privacy", env);
  if (path.startsWith("/assets/")) return handleAssetView(path, env, request);
  if (request.method === "GET" && ACCOUNT_PAGE_PATHS.has(path)) {
    return Response.redirect(`${accountOrigin(request, env)}${path}`, 302);
  }

  // 必须形如合法短 ID（10-14 位 URL 安全字符）——否则 /app、/admin 这类保留字会被当成短 ID
  // 走进 handleView 拿 400，而不是应有的 404（隔离边界要明确是 404）
  const shortId = path.slice(1);
  if (shortId && isValidId(shortId) && request.method === "GET") return handleView(shortId, env, request);
  return new Response("Not Found", { status: 404 });
}

/** 302 到内容域（保留路径；仅 GET 调用点使用）。 */
function redirectToContent(request, env, path) {
  return Response.redirect(`${contentOrigin(request, env)}${path}`, 302);
}

/**
 * 内容域响应统一补安全头。
 * 用 `new Response(resp.body, resp)` 复制而非改写 headers——wrapped 分享可达 50MB，
 * 必须保持流式（resp.body 直接转发，不缓冲）。
 */
function withContentHeaders(resp, { noindex = true } = {}) {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(contentSecurityHeaders({ noindex }))) headers.set(k, v);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers
  });
}

function handleRobotsTxt(isContentHost) {
  const body = isContentHost
    ? "User-agent: *\nAllow: /privacy\nDisallow: /\n"
    : "User-agent: *\nAllow: /privacy\nDisallow: /app\nDisallow: /admin\nDisallow: /api/\nDisallow: /login\nDisallow: /register\nDisallow: /settings\n";
  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" }
  });
}
