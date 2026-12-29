// worker/test/auth.test.mjs — 单人认证、恒时校验、Cookie/Bearer 分轨、同站 CSRF 防护、限流与密码轮换
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isAuthConfigured,
  sha256Hex,
  computePasswordEpoch,
  verifyAdminPassword,
  isThrottled,
  parseCookie,
  isSameOriginCookieRequest,
  requireAuth,
  handleLogin,
  handleLogout,
  SESSION_COOKIE_NAME
} from "../src/auth.js";

const APP = "account.example.com";
const CONTENT = "share.example.com";

/** 带真实过期校验与表存储的内存 D1 模拟 */
function makeAuthEnv(overrides = {}) {
  const sessions = new Map();
  const attempts = new Map();
  const env = {
    ACCOUNT_HOST: APP,
    CONTENT_HOST: CONTENT,
    ADMIN_PASSWORD: "super-secret-password-2026",
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() {
                if (sql.includes("FROM login_attempts WHERE key = ?")) {
                  return attempts.get(args[0]) || null;
                }
                if (sql.includes("FROM sessions WHERE token_hash = ? AND pwd_epoch = ? AND expires_at > ?")) {
                  const [tokenHash, pwdEpoch, nowIso] = args;
                  const row = sessions.get(tokenHash);
                  if (!row) return null;
                  if (row.pwd_epoch !== pwdEpoch) return null;
                  if (row.expires_at <= nowIso) return null;
                  return row;
                }
                return null;
              },
              async run() {
                if (sql.startsWith("INSERT INTO login_attempts")) {
                  const [key, expiresAt, nowIso] = args;
                  const cur = attempts.get(key);
                  if (!cur || cur.expires_at <= nowIso) {
                    attempts.set(key, { key, count: 1, expires_at: expiresAt });
                  } else {
                    attempts.set(key, { key, count: cur.count + 1, expires_at: cur.expires_at });
                  }
                } else if (sql.startsWith("DELETE FROM login_attempts WHERE key = ?")) {
                  attempts.delete(args[0]);
                } else if (sql.startsWith("DELETE FROM login_attempts WHERE expires_at <= ?")) {
                  for (const [k, v] of attempts) {
                    if (v.expires_at <= args[0]) attempts.delete(k);
                  }
                } else if (sql.startsWith("INSERT INTO sessions")) {
                  const [tokenHash, pwdEpoch, expiresAt] = args;
                  sessions.set(tokenHash, { token_hash: tokenHash, pwd_epoch: pwdEpoch, expires_at: expiresAt });
                } else if (sql.startsWith("DELETE FROM sessions WHERE token_hash = ?")) {
                  sessions.delete(args[0]);
                } else if (sql.startsWith("DELETE FROM sessions WHERE expires_at <= ?")) {
                  for (const [k, v] of sessions) {
                    if (v.expires_at <= args[0]) sessions.delete(k);
                  }
                }
                return { success: true };
              }
            };
          }
        };
      }
    },
    ...overrides
  };
  return { env, sessions, attempts };
}

function loginReq(body, { ip = "1.2.3.4", origin = `https://${APP}`, secFetchSite = "same-origin", xrw = "1", url = `https://${APP}/api/login` } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "cf-connecting-ip": ip
  };
  if (origin !== null) headers["Origin"] = origin;
  if (secFetchSite !== null) headers["Sec-Fetch-Site"] = secFetchSite;
  if (xrw !== null) headers["X-Requested-With"] = xrw;
  return new Request(url, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

test("isAuthConfigured: DB 与非空 ADMIN_PASSWORD 齐备才启用（无需 ADMIN_USERNAME）", () => {
  assert.equal(isAuthConfigured({}), false);
  assert.equal(isAuthConfigured({ DB: {} }), false);
  assert.equal(isAuthConfigured({ DB: {}, ADMIN_PASSWORD: "" }), false);
  assert.equal(isAuthConfigured({ DB: {}, ADMIN_PASSWORD: "ok" }), true);
});

test("verifyAdminPassword: 恒时匹配、拒绝空串/非字符串/超长口令", async () => {
  assert.equal(await verifyAdminPassword("abc123", "abc123"), true);
  assert.equal(await verifyAdminPassword("abc124", "abc123"), false);
  assert.equal(await verifyAdminPassword("", "abc123"), false);
  assert.equal(await verifyAdminPassword(null, "abc123"), false);
  assert.equal(await verifyAdminPassword(123456, "123456"), false);
  assert.equal(await verifyAdminPassword("a".repeat(129), "a".repeat(129)), false);
});

test("sha256Hex / parseCookie / isThrottled 基础工具", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(parseCookie("a=1; ws_session=tok123; b=2", SESSION_COOKIE_NAME), "tok123");
  assert.equal(parseCookie("other=1", SESSION_COOKIE_NAME), null);

  const now = Date.parse("2026-12-29T00:00:00Z");
  assert.equal(isThrottled(null, now, 5), false);
  assert.equal(isThrottled({ count: 4, expires_at: new Date(now + 60000).toISOString() }, now, 5), false);
  assert.equal(isThrottled({ count: 5, expires_at: new Date(now + 60000).toISOString() }, now, 5), true);
  assert.equal(isThrottled({ count: 9, expires_at: new Date(now - 1000).toISOString() }, now, 5), false);
  assert.equal(isThrottled({ count: 9, expires_at: "bad-date" }, now, 5), false);
});

