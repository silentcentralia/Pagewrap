/**
 * Cloudflare Worker 入口（v2 单人版）
 *
 * 双域名彻底隔离（互不跨域 302）：
 * - 账户域（ACCOUNT_HOST）：仅服务 /（302 -> /app）、/app、/login、/privacy、/robots.txt、
 *   /api/login、/api/logout、/api/upload、/api/me/shares、/api/me/shares/:id；其余一律 404。
 * - 内容域（CONTENT_HOST）：仅服务 /{合法 shortId}、/privacy、/robots.txt；其余一律 404。
 * - 本地开发模式（DEV_MODE=true 或 localhost/127.0.0.1/[::1]/*.workers.dev）：单域同时提供全部接口与分享查看。
 */

import {
  corsHeaders,
  contentSecurityHeaders,
  getDomainConfig,
  isValidId,
  jsonResponse,
  normalizeHost
} from "./util.js";
import { handleLogin, handleLogout } from "./auth.js";
import { handleUpload, handleMyShares, handleDeleteMyShare, handleView } from "./share.js";
import { handlePage } from "./pages.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const domainCfg = getDomainConfig(request, env);
    if (domainCfg.error) {
      return jsonResponse({ error: "服务端域名隔离配置错误，请检查 ACCOUNT_HOST 与 CONTENT_HOST" }, 500);
    }

    const path = url.pathname;
    const reqHost = normalizeHost(url.hostname);

    // ---- 生产双域隔离模式 ----
    if (domainCfg.isolated) {
      if (reqHost === domainCfg.contentHost) {
        return handleContentHost(request, env, path);
      }
      if (reqHost === domainCfg.accountHost) {
        return handleAccountHost(request, env, path, { allowViewFallback: false });
      }
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }
      });
    }

    // ---- 本地开发 / 未启用双域拆分模式 ----
    return handleAccountHost(request, env, path, { allowViewFallback: true });
  }
};

async function handleContentHost(request, env, path) {
  if (path === "/robots.txt" && request.method === "GET") {
    return withContentHeaders(handleRobotsTxt(true), { noindex: false, isSharePage: false });
  }
  if (path === "/privacy" && request.method === "GET") {
    return withContentHeaders(handlePage("/privacy", env), { noindex: false, isSharePage: false });
  }
  const shortId = path.slice(1);
  if (shortId && isValidId(shortId) && request.method === "GET") {
    const resp = await handleView(shortId, env);
    return withContentHeaders(resp, { noindex: true, isSharePage: resp.status === 200 });
  }
  return withContentHeaders(new Response("Not Found", { status: 404 }), { noindex: true, isSharePage: false });
}

async function handleAccountHost(request, env, path, { allowViewFallback }) {
  if (path === "/robots.txt" && request.method === "GET") return handleRobotsTxt(false);

  if (path === "/" && request.method === "GET") {
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/app",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      }
    });
  }

  if (path === "/api/login" && request.method === "POST") return handleLogin(request, env);
  if (path === "/api/logout" && request.method === "POST") return handleLogout(request, env);
  if (path === "/api/upload" && request.method === "POST") return handleUpload(request, env);
  if (path === "/api/me/shares" && request.method === "GET") return handleMyShares(request, env);
  if (path.startsWith("/api/me/shares/") && request.method === "DELETE") {
    return handleDeleteMyShare(request, env, path.slice("/api/me/shares/".length));
  }

  if ((path === "/login" || path === "/app" || path === "/privacy") && request.method === "GET") {
    return handlePage(path, env);
  }

  if (path === "/api" || path.startsWith("/api/")) {
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // 非隔离模式（本地开发 / workers.dev）允许同域直接查看 /{shortId}，并同样施加严格 CSP
  if (allowViewFallback && request.method === "GET") {
    const shortId = path.slice(1);
    if (shortId && isValidId(shortId)) {
      const resp = await handleView(shortId, env);
      return withContentHeaders(resp, { noindex: false, isSharePage: resp.status === 200 });
    }
  }

  return new Response("Not Found", {
    status: 404,
    headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }
  });
}

/**
 * 附加内容域安全头，保持 resp.body 原始流式转发（零缓冲）。
 */
function withContentHeaders(resp, { noindex = true, isSharePage = false } = {}) {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(contentSecurityHeaders({ noindex, isSharePage }))) {
    headers.set(k, v);
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers
  });
}

function handleRobotsTxt(isContentHost) {
  const body = isContentHost
    ? "User-agent: *\nAllow: /privacy\nDisallow: /\n"
    : "User-agent: *\nAllow: /privacy\nDisallow: /app\nDisallow: /login\nDisallow: /api/\n";
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff"
    }
  });
}
