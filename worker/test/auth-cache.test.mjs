import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lookupUserByToken,
  requireUser,
  handleLogout,
  issueSession,
  sha256Hex,
  invalidateTokenCache,
  invalidateUserTokenCache,
  TOKEN_CACHE_TTL_MS,
  TOKEN_CACHE_MAX_ENTRIES
} from "../src/auth.js";
import { handleAdminUserAction } from "../src/admin.js";
import { handleUploadAsset } from "../src/assets.js";

function makeSessionEnv(initialUsers = []) {
  const users = initialUsers.map(u => ({ ...u }));
  const sessions = new Map(); // token_hash -> { user_id, expires_at }
  const shares = [];
  const bucket = new Map();
  let sessionLookups = 0;

  const env = {
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "admin-password-123",
    SHARE_BUCKET: {
      async put(key, value, opts) {
        bucket.set(key, { value, opts });
      }
    },
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() {
                if (sql.includes("FROM sessions s") && sql.includes("JOIN users u")) {
                  sessionLookups++;
                  const [tokenHash, nowIso] = args;
                  const sess = sessions.get(tokenHash);
                  if (!sess || !(sess.expires_at > nowIso)) return null;
                  const user = users.find(u => u.id === sess.user_id);
                  if (!user) return null;
                  return {
                    id: user.id,
                    username: user.username,
                    role: user.role,
                    status: user.status,
                    expires_at: sess.expires_at
                  };
                }
                if (sql.includes("SELECT id, role FROM users WHERE id = ?")) {
                  const target = users.find(u => String(u.id) === String(args[0]));
                  return target ? { id: target.id, role: target.role } : null;
                }
                return null;
              },
              async run() {
                if (sql.startsWith("INSERT INTO sessions")) {
                  sessions.set(args[0], { user_id: args[1], expires_at: args[2] });
                } else if (sql.startsWith("DELETE FROM sessions WHERE token_hash = ?")) {
                  sessions.delete(args[0]);
                } else if (sql.startsWith("DELETE FROM sessions WHERE user_id = ?")) {
                  const uid = String(args[0]);
                  for (const [k, v] of sessions) {
                    if (String(v.user_id) === uid) sessions.delete(k);
                  }
                } else if (sql.startsWith("UPDATE users SET status = 'disabled' WHERE id = ?")) {
                  const u = users.find(x => String(x.id) === String(args[0]));
                  if (u) u.status = "disabled";
                } else if (sql.startsWith("UPDATE shares SET user_id = NULL WHERE user_id = ?")) {
                  for (const s of shares) {
                    if (String(s.user_id) === String(args[0])) s.user_id = null;
                  }
                } else if (sql.startsWith("DELETE FROM users WHERE id = ?")) {
                  const idx = users.findIndex(x => String(x.id) === String(args[0]));
                  if (idx !== -1) users.splice(idx, 1);
                }
                return { success: true };
              }
            };
          }
        };
      }
    }
  };

  return {
    env,
    users,
    sessions,
    bucket,
    getSessionLookups: () => sessionLookups,
    resetSessionLookups: () => { sessionLookups = 0; }
  };
}

