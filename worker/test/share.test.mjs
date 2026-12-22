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

// 模拟真实 R2ObjectBody：单次消费约束（重复调 text()/json() 抛 TypeError），并暴露 body 流
function makeR2Object(rawString, customMetadata = {}) {
  let consumed = false;
  const consume = () => {
    if (consumed) throw new TypeError("Body has already been used");
    consumed = true;
    return rawString;
  };
  return {
    customMetadata,
    get body() {
      const text = consume();
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(text));
          c.close();
        }
      });
    },
    text: async () => consume(),
    json: async () => JSON.parse(consume()),
    get consumed() { return consumed; }
  };
}

test("handleShare: 写入时完成消毒与包装，R2 存成品 HTML（wrapped=1 + text/html; charset=utf-8），读路径零缓冲流式直出", async () => {
  const { env, puts } = makeEnv();
  const res = await handleShare(makeShareRequest({
    html: '<script>evil()</script><img src="https://x/a.png" onerror="xss()"><p>正文</p>',
    title: "测试页",
    url: "https://e.com/page",
    meta: { author: "a", description: "d" },
    summaryJson: { fields: { s: "**重点**" }, formats: { s: "rich_text" }, labels: { s: "摘要" } },
    qaJson: { version: 1, turns: [{ q: "问?", a: "**答**" }] },
  }), env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);

  const put = puts[0];
  assert.equal(put.opts.httpMetadata.contentType, "text/html; charset=utf-8");
  assert.equal(put.opts.customMetadata.wrapped, "1");
  assert.equal(put.opts.customMetadata.title, "测试页");
  assert.equal(put.opts.customMetadata.sourceUrl, "https://e.com/page");
  assert.ok(put.opts.customMetadata.createdAt, "保留 createdAt");

  const storedHtml = put.value;
  assert.equal(typeof storedHtml, "string");
  assert.ok(storedHtml.includes("<!DOCTYPE html>"), "写入时已包装为完整 HTML");
  assert.ok(storedHtml.includes("<p>正文</p>"), "正文保留");
  assert.ok(!storedHtml.includes("evil()"), "写入时已剥离 <script>");
  assert.ok(!storedHtml.includes("onerror=\"xss()\""), "写入时已剥离 onerror");
  assert.ok(storedHtml.includes("a") && storedHtml.includes("d"), "meta 已烘进 HTML");
  assert.ok(storedHtml.includes('id="web-share-fields"') && storedHtml.includes("<strong>重点</strong>"), "摘要已烘进 HTML");
  assert.ok(storedHtml.includes('id="web-share-qa"') && storedHtml.includes("Q：问?") && storedHtml.includes("<strong>答</strong>"), "问答已烘进 HTML");

  // 读路径应直接走 wrapped="1" 流式分支，不调 text()/json()
  let textOrJsonCalled = false;
  const r2Obj = {
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(storedHtml)); c.close(); } }),
    customMetadata: put.opts.customMetadata,
    text: async () => { textOrJsonCalled = true; return storedHtml; },
    json: async () => { textOrJsonCalled = true; return JSON.parse(storedHtml); }
  };
  const viewRes = await handleView(put.key, { SHARE_BUCKET: { get: async () => r2Obj } }, {});
  assert.equal(viewRes.status, 200);
  assert.equal(textOrJsonCalled, false, "读取 wrapped=1 对象不得缓冲调用 text()/json()");
  assert.equal(await viewRes.text(), storedHtml, "流式返回内容与 R2 写入成品逐字一致");
});

test("handleShare: 多用户模式写入成品 HTML 到 R2 且 D1 仍落 summary/summary_json/meta/r2_key", async () => {
  const { env, puts, runs } = makeMultiUserEnv();
  const summaryJson = { fields: { s: "摘要预览" }, formats: { s: "text" }, labels: { s: "摘要" } };
  const res = await handleShare({
    json: async () => ({
      html: "<p>hello</p>",
      title: "my-title",
      url: "https://e.com/u",
      meta: { author: "alice", hacker: "drop" },
      summaryJson
    }),
    url: "https://share.example.com/",
    headers: { get: (name) => name === "Authorization" ? "Bearer tok" : null }
  }, env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].opts.customMetadata.wrapped, "1");
  assert.equal(puts[0].opts.httpMetadata.contentType, "text/html; charset=utf-8");
  assert.equal(runs.length, 1);
  const { args } = runs[0];
  assert.equal(args[0], puts[0].key);
  assert.equal(args[1], 1);
  assert.equal(args[2], "my-title");
  assert.equal(args[3], "https://e.com/u");
  assert.equal(args[5], "摘要预览");
  assert.equal(args[6], JSON.stringify(summaryJson));
  assert.equal(args[7], JSON.stringify({ author: "alice" }));
  assert.equal(args[8], puts[0].key);
});

