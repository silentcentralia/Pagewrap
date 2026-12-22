// worker/test/share.test.mjs
// handleShare / handleUpload 大小限制单元测试（开放模式：env 无 DB/ADMIN_*）
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleShare, handleUpload, handleView, sanitizeMeta } from "../src/share.js";
import { handleUploadAsset } from "../src/assets.js";

const MB = 1024 * 1024;

function makeEnv(extra = {}) {
  const puts = [];
  const env = {
    ALLOW_OPEN_MODE: "true",
    SHARE_BUCKET: {
      put: async (key, value, opts) => { puts.push({ key, value, opts }); }
    },
    ...extra
  };
  return { env, puts };
}

// 多用户模式 env：DB mock 记录 INSERT 的 sql/args；lookupUserByToken 的 first() 返回 approved user
function makeMultiUserEnv() {
  const puts = [];
  const runs = [];
  const env = {
    SHARE_BUCKET: {
      put: async (key, value, opts) => { puts.push({ key, value, opts }); }
    },
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              first: async () => ({ id: 1, username: "alice", role: "user", status: "approved" }),
              run: async () => { runs.push({ sql, args }); return { success: true }; }
            };
          }
        };
      }
    },
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "secret123"
  };
  return { env, puts, runs };
}

function makeShareRequest(body, url = "https://share.example.com/") {
  return { json: async () => body, url };
}

function makeUploadRequest(fields, extra = {}) {
  return {
    formData: async () => ({ get: (k) => fields[k] ?? null }),
    url: "https://share.example.com/",
    ...extra
  };
}

test("fail-closed: 未配多用户且未显式 ALLOW_OPEN_MODE=true → share/upload/upload-asset 一律 503 且不写 R2", async () => {
  const { env, puts } = makeEnv({ ALLOW_OPEN_MODE: "" });
  const r1 = await handleShare(makeShareRequest({ html: "<p>x</p>", title: "t" }), env);
  assert.equal(r1.status, 503);
  const r2 = await handleUpload(makeUploadRequest({
    file: { type: "text/html", name: "p.html", size: 10, text: async () => "<p>x</p>" }
  }), env);
  assert.equal(r2.status, 503);
  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3])], "x.png", { type: "image/png" }));
  const r3 = await handleUploadAsset(new Request("https://account.example.com/api/upload-asset", { method: "POST", body: form }), env);
  assert.equal(r3.status, 503);
  assert.equal(puts.length, 0, "未通过鉴权不得写入 R2");
});

test("handleShare: HTML 小于 5MB 字节 → 200 success 且写入 R2", async () => {
  const { env, puts } = makeEnv();
  const small = "<p>" + "a".repeat(1024) + "</p>";
  const res = await handleShare(makeShareRequest({ html: small, title: "t", url: "https://e.com" }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(puts.length, 1);
});

test("handleShare: HTML 字节数恰好在 5MB → 通过（上限含等号）", async () => {
  const res = await handleShare(makeShareRequest({ html: "a".repeat(5 * MB) }), makeEnv().env);
  assert.equal(res.status, 200);
});

test("handleShare: HTML 超过 5MB 字节 → 400 Content too large", async () => {
  const res = await handleShare(makeShareRequest({ html: "a".repeat(5 * MB + 1) }), makeEnv().env);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /5MB/);
});

test("handleShare: 中文内容字符数 < 5M 但字节数 > 5MB → 400（字节级判断）", async () => {
  // 180 万中文字符：.length ≈ 1.8M（低于旧式 2M/5M 字符判断），UTF-8 字节 ≈ 5.4M > 5MB
  const res = await handleShare(makeShareRequest({ html: "汉".repeat(1_800_000) }), makeEnv().env);
  assert.equal(res.status, 400);
});

test("handleUpload: wrapped HTML 文件字节 > 50MB → 400 File too large", async () => {
  const res = await handleUpload(makeUploadRequest({
    wrapped: "1",
    file: { type: "text/html", name: "page.html", size: 50 * MB + 1, text: async () => "x".repeat(50 * MB + 1) }
  }), makeEnv().env);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /50MB/);
});

test("handleUpload: wrapped HTML 文件字节恰好 50MB → 200（上限含等号）", async () => {
  const { env, puts } = makeEnv();
  const res = await handleUpload(makeUploadRequest({
    wrapped: "1",
    file: { type: "text/html", name: "page.html", size: 50 * MB, stream: () => new ReadableStream() }
  }), env);
  assert.equal(res.status, 200, "恰为 50MB 应通过（file.size > maxBytes 为严格大于）");
  assert.equal(puts.length, 1);
});

test("handleUpload: env.MAX_HTML_BYTES 覆盖上限 → 超覆盖值 400 且错误带覆盖后 MB 数", async () => {
  const env = makeEnv().env;
  env.MAX_HTML_BYTES = "1000000"; // 覆盖为 1MB
  const res = await handleUpload(makeUploadRequest({
    wrapped: "1",
    file: { type: "text/html", name: "page.html", size: 1000001, text: async () => "x".repeat(1000001) }
  }), env);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /max 1MB/);
});

test("handleUpload: 非 wrapped HTML 文件字节 > 5MB → 400 File too large", async () => {
  const res = await handleUpload(makeUploadRequest({
    file: { type: "text/html", name: "page.html", size: 5 * MB + 1, text: async () => "x".repeat(5 * MB + 1) }
  }), makeEnv().env);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /5MB/);
});

