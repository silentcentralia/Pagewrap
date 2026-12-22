// worker/test/routing.test.mjs
// F43 内容域隔离：host 路由分流、旧链接 302、内容域安全响应头、robots.txt、
// 以及 shareUrl/assetUrl 在配置 CONTENT_HOST 时指向内容域（未配置/开发 host 回落原 origin）。
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { handleMyShares } from "../src/share.js";
import { handleUploadAsset } from "../src/assets.js";
import { accountOrigin, contentOrigin, contentSecurityHeaders, isDevHost } from "../src/util.js";

const CONTENT = "share.example.com";   // 内容域（用户内容）
const APP = "account.example.com";     // 账户域（token）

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
      get: async () => wrappedObject(),
      put: async () => ({})
    },
    ...overrides
  };
}

const get = (url, env) => worker.fetch(new Request(url), env, {});

// ---- 纯函数：isDevHost / contentOrigin / 安全头 ----

test("isDevHost: localhost / 127.0.0.1 / [::1] / *.workers.dev 视为开发 host", () => {
  for (const h of ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1", "web-share.user.workers.dev", "LOCALHOST"]) {
    assert.equal(isDevHost(h), true, h);
  }
  for (const h of ["share.example.com", "account.example.com", "workers.dev", "notlocalhost"]) {
    assert.equal(isDevHost(h), false, h);
  }
});

test("contentOrigin: 未配置 CONTENT_HOST → 回落请求 origin", () => {
  const req = { url: `https://${APP}/api/share` };
  assert.equal(contentOrigin(req, {}), `https://${APP}`);
  assert.equal(contentOrigin(req, { CONTENT_HOST: "" }), `https://${APP}`);
  assert.equal(contentOrigin(req, { CONTENT_HOST: "   " }), `https://${APP}`);
});

test("contentOrigin: 配置后生产 host → 内容域；开发 host → 仍是请求 origin", () => {
  const prod = { url: `https://${APP}/api/share` };
  assert.equal(contentOrigin(prod, { CONTENT_HOST: CONTENT }), `https://${CONTENT}`);
  // 内容域自身请求 → 仍是内容域（幂等）
  assert.equal(contentOrigin({ url: `https://${CONTENT}/abc` }, { CONTENT_HOST: CONTENT }), `https://${CONTENT}`);
  // 本地开发/预览不得被生产配置带偏（否则 integration.mjs 的 GET /{id} 会变 302）
  assert.equal(contentOrigin({ url: "http://localhost:8787/api/share" }, { CONTENT_HOST: CONTENT }), "http://localhost:8787");
  assert.equal(contentOrigin({ url: "https://web-share.u.workers.dev/api/share" }, { CONTENT_HOST: CONTENT }), "https://web-share.u.workers.dev");
  // wrangler dev 会把 request.url 重写成第一条 custom domain 路由的 host（实测），协议仍是 http:
  assert.equal(contentOrigin({ url: `http://${APP}/api/share` }, { CONTENT_HOST: CONTENT }), `http://${APP}`);
});

test("accountOrigin: 未配置 → 请求 origin；生产 → ACCOUNT_HOST；开发 host → 请求 origin", () => {
  const req = { url: `https://${CONTENT}/app` };
  assert.equal(accountOrigin(req, {}), `https://${CONTENT}`, '未配置 ACCOUNT_HOST → 回落请求 origin');
  assert.equal(accountOrigin(req, { ACCOUNT_HOST: APP }), `https://${APP}`, '内容域请求 → 账户域');
  assert.equal(accountOrigin({ url: `https://${APP}/app` }, { ACCOUNT_HOST: APP }), `https://${APP}`, '账户域自身幂等');
  assert.equal(accountOrigin({ url: "http://localhost:8787/app" }, { ACCOUNT_HOST: APP }), "http://localhost:8787", '本地 dev 不跳转');
});

test("contentSecurityHeaders: nosniff + no-referrer + noindex", () => {
  const h = contentSecurityHeaders();
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["Referrer-Policy"], "no-referrer");
  assert.match(h["X-Robots-Tag"], /noindex/);
});

// ---- 内容域路由 ----