test("fail-closed: 未配置 ADMIN_PASSWORD 或 DB 时登录与鉴权一律 503", async () => {
  const res = await handleLogin(loginReq({ password: "x", mode: "token" }), { DB: {} });
  assert.equal(res.status, 503);
  const gate = await requireAuth(new Request(`https://${APP}/api/me/shares`), { ADMIN_PASSWORD: "x" });
  assert.equal(gate.ok, false);
  assert.equal(gate.response.status, 503);
});

test("分轨登录：mode=cookie 下发 HttpOnly; Secure; SameSite=Strict Cookie 且不回传明文 token", async () => {
  const { env, sessions } = makeAuthEnv();
  const res = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "cookie" }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal("token" in body, false, "Cookie 模式不得在 JSON 中暴露明文 token");
  const setCookie = res.headers.get("set-cookie") || "";
  assert.match(setCookie, /ws_session=[0-9a-f]{64}/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);
  assert.equal(sessions.size, 1);
});

test("分轨登录：mode=token 仅回传 Bearer token 且不下发 Set-Cookie", async () => {
  const { env, sessions } = makeAuthEnv();
  const res = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "token" }, { origin: null, secFetchSite: null, xrw: null }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.match(body.token, /^[0-9a-f]{64}$/);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(sessions.size, 1);
});

test("同站子域 CSRF 防护：share.example.com 带 Cookie 访问账户域 API 被 403 拒绝", async () => {
  const { env } = makeAuthEnv();
  const loginRes = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "cookie" }), env);
  const cookieVal = (loginRes.headers.get("set-cookie") || "").split(";")[0];

  // 来自内容域 share.example.com（同站不同源，Sec-Fetch-Site: same-site）
  const fromShare = new Request(`https://${APP}/api/me/shares`, {
    method: "GET",
    headers: {
      Cookie: cookieVal,
      Origin: `https://${CONTENT}`,
      "Sec-Fetch-Site": "same-site",
      "X-Requested-With": "1"
    }
  });
  const gateShare = await requireAuth(fromShare, env, { allowCookie: true, allowBearer: true });
  assert.equal(gateShare.ok, false);
  assert.equal(gateShare.response.status, 403);

  // 缺 X-Requested-With 自定义头（如 HTML <form> 提交）
  const formReq = new Request(`https://${APP}/api/logout`, {
    method: "POST",
    headers: {
      Cookie: cookieVal,
      Origin: `https://${APP}`,
      "Sec-Fetch-Site": "same-origin"
    }
  });
  assert.equal(isSameOriginCookieRequest(formReq, env), false);
  const logoutRes = await handleLogout(formReq, env);
  assert.equal(logoutRes.status, 403);

  // 同源合法 Cookie 请求 → 放行
  const validReq = new Request(`https://${APP}/api/me/shares`, {
    method: "GET",
    headers: {
      Cookie: cookieVal,
      Origin: `https://${APP}`,
      "Sec-Fetch-Site": "same-origin",
      "X-Requested-With": "1"
    }
  });
  const gateOk = await requireAuth(validReq, env, { allowCookie: true, allowBearer: true });
  assert.equal(gateOk.ok, true);
  assert.equal(gateOk.authType, "cookie");

  // 仅允许 Bearer 的接口（如 /api/upload）拒绝 Cookie
  const uploadGate = await requireAuth(validReq, env, { allowCookie: false, allowBearer: true });
  assert.equal(uploadGate.ok, false);
  assert.equal(uploadGate.response.status, 401);
});