test("handleUpload: wrapped=1 → 流式 put（不调 file.text），customMetadata.wrapped=1", async () => {
  const { env, puts } = makeEnv();
  let textCalled = false;
  const file = {
    type: "text/html", name: "page.html", size: 1024,
    stream: () => new ReadableStream(),
    text: async () => { textCalled = true; return "x"; }
  };
  const res = await handleUpload(makeUploadRequest({
    file, wrapped: "1", title: "t", url: "https://e.com",
    meta: JSON.stringify({ author: "a" }),
    summaryJson: JSON.stringify({ fields: { s: "x" }, formats: { s: "rich_text" }, labels: { s: "摘要" } })
  }), env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].opts.customMetadata.wrapped, "1");
  assert.equal(typeof puts[0].value?.pipeTo, "function", "put 收到的是流而非字符串");
  assert.equal(textCalled, false, "wrapped 路径不得读取 file.text()");
});

test("handleUpload: wrapped=1 多用户模式 → D1 INSERT 落 summary/summary_json/meta/r2_key（summary 截断 ≤200）", async () => {
  const { env, puts, runs } = makeMultiUserEnv();
  const file = {
    type: "text/html", name: "page.html", size: 1024,
    stream: () => new ReadableStream(),
    text: async () => { throw new Error("wrapped 路径不得调用 text()"); }
  };
  const summaryJson = {
    fields: { s: "x".repeat(300), extra: "y" },
    formats: { s: "rich_text" },
    labels: { s: "摘要" }
  };
  const res = await handleUpload(makeUploadRequest({
    file, wrapped: "1", title: "t", url: "https://e.com",
    meta: JSON.stringify({ author: "a", hacker: "ignored" }),
    summaryJson: JSON.stringify(summaryJson)
  }, { headers: { get: (name) => name === "Authorization" ? "Bearer test-token" : null } }), env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].opts.customMetadata.wrapped, "1");
  assert.equal(runs.length, 1, "多用户模式写入 D1 一行");
  const { sql, args } = runs[0];
  assert.match(sql, /INSERT INTO shares \(short_id, user_id, title, url, created_at, summary, summary_json, meta, r2_key\)/);
  assert.equal(args.length, 9);
  assert.equal(args[0], puts[0].key, "short_id = r2_key");
  assert.equal(args[1], 1, "user_id 取自 requireUser");
  assert.equal(args[2], "t", "title 取自表单字段");
  assert.equal(args[3], "https://e.com", "url 取自表单字段");
  assert.equal(args[4], puts[0].opts.customMetadata.createdAt, "created_at");
  assert.equal(args[5], "x".repeat(200), "summary 为 fields 首值且截断到 200");
  assert.equal(args[6], JSON.stringify(summaryJson), "summary_json 整对象 JSON");
  assert.equal(args[7], JSON.stringify({ author: "a" }), "meta 白名单后 JSON（hacker 忽略）");
  assert.equal(args[8], puts[0].key, "r2_key = short_id");
});

test("sanitizeMeta: 白名单键 + 截断 + 非字符串忽略 + 非对象返回空", () => {
  assert.deepEqual(sanitizeMeta(null), {});
  assert.deepEqual(sanitizeMeta("x"), {});
  const out = sanitizeMeta({
    title: "t", author: "a".repeat(500), description: "d",
    hacker: "boom", capturedAt: "2026-08-04T00:00:00Z", empty: "   ",
  });
  assert.equal(out.title, "t");
  assert.equal(out.author.length, 100, "author 截断到 100");
  assert.equal(out.description, "d");
  assert.equal("hacker" in out, false, "非白名单键忽略");
  assert.equal(out.capturedAt, "2026-08-04T00:00:00Z");
  assert.equal("empty" in out, false, "空白串忽略");
});

test("handleShare: 开放模式 R2 对象含 meta 与 summaryJson", async () => {
  const { env, puts } = makeEnv();
  const res = await handleShare(makeShareRequest({
    html: "<p>x</p>", title: "t", url: "https://e.com",
    meta: { author: "a", description: "d" },
    summaryJson: { fields: { s: "x" }, formats: { s: "rich_text" }, labels: { s: "摘要" } },
  }), env);
  assert.equal(res.status, 200);
  const stored = JSON.parse(puts[0].value);
  assert.equal(stored.meta.author, "a");
  assert.deepEqual(stored.summaryJson.formats, { s: "rich_text" });
});

test("handleView: customMetadata.wrapped=1 → 原样返回原始 HTML（不做信息栏包装）", async () => {
  const rawHtml = "<!DOCTYPE html><html><head></head><body><p>内容</p></body></html>";
  const object = {
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(rawHtml)); c.close(); } }),
    customMetadata: { wrapped: "1", title: "t" }
  };
  const env = { SHARE_BUCKET: { get: async () => object } };
  const res = await handleView("abc1234567", env, {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const text = await res.text();
  assert.ok(text.includes("<p>内容</p>"), "原样返回正文");
  assert.ok(!text.includes("web-share-info-bar"), "不注入信息栏（扩展已烘进外壳）");
});

test("handleView: 非 wrapped 对象 → 仍走 JSON+现包路径（向后兼容）", async () => {
  // 用完整 HTML 文档：wrapHtmlContent 的完整文档分支注入 id="web-share-info-bar"
  //（片段分支只注入 .share-info-bar，不匹配该串）；这是旧对象（保存的完整页）的常态。
  const oldHtml = "<!DOCTYPE html><html><head><title>t</title></head><body><p>旧</p></body></html>";
  const object = {
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ html: oldHtml, title: "t" }))); c.close(); } }),
    customMetadata: { title: "t" },
    json: async () => ({ html: oldHtml, title: "t", meta: null, summaryJson: null, views: 0 })
  };
  const env = { SHARE_BUCKET: { get: async () => object } };
  const res = await handleView("abc1234567", env, {});
  const text = await res.text();
  assert.ok(text.includes("<p>旧</p>"), "内容仍在");
  assert.ok(text.includes("web-share-info-bar"), "非 wrapped 仍注入信息栏");
});