test("内容域: GET /{shortId} 返回分享内容 + 安全响应头", async () => {
  const res = await get(`https://${CONTENT}/abc1234567`, makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("x-robots-tag"), /noindex/);
  const text = await res.text();
  assert.ok(text.includes("内容"), "wrapped 内容原样返回");
});

test("内容域: 账户页面 302 回账户域（老书签/老配置友好），不在此渲染账户 UI", async () => {
  for (const p of ["/", "/app", "/admin", "/login", "/register", "/settings"]) {
    const res = await get(`https://${CONTENT}${p}`, makeEnv());
    assert.equal(res.status, 302, `${p} 应 302`);
    assert.equal(res.headers.get("location"), `https://${APP}${p}`, `${p} 跳回账户域同路径`);
  }
});

test("内容域: /api/* 与未知路径仍 404（隔离的核心边界，不给接口留跟重定向的坑）", async () => {
  for (const p of ["/api/me/shares", "/api/share", "/api/admin/users", "/no-such-page-xyz", "/app/extra"]) {
    const res = await get(`https://${CONTENT}${p}`, makeEnv());
    assert.equal(res.status, 404, `${p} 应 404`);
  }
});

test("内容域: /privacy 可达且不 noindex（政策 URL 需可公开访问/可索引）", async () => {
  const res = await get(`https://${CONTENT}/privacy`, makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), null, "政策页不得 noindex");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", "其余安全头保留");
  assert.match(await res.text(), /隐私政策/);
});

test("内容域: robots.txt 全站禁爬（但放行 /privacy）", async () => {
  const res = await get(`https://${CONTENT}/robots.txt`, makeEnv());
  assert.equal(res.status, 200);
  const txt = await res.text();
  assert.match(txt, /Allow: \/privacy/);
  assert.match(txt, /Disallow: \/\s*$/);
});

test("内容域: /assets/* 直接服务（不经 302），带沙箱 CSP 且校验文件名格式", async () => {
  const env = makeEnv({
    SHARE_BUCKET: {
      get: async (key) => (key === "images/x.png"
        ? { body: new ReadableStream({ start(c) { c.close(); } }), httpMetadata: { contentType: "image/png" } }
        : key === "images/a1b2c3d4e5f6.svg"
          ? { body: new ReadableStream({ start(c) { c.close(); } }), httpMetadata: { contentType: "image/svg+xml" } }
          : null),
      put: async () => ({})
    }
  });
  const res = await get(`https://${CONTENT}/assets/x.png`, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy") || "", /sandbox/);

  const svg = await get(`https://${CONTENT}/assets/a1b2c3d4e5f6.svg`, env);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-security-policy") || "", /default-src 'none'/);
  assert.match(svg.headers.get("content-security-policy") || "", /sandbox/);

  const badExt = await get(`https://${CONTENT}/assets/evil.html`, env);
  assert.equal(badExt.status, 400, "非法扩展名返回 400");
  const badPath = await get(`https://${CONTENT}/assets/sub/x.png`, env);
  assert.equal(badPath.status, 400, "含子路径斜杠返回 400");
});

// ---- 账户域路由（隔离生效）----

test("账户域: 旧短链接 302 到内容域（历史分享不失效）", async () => {
  const res = await get(`https://${APP}/abc1234567`, makeEnv());
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `https://${CONTENT}/abc1234567`);
});

test("账户域: 旧资产 URL 302 到内容域（旧分享 HTML 里的绝对资产 URL 仍可用）", async () => {
  const res = await get(`https://${APP}/assets/abc.png`, makeEnv());
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `https://${CONTENT}/assets/abc.png`);
});

test("账户域: /app 等页面与 API 命名空间照旧（不被隔离影响）", async () => {
  const app = await get(`https://${APP}/app`, makeEnv());
  assert.equal(app.status, 200);
  assert.match(await app.text(), /<html/i);

  const notFound = await get(`https://${APP}/api/list`, makeEnv());
  assert.equal(notFound.status, 404);

  // 已移除的遗留服务端 LLM 代理/设置接口一律返回 404（含开放/本地模式）
  for (const [method, p] of [
    ["GET", "/api/me/settings"],
    ["PUT", "/api/me/settings"],
    ["POST", "/api/me/llm-test"],
    ["POST", "/api/summarize"]
  ]) {
    const rProd = await worker.fetch(new Request(`https://${APP}${p}`, { method }), makeEnv(), {});
    assert.equal(rProd.status, 404, `账户域 ${method} ${p} 已下线，应返回 404`);
    const rLocal = await worker.fetch(new Request(`http://localhost:8787${p}`, { method }), makeEnv(), {});
    assert.equal(rLocal.status, 404, `本地/开放模式 ${method} ${p} 已下线，应返回 404`);
  }

  const robots = await get(`https://${APP}/robots.txt`, makeEnv());
  assert.equal(robots.status, 200);
  const robotsTxt = await robots.text();
  assert.match(robotsTxt, /Disallow: \/app/);
  assert.match(robotsTxt, /Allow: \/privacy/, "政策页显式放行索引");
});

