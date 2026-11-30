// worker/test/integration.mjs
// 用法: node test/integration.mjs   （需 mock LLM + 双实例 wrangler dev 在跑）
// 启动（wrangler v4+ 需给开放模式实例独立 --persist-to，否则共享本地 D1 报 SQLITE_BUSY；LLM 环境变量注入 mock）：
//   终端0: cd worker && node test/mock-llm.mjs 8799
//   终端1: cd worker && wrangler dev --port 8789 --var LLM_API_BASE:http://localhost:8799 --var LLM_API_KEY:mock --var LLM_MODEL:mock-model
//   终端2: cd worker && wrangler dev --port 8790 --var ADMIN_USERNAME:"" --var LLM_API_BASE:http://localhost:8799 --var LLM_API_KEY:mock --var LLM_MODEL:mock-model --persist-to .wrangler/state-open
//   运行:  WORKER_URL=http://localhost:8789 OPEN_URL=http://localhost:8790 node test/integration.mjs
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BASE = process.env.WORKER_URL || "http://localhost:8787";
const OPEN = process.env.OPEN_URL || "";
const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));

// 直查本地 D1（与 wrangler dev 共享 .wrangler/state/v3/d1），返回第一行或 undefined
// 注意：wrangler --json 把 SQL NULL 渲染成字符串 "null"，判空须用 typeof(col) 或 IS NULL
function queryD1(sql) {
  const out = execSync(
    `./node_modules/.bin/wrangler d1 execute web-share-db --local --json --command "${sql}"`,
    { cwd: WORKER_DIR, encoding: "utf8" }
  );
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[0] && parsed[0].results ? parsed[0].results[0] : undefined;
}

let passed = 0, failed = 0;
const failures = [];

function assert(cond, name) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name); console.log(`  ✗ ${name}`); }
}

async function api(path, { method = "GET", token, body, base = BASE, form } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (form) { payload = form; }
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML 响应 */ }
  return { status: res.status, json, text };
}

