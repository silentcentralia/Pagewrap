import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isMultiUserEnabled,
  isOpenModeAllowed,
  requireWriteAccess,
  isValidUsername,
  hashPassword,
  verifyPassword,
  sha256Hex,
  isThrottled,
  handleLogin,
  handleRegister
} from "../src/auth.js";

test("isMultiUserEnabled: 三者齐备才启用", () => {
  assert.equal(isMultiUserEnabled({}), false);
  assert.equal(isMultiUserEnabled({ DB: {} }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_USERNAME: "admin" }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_PASSWORD: "x" }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "x" }), true);
});

test("isOpenModeAllowed / requireWriteAccess: 默认 fail-closed，仅显式 ALLOW_OPEN_MODE=true 放行", async () => {
  assert.equal(isOpenModeAllowed({}), false);
  assert.equal(isOpenModeAllowed({ ALLOW_OPEN_MODE: "false" }), false);
  assert.equal(isOpenModeAllowed({ ALLOW_OPEN_MODE: "true" }), true);
  assert.equal(isOpenModeAllowed({ ALLOW_OPEN_MODE: "1" }), true);

  // 漏配 ADMIN_PASSWORD 且未显式开 ALLOW_OPEN_MODE → fail-closed 503
  const closed = await requireWriteAccess(new Request("https://example.com/api/share"), { DB: {}, ADMIN_USERNAME: "admin" });
  assert.equal(closed.ok, false);
  assert.equal(closed.response.status, 503);

  // 显式 ALLOW_OPEN_MODE=true → 放行且 userId=null
  const open = await requireWriteAccess(new Request("https://example.com/api/share"), { ALLOW_OPEN_MODE: "true" });
  assert.deepEqual(open, { ok: true, userId: null });
});

test("isValidUsername 规则", () => {
  assert.equal(isValidUsername("abc"), true);
  assert.equal(isValidUsername("a-b_c123"), true);
  assert.equal(isValidUsername("ab"), false);              // 太短
  assert.equal(isValidUsername("a".repeat(33)), false);    // 太长
  assert.equal(isValidUsername("含中文"), false);
  assert.equal(isValidUsername("has space"), false);
  assert.equal(isValidUsername(""), false);
  assert.equal(isValidUsername(null), false);
});

test("hashPassword/verifyPassword 回环与超长口令拒绝", async () => {
  const stored = await hashPassword("secret123");
  assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(await verifyPassword("secret123", stored), true);
  assert.equal(await verifyPassword("wrong", stored), false);
  assert.equal(await verifyPassword("secret123", "garbage"), false);
  assert.equal(await verifyPassword("a".repeat(129), stored), false);
  const stored2 = await hashPassword("secret123");
  assert.notEqual(stored, stored2); // 随机 salt
});

test("verifyPassword 对畸形 stored 返回 false 而非抛异常", async () => {
  assert.equal(await verifyPassword("x", "z:yy"), false);       // 奇数长度 salt
  assert.equal(await verifyPassword("x", "zz:yy"), false);      // 非 hex
  assert.equal(await verifyPassword("x", ":"), false);
  assert.equal(await verifyPassword("x", ""), false);
  assert.equal(await verifyPassword("x", null), false);
});

test("sha256Hex", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("isThrottled: 无记录不拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  assert.equal(isThrottled(null, now, 5), false);
  assert.equal(isThrottled(undefined, now, 5), false);
});

test("isThrottled: 计数未达阈值不拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const future = new Date(now + 60_000).toISOString();
  assert.equal(isThrottled({ count: 4, expires_at: future }, now, 5), false);
});

test("isThrottled: 计数达阈值且窗口未过期则拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const future = new Date(now + 60_000).toISOString();
  assert.equal(isThrottled({ count: 5, expires_at: future }, now, 5), true);
  assert.equal(isThrottled({ count: 9, expires_at: future }, now, 5), true);
});

test("isThrottled: 窗口过期后放行（count 归零语义）", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const past = new Date(now - 1000).toISOString();
  assert.equal(isThrottled({ count: 99, expires_at: past }, now, 5), false);
});

test("isThrottled: expires_at 畸形时 fail-open 放行", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  assert.equal(isThrottled({ count: 99, expires_at: "not-a-date" }, now, 5), false);
  assert.equal(isThrottled({ count: 99, expires_at: "" }, now, 5), false);
});