// ---- 开发 host：隔离不生效（保持本地开发与集成测试行为）----

test("开发 host: 配置了 CONTENT_HOST 也不 302、不加内容域响应头", async () => {
  const res = await get("http://localhost:8787/abc1234567", makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("location"), null);
  assert.equal(res.headers.get("x-robots-tag"), null);
  assert.ok((await res.text()).includes("内容"));
});

test("开发 host: 未配置 CONTENT_HOST 时 /{shortId} 仍是本地 view", async () => {
  const res = await get("http://127.0.0.1:8787/abc1234567", makeEnv({ CONTENT_HOST: "" }));
  assert.equal(res.status, 200);
});

// 回归守卫：wrangler dev 会把请求 URL 重写成第一条 custom domain 路由（http://account.example.com/...），
// 若只看 hostname 会把本地 dev 误判成生产 → 本地 e2e（integration.mjs 的 GET /{id}）全变 302。
test("开发 host: http:// + 生产 hostname（wrangler dev 重写）→ 不隔离", async () => {
  const res = await get(`http://${APP}/abc1234567`, makeEnv());
  assert.equal(res.status, 200, "不得 302");
  assert.equal(res.headers.get("location"), null);
  assert.equal(res.headers.get("x-robots-tag"), null, "内容域响应头也不该加");

  const shares = await handleMyShares(
    new Request(`http://${APP}/api/me/shares`, { headers: { Authorization: "Bearer tok" } }),
    makeMySharesEnv()
  );
  assert.equal((await shares.json()).shares[0].shareUrl, `http://${APP}/abc1234567`);
});

// ---- 链接生成：shareUrl / assetUrl 指向内容域 ----

function makeMySharesEnv() {
  return {
    CONTENT_HOST: CONTENT,
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "secret123",
    DB: {
      prepare() {
        return {
          bind() {
            return {
              first: async () => ({ id: 1, username: "alice", role: "user", status: "approved" }),
              all: async () => ({ results: [{ short_id: "abc1234567", title: "t", url: "https://ex.com", created_at: "2026-09-22T00:00:00Z", summary: null, meta: null }] }),
              run: async () => ({ success: true })
            };
          }
        };
      }
    }
  };
}

test("handleMyShares: shareUrl 指向内容域（配置 CONTENT_HOST 时）", async () => {
  const req = new Request(`https://${APP}/api/me/shares`, { headers: { Authorization: "Bearer tok" } });
  const res = await handleMyShares(req, makeMySharesEnv());
  const body = await res.json();
  assert.equal(body.shares[0].shareUrl, `https://${CONTENT}/abc1234567`);
});

test("handleMyShares: 开发 host 上仍回落请求 origin（本地调试可点开）", async () => {
  const req = new Request("http://localhost:8787/api/me/shares", { headers: { Authorization: "Bearer tok" } });
  const res = await handleMyShares(req, makeMySharesEnv());
  const body = await res.json();
  assert.equal(body.shares[0].shareUrl, "http://localhost:8787/abc1234567");
});

test("handleUploadAsset: assetUrl 指向内容域", async () => {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3])], "x.png", { type: "image/png" }));
  const req = new Request(`https://${APP}/api/upload-asset`, { method: "POST", body: form });
  const env = { ALLOW_OPEN_MODE: "true", CONTENT_HOST: CONTENT, SHARE_BUCKET: { put: async () => ({}) } };
  const body = await (await handleUploadAsset(req, env)).json();
  assert.equal(body.success, true);
  assert.match(body.assetUrl, new RegExp(`^https://${CONTENT}/assets/.+\\.png$`));
});
