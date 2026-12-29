// worker/test/routing.test.mjs — 双域名彻底隔离（互不跳转）、script-src 'none' CSP、DEV_MODE 显式识别与错误配置 500
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { accountOrigin, contentOrigin, contentSecurityHeaders, getDomainConfig, isDevHost, isLocalRequest, SHARE_PAGE_CSP } from "../src/util.js";

const CONTENT = "share.example.com";
const APP = "account.example.com";

function wrappedObject(html = "<!DOCTYPE html><html><body><p>内容</p></body></html>") {
  return {
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(html)); c.close(); } }),
    customMetadata: { wrapped: "1", title: "t" }
  };
}

function makeEnv(overrides = {}) {
  return {
    CONTENT_HOST: CONTENT,
    ACCOUNT_HOST: APP,
    SHARE_BUCKET: {
      get: async (key) => (key === "abc1234567" ? wrappedObject() : null),
      put: async () => ({})
    },
    ...overrides
  };
}

const get = (url, env) => worker.fetch(new Request(url), env, {});

test("isDevHost / isLocalRequest: 不再按明文 http: 放行，只认显式 DEV_MODE 或本地主机名", () => {
  for (const h of ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1", "web-share.user.workers.dev", "LOCALHOST"]) {
    assert.equal(isDevHost(h), true, h);
  }
  for (const h of [CONTENT, APP, "workers.dev", "notlocalhost"]) {
    assert.equal(isDevHost(h), false, h);
  }

  // 修复原 Bug #5：生产域名明文 http:// 绝不视为本地请求
  assert.equal(isLocalRequest(new Request(`http://${APP}/abc1234567`), makeEnv()), false);
  assert.equal(isLocalRequest(new Request(`http://${CONTENT}/abc1234567`), makeEnv()), false);

  // 显式 DEV_MODE=true 才视为本地开发（支持 wrangler dev 重写 custom domain）
  assert.equal(isLocalRequest(new Request(`http://${APP}/abc1234567`), makeEnv({ DEV_MODE: "true" })), true);
  assert.equal(isLocalRequest(new Request("http://localhost:8787/abc1234567"), makeEnv()), true);
});

test("配置错误守卫（修复 Bug #22）：漏配 ACCOUNT_HOST 或两域相同返回 500 而非死循环", async () => {
  assert.ok(getDomainConfig(new Request(`https://${CONTENT}/app`), { CONTENT_HOST: CONTENT }).error);
  assert.ok(getDomainConfig(new Request(`https://${APP}/app`), { ACCOUNT_HOST: APP }).error);
  assert.ok(getDomainConfig(new Request(`https://${APP}/app`), { ACCOUNT_HOST: APP, CONTENT_HOST: APP }).error);

  const r1 = await get(`https://${CONTENT}/app`, makeEnv({ ACCOUNT_HOST: "" }));
  assert.equal(r1.status, 500);
  const r2 = await get(`https://${APP}/app`, makeEnv({ CONTENT_HOST: APP }));
  assert.equal(r2.status, 500);
});

test("CORS 预检：包含 DELETE 且不含 PUT、不开启 Allow-Credentials", async () => {
  const res = await worker.fetch(new Request(`https://${APP}/api/me/shares/abc123456789`, { method: "OPTIONS" }), makeEnv(), {});
  assert.equal(res.status, 204);
  const methods = res.headers.get("access-control-allow-methods") || "";
  assert.match(methods, /\bDELETE\b/);
  assert.ok(!/\bPUT\b/.test(methods));
  assert.equal(res.headers.get("access-control-allow-credentials"), null);
});

