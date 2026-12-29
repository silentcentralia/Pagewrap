// worker/test/share.test.mjs — POST /api/upload（仅 Bearer）、列表/删除（先 R2 后 D1）、D1 失败回滚与 GET 查看
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleUpload, handleMyShares, handleDeleteMyShare, handleView, sanitizeMeta } from "../src/share.js";
import { handleLogin, SESSION_COOKIE_NAME } from "../src/auth.js";

const MB = 1024 * 1024;
const APP = "account.example.com";
const CONTENT = "share.example.com";

function makeFullEnv(overrides = {}) {
  const sessions = new Map();
  const attempts = new Map();
  const shares = new Map();
  const r2 = new Map();
  const r2Ops = [];
  const d1Ops = [];

  const env = {
    ACCOUNT_HOST: APP,
    CONTENT_HOST: CONTENT,
    ADMIN_PASSWORD: "secret-admin-password",
    SHARE_BUCKET: {
      async put(key, value, opts) {
        r2Ops.push({ op: "put", key, opts });
        let bytes = new Uint8Array(0);
        if (value && typeof value.getReader === "function") {
          const reader = value.getReader();
          const chunks = [];
          while (true) {
            const { value: c, done } = await reader.read();
            if (done) break;
            chunks.push(c instanceof Uint8Array ? c : new TextEncoder().encode(String(c)));
          }
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          bytes = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
        }
        r2.set(key, { bytes, opts });
      },
      async get(key) {
        const entry = r2.get(key);
        if (!entry) return null;
        return {
          body: new ReadableStream({
            start(c) { c.enqueue(entry.bytes); c.close(); }
          }),
          httpMetadata: entry.opts?.httpMetadata,
          customMetadata: entry.opts?.customMetadata
        };
      },
      async delete(key) {
        r2Ops.push({ op: "delete", key });
        r2.delete(key);
      }
    },
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() {
                if (sql.includes("FROM login_attempts WHERE key = ?")) return attempts.get(args[0]) || null;
                if (sql.includes("FROM sessions WHERE token_hash = ? AND pwd_epoch = ? AND expires_at > ?")) {
                  const row = sessions.get(args[0]);
                  if (!row || row.pwd_epoch !== args[1] || row.expires_at <= args[2]) return null;
                  return row;
                }
                if (sql.includes("FROM shares WHERE short_id = ?")) return shares.get(args[0]) || null;
                return null;
              },
              async run() {
                d1Ops.push({ sql, args });
                if (sql.startsWith("INSERT INTO sessions")) {
                  sessions.set(args[0], { token_hash: args[0], pwd_epoch: args[1], expires_at: args[2] });
                } else if (sql.startsWith("DELETE FROM sessions WHERE expires_at <= ?")) {
                  for (const [k, v] of sessions) if (v.expires_at <= args[0]) sessions.delete(k);
                } else if (sql.startsWith("DELETE FROM login_attempts")) {
                  attempts.delete(args[0]);
                } else if (sql.startsWith("INSERT INTO shares")) {
                  const [short_id, title, url, created_at, summary, meta, r2_key] = args;
                  shares.set(short_id, { short_id, title, url, created_at, summary, meta, r2_key });
                } else if (sql.startsWith("DELETE FROM shares WHERE short_id = ?")) {
                  shares.delete(args[0]);
                }
                return { success: true };
              }
            };
          },
          async all() {
            if (sql.includes("FROM shares ORDER BY created_at DESC")) {
              return { results: [...shares.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)) };
            }
            return { results: [] };
          }
        };
      }
    },
    ...overrides
  };
  return { env, sessions, shares, r2, r2Ops, d1Ops };
}

async function issueBearerToken(env) {
  const res = await handleLogin(new Request(`https://${APP}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD, mode: "token" })
  }), env);
  return (await res.json()).token;
}

async function issueWebCookie(env) {
  const res = await handleLogin(new Request(`https://${APP}/api/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${APP}`,
      "Sec-Fetch-Site": "same-origin",
      "X-Requested-With": "1"
    },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD, mode: "cookie" })
  }), env);
  return (res.headers.get("set-cookie") || "").split(";")[0];
}

function makeUploadReq(formData, headers = {}) {
  return new Request(`https://${APP}/api/upload`, {
    method: "POST",
    headers,
    body: formData
  });
}

