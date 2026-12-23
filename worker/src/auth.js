import { jsonResponse } from "./util.js";

/** 多用户模式判定：D1 binding 与 admin 凭据三者齐备才启用 */
export function isMultiUserEnabled(env) {
  return Boolean(env && env.DB && env.ADMIN_USERNAME && env.ADMIN_PASSWORD);
}

/** 开放模式（无登录）必须显式声明 ALLOW_OPEN_MODE=true|1，默认 fail-closed 防止漏配 ADMIN_PASSWORD 敞开大门 */
export function isOpenModeAllowed(env) {
  const flag = String((env && env.ALLOW_OPEN_MODE) || "").trim().toLowerCase();
  return flag === "true" || flag === "1";
}

/**
 * 写接口统一鉴权门控（/api/share、/api/upload、/api/upload-asset）：
 * - 多用户模式齐备 → 强制 requireUser
 * - 显式 ALLOW_OPEN_MODE=true → 放行且 userId=null
 * - 其余（例如漏配 ADMIN_PASSWORD 或 DB）→ fail-closed 返回 503 拒绝写入
 */
export async function requireWriteAccess(request, env) {
  if (isMultiUserEnabled(env)) {
    const gate = await requireUser(request, env);
    if (!gate.ok) return gate;
    return { ok: true, userId: gate.user.id };
  }
  if (isOpenModeAllowed(env)) {
    return { ok: true, userId: null };
  }
  return {
    ok: false,
    response: jsonResponse(
      { error: "服务认证未配置完成，已拒绝写入（请配置 DB/ADMIN_USERNAME/ADMIN_PASSWORD，或显式设置 ALLOW_OPEN_MODE=true）" },
      503
    )
  };
}

const PBKDF2_ITERATIONS = 100000;
const MAX_PASSWORD_LENGTH = 128;

// Isolate 级短 TTL 会话令牌缓存：消除多图上传时每张图重复打 D1 JOIN；
// 按 env.DB 实例隔离（WeakMap），独立测试与 GC 自动回收互不串扰。
export const TOKEN_CACHE_TTL_MS = 30_000;
export const TOKEN_CACHE_MAX_ENTRIES = 200;
const tokenCacheByDb = new WeakMap();

function getDbTokenCache(env, create = false) {
  const db = env && env.DB;
  if (!db || (typeof db !== "object" && typeof db !== "function")) return null;
  let cache = tokenCacheByDb.get(db);
  if (!cache && create) {
    cache = new Map();
    tokenCacheByDb.set(db, cache);
  }
  return cache || null;
}

export function invalidateTokenCache(env, tokenHash) {
  if (!tokenHash) return;
  const cache = getDbTokenCache(env, false);
  if (cache) cache.delete(tokenHash);
}

export function invalidateUserTokenCache(env, userId) {
  if (userId == null) return;
  const cache = getDbTokenCache(env, false);
  if (!cache) return;
  const targetId = String(userId);
  for (const [tokenHash, entry] of cache) {
    if (String(entry.user.id) === targetId) {
      cache.delete(tokenHash);
    }
  }
}

// 登录防爆破：默认 15 分钟窗口内同一维度最多 5 次失败（env 可覆盖）
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
// 注册防刷：默认 1 小时内同一 IP 最多 5 次注册尝试（env 可覆盖）
export const REGISTER_MAX_ATTEMPTS = 5;
export const REGISTER_WINDOW_MS = 60 * 60 * 1000;

/**
 * 纯函数：判断一条失败计数记录是否命中锁定。
 * @param {object|null|undefined} row D1 行 { count, expires_at }
 * @param {number} nowMs 当前毫秒时间戳
 * @param {number} maxAttempts 阈值
 * @returns {boolean}
 * fail-open：记录缺失或 expires_at 无法解析时放行（宁可用性受损，不误锁合法用户）
 */
export function isThrottled(row, nowMs, maxAttempts) {
  if (!row) return false;
  if (Number(row.count) < maxAttempts) return false;
  const expires = Date.parse(row.expires_at);
  if (Number.isNaN(expires)) return false;
  return nowMs < expires;
}

