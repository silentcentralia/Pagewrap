// worker/src/admin.js
import { isMultiUserEnabled, requireAdmin, invalidateUserTokenCache } from "./auth.js";
import { cleanupShareAssets } from "./assets.js";
import { jsonResponse } from "./util.js";

export async function handleAdminUsers(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireAdmin(request, env);
  if (!gate.ok) return gate.response;
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.username, u.status, u.created_at, u.approved_at,
            (SELECT COUNT(*) FROM shares s WHERE s.user_id = u.id) AS share_count
     FROM users u ORDER BY u.created_at DESC`
  ).all();
  return jsonResponse({
    success: true,
    users: results.map(r => ({
      id: r.id, username: r.username, status: r.status,
      createdAt: r.created_at, approvedAt: r.approved_at, shareCount: r.share_count
    }))
  });
}

export async function handleAdminUserAction(request, env, userId, action) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireAdmin(request, env);
  if (!gate.ok) return gate.response;
  const target = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?").bind(userId).first();
  if (!target) return jsonResponse({ error: "用户不存在" }, 404);
  if (target.role === "admin") return jsonResponse({ error: "不能操作管理员账户" }, 400);

  if (action === "approve") {
    await env.DB.prepare("UPDATE users SET status = 'approved', approved_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), userId).run();
  } else if (action === "disable") {
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(userId).run();
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
    invalidateUserTokenCache(env, target.id);
  } else if (action === "delete") {
    // 分享内容保留为无主（user_id 置 NULL），不删 R2——admin 可在分享管理里再删
    await env.DB.prepare("UPDATE shares SET user_id = NULL WHERE user_id = ?").bind(userId).run();
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
    invalidateUserTokenCache(env, target.id);
  } else {
    return jsonResponse({ error: "未知操作" }, 400);
  }
  return jsonResponse({ success: true });
}

export async function handleAdminShares(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireAdmin(request, env);
  if (!gate.ok) return gate.response;
  const { results } = await env.DB.prepare(
    `SELECT s.short_id, s.title, s.url, s.created_at, u.username AS owner
     FROM shares s LEFT JOIN users u ON u.id = s.user_id
     ORDER BY s.created_at DESC`
  ).all();
  return jsonResponse({
    success: true,
    shares: results.map(r => ({
      shortId: r.short_id, title: r.title, url: r.url, createdAt: r.created_at, owner: r.owner || null
    }))
  });
}

export async function handleAdminDeleteShare(request, env, shortId) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireAdmin(request, env);
  if (!gate.ok) return gate.response;
  const row = await env.DB.prepare("SELECT r2_key FROM shares WHERE short_id = ?").bind(shortId).first();
  if (!row) return jsonResponse({ error: "分享不存在" }, 404);
  await cleanupShareAssets(env, shortId);
  await env.DB.prepare("DELETE FROM shares WHERE short_id = ?").bind(shortId).run();
  await env.SHARE_BUCKET.delete(row.r2_key);
  return jsonResponse({ success: true });
}

export async function handleAdminMigrateShares(request, env) {
  if (!isMultiUserEnabled(env)) return jsonResponse({ error: "多用户模式未启用" }, 503);
  const gate = await requireAdmin(request, env);
  if (!gate.ok) return gate.response;
  let migrated = 0;
  let cursor;
  do {
    // include 必传：compat ≥2022-08-04 起 list 默认不返回 customMetadata（评审 I1）
    const listed = await env.SHARE_BUCKET.list({ limit: 1000, cursor, include: ["customMetadata"] });
    for (const obj of listed.objects) {
      if (obj.key.startsWith("images/")) continue;
      const exists = await env.DB.prepare("SELECT short_id FROM shares WHERE short_id = ?").bind(obj.key).first();
      if (exists) continue;
      const meta = obj.customMetadata || {};
      const createdAt = meta.createdAt || (obj.uploaded ? obj.uploaded.toISOString() : new Date().toISOString());
      await env.DB.prepare(
        "INSERT INTO shares (short_id, user_id, title, url, created_at, r2_key) VALUES (?, NULL, ?, ?, ?, ?)"
      ).bind(obj.key, (meta.title || "").substring(0, 100), (meta.sourceUrl || "").substring(0, 200), createdAt, obj.key).run();
      migrated++;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return jsonResponse({ success: true, migrated });
}