test("POST /api/upload: 未认证 401，仅带 Web Cookie 也被拒绝（只认 Bearer）", async () => {
  const { env, r2 } = makeFullEnv();
  const cookie = await issueWebCookie(env);

  const form1 = new FormData();
  form1.append("file", new File(["<html><body>hi</body></html>"], "page.html", { type: "text/html" }));
  assert.equal((await handleUpload(makeUploadReq(form1), env)).status, 401);

  const form2 = new FormData();
  form2.append("file", new File(["<html><body>hi</body></html>"], "page.html", { type: "text/html" }));
  const resCookie = await handleUpload(makeUploadReq(form2, {
    Cookie: cookie,
    Origin: `https://${APP}`,
    "Sec-Fetch-Site": "same-origin",
    "X-Requested-With": "1"
  }), env);
  assert.equal(resCookie.status, 401, "POST /api/upload 仅认 Bearer，不接受 Cookie");
  assert.equal(r2.size, 0);
});

test("POST /api/upload: 成功写入 R2（charset=utf-8）+ D1，返回内容域 shareUrl", async () => {
  const { env, r2, shares, r2Ops } = makeFullEnv();
  const token = await issueBearerToken(env);

  const html = "<!DOCTYPE html><html><head><title>测试页</title></head><body><p>正文内容</p></body></html>";
  const form = new FormData();
  form.append("file", new File([html], "page.html", { type: "text/html" }));
  form.append("title", "我的文章");
  form.append("url", "https://origin.example/post/1");
  form.append("meta", JSON.stringify({ author: "作者A", site: "站点B", ignored: "nope" }));
  form.append("summaryJson", JSON.stringify({ fields: { summary: "一句话摘要预览" } }));

  const res = await handleUpload(makeUploadReq(form, { Authorization: `Bearer ${token}` }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.match(body.shortId, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(body.shareUrl, `https://${CONTENT}/${body.shortId}`);

  assert.equal(r2Ops[0].opts.httpMetadata.contentType, "text/html; charset=utf-8");
  assert.equal(r2.size, 1);
  assert.equal(shares.size, 1);
  const row = shares.get(body.shortId);
  assert.equal(row.title, "我的文章");
  assert.equal(row.summary, "一句话摘要预览");
  assert.deepEqual(JSON.parse(row.meta), { author: "作者A", site: "站点B" });

  // GET 公开查看直接流式读 R2，零 D1 查询
  const viewRes = await handleView(body.shortId, env);
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(await viewRes.text(), html);
});

test("POST /api/upload: 输入边界校验（非 multipart / 字符串 file / File 类型 title / 空文件 / 超 50MB）返回 400 而非 500", async () => {
  const { env } = makeFullEnv();
  const token = await issueBearerToken(env);
  const auth = { Authorization: `Bearer ${token}` };

  // 非 multipart
  const rBadCt = await handleUpload(new Request(`https://${APP}/api/upload`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{}"
  }), env);
  assert.equal(rBadCt.status, 400);

  // 字符串 file
  const fStrFile = new FormData();
  fStrFile.append("file", "just-a-string");
  assert.equal((await handleUpload(makeUploadReq(fStrFile, auth), env)).status, 400);

  // 非 HTML 文件
  const fTxt = new FormData();
  fTxt.append("file", new File(["hello"], "a.txt", { type: "text/plain" }));
  assert.equal((await handleUpload(makeUploadReq(fTxt, auth), env)).status, 400);

  // 空 HTML 文件
  const fEmpty = new FormData();
  fEmpty.append("file", new File([""], "a.html", { type: "text/html" }));
  assert.equal((await handleUpload(makeUploadReq(fEmpty, auth), env)).status, 400);

  // File 类型 title
  const fBadTitle = new FormData();
  fBadTitle.append("file", new File(["<p>x</p>"], "a.html", { type: "text/html" }));
  fBadTitle.append("title", new File(["x"], "t.txt"));
  assert.equal((await handleUpload(makeUploadReq(fBadTitle, auth), env)).status, 400);

  // 超过 MAX_HTML_BYTES（用模拟 file.size 验证 50MB 上限）
  const fakeReq = {
    url: `https://${APP}/api/upload`,
    headers: new Headers(auth),
    formData: async () => ({
      get: (k) => (k === "file" ? { type: "text/html", name: "big.html", size: 50 * MB + 1, stream: () => new ReadableStream() } : null)
    })
  };
  const rBig = await handleUpload(fakeReq, env);
  assert.equal(rBig.status, 400);
  assert.match((await rBig.json()).error, /50MB/);
});

test("POST /api/upload: D1 写入失败时补偿删除 R2 对象，且 500 不泄露原始错误细节", async () => {
  const { env, r2, r2Ops } = makeFullEnv();
  const token = await issueBearerToken(env);
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (sql.startsWith("INSERT INTO shares")) {
      return {
        bind: () => ({
          run: async () => { throw new Error("SQLITE_SECRET_INTERNAL_ERROR"); }
        })
      };
    }
    return origPrepare(sql);
  };

  const form = new FormData();
  form.append("file", new File(["<html><body>hi</body></html>"], "page.html", { type: "text/html" }));
  const res = await handleUpload(makeUploadReq(form, { Authorization: `Bearer ${token}` }), env);
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.ok(!body.error.includes("SQLITE_SECRET"), "500 不应泄露内部错误堆栈/详情");
  assert.equal(r2.size, 0, "D1 失败后 R2 应已补偿删除");
  assert.deepEqual(r2Ops.map(x => x.op), ["put", "delete"]);
});

test("GET /api/me/shares 与 DELETE /api/me/shares/:id：先删 R2 再删 D1，支持 URL 编码 ID", async () => {
  const { env, r2, shares } = makeFullEnv();
  const token = await issueBearerToken(env);
  const cookie = await issueWebCookie(env);

  const form = new FormData();
  form.append("file", new File(["<html><body>ok</body></html>"], "p.html", { type: "text/html" }));
  form.append("title", "测试条目");
  const up = await (await handleUpload(makeUploadReq(form, { Authorization: `Bearer ${token}` }), env)).json();

  // Web Cookie 同源获取列表
  const listRes = await handleMyShares(new Request(`https://${APP}/api/me/shares`, {
    headers: { Cookie: cookie, Origin: `https://${APP}`, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  }), env);
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.shares.length, 1);
  assert.equal(list.shares[0].shortId, up.shortId);
  assert.equal(list.shares[0].shareUrl, `https://${CONTENT}/${up.shortId}`);

  // 记录删除顺序：R2 delete 必须早于 D1 DELETE
  const order = [];
  const origDel = env.SHARE_BUCKET.delete.bind(env.SHARE_BUCKET);
  env.SHARE_BUCKET.delete = async (k) => { order.push("r2"); return origDel(k); };
  const origPrep = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    const stmt = origPrep(sql);
    if (sql.startsWith("DELETE FROM shares")) {
      return { bind: (...a) => ({ run: async () => { order.push("d1"); return stmt.bind(...a).run(); } }) };
    }
    return stmt;
  };

  const delRes = await handleDeleteMyShare(
    new Request(`https://${APP}/api/me/shares/${encodeURIComponent(up.shortId)}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: `https://${APP}`, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
    }),
    env,
    encodeURIComponent(up.shortId)
  );
  assert.equal(delRes.status, 200);
  assert.deepEqual(order, ["r2", "d1"], "必须先删 R2 再删 D1");
  assert.equal(r2.size, 0);
  assert.equal(shares.size, 0);

  // 非法短 ID 返回 400
  const badDel = await handleDeleteMyShare(
    new Request(`https://${APP}/api/me/shares/bad`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }),
    env,
    "bad"
  );
  assert.equal(badDel.status, 400);
});

test("handleView: 非法 ID 400、不存在 404、R2 异常 500 不泄露原始错误", async () => {
  const { env } = makeFullEnv();
  assert.equal((await handleView("bad!", env)).status, 400);
  assert.equal((await handleView("NotExist1234", env)).status, 404);

  env.SHARE_BUCKET.get = async () => { throw new Error("R2_INTERNAL_SECRET"); };
  const errRes = await handleView("Abcdef123456", env);
  assert.equal(errRes.status, 500);
  const text = await errRes.text();
  assert.ok(!text.includes("R2_INTERNAL_SECRET"));
});

test("sanitizeMeta: 白名单截断与忽略非法值", () => {
  const m = sanitizeMeta({ author: "  Alice  ", site: "S".repeat(150), extra: "drop", title: 123 });
  assert.deepEqual(m, { author: "Alice", site: "S".repeat(100) });
});
