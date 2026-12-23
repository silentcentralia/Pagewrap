import { test } from "node:test";
import assert from "node:assert/strict";
import { handleShare, handleUpload, handleDeleteMyShare } from "../src/share.js";
import { handleAdminDeleteShare } from "../src/admin.js";
import {
  extractAssetKeysFromHtml,
  createAssetScanningTransform,
  recordShareAssets,
  cleanupShareAssets,
  MAX_TRACKED_ASSETS
} from "../src/assets.js";

/**
 * 内存模拟 D1 + R2，完整支持 shares / share_assets / users / sessions / batch()，
 * 可通过 missingShareAssetsTable 模拟未迁移生产库抛出 `no such table: share_assets`。
 */
function makeAssetsEnv({ missingShareAssetsTable = false, failDeleteKey = null } = {}) {
  const shares = new Map();       // short_id -> { short_id, user_id, r2_key, ... }
  const shareAssets = new Set();  // `${short_id}\0${r2_key}`
  const bucket = new Map();       // r2_key -> string
  const deletedR2Keys = [];
  const batchSizes = [];
  const inQueryParamCounts = [];

  const users = [
    { id: 1, username: "alice", role: "user", status: "approved" },
    { id: 99, username: "admin", role: "admin", status: "approved" }
  ];

  function assertShareAssetsTable() {
    if (missingShareAssetsTable) {
      throw new Error("D1_ERROR: no such table: share_assets");
    }
  }

  function makeStatement(sql, args = []) {
    const execRun = async () => {
      if (sql.startsWith("INSERT INTO shares")) {
        shares.set(args[0], {
          short_id: args[0],
          user_id: args[1],
          title: args[2],
          url: args[3],
          created_at: args[4],
          summary: args[5],
          summary_json: args[6],
          meta: args[7],
          r2_key: args[8]
        });
      } else if (sql.startsWith("DELETE FROM shares WHERE short_id = ?")) {
        const sid = args[0];
        shares.delete(sid);
        // 模拟 ON DELETE CASCADE（检验 cleanupShareAssets 必须在删 shares 前已查出候选）
        if (!missingShareAssetsTable) {
          for (const pair of Array.from(shareAssets)) {
            if (pair.startsWith(`${sid}\0`)) shareAssets.delete(pair);
          }
        }
      } else if (sql.startsWith("INSERT OR IGNORE INTO share_assets")) {
        assertShareAssetsTable();
        shareAssets.add(`${args[0]}\0${args[1]}`);
      } else if (sql.startsWith("DELETE FROM share_assets WHERE short_id = ?")) {
        assertShareAssetsTable();
        const sid = args[0];
        for (const pair of Array.from(shareAssets)) {
          if (pair.startsWith(`${sid}\0`)) shareAssets.delete(pair);
        }
      }
      return { success: true };
    };

    return {
      _execRun: execRun,
      run: execRun,
      async first() {
        if (sql.includes("FROM sessions s") && sql.includes("JOIN users u")) {
          // 按 tokenHash 区分 alice 与 admin：测试里用固定 token 映射
          const user = args[0] === adminTokenHash ? users[1] : users[0];
          return { ...user, expires_at: new Date(Date.now() + 3600_000).toISOString() };
        }
        if (sql.includes("FROM shares WHERE short_id = ?")) {
          return shares.get(args[0]) || null;
        }
        return null;
      },
      async all() {
        if (sql.includes("SELECT r2_key FROM share_assets WHERE short_id = ?")) {
          assertShareAssetsTable();
          const sid = args[0];
          const results = [];
          for (const pair of shareAssets) {
            const [s, key] = pair.split("\0");
            if (s === sid) results.push({ r2_key: key });
          }
          return { results };
        }
        if (sql.includes("FROM share_assets WHERE r2_key IN")) {
          assertShareAssetsTable();
          inQueryParamCounts.push(args.length);
          const wanted = new Set(args);
          const found = new Set();
          for (const pair of shareAssets) {
            const [, key] = pair.split("\0");
            if (wanted.has(key)) found.add(key);
          }
          return { results: Array.from(found, r2_key => ({ r2_key })) };
        }
        return { results: [] };
      }
    };
  }

  const env = {
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "secret123",
    SHARE_BUCKET: {
      async put(key, value) {
        if (value && typeof value.getReader === "function") {
          bucket.set(key, await new Response(value).text());
        } else {
          bucket.set(key, String(value));
        }
      },
      async delete(key) {
        deletedR2Keys.push(key);
        if (failDeleteKey && key === failDeleteKey) {
          throw new Error(`R2 delete failed for ${key}`);
        }
        bucket.delete(key);
      }
    },
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return makeStatement(sql, args);
          }
        };
      },
      async batch(stmts) {
        batchSizes.push(stmts.length);
        const out = [];
        for (const stmt of stmts) {
          out.push(await stmt._execRun());
        }
        return out;
      }
    }
  };

  return { env, shares, shareAssets, bucket, deletedR2Keys, batchSizes, inQueryParamCounts };
}

