/**
 * 单管理员认证、会话与登录防爆破（v2 单人版）
 *
 * 鉴权分轨策略：
 * - Web 管理页（/login、/app）：仅下发 HttpOnly; SameSite=Strict Cookie，不回传明文 token；
 *   所有走 Cookie 的 API 请求强校验 Origin === accountOrigin、Sec-Fetch-Site === 'same-origin'
 *   与自定义请求头 X-Requested-With: 1，防止同主域下 share 子域发起同站 CSRF。
 * - 浏览器扩展：POST /api/login 传 { password, mode: 'token' } 获取独立 Bearer Token；
 *   POST /api/upload 仅认 Bearer Token，彻底隔绝 multipart/form-data 简单请求 CSRF。
 * - 单管理员密码直接来自 env.ADMIN_PASSWORD，恒时哈希比对；会话绑定密码指纹 pwd_epoch，
 *   更换 ADMIN_PASSWORD 后所有历史会话自动失效。
 */

import { accountOrigin, isDevHost, isLocalRequest, jsonResponse } from "./util.js";

export const SESSION_COOKIE_NAME = "ws_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const MAX_PASSWORD_LENGTH = 128;

// 登录防爆破：仅按客户端 IP 限流（避免外部攻击锁死管理员自己的网络）
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function isAuthConfigured(env) {
  return Boolean(
    env &&
    env.DB &&
    typeof env.ADMIN_PASSWORD === "string" &&
    env.ADMIN_PASSWORD.length > 0
  );
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Bytes(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return new Uint8Array(digest);
}

export async function sha256Hex(text) {
  return toHex(await sha256Bytes(text));
}

function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * 密码指纹（写入 sessions.pwd_epoch）：更换 env.ADMIN_PASSWORD 后旧会话自动失效。
 */
export async function computePasswordEpoch(adminPassword) {
  const hex = await sha256Hex("pagewrap-v2-epoch:" + String(adminPassword));
  return hex.slice(0, 32);
}

/**
 * 恒时密码校验：先对输入与配置密码做同域 SHA-256（定长 32 字节），再按位恒时比较，
 * 避免长度泄漏、明文时序侧信道以及 PBKDF2 在免费版 Worker 触发 10ms CPU 墙。
 */
export async function verifyAdminPassword(input, expected) {
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_PASSWORD_LENGTH) return false;
  if (typeof expected !== "string" || expected.length === 0) return false;
  const [a, b] = await Promise.all([
    sha256Bytes("pagewrap-v2-pwd:" + input),
    sha256Bytes("pagewrap-v2-pwd:" + expected)
  ]);
  return timingSafeEqualBytes(a, b);
}

/**
 * 纯函数：判断失败计数记录是否命中锁定（fail-open 避免畸形时间误锁管理员）。
 */
export function isThrottled(row, nowMs, maxAttempts) {
  if (!row) return false;
  if (Number(row.count) < maxAttempts) return false;
  const expires = Date.parse(row.expires_at);
  if (Number.isNaN(expires)) return false;
  return nowMs < expires;
}

function clientIp(request) {
  return (request.headers.get("cf-connecting-ip") || "local").trim() || "local";
}

function getLoginThrottle(env) {
  return {
    maxAttempts: Number(env && env.MAX_LOGIN_ATTEMPTS) || LOGIN_MAX_ATTEMPTS,
    windowMs: Number(env && env.LOGIN_WINDOW_MS) || LOGIN_WINDOW_MS
  };
}

async function checkThrottled(env, key, throttle) {
  const row = await env.DB.prepare("SELECT count, expires_at FROM login_attempts WHERE key = ?").bind(key).first();
  return isThrottled(row, Date.now(), throttle.maxAttempts);
}

async function recordFailedAttempt(env, key, throttle) {
  const now = Date.now();
  const expiresAt = new Date(now + throttle.windowMs).toISOString();
  const nowIso = new Date(now).toISOString();
  await env.DB.prepare(
    `INSERT INTO login_attempts (key, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
       expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END`
  ).bind(key, expiresAt, nowIso, nowIso).run();
}

async function clearAttempts(env, key) {
  await env.DB.prepare("DELETE FROM login_attempts WHERE key = ?").bind(key).run();
}

/**
 * 顺带清理过期的 sessions 与 login_attempts，防止单人长期运行后 D1 积压脏数据。
 */
export async function cleanupExpiredAuthRecords(env, nowIso = new Date().toISOString()) {
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(nowIso).run();
    await env.DB.prepare("DELETE FROM login_attempts WHERE expires_at <= ?").bind(nowIso).run();
  } catch {
    // 清理失败不阻断登录/登出主流程
  }
}

export function parseCookie(cookieHeader, name) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return part.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

function shouldSetSecureCookie(request, env) {
  if (!isLocalRequest(request, env)) return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}