/** 客户端 IP：优先 CF 头（生产），本地/无头回退 "local" */
function clientIp(request) {
  return (request.headers.get("cf-connecting-ip") || "local").trim() || "local";
}

function attemptKey(kind, id) {
  return `${kind}:${id}`;
}

function getLoginThrottle(env) {
  return {
    maxAttempts: Number(env.MAX_LOGIN_ATTEMPTS) || LOGIN_MAX_ATTEMPTS,
    windowMs: Number(env.LOGIN_WINDOW_MS) || LOGIN_WINDOW_MS,
  };
}

function getRegisterThrottle(env) {
  return {
    maxAttempts: Number(env.MAX_REGISTER_ATTEMPTS) || REGISTER_MAX_ATTEMPTS,
    windowMs: Number(env.REGISTER_WINDOW_MS) || REGISTER_WINDOW_MS,
  };
}

async function checkThrottled(env, key, throttle) {
  const row = await env.DB.prepare("SELECT count, expires_at FROM login_attempts WHERE key = ?").bind(key).first();
  return isThrottled(row, Date.now(), throttle.maxAttempts);
}

/** 原子记录一次失败：窗口内计数 +1，过期则重置为 1 并刷新窗口（单条 UPSERT，无竞态） */
async function recordFailedAttempt(env, key, throttle) {
  const expiresAt = new Date(Date.now() + throttle.windowMs).toISOString();
  const nowIso = new Date().toISOString();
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

export function isValidUsername(username) {
  return typeof username === "string" && /^[A-Za-z0-9_-]{3,32}$/.test(username);
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  return new Uint8Array(hex.match(/.{2}/g).map(b => parseInt(b, 16)));
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return toHex(new Uint8Array(digest));
}

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" }, key, 256);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt);
  return `${toHex(salt)}:${toHex(new Uint8Array(bits))}`;
}

function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(password, stored) {
  if (typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) return false;
  const parts = (stored || "").split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const salt = fromHex(parts[0]);
  const expected = fromHex(parts[1]);
  if (!salt || !expected) return false;
  const bits = await pbkdf2(password, salt);
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}

/** admin 播种：多用户模式下若 D1 无 admin 则用 env 凭据创建 */
export async function ensureAdminSeeded(env) {
  if (!isMultiUserEnabled(env)) return;
  const row = await env.DB.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first();
  if (row) return;
  const hash = await hashPassword(env.ADMIN_PASSWORD);
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO users (username, password_hash, role, status, created_at, approved_at) VALUES (?, ?, 'admin', 'approved', ?, ?)"
  ).bind(env.ADMIN_USERNAME, hash, now, now).run();
}

export async function issueSession(env, userId) {
  const token = crypto.randomUUID();
  const tokenHash = await sha256Hex(token);
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, userId, expires).run();
  return token;
}

export async function lookupUserByToken(request, env) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer (.+)$/);
  if (!m) return null;
  const tokenHash = await sha256Hex(m[1]);
  const now = Date.now();
  const cache = getDbTokenCache(env, true);
  if (cache) {
    const cached = cache.get(tokenHash);
    if (cached) {
      if (now < cached.cachedUntil) {
        return { ...cached.user };
      }
      cache.delete(tokenHash);
    }
  }

  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.role, u.status, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(tokenHash, new Date(now).toISOString()).first();
  if (!row) return null;

  const user = {
    id: row.id,
    username: row.username,
    role: row.role,
    status: row.status
  };

  if (cache && user.status === "approved") {
    const expMs = row.expires_at ? Date.parse(row.expires_at) : NaN;
    const cachedUntil = Number.isFinite(expMs)
      ? Math.min(now + TOKEN_CACHE_TTL_MS, expMs)
      : now + TOKEN_CACHE_TTL_MS;
    if (cachedUntil > now) {
      if (cache.has(tokenHash)) {
        cache.delete(tokenHash);
      } else if (cache.size >= TOKEN_CACHE_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(tokenHash, { user, cachedUntil });
    }
  }

  return { ...user };
}