// 预计算 admin token hash 便于 mock 区分用户和管理员
import { sha256Hex } from "../src/auth.js";
const USER_TOKEN = "user-token-for-assets";
const ADMIN_TOKEN = "admin-token-for-assets";
const adminTokenHash = await sha256Hex(ADMIN_TOKEN);

function authHeaders(token = USER_TOKEN) {
  return { get: (k) => (k.toLowerCase() === "authorization" ? `Bearer ${token}` : null) };
}

test("extractAssetKeysFromHtml: 提取去重、过滤非法路径、遵守 500 上限", () => {
  const html = `
    <img src="https://share.example.com/assets/abc_123-def.png">
    <img src="/assets/abc_123-def.png?v=2">
    <img src='/assets/pic2.jpg'>
    <img srcset="/assets/pic3.jpeg 1x, /assets/pic4.webp 2x">
    <div style="background:url(/assets/bg5.gif)"></div>
    <object data="/assets/icon6.svg"></object>
    <img src="/assets/bad.png.bak">
    <img src="/assets/bad.pngx">
    <img src="/assets/evil.html">
    <img src="/assets/${"a".repeat(65)}.png">
    <img src="/assets/../secret.png">
  `;
  assert.deepEqual(extractAssetKeysFromHtml(html), [
    "images/abc_123-def.png",
    "images/pic2.jpg",
    "images/pic3.jpeg",
    "images/pic4.webp",
    "images/bg5.gif",
    "images/icon6.svg"
  ]);

  // 空值与非字符串
  assert.deepEqual(extractAssetKeysFromHtml(""), []);
  assert.deepEqual(extractAssetKeysFromHtml(null), []);

  // 上限 500
  const manyHtml = Array.from({ length: 550 }, (_, i) => `<img src="/assets/img_${i}.png">`).join("");
  const keys = extractAssetKeysFromHtml(manyHtml);
  assert.equal(keys.length, MAX_TRACKED_ASSETS);
  assert.equal(keys[0], "images/img_0.png");
  assert.equal(keys[499], "images/img_499.png");
});

test("handleShare + handleDeleteMyShare: 记录 share_assets 并在删除分享时同步删除 R2 images/*", async () => {
  const ctx = makeAssetsEnv();
  ctx.bucket.set("images/foo.png", "png-bytes");
  ctx.bucket.set("images/bar.webp", "webp-bytes");
  ctx.bucket.set("images/unrelated.png", "keep-me");

  const shareRes = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({
      title: "带图页面",
      html: '<p><img src="https://share.example.com/assets/foo.png"><img src="/assets/bar.webp"></p>'
    })
  }, ctx.env);
  assert.equal(shareRes.status, 200);
  const { shortId } = await shareRes.json();

  assert.equal(ctx.shareAssets.has(`${shortId}\0images/foo.png`), true);
  assert.equal(ctx.shareAssets.has(`${shortId}\0images/bar.webp`), true);
  assert.equal(ctx.batchSizes.length, 1, "使用 env.DB.batch 批量写入 share_assets");

  const delRes = await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${shortId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    shortId
  );
  assert.equal(delRes.status, 200);
  assert.equal(ctx.shares.has(shortId), false);
  assert.equal(ctx.shareAssets.size, 0);
  assert.equal(ctx.bucket.has(shortId), false, "分享 HTML 对象已删");
  assert.equal(ctx.bucket.has("images/foo.png"), false, "关联图片 foo.png 已删");
  assert.equal(ctx.bucket.has("images/bar.webp"), false, "关联图片 bar.webp 已删");
  assert.equal(ctx.bucket.has("images/unrelated.png"), true, "无关图片保留");
});