function bearerReq(token, path = "/api/me/shares", init = {}) {
  return new Request(`https://account.example.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {})
    }
  });
}

function uploadAssetReq(token) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" }));
  return new Request("https://account.example.com/api/upload-asset", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
}

test("token cache: 同一 Bearer token 多次 lookupUserByToken 与 /api/upload-asset 在 TTL 内只查 1 次 D1", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "alice", role: "user", status: "approved" }
  ]);
  const token = await issueSession(ctx.env, 1);

  for (let i = 0; i < 5; i++) {
    const user = await lookupUserByToken(bearerReq(token), ctx.env);
    assert.deepEqual(user, { id: 1, username: "alice", role: "user", status: "approved" });
  }
  assert.equal(ctx.getSessionLookups(), 1, "5 次 lookupUserByToken 仅执行 1 次 D1 查询");

  for (let i = 0; i < 4; i++) {
    const res = await handleUploadAsset(uploadAssetReq(token), ctx.env);
    assert.equal(res.status, 200);
  }
  assert.equal(ctx.getSessionLookups(), 1, "紧随其后的 4 次 /api/upload-asset 全部命中缓存，总 D1 查询仍为 1");
  assert.equal(ctx.bucket.size, 4, "4 张图片均成功上传至 R2");
});

test("token cache: 按 env.DB 实例隔离（WeakMap），不同 mock DB 间绝不共享缓存", async () => {
  const ctxA = makeSessionEnv([{ id: 1, username: "alice", role: "user", status: "approved" }]);
  const ctxB = makeSessionEnv([{ id: 1, username: "alice_b", role: "user", status: "approved" }]);
  const token = "shared-raw-token";
  const hash = await sha256Hex(token);
  const future = new Date(Date.now() + 3600_000).toISOString();
  ctxA.sessions.set(hash, { user_id: 1, expires_at: future });
  ctxB.sessions.set(hash, { user_id: 1, expires_at: future });

  const uA = await lookupUserByToken(bearerReq(token), ctxA.env);
  const uB = await lookupUserByToken(bearerReq(token), ctxB.env);
  assert.equal(uA.username, "alice");
  assert.equal(uB.username, "alice_b");
  assert.equal(ctxA.getSessionLookups(), 1);
  assert.equal(ctxB.getSessionLookups(), 1);
});

test("token cache: 不缓存未命中或非 approved 用户", async () => {
  const ctx = makeSessionEnv([
    { id: 2, username: "pending_user", role: "user", status: "pending" },
    { id: 3, username: "disabled_user", role: "user", status: "disabled" }
  ]);
  const pendingTok = await issueSession(ctx.env, 2);
  const disabledTok = await issueSession(ctx.env, 3);

  // miss
  assert.equal(await lookupUserByToken(bearerReq("unknown-token"), ctx.env), null);
  assert.equal(await lookupUserByToken(bearerReq("unknown-token"), ctx.env), null);
  assert.equal(ctx.getSessionLookups(), 2, "未命中不缓存");

  // pending
  const p1 = await lookupUserByToken(bearerReq(pendingTok), ctx.env);
  const p2 = await lookupUserByToken(bearerReq(pendingTok), ctx.env);
  assert.equal(p1.status, "pending");
  assert.equal(p2.status, "pending");
  assert.equal(ctx.getSessionLookups(), 4, "pending 用户不缓存");

  // disabled
  const d1 = await lookupUserByToken(bearerReq(disabledTok), ctx.env);
  const d2 = await lookupUserByToken(bearerReq(disabledTok), ctx.env);
  assert.equal(d1.status, "disabled");
  assert.equal(d2.status, "disabled");
  assert.equal(ctx.getSessionLookups(), 6, "disabled 用户不缓存");
});

test("token cache: TTL 受 30s 与 session.expires_at 二者较小值约束", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "alice", role: "user", status: "approved" }
  ]);
  const token = "short-lived-token";
  const hash = await sha256Hex(token);
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    // 1) session.expires_at 仅剩 5 秒 → 缓存应在 5 秒时失效，而非 30 秒
    ctx.sessions.set(hash, { user_id: 1, expires_at: new Date(fakeNow + 5_000).toISOString() });
    assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
    assert.equal(ctx.getSessionLookups(), 1);

    fakeNow += 4_999;
    assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
    assert.equal(ctx.getSessionLookups(), 1, "未到 expires_at 仍命中缓存");

    fakeNow += 2; // 跨过 5s expires_at
    assert.equal(await lookupUserByToken(bearerReq(token), ctx.env), null);
    assert.equal(ctx.getSessionLookups(), 2, "超过 expires_at 后立刻穿透回 D1 并识别过期");

    // 2) 长会话 → 30 秒 TTL 到期后重新查 D1
    ctx.sessions.set(hash, { user_id: 1, expires_at: new Date(fakeNow + 3600_000).toISOString() });
    assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
    assert.equal(ctx.getSessionLookups(), 3);

    fakeNow += TOKEN_CACHE_TTL_MS - 1;
    assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
    assert.equal(ctx.getSessionLookups(), 3, "TTL 内命中缓存");

    fakeNow += 1;
    assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
    assert.equal(ctx.getSessionLookups(), 4, "超过 30s TTL 后重新查询 D1");
  } finally {
    Date.now = realNow;
  }
});

test("token cache: 超过 200 条上限时淘汰最早插入的条目", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "alice", role: "user", status: "approved" }
  ]);
  const future = new Date(Date.now() + 3600_000).toISOString();
  const tokens = [];
  for (let i = 0; i <= TOKEN_CACHE_MAX_ENTRIES; i++) {
    const t = `tok_${i}`;
    tokens.push(t);
    ctx.sessions.set(await sha256Hex(t), { user_id: 1, expires_at: future });
  }

  // 填满 200 条 + 插入第 201 条，应淘汰 tok_0
  for (const t of tokens) {
    assert.equal((await lookupUserByToken(bearerReq(t), ctx.env)).id, 1);
  }
  assert.equal(ctx.getSessionLookups(), TOKEN_CACHE_MAX_ENTRIES + 1);

  // 最新条目 tok_200 仍在缓存中 → 0 次新增 D1 查询
  assert.equal((await lookupUserByToken(bearerReq(tokens[TOKEN_CACHE_MAX_ENTRIES]), ctx.env)).id, 1);
  assert.equal(ctx.getSessionLookups(), TOKEN_CACHE_MAX_ENTRIES + 1);

  // 最早条目 tok_0 已被淘汰 → 触发 1 次新增 D1 查询
  assert.equal((await lookupUserByToken(bearerReq(tokens[0]), ctx.env)).id, 1);
  assert.equal(ctx.getSessionLookups(), TOKEN_CACHE_MAX_ENTRIES + 2);
});

test("token cache: handleLogout 立即驱逐该 token 缓存", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "alice", role: "user", status: "approved" }
  ]);
  const token = await issueSession(ctx.env, 1);

  assert.equal((await lookupUserByToken(bearerReq(token), ctx.env)).id, 1);
  assert.equal(ctx.getSessionLookups(), 1);

  const logoutRes = await handleLogout(bearerReq(token, "/api/logout", { method: "POST" }), ctx.env);
  assert.equal(logoutRes.status, 200);

  // 登出后立刻失效，不再命中缓存
  const after = await requireUser(bearerReq(token), ctx.env);
  assert.equal(after.ok, false);
  assert.equal(after.response.status, 401);
  assert.equal(ctx.getSessionLookups(), 2);
});

test("token cache: admin disable 立即驱逐该用户全部已缓存会话（含 string userId 参数）", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "admin", role: "admin", status: "approved" },
    { id: 2, username: "bob", role: "user", status: "approved" },
    { id: 3, username: "carol", role: "user", status: "approved" }
  ]);
  const adminTok = await issueSession(ctx.env, 1);
  const bobTok1 = await issueSession(ctx.env, 2);
  const bobTok2 = await issueSession(ctx.env, 2);
  const carolTok = await issueSession(ctx.env, 3);

  // 预热缓存
  assert.equal((await lookupUserByToken(bearerReq(bobTok1), ctx.env)).id, 2);
  assert.equal((await lookupUserByToken(bearerReq(bobTok2), ctx.env)).id, 2);
  assert.equal((await lookupUserByToken(bearerReq(carolTok), ctx.env)).id, 3);
  assert.equal(ctx.getSessionLookups(), 3);

  // admin 禁用 bob（传入字符串 "2"，与 worker.js 路由解析一致）
  const res = await handleAdminUserAction(bearerReq(adminTok, "/api/admin/users/2/disable", { method: "POST" }), ctx.env, "2", "disable");
  assert.equal(res.status, 200);

  // bob 两个会话均立即失效（/api/upload-asset 也直接 401）
  const up1 = await handleUploadAsset(uploadAssetReq(bobTok1), ctx.env);
  assert.equal(up1.status, 401);
  assert.equal(await lookupUserByToken(bearerReq(bobTok2), ctx.env), null);

  // carol 未受影响，仍命中缓存（不增加额外 D1 查询）
  const beforeCarol = ctx.getSessionLookups();
  assert.equal((await lookupUserByToken(bearerReq(carolTok), ctx.env)).id, 3);
  assert.equal(ctx.getSessionLookups(), beforeCarol, "其他用户缓存不受影响");
});

test("token cache: admin delete 立即驱逐该用户全部已缓存会话", async () => {
  const ctx = makeSessionEnv([
    { id: 1, username: "admin", role: "admin", status: "approved" },
    { id: 2, username: "bob", role: "user", status: "approved" }
  ]);
  const adminTok = await issueSession(ctx.env, 1);
  const bobTok = await issueSession(ctx.env, 2);

  assert.equal((await lookupUserByToken(bearerReq(bobTok), ctx.env)).id, 2);
  assert.equal(ctx.getSessionLookups(), 1);

  const res = await handleAdminUserAction(bearerReq(adminTok, "/api/admin/users/2/delete", { method: "POST" }), ctx.env, "2", "delete");
  assert.equal(res.status, 200);

  assert.equal(await lookupUserByToken(bearerReq(bobTok), ctx.env), null);
});

test("invalidateTokenCache / invalidateUserTokenCache 对空参数安全 no-op", () => {
  assert.doesNotThrow(() => invalidateTokenCache(null, "abc"));
  assert.doesNotThrow(() => invalidateTokenCache({}, "abc"));
  assert.doesNotThrow(() => invalidateTokenCache({ DB: {} }, ""));
  assert.doesNotThrow(() => invalidateUserTokenCache(null, 1));
  assert.doesNotThrow(() => invalidateUserTokenCache({ DB: {} }, null));
});