async function main() {
  console.log("== 注册/登录/审批流 ==");
  const uname = "user_" + Math.random().toString(36).slice(2, 8);
  const reg = await api("/api/register", { method: "POST", body: { username: uname, password: "pass1234" } });
  assert(reg.status === 200 && reg.json.success, "注册成功");

  const regDup = await api("/api/register", { method: "POST", body: { username: uname.toUpperCase(), password: "pass1234" } });
  assert(regDup.status === 409, "用户名重复（不区分大小写）返回 409");

  const loginPending = await api("/api/login", { method: "POST", body: { username: uname, password: "pass1234" } });
  assert(loginPending.status === 403 && loginPending.json.error.includes("审批"), "pending 用户登录 403");

  const loginBad = await api("/api/login", { method: "POST", body: { username: uname, password: "wrong" } });
  assert(loginBad.status === 401, "密码错误 401");

  const adminLogin = await api("/api/login", { method: "POST", body: { username: "admin", password: "test-admin-password" } });
  assert(adminLogin.status === 200 && adminLogin.json.role === "admin", "admin 登录成功（自动播种）");
  const adminToken = adminLogin.json.token;

  const meNoToken = await api("/api/me/shares");
  assert(meNoToken.status === 401, "无 token 调认证接口 401");

  console.log("== admin 用户管理 ==");
  const usersRes = await api("/api/admin/users", { token: adminToken });
  assert(usersRes.status === 200 && Array.isArray(usersRes.json.users), "admin 获取用户列表");
  const target = usersRes.json.users.find(u => u.username === uname);
  assert(target && target.status === "pending", "新注册用户为 pending");
  assert(typeof target.shareCount === "number", "用户列表含 shareCount");

  const approve = await api(`/api/admin/users/${target.id}/approve`, { method: "POST", token: adminToken });
  assert(approve.status === 200, "批准用户");

  const loginOk = await api("/api/login", { method: "POST", body: { username: uname, password: "pass1234" } });
  assert(loginOk.status === 200 && loginOk.json.token, "批准后登录成功");
  const userToken = loginOk.json.token;

  console.log("== 冒烟：分享 → 查看 回环（认证模式需 token）==");
  const share = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>smoke-test</p>", title: "t", url: "https://example.com" } });
  assert(share.status === 200 && share.json.success, "POST /api/share 返回 success");
  const id = share.json.shortId;
  const view = await api(`/${id}`);
  assert(view.status === 200 && view.text.includes("smoke-test"), "GET /{shortId} 返回内容");

  const userAsAdmin = await api("/api/admin/users", { token: userToken });
  assert(userAsAdmin.status === 403, "普通用户调 admin 接口 403");

  console.log("== /api/upload 回归（shortId 生成 bug）==");
  const upForm = new FormData();
  upForm.append("file", new Blob(["<html><head><title>reg</title></head><body><p>upload-regression</p></body></html>"], { type: "text/html" }), "reg.html");
  const uploadUser = await api("/api/upload", { method: "POST", token: userToken, form: upForm });
  assert(uploadUser.status === 200 && uploadUser.json && uploadUser.json.success && typeof uploadUser.json.shortId === "string" && uploadUser.json.shortId.length >= 10, "认证用户 /api/upload 成功且 shortId 非空");
  const uploadView = (uploadUser.json && uploadUser.json.shortId) ? await api(`/${uploadUser.json.shortId}`) : { status: 0, text: "" };
  assert(uploadView.status === 200 && uploadView.text.includes("upload-regression"), "GET 可访问 /api/upload 上传的内容");

  console.log("== wrapped（扩展 full 成品）流式上传 + view 原样返回 ==");
  // 扩展 full 模式把分享页外壳（信息栏/meta/字段区/排序脚本）烘进最终 HTML，multipart 走 wrapped=1
  // → worker 流式直写 R2（customMetadata.wrapped="1"），view 原样返回正文，不二次包装
  const wrappedForm = new FormData();
  wrappedForm.append("file", new Blob(["<!DOCTYPE html><html><head></head><body><p>wrapped-正文</p></body></html>"], { type: "text/html" }), "page.html");
  wrappedForm.append("wrapped", "1");
  wrappedForm.append("title", "wrapped-t");
  wrappedForm.append("meta", JSON.stringify({ author: "w" }));
  const wrappedUp = await api("/api/upload", { method: "POST", token: userToken, form: wrappedForm });
  assert(wrappedUp.status === 200 && wrappedUp.json.success, "wrapped multipart 上传成功");
  const wrappedId = wrappedUp.json.shortId;
  const wrappedView = await api(`/${wrappedId}`);
  assert(wrappedView.status === 200 && wrappedView.text.includes("wrapped-正文"), "wrapped view 含正文");
  assert(!wrappedView.text.includes("web-share-info-bar") && !wrappedView.text.includes("wrapped-t"), "wrapped view 不二次包装（信息栏/标题由扩展烘进）");
  const wrappedRow = queryD1(`SELECT title FROM shares WHERE short_id = '${wrappedId}'`);
  assert(wrappedRow && wrappedRow.title === "wrapped-t", "wrapped 上传落 D1（title 取表单字段，剪辑库预览）");

  console.log("== admin 禁用/删除（FR-AUTH-03）==");
  // disable 路径：独立用户 userDis，不影响 uname/userToken（留给 T6/T7）
  const disName = "dis_" + Math.random().toString(36).slice(2, 8);
  await api("/api/register", { method: "POST", body: { username: disName, password: "pass1234" } });
  const usersRes2 = await api("/api/admin/users", { token: adminToken });
  const disTarget = usersRes2.json.users.find(u => u.username === disName);
  await api(`/api/admin/users/${disTarget.id}/approve`, { method: "POST", token: adminToken });
  const disLogin = await api("/api/login", { method: "POST", body: { username: disName, password: "pass1234" } });
  const disToken = disLogin.json.token;
  const disBefore = await api("/api/admin/users", { token: disToken });
  assert(disBefore.status === 403, "禁用前 disToken 有效（admin 接口 403）");

  const disable = await api(`/api/admin/users/${disTarget.id}/disable`, { method: "POST", token: adminToken });
  assert(disable.status === 200, "禁用用户");

  // 无 requireUser 端点可用前（T7），用 requireAdmin 端点区分：session 已删 → 401；若 session 残留则是 403
  const disAfter = await api("/api/admin/users", { token: disToken });
  assert(disAfter.status === 401, "禁用后旧 token 失效（session 已删，401 而非 403）");

  const disLoginAgain = await api("/api/login", { method: "POST", body: { username: disName, password: "pass1234" } });
  assert(disLoginAgain.status === 403 && disLoginAgain.json.error.includes("禁用"), "禁用后登录 403 提示禁用");

  // delete 路径：独立用户 userDel
  const delName = "del_" + Math.random().toString(36).slice(2, 8);
  await api("/api/register", { method: "POST", body: { username: delName, password: "pass1234" } });
  const usersRes3 = await api("/api/admin/users", { token: adminToken });
  const delTarget = usersRes3.json.users.find(u => u.username === delName);
  await api(`/api/admin/users/${delTarget.id}/approve`, { method: "POST", token: adminToken });
  const delLogin = await api("/api/login", { method: "POST", body: { username: delName, password: "pass1234" } });
  const delToken = delLogin.json.token;

  const delShare = await api("/api/share", { method: "POST", token: delToken, body: { html: "<p>t5-delete-orphan</p>", title: "t", url: "https://example.com" } });
  assert(delShare.status === 200 && delShare.json.success, "userDel 创建分享");
  const delShortId = delShare.json.shortId;

  const del = await api(`/api/admin/users/${delTarget.id}/delete`, { method: "POST", token: adminToken });
  assert(del.status === 200, "删除用户");

  const delLoginAgain = await api("/api/login", { method: "POST", body: { username: delName, password: "pass1234" } });
  assert(delLoginAgain.status === 401, "删除后登录 401（用户不存在）");

  const orphanView = await api(`/${delShortId}`);
  assert(orphanView.status === 200 && orphanView.text.includes("t5-delete-orphan"), "删除后分享内容保留（GET 200）");

  const orphanRow = queryD1(`SELECT typeof(user_id) AS ut FROM shares WHERE short_id = '${delShortId}'`);
  assert(orphanRow && orphanRow.ut === "null", "删除后 D1 shares 归属行 user_id 置 NULL（真实行直查）");

  console.log("== share 认证与归属 ==");
  const shareNoToken = await api("/api/share", { method: "POST", body: { html: "<p>x</p>", title: "t", url: "https://e.com" } });
  assert(shareNoToken.status === 401, "认证模式无 token 推送 401");

  const shareAdmin = await api("/api/share", { method: "POST", token: adminToken, body: { html: "<p>x</p>", title: "t", url: "https://e.com" } });
  assert(shareAdmin.status === 403, "admin 调 /api/share 403（F18）");

  const assetAdmin = await api("/api/upload-asset", { method: "POST", token: adminToken, form: new FormData() });
  assert(assetAdmin.status === 403, "admin 调 /api/upload-asset 403（门控在 formData 解析前）");

  const upForm2 = new FormData();
  upForm2.append("file", new Blob(["<p>x</p>"], { type: "text/html" }), "x.html");
  const uploadNoToken = await api("/api/upload", { method: "POST", form: upForm2 });
  assert(uploadNoToken.status === 401, "认证模式无 token /api/upload 401");

  const upForm3 = new FormData();
  upForm3.append("file", new Blob(["<p>x</p>"], { type: "text/html" }), "x.html");
  const uploadAdmin = await api("/api/upload", { method: "POST", token: adminToken, form: upForm3 });
  assert(uploadAdmin.status === 403, "admin 调 /api/upload 403");

  const shareUser = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>owned</p>", title: "mine", url: "https://e.com" } });
  assert(shareUser.status === 200 && shareUser.json.success, "approved 用户推送成功");

  const ownRow = queryD1(`SELECT user_id, url, r2_key FROM shares WHERE short_id = '${shareUser.json.shortId}'`);
  assert(ownRow && ownRow.user_id === target.id && ownRow.r2_key === shareUser.json.shortId, "D1 shares 行归属当前用户且 r2_key=shortId");

  const listGone = await api("/api/list");
  assert(listGone.status === 404, "公开 /api/list 已移除");

  const badId = await api("/ab$cd");
  assert(badId.status === 400, "无效短 ID 返回 400（矩阵边界）");

  console.log("== 用户设置 /api/me/settings ==");
  const setNoToken = await api("/api/me/settings");
  assert(setNoToken.status === 401, "无 token GET settings 401");
  const setAdmin = await api("/api/me/settings", { token: adminToken });
  assert(setAdmin.status === 403, "admin GET settings 403");
  const getDefault = await api("/api/me/settings", { token: userToken });
  assert(getDefault.status === 200 && getDefault.json.settings.hasApiKey === false, "未配置时 hasApiKey=false");
  assert(("llmApiKey" in getDefault.json.settings) === false, "明文 key 永不回传");
  assert(typeof getDefault.json.settings.globalLlmConfigured === "boolean", "GET settings 返回 globalLlmConfigured 布尔");
  assert(getDefault.json.settings.fields.summary && getDefault.json.settings.fields.outline, "默认字段集完整");
  assert(getDefault.json.settings.fields.summary.outputType === "rich_text", "默认字段含 outputType 类型");

  const putBad = await api("/api/me/settings", { method: "PUT", token: userToken, body: { llmApiBase: "ftp://x" } });
  assert(putBad.status === 400, "非法 base 400");
  const putOk = await api("/api/me/settings", { method: "PUT", token: userToken, body: { llmApiBase: "https://u.example/v1", llmApiKey: "sk-user", llmModel: "m1", fields: { summary: { prompt: "自定义 {{content}}", enabled: false } } } });
  assert(putOk.status === 200 && putOk.json.settings.hasApiKey === true, "PUT 成功且 hasApiKey=true");
  assert(typeof putOk.json.settings.globalLlmConfigured === "boolean", "PUT settings 返回 globalLlmConfigured 布尔");
  const getAfter = await api("/api/me/settings", { token: userToken });
  assert(getAfter.json.settings.llmApiBase === "https://u.example/v1", "PUT 后 base 生效");
  assert(getAfter.json.settings.fields.summary.prompt === "自定义 {{content}}", "PUT 后字段 prompt 生效");
  assert(getAfter.json.settings.fields.summary.enabled === false, "PUT 后字段 enabled 生效");
  // F26 起 fields 为全量替换语义（options 编辑器整表 PUT）——未含的字段不保留
  assert(getAfter.json.settings.fields.keypoints === undefined && getAfter.json.settings.fields.outline === undefined, "PUT 部分字段按全量替换（未含字段不保留）");

  const putKeep = await api("/api/me/settings", { method: "PUT", token: userToken, body: { llmApiKey: "" } });
  assert(putKeep.json.settings.hasApiKey === true, "空 key PUT 保留原值");

  console.log("== 摘要 /api/summarize ==");
  const sumNoToken = await api("/api/summarize", { method: "POST", body: { text: "hello" } });
  assert(sumNoToken.status === 401, "无 token summarize 401");
  const sumAdmin = await api("/api/summarize", { method: "POST", token: adminToken, body: { text: "hello" } });
  assert(sumAdmin.status === 403, "admin summarize 403");
  const sumEmpty = await api("/api/summarize", { method: "POST", token: userToken, body: { text: "  " } });
  assert(sumEmpty.status === 400, "空 text 400");

  // F26 起 fields 为全量替换语义——先重置为全启用（新默认键 + outputType），
  // 保证后续「用户 key 优先 502」与「全局回退」断言有启用字段可调 LLM：
  const resetFields = await api("/api/me/settings", { method: "PUT", token: userToken, body: {
    fields: {
      summary:      { prompt: "用中文总结 {{content}}", enabled: true },
      outline:      { prompt: "大纲 {{content}}", outputType: "outline", enabled: true },
      key_points:   { prompt: "关键观点 {{content}}", outputType: "bullet_list", enabled: true },
      action_items: { prompt: "行动建议 {{content}}", outputType: "task_list", enabled: true } } } });
  assert(resetFields.status === 200, "重置字段为全启用（新契约字段 + outputType）");

  // 用户 key 仍为 sk-user（base=https://u.example/v1，不可达）→ 验证「用户 key 优先」走不可达 base 返回 502：
  const sumUserBad = await api("/api/summarize", { method: "POST", token: userToken, body: { text: "abc" } });
  assert(sumUserBad.status === 502, "用户自配 key 优先（不可达 base → 502），证明未走全局 env");

  // 清空用户 key（空 key PUT 会保留原值，故直接改 D1）→ 回退全局 env（mock）→ 200
  queryD1(`UPDATE user_settings SET llm_api_key = '' WHERE user_id = ${target.id}`);
  const sumGlobal = await api("/api/summarize", { method: "POST", token: userToken, body: { text: "hello world" } });
  assert(sumGlobal.status === 200 && sumGlobal.json.success, "回退全局 env 成功");
  // 字符串类型字段（rich_text）直接收 mock 原文（含 GLOBAL 标记）：
  assert(typeof sumGlobal.json.fields.summary === "string" && sumGlobal.json.fields.summary.includes("GLOBAL"), "rich_text 字段来自全局 mock（GLOBAL 标记）");
  // mock 只返回纯文本 → 结构化类型 JSON.parse 失败 → 该字段标 {error}（不再有 mergeValues 过滤为空数组）：
  for (const k of ["outline", "key_points", "action_items"]) {
    assert(sumGlobal.json.fields[k] && sumGlobal.json.fields[k].error, `结构化字段 ${k} mock 非 JSON → {error} 标记`);
  }
  // 新契约附带 formats/labels（渲染器凭此渲染）：
  assert(sumGlobal.json.formats.summary === "rich_text" && sumGlobal.json.labels.summary === "摘要", "summarize 返回 formats/labels 契约");

  console.log("== 分享页 字段渲染（新契约 {fields,formats,labels}）==");
  const sumShare = await api("/api/share", { method: "POST", token: userToken, body: {
    html: "<p>tldr-body</p>", title: "tldr", url: "https://e.com",
    summaryJson: {
      fields: { summary: "**这是总结**", key_points: ["结论一", "结论二"] },
      formats: { summary: "rich_text", key_points: "bullet_list" },
      labels: { summary: "摘要", key_points: "关键观点" } } } });
  assert(sumShare.status === 200 && sumShare.json.success, "带 summaryJson（新契约）分享成功");
  const tldrView = await api(`/${sumShare.json.shortId}`);
  assert(tldrView.status === 200 && tldrView.text.includes('id="web-share-fields"'), "分享页含新字段区容器");
  assert(!tldrView.text.includes("TL;DR"), "新契约不再渲染旧 TL;DR 区块");
  assert(tldrView.text.includes("<strong>这是总结</strong>"), "分享页 rich_text 渲染");
  assert(tldrView.text.includes("关键观点") && tldrView.text.includes("结论一") && tldrView.text.includes("结论二"), "分享页 bullet_list 渲染（含 label）");

  const sumRow = queryD1(`SELECT typeof(summary) AS st, typeof(summary_json) AS jt FROM shares WHERE short_id = '${sumShare.json.shortId}'`);
  assert(sumRow && sumRow.st === "text" && sumRow.jt === "text", "D1 同时落 summary 文本与 summary_json");

  const plainShare = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>plain</p>", title: "p", url: "https://e.com" } });
  const plainView = await api(`/${plainShare.json.shortId}`);
  assert(plainView.status === 200 && !plainView.text.includes("web-share-fields"), "无摘要分享页无字段区");

  const myShares2 = await api("/api/me/shares", { token: userToken });
  const tldrItem = myShares2.json.shares.find(s => s.shortId === sumShare.json.shortId);
  assert(tldrItem && tldrItem.summary === "**这是总结**", "/api/me/shares 返回 summary 预览");

  // 集成段：meta 全程往返 + 结构化摘要分享页渲染 + 剪辑库 meta（plan Task 9 Step 1）
  const meta = { author: "集成作者", description: "集成描述" };
  const metaSummaryJson = {
    fields: { summary: "**要点**", key_points: ["一", "二"] },
    formats: { summary: "rich_text", key_points: "bullet_list" },
    labels: { summary: "摘要", key_points: "关键观点" },
  };
  const shareRes = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>正文</p>", title: "集成", url: "https://e.com", meta, summaryJson: metaSummaryJson } });
  assert(shareRes.status === 200 && shareRes.json.success, "分享创建成功（带 meta + 结构化 summaryJson）");
  const viewHtml = await (await fetch(`${BASE}/${shareRes.json.shortId}`)).text();
  assert(viewHtml.includes("集成作者"), "分享页含 meta.author");
  assert(viewHtml.includes("<strong>要点</strong>"), "分享页 rich_text 渲染");
  assert(viewHtml.includes("<li") && viewHtml.includes("一") && viewHtml.includes("二"), "分享页 bullet_list 渲染");
  const metaRow = queryD1(`SELECT typeof(meta) AS mt FROM shares WHERE short_id = '${shareRes.json.shortId}'`);
  assert(metaRow && metaRow.mt === "text", "D1 shares.meta 落 JSON 文本");
  const meShares = await api("/api/me/shares", { method: "GET", token: userToken });
  const metaItem = meShares.json.shares.find(s => s.shortId === shareRes.json.shortId);
  assert(meShares.status === 200 && metaItem && metaItem.meta && metaItem.meta.author === "集成作者", "剪辑库返回 meta");

  console.log("== 剪辑库与数据隔离 ==");
  const myShares = await api("/api/me/shares", { token: userToken });
  assert(myShares.status === 200 && myShares.json.shares.length >= 1, "用户列出自己的分享");
  const owned = myShares.json.shares.find(s => s.shortId === shareUser.json.shortId);
  assert(owned && owned.title === "mine", "列表含刚创建的分享");

  const uname2 = "user_" + Math.random().toString(36).slice(2, 8);
  await api("/api/register", { method: "POST", body: { username: uname2, password: "pass1234" } });
  const users2 = await api("/api/admin/users", { token: adminToken });
  const target2 = users2.json.users.find(u => u.username === uname2);
  await api(`/api/admin/users/${target2.id}/approve`, { method: "POST", token: adminToken });
  const login2 = await api("/api/login", { method: "POST", body: { username: uname2, password: "pass1234" } });
  const user2Token = login2.json.token;

  const isolation = await api("/api/me/shares", { token: user2Token });
  assert(!isolation.json.shares.some(s => s.shortId === shareUser.json.shortId), "用户 B 看不到 A 的分享");

  const delByOther = await api(`/api/me/shares/${shareUser.json.shortId}`, { method: "DELETE", token: user2Token });
  assert(delByOther.status === 403, "用户 B 删 A 的分享 403");

  const delByOwner = await api(`/api/me/shares/${shareUser.json.shortId}`, { method: "DELETE", token: userToken });
  assert(delByOwner.status === 200, "本人删除成功");
  const viewDeleted = await api(`/${shareUser.json.shortId}`);
  assert(viewDeleted.status === 404, "删除后短链接 404");

  const deletedRow = queryD1(`SELECT COUNT(*) AS c FROM shares WHERE short_id = '${shareUser.json.shortId}'`);
  assert(deletedRow && deletedRow.c === 0, "删除后 D1 行已删（直查）");

  // 重新建一条供后续任务使用
  const shareUser2 = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>owned2</p>", title: "mine2", url: "https://e.com/2" } });
  assert(shareUser2.status === 200, "重建测试分享");

  console.log("== admin 分享管理与迁移 ==");
  const adminShares = await api("/api/admin/shares", { token: adminToken });
  assert(adminShares.status === 200 && adminShares.json && Array.isArray(adminShares.json.shares), "admin 获取全部分享");
  const ownedRow = adminShares.json && adminShares.json.shares.find(s => s.shortId === shareUser2.json.shortId);
  assert(ownedRow && ownedRow.owner === uname, "分享显示归属用户名");

  const mig1 = await api("/api/admin/migrate-shares", { method: "POST", token: adminToken });
  assert(mig1.status === 200 && mig1.json && typeof mig1.json.migrated === "number", "迁移执行成功");
  const mig2 = await api("/api/admin/migrate-shares", { method: "POST", token: adminToken });
  assert(mig2.json && mig2.json.migrated === 0, "迁移幂等（第二次 0 条）");

  // T8 评审 I2：确定性迁移用例——认证建分享 → 直删 D1 行（R2 对象留存）→ 迁移 → 断言补建行内容
  const migProbe = await api("/api/share", { method: "POST", token: userToken, body: { html: "<p>mig-probe</p>", title: "migprobe", url: "https://mig.example" } });
  queryD1(`DELETE FROM shares WHERE short_id = '${migProbe.json.shortId}'`);
  const migX = await api("/api/admin/migrate-shares", { method: "POST", token: adminToken });
  assert(migX.json && migX.json.migrated >= 1, "确定性用例：迁移补建至少 1 行");
  const migRow = queryD1(`SELECT typeof(user_id) AS ut, title, url, r2_key FROM shares WHERE short_id = '${migProbe.json.shortId}'`);
  assert(migRow && migRow.ut === "null" && migRow.r2_key === migProbe.json.shortId
    && migRow.title === "migprobe" && migRow.url === "https://mig.example",
    "迁移补建行 owner=NULL 且 title/url 来自 R2 customMetadata");

  const delByAdmin = await api(`/api/admin/shares/${shareUser2.json.shortId}`, { method: "DELETE", token: adminToken });
  assert(delByAdmin.status === 200, "admin 删除任意分享");
  const viewAdminDeleted = await api(`/${shareUser2.json.shortId}`);
  assert(viewAdminDeleted.status === 404, "admin 删除后短链接 404");

  // T7 评审补断言①：删除不存在 404（用户端与 admin 端各一）
  const delMissing = await api("/api/me/shares/nosuchid999", { method: "DELETE", token: userToken });
  assert(delMissing.status === 404, "用户删除不存在分享 404");
  const delMissingAdmin = await api("/api/admin/shares/nosuchid999", { method: "DELETE", token: adminToken });
  assert(delMissingAdmin.status === 404, "admin 删除不存在分享 404");

  // T8 评审 M2：新三端点越权护栏（user token → 403）
  const sharesAsUser = await api("/api/admin/shares", { token: userToken });
  assert(sharesAsUser.status === 403, "user token 调 GET /api/admin/shares 403");
  const delAsUser = await api("/api/admin/shares/nosuchid999", { method: "DELETE", token: userToken });
  assert(delAsUser.status === 403, "user token 调 DELETE /api/admin/shares/{id} 403");
  const migAsUser = await api("/api/admin/migrate-shares", { method: "POST", token: userToken });
  assert(migAsUser.status === 403, "user token 调 POST /api/admin/migrate-shares 403");

  console.log("== 登录防爆破（F27）==");
  // 一次性用户名：5 次错误密码 → 锁定；成功登录清空计数；同 IP 维度同样锁定
  const thrName = "thr_" + Math.random().toString(36).slice(2, 8);
  await api("/api/register", { method: "POST", body: { username: thrName, password: "correct-pass" } });
  const thrUsers = await api("/api/admin/users", { token: adminToken });
  const thrTarget = thrUsers.json.users.find(u => u.username === thrName);
  await api(`/api/admin/users/${thrTarget.id}/approve`, { method: "POST", token: adminToken });

  const thrBad1 = await api("/api/login", { method: "POST", body: { username: thrName, password: "wrong" } });
  assert(thrBad1.status === 401, "1 次错误密码 401");
  const thrOk = await api("/api/login", { method: "POST", body: { username: thrName, password: "correct-pass" } });
  assert(thrOk.status === 200, "正确密码登录成功（清空失败计数）");

  for (let i = 0; i < 5; i++) {
    const r = await api("/api/login", { method: "POST", body: { username: thrName, password: "wrong" } });
    assert(r.status === 401, `连续第 ${i + 1} 次错误密码 401`);
  }
  const thrLocked = await api("/api/login", { method: "POST", body: { username: thrName, password: "correct-pass" } });
  assert(thrLocked.status === 429, "5 次失败后锁定（正确密码也 429）");

  const thrRow = queryD1(`SELECT count FROM login_attempts WHERE key = 'user:${thrName}'`);
  assert(thrRow && thrRow.count === 5, "D1 落 user 维度失败计数=5");

  const otherName = "thr2_" + Math.random().toString(36).slice(2, 8);
  const ipLocked = await api("/api/login", { method: "POST", body: { username: otherName, password: "whatever" } });
  assert(ipLocked.status === 429, "同 IP 维度锁定（换用户名也 429）");

  // 清理：清空防爆破状态，避免污染本地 D1（共享 IP 维度跨用例）
  queryD1("DELETE FROM login_attempts");

  console.log("== 页面可达性 ==");
  for (const p of ["/register", "/login", "/admin", "/app", "/settings"]) {
    const page = await api(p);
    assert(page.status === 200 && page.text.includes("<html"), `${p} 返回 HTML 页面`);
  }

  if (OPEN) {
    console.log("== 开放模式 ==");
    const openShare = await api("/api/share", { base: OPEN, method: "POST", body: { html: "<p>open</p>", title: "t", url: "https://e.com" } });
    assert(openShare.status === 200 && openShare.json.success, "开放模式免认证推送成功");
    const openAssetForm = new FormData();
    openAssetForm.append("file", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }), "t.png");
    const openAsset = await api("/api/upload-asset", { base: OPEN, method: "POST", form: openAssetForm });
    assert(openAsset.status === 200 && openAsset.json.success, "开放模式免认证上传图片（clipper 兼容）");
    const openUpForm = new FormData();
    openUpForm.append("file", new Blob(["<p>open-upload</p>"], { type: "text/html" }), "o.html");
    const openUpload = await api("/api/upload", { base: OPEN, method: "POST", form: openUpForm });
    assert(openUpload.status === 200 && openUpload.json.success, "开放模式免认证 /api/upload");
    const openReg = await api("/api/register", { base: OPEN, method: "POST", body: { username: "abc", password: "123456" } });
    assert(openReg.status === 503, "开放模式多用户接口 503");
    const openAdmin = await api("/api/admin/users", { base: OPEN });
    assert(openAdmin.status === 503, "开放模式 /api/admin/users 503");
    const openMe = await api("/api/me/shares", { base: OPEN });
    assert(openMe.status === 503, "开放模式 /api/me/shares 503");
    const openDelMe = await api("/api/me/shares/abc", { base: OPEN, method: "DELETE" });
    assert(openDelMe.status === 503, "开放模式 DELETE /api/me/shares 503");
    const openAdminAction = await api("/api/admin/users/1/approve", { base: OPEN, method: "POST" });
    assert(openAdminAction.status === 503, "开放模式 POST /api/admin/users action 503");
    const openAdminShares = await api("/api/admin/shares", { base: OPEN });
    assert(openAdminShares.status === 503, "开放模式 /api/admin/shares 503");
    const openMigrate = await api("/api/admin/migrate-shares", { base: OPEN, method: "POST" });
    assert(openMigrate.status === 503, "开放模式 /api/admin/migrate-shares 503");
    // T8 评审 M1：开放模式 DELETE admin 分享 503
    const openDelAdminShare = await api("/api/admin/shares/abc", { base: OPEN, method: "DELETE" });
    assert(openDelAdminShare.status === 503, "开放模式 DELETE /api/admin/shares/{id} 503");
    const openSum = await api("/api/summarize", { base: OPEN, method: "POST", body: { text: "open hello" } });
    assert(openSum.status === 200 && openSum.json.success, "开放模式 summarize 免认证走全局 env");
    // 开放模式无用户设置 → 默认字段集；字符串类型字段收 mock 原文（含 GLOBAL 标记），结构化类型收 {error} 标记
    assert(typeof openSum.json.fields.summary === "string" && openSum.json.fields.summary.includes("GLOBAL"), "开放模式字符串字段来自全局 mock");
    assert(openSum.json.fields.outline && openSum.json.fields.outline.error && openSum.json.fields.key_points && openSum.json.fields.key_points.error, "开放模式结构化字段 mock 非 JSON → {error} 标记");
  }

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) { console.log("失败项:", failures.join("; ")); process.exit(1); }
}

main().catch(e => { console.error(e); process.exit(1); });