test("内容域: GET /{shortId} 返回内容 + 严格 script-src 'none' CSP 与反爬头", async () => {
  const res = await get(`https://${CONTENT}/abc1234567`, makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-security-policy"), SHARE_PAGE_CSP);
  assert.match(res.headers.get("content-security-policy") || "", /script-src 'none'/);
  assert.match(res.headers.get("content-security-policy") || "", /object-src 'none'/);
  assert.match(res.headers.get("content-security-policy") || "", /base-uri 'none'/);
  assert.match(res.headers.get("content-security-policy") || "", /form-action 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("x-robots-tag") || "", /noindex/);
  assert.ok((await res.text()).includes("内容"));
});

test("内容域彻底隔离：/, /app, /login, /admin, /register, /api/*, /assets/* 一律 404（互不跳转）", async () => {
  for (const p of ["/", "/app", "/login", "/admin", "/register", "/settings", "/api/me/shares", "/api/upload", "/assets/a.png", "/no-such-page"]) {
    const res = await get(`https://${CONTENT}${p}`, makeEnv());
    assert.equal(res.status, 404, `内容域 ${p} 应返回 404`);
    assert.equal(res.headers.get("location"), null, `内容域 ${p} 不得 302 跳转`);
  }
});

test("内容域: /privacy 可达且不 noindex；/robots.txt 放行 /privacy", async () => {
  const priv = await get(`https://${CONTENT}/privacy`, makeEnv());
  assert.equal(priv.status, 200);
  assert.equal(priv.headers.get("x-robots-tag"), null);
  assert.equal(priv.headers.get("x-content-type-options"), "nosniff");

  const robots = await get(`https://${CONTENT}/robots.txt`, makeEnv());
  assert.equal(robots.status, 200);
  const txt = await robots.text();
  assert.match(txt, /Allow: \/privacy/);
  assert.match(txt, /Disallow: \/\s*$/);
});

test("账户域彻底隔离：GET / 重定向到 /app；短链接/未知路径/已删接口一律 404（互不跳内容域）", async () => {
  const home = await get(`https://${APP}/`, makeEnv());
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/app");

  for (const p of ["/app", "/login", "/privacy"]) {
    const r = await get(`https://${APP}${p}`, makeEnv());
    assert.equal(r.status, 200, `账户域 ${p} 应 200`);
  }

  for (const p of [
    "/abc1234567",
    "/favicon.ico",
    "/unknown-path",
    "/admin",
    "/register",
    "/settings",
    "/assets/x.png",
    "/api/share",
    "/api/register",
    "/api/upload-asset",
    "/api/admin/users"
  ]) {
    const r = await get(`https://${APP}${p}`, makeEnv());
    assert.equal(r.status, 404, `账户域 ${p} 应 404`);
    assert.equal(r.headers.get("location"), null, `账户域 ${p} 不得 302`);
  }
});

test("生产明文 HTTP 不绕过隔离：http://account.example.com/{shortId} 仍 404", async () => {
  const res = await get(`http://${APP}/abc1234567`, makeEnv());
  assert.equal(res.status, 404);
});

test("本地开发模式（localhost 或 DEV_MODE=true）：单域可用且分享页仍启用 script-src 'none' CSP", async () => {
  const rLocal = await get("http://localhost:8787/abc1234567", makeEnv());
  assert.equal(rLocal.status, 200);
  assert.equal(rLocal.headers.get("content-security-policy"), SHARE_PAGE_CSP);
  assert.equal(rLocal.headers.get("x-robots-tag"), null);

  const rDevFlag = await get(`http://${APP}/abc1234567`, makeEnv({ DEV_MODE: "true" }));
  assert.equal(rDevFlag.status, 200);
  assert.equal(rDevFlag.headers.get("content-security-policy"), SHARE_PAGE_CSP);
});

test("origin 与 contentSecurityHeaders 辅助函数", () => {
  assert.equal(contentOrigin(new Request(`https://${APP}/api/upload`), makeEnv()), `https://${CONTENT}`);
  assert.equal(accountOrigin(new Request(`https://${CONTENT}/abc`), makeEnv()), `https://${APP}`);
  assert.equal(contentOrigin(new Request("http://localhost:8787/api/upload"), makeEnv()), "http://localhost:8787");
  assert.equal(contentSecurityHeaders({ noindex: true, isSharePage: true })["Content-Security-Policy"], SHARE_PAGE_CSP);
});