test("handleUpload: 非 wrapped HTML → 写入时消毒并包装，R2 存成品 HTML（wrapped=1）且读路径流式直出", async () => {
  const { env, puts } = makeEnv();
  const rawHtml = '<html><head><title>上传标题</title></head><body><script>bad()</script><a href="javascript:alert(1)">点</a><p>上传正文</p></body></html>';
  const file = {
    type: "text/html",
    name: "upload.html",
    size: new TextEncoder().encode(rawHtml).byteLength,
    text: async () => rawHtml
  };
  const res = await handleUpload(makeUploadRequest({ file }), env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);

  const put = puts[0];
  assert.equal(put.opts.httpMetadata.contentType, "text/html; charset=utf-8");
  assert.equal(put.opts.customMetadata.wrapped, "1");
  assert.equal(put.opts.customMetadata.title, "上传标题");
  assert.equal(put.opts.customMetadata.originalName, "upload.html");
  assert.ok(put.opts.customMetadata.createdAt, "保留 createdAt");

  const storedHtml = put.value;
  assert.ok(storedHtml.includes("web-share-info-bar"), "写入时已注入信息栏");
  assert.ok(storedHtml.includes("上传标题"), "标题已烘进信息栏");
  assert.ok(storedHtml.includes("<p>上传正文</p>"), "正文保留");
  assert.ok(!storedHtml.includes("bad()"), "写入时已剥离 <script>");
  assert.ok(!/href="javascript:/i.test(storedHtml), "写入时已中性化 javascript: URL");

  let textCalled = false;
  const r2Obj = {
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(storedHtml)); c.close(); } }),
    customMetadata: put.opts.customMetadata,
    text: async () => { textCalled = true; return storedHtml; }
  };
  const viewRes = await handleView(put.key, { SHARE_BUCKET: { get: async () => r2Obj } }, {});
  assert.equal(viewRes.status, 200);
  assert.equal(textCalled, false, "非 wrapped 上传的成品读路径走流式直出");
  assert.equal(await viewRes.text(), storedHtml);
});

test("handleUpload: 非 wrapped 多用户模式 → 写入消毒成品 HTML 且 D1 落 summary/summary_json/meta/r2_key", async () => {
  const { env, puts, runs } = makeMultiUserEnv();
  const rawHtml = "<p>多用户上传</p><script>evil()</script>";
  const summaryJson = { fields: { s: "**要点**" }, formats: { s: "rich_text" }, labels: { s: "摘要" } };
  const file = {
    type: "text/html",
    name: "doc.html",
    size: new TextEncoder().encode(rawHtml).byteLength,
    text: async () => rawHtml
  };
  const res = await handleUpload(makeUploadRequest({
    file,
    title: "覆盖标题",
    url: "https://e.com/doc",
    meta: JSON.stringify({ author: "bob", bad: "ignore" }),
    summaryJson: JSON.stringify(summaryJson),
    qaJson: JSON.stringify({ version: 1, turns: [{ q: "Q", a: "A" }] })
  }, { headers: { get: (name) => name === "Authorization" ? "Bearer tok" : null } }), env);
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].opts.customMetadata.wrapped, "1");
  assert.equal(puts[0].opts.httpMetadata.contentType, "text/html; charset=utf-8");
  assert.ok(!puts[0].value.includes("evil()"), "脚本已剥离");
  assert.ok(puts[0].value.includes("<strong>要点</strong>"), "摘要已烘进 HTML");
  assert.ok(puts[0].value.includes('id="web-share-qa"'), "问答已烘进 HTML");
  assert.equal(runs.length, 1);
  const { args } = runs[0];
  assert.equal(args[0], puts[0].key);
  assert.equal(args[2], "覆盖标题");
  assert.equal(args[3], "https://e.com/doc");
  assert.equal(args[5], "**要点**");
  assert.equal(args[6], JSON.stringify(summaryJson));
  assert.equal(args[7], JSON.stringify({ author: "bob" }));
  assert.equal(args[8], puts[0].key);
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

test("handleView: 历史非 wrapped JSON 对象 → 只读一次 body 仍走消毒+包装路径（向后兼容）", async () => {
  const oldHtml = '<!DOCTYPE html><html><head><title>t</title></head><body><script>oldEvil()</script><p>旧</p></body></html>';
  const object = makeR2Object(
    JSON.stringify({
      html: oldHtml,
      title: "旧标题",
      meta: { author: "老作者" },
      summaryJson: { fields: { s: "**旧摘要**" }, formats: { s: "rich_text" }, labels: { s: "摘要" } },
      views: 0
    }),
    { title: "旧标题" }
  );
  const env = { SHARE_BUCKET: { get: async () => object } };
  const res = await handleView("abc1234567", env, {});
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("<p>旧</p>"), "内容仍在");
  assert.ok(!text.includes("oldEvil()"), "历史对象读取时仍做消毒");
  assert.ok(text.includes("web-share-info-bar"), "非 wrapped 仍注入信息栏");
  assert.ok(text.includes("老作者"), "历史 meta 渲染");
  assert.ok(text.includes("<strong>旧摘要</strong>"), "历史 summaryJson 渲染");
});

test("handleView: 历史非 wrapped 裸 HTML 对象（非 JSON）→ 单次 text() 不触发二次消费异常且安全消毒包装", async () => {
  const rawLegacyHtml = '<html><head><title>Raw</title></head><body><img src="x" onerror="boom()"><script>bad()</script><p>裸HTML</p></body></html>';
  const object = makeR2Object(rawLegacyHtml, { title: "Raw" });
  const env = { SHARE_BUCKET: { get: async () => object } };
  const res = await handleView("abc1234567", env, {});
  assert.equal(res.status, 200, "非 JSON 历史对象不得因 R2ObjectBody 二次消费报 500");
  const text = await res.text();
  assert.ok(text.includes("<p>裸HTML</p>"), "正文保留");
  assert.ok(text.includes("web-share-info-bar"), "注入信息栏");
  assert.ok(!text.includes("boom()"), "剥离 onerror");
  assert.ok(!text.includes("bad()"), "剥离 <script>");
});