export function buildSessionCookie(token, { secure = true, maxAge = SESSION_TTL_SECONDS } = {}) {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function buildClearSessionCookie({ secure = true } = {}) {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
}

/**
 * Cookie 请求严格同源校验（防同主域下 share 子域发起同站 CSRF）：
 * 1) 必须带自定义头 X-Requested-With: 1（HTML <form> 与简单导航无法附加，跨源必走预检）；
 * 2) 若浏览器携带 Sec-Fetch-Site，必须严格等于 same-origin（明确拒绝 same-site）；
 * 3) 若携带 Origin，必须严格等于预期账户域 origin；对非 GET/HEAD 请求，Origin 与 Sec-Fetch-Site 至少具备其一。
 */
export function isSameOriginCookieRequest(request, env) {
  if (request.headers.get("X-Requested-With") !== "1") return false;
  const secFetchSite = (request.headers.get("Sec-Fetch-Site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;

  const expectedOrigin = accountOrigin(request, env).toLowerCase();
  const origin = (request.headers.get("Origin") || "").trim().toLowerCase();
  if (origin) {
    if (origin === expectedOrigin) return true;
    // wrangler dev 可能将 request.url 重写为 custom domain，而浏览器 Origin 仍为 http://localhost:PORT
    if (isLocalRequest(request, env)) {
      try {
        const u = new URL(origin);
        return isDevHost(u.hostname);
      } catch {
        return false;
      }
    }
    return false;
  }

  const method = (request.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return secFetchSite === "same-origin";
  }
  return true;
}

function generateSessionToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export async function issueSession(env) {
  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);
  const pwdEpoch = await computePasswordEpoch(env.ADMIN_PASSWORD);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, pwd_epoch, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, pwdEpoch, expiresAt).run();
  return token;
}

async function lookupValidSession(env, rawToken) {
  if (typeof rawToken !== "string" || !rawToken) return null;
  const [tokenHash, pwdEpoch] = await Promise.all([
    sha256Hex(rawToken),
    computePasswordEpoch(env.ADMIN_PASSWORD)
  ]);
  const nowIso = new Date().toISOString();
  const row = await env.DB.prepare(
    "SELECT token_hash, expires_at FROM sessions WHERE token_hash = ? AND pwd_epoch = ? AND expires_at > ?"
  ).bind(tokenHash, pwdEpoch, nowIso).first();
  if (!row) return null;
  return { tokenHash, expiresAt: row.expires_at };
}

/**
 * 统一鉴权门控：
 * - POST /api/upload 传 { allowCookie: false, allowBearer: true }（仅认扩展 Bearer Token）
 * - /api/me/shares 与 DELETE /api/me/shares/:id 传 { allowCookie: true, allowBearer: true }
 */
export async function requireAuth(request, env, { allowCookie = true, allowBearer = true } = {}) {
  if (!isAuthConfigured(env)) {
    return {
      ok: false,
      response: jsonResponse({ error: "服务认证未配置完成（请配置 DB 与 ADMIN_PASSWORD）" }, 503)
    };
  }

  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader) {
    if (!allowBearer) {
      return { ok: false, response: jsonResponse({ error: "此接口不支持该认证方式" }, 401) };
    }
    const m = authHeader.match(/^Bearer\s+(.+)$/);
    if (!m) {
      return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
    }
    const session = await lookupValidSession(env, m[1].trim());
    if (!session) {
      return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
    }
    return { ok: true, authType: "bearer", tokenHash: session.tokenHash };
  }

  if (allowCookie) {
    const cookieToken = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
    if (cookieToken) {
      if (!isSameOriginCookieRequest(request, env)) {
        return { ok: false, response: jsonResponse({ error: "跨站请求被拒绝" }, 403) };
      }
      const session = await lookupValidSession(env, cookieToken);
      if (!session) {
        return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
      }
      return { ok: true, authType: "cookie", tokenHash: session.tokenHash };
    }
  }

  return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
}

export async function handleLogin(request, env) {
  if (!isAuthConfigured(env)) {
    return jsonResponse({ error: "服务认证未配置完成（请配置 DB 与 ADMIN_PASSWORD）" }, 503);
  }

  let data;
  try {
    data = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const mode = data.mode === undefined ? "cookie" : data.mode;
  if (mode !== "cookie" && mode !== "token") {
    return jsonResponse({ error: "Invalid login mode" }, 400);
  }
  if (mode === "cookie" && !isSameOriginCookieRequest(request, env)) {
    return jsonResponse({ error: "跨站请求被拒绝" }, 403);
  }

  const throttle = getLoginThrottle(env);
  const ipKey = `ip:${clientIp(request)}`;
  if (await checkThrottled(env, ipKey, throttle)) {
    return jsonResponse({ error: "尝试次数过多，请稍后再试" }, 429);
  }

  const ok = await verifyAdminPassword(data.password, env.ADMIN_PASSWORD);
  if (!ok) {
    await recordFailedAttempt(env, ipKey, throttle);
    return jsonResponse({ error: "密码错误" }, 401);
  }

  await clearAttempts(env, ipKey);
  await cleanupExpiredAuthRecords(env);
  const token = await issueSession(env);

  if (mode === "cookie") {
    const cookie = buildSessionCookie(token, { secure: shouldSetSecureCookie(request, env) });
    return jsonResponse({ success: true }, 200, { "Set-Cookie": cookie });
  }
  return jsonResponse({ success: true, token });
}

export async function handleLogout(request, env) {
  if (!isAuthConfigured(env)) {
    return jsonResponse({ error: "服务认证未配置完成（请配置 DB 与 ADMIN_PASSWORD）" }, 503);
  }

  const authHeader = request.headers.get("Authorization") || "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/);
  if (bearerMatch) {
    const tokenHash = await sha256Hex(bearerMatch[1].trim());
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    await cleanupExpiredAuthRecords(env);
    return jsonResponse({ success: true });
  }

  const cookieToken = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken) {
    if (!isSameOriginCookieRequest(request, env)) {
      return jsonResponse({ error: "跨站请求被拒绝" }, 403);
    }
    const tokenHash = await sha256Hex(cookieToken);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    await cleanupExpiredAuthRecords(env);
    const clearCookie = buildClearSessionCookie({ secure: shouldSetSecureCookie(request, env) });
    return jsonResponse({ success: true }, 200, { "Set-Cookie": clearCookie });
  }

  return jsonResponse({ success: true });
}