test("引用计数: 被 2 个分享共同引用的资产，删第 1 个保留、删第 2 个（含 admin 删除）才删 R2", async () => {
  const ctx = makeAssetsEnv();
  ctx.bucket.set("images/shared.png", "shared");
  ctx.bucket.set("images/only1.jpg", "only1");
  ctx.bucket.set("images/only2.gif", "only2");

  const r1 = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({
      title: "S1",
      html: '<img src="/assets/shared.png"><img src="/assets/only1.jpg">'
    })
  }, ctx.env);
  const { shortId: s1 } = await r1.json();

  const r2 = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({
      title: "S2",
      html: '<img src="https://share.example.com/assets/shared.png"><img src="/assets/only2.gif">'
    })
  }, ctx.env);
  const { shortId: s2 } = await r2.json();

  // 删除 S1（用户删）
  const d1 = await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${s1}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    s1
  );
  assert.equal(d1.status, 200);
  assert.equal(ctx.bucket.has("images/only1.jpg"), false, "S1 独占图片已删");
  assert.equal(ctx.bucket.has("images/shared.png"), true, "S2 仍在引用 shared.png，必须保留");
  assert.equal(ctx.bucket.has("images/only2.gif"), true, "S2 图片保留");

  // 删除 S2（管理员删）
  const d2 = await handleAdminDeleteShare(
    new Request(`https://account.example.com/api/admin/shares/${s2}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` }
    }),
    ctx.env,
    s2
  );
  assert.equal(d2.status, 200);
  assert.equal(ctx.bucket.has("images/shared.png"), false, "最后一个引用删除后 shared.png 被清理");
  assert.equal(ctx.bucket.has("images/only2.gif"), false, "S2 独占图片被清理");
  assert.equal(ctx.shareAssets.size, 0);
});

test("handleUpload: 非 wrapped 与 wrapped=1 流式上传（含跨块截断）均追踪并清理资产", async () => {
  const ctx = makeAssetsEnv();
  ctx.bucket.set("images/nonwrapped.png", "nw");
  ctx.bucket.set("images/split_across_chunks.png", "split");
  ctx.bucket.set("images/false_pos.png", "keep-false-pos");

  // 1) 非 wrapped 上传
  const rawHtml = '<html><body><img src="/assets/nonwrapped.png"></body></html>';
  const up1 = await handleUpload({
    url: "https://account.example.com/api/upload",
    headers: authHeaders(USER_TOKEN),
    formData: async () => ({
      get: (k) => k === "file"
        ? { type: "text/html", name: "a.html", size: rawHtml.length, text: async () => rawHtml }
        : null
    })
  }, ctx.env);
  assert.equal(up1.status, 200);
  const { shortId: id1 } = await up1.json();
  assert.equal(ctx.shareAssets.has(`${id1}\0images/nonwrapped.png`), true);

  // 2) wrapped=1 流式上传：故意把 /assets/split_across_chunks.png 与 /assets/false_pos.png.bak 切在块边界
  const chunks = [
    '<!DOCTYPE html><html><body><img src="https://share.example.com/assets/split_',
    'across_chunks.png"><img src="/assets/false_pos.png',
    '.bak"></body></html>'
  ];
  const fullWrapped = chunks.join("");
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    }
  });
  const fields = {
    wrapped: "1",
    title: "流式带图",
    file: {
      type: "text/html",
      name: "wrapped.html",
      size: encoder.encode(fullWrapped).byteLength,
      stream: () => stream,
      text: async () => { throw new Error("wrapped 路径不得调用 file.text()"); }
    }
  };
  const up2 = await handleUpload({
    url: "https://account.example.com/api/upload",
    headers: authHeaders(USER_TOKEN),
    formData: async () => ({ get: (k) => fields[k] ?? null })
  }, ctx.env);
  assert.equal(up2.status, 200);
  const { shortId: id2 } = await up2.json();

  assert.equal(ctx.bucket.get(id2), fullWrapped, "R2 流式内容逐字无损");
  assert.equal(ctx.shareAssets.has(`${id2}\0images/split_across_chunks.png`), true, "跨块资产准确识别");
  assert.equal(ctx.shareAssets.has(`${id2}\0images/false_pos.png`), false, "跨块 .png.bak 不得误匹配");

  // 删除两个分享后对应资产均清理
  await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${id1}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    id1
  );
  await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${id2}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    id2
  );
  assert.equal(ctx.bucket.has("images/nonwrapped.png"), false);
  assert.equal(ctx.bucket.has("images/split_across_chunks.png"), false);
  assert.equal(ctx.bucket.has("images/false_pos.png"), true, "未被引用的同名文件保留");
});