/** 内存模拟 D1（覆盖 users / sessions / login_attempts）用于测试登录防定向锁死与注册限流 */
function makeAuthEnv(initialUsers = []) {
  const users = [...initialUsers];
  const sessions = new Map();
  const attempts = new Map();
  let nextId = users.length + 1;
  return {
    users,
    attempts,
    env: {
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "admin-password-123",
      DB: {
        prepare(sql) {
          return {
            bind(...args) {
              return {
                async first() {
                  if (sql.includes("FROM login_attempts WHERE key = ?")) {
                    return attempts.get(args[0]) || null;
                  }
                  if (sql.includes("FROM users WHERE role = 'admin'")) {
                    return users.find(u => u.role === "admin") || null;
                  }
                  if (sql.includes("FROM users WHERE username = ?")) {
                    const name = String(args[0]).toLowerCase();
                    return users.find(u => u.username.toLowerCase() === name) || null;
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
                  } else if (sql.startsWith("DELETE FROM login_attempts")) {
                    attempts.delete(args[0]);
                  } else if (sql.startsWith("INSERT INTO users")) {
                    if (sql.includes("'admin'")) {
                      users.push({ id: nextId++, username: args[0], password_hash: args[1], role: "admin", status: "approved" });
                    } else {
                      users.push({ id: nextId++, username: args[0], password_hash: args[1], role: "user", status: "pending" });
                    }
                  } else if (sql.startsWith("INSERT INTO sessions")) {
                    sessions.set(args[0], { user_id: args[1], expires_at: args[2] });
                  }
                  return { success: true };
                }
              };
            },
            async first() {
              if (sql.includes("FROM users WHERE role = 'admin'")) {
                return users.find(u => u.role === "admin") || null;
              }
              return null;
            }
          };
        }
      }
    }
  };
}

function jsonReq(path, body, ip) {
  return new Request(`https://account.example.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(ip ? { "cf-connecting-ip": ip } : {}) },
    body: JSON.stringify(body)
  });
}

test("handleLogin: 攻击者从外部 IP 输错 5 次不会锁死其他 IP 的管理员/合法用户（防账户锁定 DoS）", async () => {
  const { env } = makeAuthEnv();
  // 攻击者 IP 1.1.1.1 针对 admin 连续输错 5 次
  for (let i = 0; i < 5; i++) {
    const r = await handleLogin(jsonReq("/api/login", { username: "admin", password: "wrong" }, "1.1.1.1"), env);
    assert.equal(r.status, 401);
  }
  // 攻击者 IP 1.1.1.1 被锁定（无论试 admin 还是换其他用户名）
  const lockedAttacker = await handleLogin(jsonReq("/api/login", { username: "admin", password: "admin-password-123" }, "1.1.1.1"), env);
  assert.equal(lockedAttacker.status, 429, "攻击者 IP 第 6 次尝试被 429 拦截");
  const lockedSpray = await handleLogin(jsonReq("/api/login", { username: "alice", password: "wrong" }, "1.1.1.1"), env);
  assert.equal(lockedSpray.status, 429, "攻击者同 IP 换用户名撞库同样 429");

  // 真实管理员从 2.2.2.2 登录 → 不受攻击者影响，正常 200 登录成功
  const realAdmin = await handleLogin(jsonReq("/api/login", { username: "admin", password: "admin-password-123" }, "2.2.2.2"), env);
  assert.equal(realAdmin.status, 200, "其他 IP 的管理员不应被外部失败尝试锁死");
  const body = await realAdmin.json();
  assert.equal(body.success, true);
  assert.equal(body.role, "admin");
});

test("handleRegister: 同 IP 超过限流阈值返回 429，且拒绝超长密码", async () => {
  const { env } = makeAuthEnv();
  const tooLong = await handleRegister(jsonReq("/api/register", { username: "longpwuser", password: "a".repeat(129) }, "9.9.9.9"), env);
  assert.equal(tooLong.status, 400, "超长密码返回 400");

  for (let i = 0; i < 5; i++) {
    const r = await handleRegister(jsonReq("/api/register", { username: `user_${i}`, password: "password123" }, "3.3.3.3"), env);
    assert.equal(r.status, 200, `第 ${i + 1} 次注册允许`);
  }
  const blocked = await handleRegister(jsonReq("/api/register", { username: "user_6", password: "password123" }, "3.3.3.3"), env);
  assert.equal(blocked.status, 429, "同 IP 第 6 次注册应被 429 拦截");

  // 另一 IP 不受影响
  const otherIp = await handleRegister(jsonReq("/api/register", { username: "user_other", password: "password123" }, "4.4.4.4"), env);
  assert.equal(otherIp.status, 200);
});