export async function requireUser(request, env) {
  const user = await lookupUserByToken(request, env);
  if (!user) return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
  if (user.status !== "approved") return { ok: false, response: jsonResponse({ error: "账号未启用" }, 403) };
  if (user.role !== "user") return { ok: false, response: jsonResponse({ error: "管理员账户不能使用扩展功能" }, 403) };
  return { ok: true, user };
}

export async function requireAdmin(request, env) {
  const user = await lookupUserByToken(request, env);
  if (!user) return { ok: false, response: jsonResponse({ error: "未登录或会话已过期" }, 401) };
  if (user.role !== "admin") return { ok: false, response: jsonResponse({ error: "需要管理员权限" }, 403) };
  return { ok: true, user };
}

export async function handleRegister(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const regThrottle = getRegisterThrottle(env);
  const regIpKey = attemptKey("reg", clientIp(request));
  if (await checkThrottled(env, regIpKey, regThrottle)) {
    return jsonResponse({ error: "注册请求过于频繁，请稍后再试" }, 429);
  }
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
  const { username, password } = data || {};
  if (!isValidUsername(username)) return jsonResponse({ error: "用户名需为 3-32 位字母、数字、下划线或连字符" }, 400);
  if (typeof password !== "string" || password.length < 6) return jsonResponse({ error: "密码至少 6 位" }, 400);
  if (password.length > MAX_PASSWORD_LENGTH) return jsonResponse({ error: `密码最多 ${MAX_PASSWORD_LENGTH} 位` }, 400);
  await recordFailedAttempt(env, regIpKey, regThrottle);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
  if (existing) return jsonResponse({ error: "用户名已被注册" }, 409);
  const hash = await hashPassword(password);
  await env.DB.prepare("INSERT INTO users (username, password_hash, role, status, created_at) VALUES (?, ?, 'user', 'pending', ?)")
    .bind(username, hash, new Date().toISOString()).run();
  return jsonResponse({ success: true, message: "注册成功，等待管理员审批" });
}

export async function handleLogin(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  await ensureAdminSeeded(env);
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
  const { username, password } = data || {};

  // 防爆破：按 ip_user（IP+用户名组合）+ ip 维度检查，任一命中锁定直接 429（不执行 PBKDF2）。
  // 不再使用全局 user:<username> 锁定，防止未认证攻击者从外部 IP 故意输错密码永久锁死管理员/合法用户（DoS）。
  const throttle = getLoginThrottle(env);
  const ip = clientIp(request);
  const ipUserKey = attemptKey("ip_user", `${ip}:${String(username || "").toLowerCase()}`);
  const ipKey = attemptKey("ip", ip);
  if ((await checkThrottled(env, ipUserKey, throttle)) || (await checkThrottled(env, ipKey, throttle))) {
    return jsonResponse({ error: "尝试次数过多，请稍后再试" }, 429);
  }

  const user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username || "").first();
  if (!user || !(await verifyPassword(typeof password === "string" ? password : "", user.password_hash))) {
    await recordFailedAttempt(env, ipUserKey, throttle);
    await recordFailedAttempt(env, ipKey, throttle);
    return jsonResponse({ error: "用户名或密码错误" }, 401);
  }
  if (user.status === "pending") return jsonResponse({ error: "账号待管理员审批" }, 403);
  if (user.status === "disabled") return jsonResponse({ error: "账号已被禁用" }, 403);

  // 认证成功：清空当前 IP 与 IP+用户 两个维度的失败计数
  await clearAttempts(env, ipUserKey);
  await clearAttempts(env, ipKey);
  const token = await issueSession(env, user.id);
  return jsonResponse({ success: true, token, username: user.username, role: user.role });
}

export async function handleLogout(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const m = (request.headers.get("Authorization") || "").match(/^Bearer (.+)$/);
  if (m) {
    const tokenHash = await sha256Hex(m[1]);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    invalidateTokenCache(env, tokenHash);
  }
  return jsonResponse({ success: true });
}