test("分批写入与分批查询: 超过 50 个资产按块 batch/IN 查询（不突破 D1 参数上限）", async () => {
  const ctx = makeAssetsEnv();
  const keys = Array.from({ length: 120 }, (_, i) => `images/bulk_${i}.png`);
  for (const k of keys) ctx.bucket.set(k, "x");

  await recordShareAssets(ctx.env, "bulk_share_1", keys);
  assert.deepEqual(ctx.batchSizes, [50, 50, 20], "120 条按 50/50/20 分批 batch 写入");

  const result = await cleanupShareAssets(ctx.env, "bulk_share_1");
  assert.deepEqual(ctx.inQueryParamCounts, [50, 50, 20], "IN 查询按 50/50/20 分块");
  assert.equal(result.deleted.length, 120);
  assert.equal(result.retained.length, 0);
  assert.equal(ctx.bucket.size, 0);
});

test("未迁移旧库降级: 缺失 share_assets 表时创建与删除分享均正常成功", async () => {
  const ctx = makeAssetsEnv({ missingShareAssetsTable: true });
  ctx.bucket.set("images/foo.png", "png");

  const shareRes = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({ title: "OldDB", html: '<img src="/assets/foo.png">' })
  }, ctx.env);
  assert.equal(shareRes.status, 200, "缺少 share_assets 表时 handleShare 不应失败");
  const { shortId: s1 } = await shareRes.json();

  const shareRes2 = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({ title: "OldDB2", html: '<img src="/assets/foo.png">' })
  }, ctx.env);
  assert.equal(shareRes2.status, 200);
  const { shortId: s2 } = await shareRes2.json();

  const delUser = await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${s1}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    s1
  );
  assert.equal(delUser.status, 200, "缺少 share_assets 表时用户删除分享应正常成功");
  assert.equal(ctx.shares.has(s1), false);
  assert.equal(ctx.bucket.has(s1), false);

  const delAdmin = await handleAdminDeleteShare(
    new Request(`https://account.example.com/api/admin/shares/${s2}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` }
    }),
    ctx.env,
    s2
  );
  assert.equal(delAdmin.status, 200, "缺少 share_assets 表时管理员删除分享应正常成功");
  assert.equal(ctx.shares.has(s2), false);
  assert.equal(ctx.bucket.has(s2), false);
});

test("cleanupShareAssets: 单个 R2 删除失败不阻断其余图片与分享删除（Promise.allSettled）", async () => {
  const ctx = makeAssetsEnv({ failDeleteKey: "images/fail1.png" });
  ctx.bucket.set("images/fail1.png", "a");
  ctx.bucket.set("images/ok2.png", "b");

  const shareRes = await handleShare({
    url: "https://account.example.com/api/share",
    headers: authHeaders(USER_TOKEN),
    json: async () => ({ title: "Partial", html: '<img src="/assets/fail1.png"><img src="/assets/ok2.png">' })
  }, ctx.env);
  const { shortId } = await shareRes.json();

  const delRes = await handleDeleteMyShare(
    new Request(`https://account.example.com/api/me/shares/${shortId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${USER_TOKEN}` }
    }),
    ctx.env,
    shortId
  );
  assert.equal(delRes.status, 200);
  assert.equal(ctx.bucket.has("images/ok2.png"), false, "其余图片照常删除");
  assert.equal(ctx.bucket.has(shortId), false, "分享本体照常删除");
});

test("createAssetScanningTransform: 透传原始字节并准确提取跨块与末尾资产", async () => {
  const chunks = [
    '<html><img src="/assets/first_',
    'img.webp"><img src="/assets/not_valid.png',
    'x"><img src="/assets/at_end.svg'
  ];
  const encoder = new TextEncoder();
  const input = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(encoder.encode(ch));
      c.close();
    }
  });
  const keys = new Set();
  const outText = await new Response(input.pipeThrough(createAssetScanningTransform(keys))).text();
  assert.equal(outText, chunks.join(""), "原始字节逐字透传");
  assert.deepEqual(Array.from(keys), ["images/first_img.webp", "images/at_end.svg"]);
});
