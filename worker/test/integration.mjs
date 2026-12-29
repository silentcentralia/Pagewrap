// worker/test/integration.mjs — 单人模式端到端集成测试（针对本地 wrangler dev）
// 用法：
//   终端 1: cd worker && npx wrangler d1 execute web-share-db --local --file=schema.sql
//           npx wrangler dev --port 8789 --var DEV_MODE:true --var ADMIN_PASSWORD:test-admin-password
//   终端 2: WORKER_URL=http://localhost:8789 ADMIN_PASSWORD=test-admin-password node test/integration.mjs
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BASE = process.env.WORKER_URL || "http://localhost:8787";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-password";
const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));

function queryD1(sql) {
  const out = execSync(
    `./node_modules/.bin/wrangler d1 execute web-share-db --local --json --command "${sql}"`,
    { cwd: WORKER_DIR, encoding: "utf8" }
  );
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[0] && parsed[0].results ? parsed[0].results[0] : undefined;
}

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, name) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

async function api(path, { method = "GET", token, cookie, headers = {}, body, form } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders["Authorization"] = `Bearer ${token}`;
  if (cookie) reqHeaders["Cookie"] = cookie;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers: reqHeaders, body: payload, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function main() {
  console.log("== 1. 页面与已删除路由验证 ==");
  const home = await api("/");
  assert(home.status === 302 && home.headers.get("location") === "/app", "GET / 302 重定向到 /app");

  for (const p of ["/login", "/app", "/privacy"]) {
    const r = await api(p);
    assert(r.status === 200 && r.text.includes("<html"), `GET ${p} 返回 200 HTML`);
  }
  for (const [m, p] of [
    ["POST", "/api/register"],
    ["POST", "/api/share"],
    ["POST", "/api/upload-asset"],
    ["GET", "/api/admin/users"],
    ["GET", "/register"],
    ["GET", "/admin"],
    ["GET", "/settings"]
  ]) {
    const r = await api(p, { method: m });
    assert(r.status === 404, `已移除路由 ${m} ${p} 返回 404`);
  }

  console.log("== 2. 双轨登录（Token + Cookie）与未认证拦截 ==");
  assert((await api("/api/me/shares")).status === 401, "未认证 /api/me/shares 401");

  const tokenLogin = await api("/api/login", { method: "POST", body: { password: ADMIN_PASSWORD, mode: "token" } });
  assert(tokenLogin.status === 200 && tokenLogin.json?.token && !tokenLogin.headers.get("set-cookie"), "扩展 Token 登录成功且无 Set-Cookie");
  const token = tokenLogin.json.token;

  const cookieLogin = await api("/api/login", {
    method: "POST",
    headers: { Origin: BASE, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" },
    body: { password: ADMIN_PASSWORD, mode: "cookie" }
  });
  const setCookie = cookieLogin.headers.get("set-cookie") || "";
  assert(cookieLogin.status === 200 && !cookieLogin.json?.token && setCookie.includes("ws_session="), "Web Cookie 登录成功且不回传明文 token");
  const cookie = setCookie.split(";")[0];

  console.log("== 3. 上传（仅 Bearer）、公开查看（严格 CSP）、Cookie 列表与删除 ==");
  const html = "<!DOCTYPE html><html><head><title>集成测试</title></head><body><p>v2-single-user</p></body></html>";

  const cookieForm = new FormData();
  cookieForm.append("file", new Blob([html], { type: "text/html" }), "page.html");
  const cookieUpload = await api("/api/upload", {
    method: "POST",
    cookie,
    headers: { Origin: BASE, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" },
    form: cookieForm
  });
  assert(cookieUpload.status === 401, "POST /api/upload 拒绝 Cookie，只认 Bearer");

  const upForm = new FormData();
  upForm.append("file", new Blob([html], { type: "text/html" }), "page.html");
  upForm.append("title", "集成页");
  upForm.append("url", "https://example.org/a");
  upForm.append("meta", JSON.stringify({ author: "tester" }));
  const up = await api("/api/upload", { method: "POST", token, form: upForm });
  assert(up.status === 200 && up.json?.success && up.json?.shortId, "Bearer 上传成功");
  const shortId = up.json.shortId;

  const view = await api(`/${shortId}`);
  assert(view.status === 200 && view.text.includes("v2-single-user"), "GET /{shortId} 返回原样 HTML");
  assert((view.headers.get("content-security-policy") || "").includes("script-src 'none'"), "分享页携带 script-src 'none' CSP");

  const shares = await api("/api/me/shares", {
    cookie,
    headers: { Origin: BASE, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  });
  assert(shares.status === 200 && shares.json?.shares?.some(s => s.shortId === shortId), "Cookie 同源读取分享列表成功");

  const del = await api(`/api/me/shares/${encodeURIComponent(shortId)}`, {
    method: "DELETE",
    cookie,
    headers: { Origin: BASE, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  });
  assert(del.status === 200, "Cookie 同源删除分享成功");
  assert((await api(`/${shortId}`)).status === 404, "删除后分享页 404");

  const rowAfterDel = queryD1(`SELECT COUNT(*) AS c FROM shares WHERE short_id = '${shortId}'`);
  assert(rowAfterDel && rowAfterDel.c === 0, "删除后 D1 行已移除");

  console.log("== 4. 独立登出与按 IP 限流 ==");
  const webOut = await api("/api/logout", {
    method: "POST",
    cookie,
    headers: { Origin: BASE, "Sec-Fetch-Site": "same-origin", "X-Requested-With": "1" }
  });
  assert(webOut.status === 200, "Web Cookie 登出成功");
  assert((await api("/api/me/shares", { token })).status === 200, "Web 登出后扩展 Token 仍有效");
  assert((await api("/api/logout", { method: "POST", token })).status === 200, "扩展 Token 登出成功");
  assert((await api("/api/me/shares", { token })).status === 401, "扩展登出后 Token 立即失效");

  for (let i = 0; i < 5; i++) {
    assert((await api("/api/login", { method: "POST", body: { password: "wrong", mode: "token" } })).status === 401, `错误密码第 ${i + 1} 次 401`);
  }
  assert((await api("/api/login", { method: "POST", body: { password: ADMIN_PASSWORD, mode: "token" } })).status === 429, "5 次失败后 IP 锁定 429");
  queryD1("DELETE FROM login_attempts");

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) {
    console.log("失败项:", failures.join("; "));
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