test("密码轮换使所有历史会话立即失效（pwd_epoch 绑定）", async () => {
  const { env } = makeAuthEnv();
  const res = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "token" }), env);
  const { token } = await res.json();

  const before = await requireAuth(new Request(`https://${APP}/api/me/shares`, {
    headers: { Authorization: `Bearer ${token}` }
  }), env);
  assert.equal(before.ok, true);

  // 管理员更换环境变量密码
  env.ADMIN_PASSWORD = "brand-new-password-2027";
  const after = await requireAuth(new Request(`https://${APP}/api/me/shares`, {
    headers: { Authorization: `Bearer ${token}` }
  }), env);
  assert.equal(after.ok, false);
  assert.equal(after.response.status, 401);
});

test("单会话独立登出 + 顺带清理过期 sessions/login_attempts", async () => {
  const { env, sessions, attempts } = makeAuthEnv();
  // 预埋过期脏数据
  const past = new Date(Date.now() - 60_000).toISOString();
  sessions.set("expired_hash", { token_hash: "expired_hash", pwd_epoch: await computePasswordEpoch(env.ADMIN_PASSWORD), expires_at: past });
  attempts.set("ip:old", { key: "ip:old", count: 5, expires_at: past });

  // Web 与扩展各自登录拿到独立会话
  const webLogin = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "cookie" }), env);
  const webCookie = (webLogin.headers.get("set-cookie") || "").split(";")[0];
  const extLogin = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "token" }), env);
  const extToken = (await extLogin.json()).token;

  assert.equal(sessions.has("expired_hash"), false, "登录时顺带清理过期 sessions");
  assert.equal(attempts.has("ip:old"), false, "登录时顺带清理过期 login_attempts");

  // Web 登出：仅吊销 Web Cookie 会话，扩展 Bearer Token 仍有效
  const webLogout = await handleLogout(new Request(`https://${APP}/api/logout`, {
    method: "POST",
    headers: { Cookie: webCookie, Origin: `https://${APP}`, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  }), env);
  assert.equal(webLogout.status, 200);
  assert.match(webLogout.headers.get("set-cookie") || "", /Max-Age=0/);

  const webCheck = await requireAuth(new Request(`https://${APP}/api/me/shares`, {
    headers: { Cookie: webCookie, Origin: `https://${APP}`, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  }), env);
  assert.equal(webCheck.ok, false);

  const extCheck = await requireAuth(new Request(`https://${APP}/api/me/shares`, {
    headers: { Authorization: `Bearer ${extToken}` }
  }), env);
  assert.equal(extCheck.ok, true, "Web 登出不影响扩展独立会话");

  // 扩展登出：吊销扩展会话，立即失效（无 30s 缓存延迟）
  const extLogout = await handleLogout(new Request(`https://${APP}/api/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${extToken}` }
  }), env);
  assert.equal(extLogout.status, 200);

  const extCheckAfter = await requireAuth(new Request(`https://${APP}/api/me/shares`, {
    headers: { Authorization: `Bearer ${extToken}` }
  }), env);
  assert.equal(extCheckAfter.ok, false);
});

test("按 IP 登录防爆破：单 IP 失败 5 次锁 429，不锁其他 IP，成功登录后清计数", async () => {
  const { env } = makeAuthEnv();
  for (let i = 0; i < 5; i++) {
    const r = await handleLogin(loginReq({ password: "wrong", mode: "token" }, { ip: "10.0.0.1" }), env);
    assert.equal(r.status, 401);
  }
  // 第 6 次即使密码正确也 429
  const locked = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "token" }, { ip: "10.0.0.1" }), env);
  assert.equal(locked.status, 429);

  // 管理员在另一 IP 仍可正常登录（绝不被外部锁死）
  const adminOk = await handleLogin(loginReq({ password: env.ADMIN_PASSWORD, mode: "token" }, { ip: "20.0.0.2" }), env);
  assert.equal(adminOk.status, 200);
});

test("登录异常输入返回 400/401 而不抛 500", async () => {
  const { env } = makeAuthEnv();
  assert.equal((await handleLogin(loginReq("not-json"), env)).status, 400);
  assert.equal((await handleLogin(loginReq("[]"), env)).status, 400);
  assert.equal((await handleLogin(loginReq({ password: "x", mode: "bad" }), env)).status, 400);
  assert.equal((await handleLogin(loginReq({ password: { obj: 1 }, mode: "token" }), env)).status, 401);
});
