// worker/src/summarize.js
import { jsonResponse } from "./util.js";
import { isMultiUserEnabled, requireUser } from "./auth.js";
import { summarizeFields } from "./llm.js";
import { getUserSettingsRow } from "./settings.js";

export async function handleSummarize(request, env) {
  let userId = null;
  if (isMultiUserEnabled(env)) {
    const gate = await requireUser(request, env);
    if (!gate.ok) return gate.response;
    userId = gate.user.id;
  }
  let data;
  try { data = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
  const text = (data?.text || "").trim();
  if (!text) return jsonResponse({ error: "text 不能为空" }, 400);
  if (text.length > 500 * 1024) return jsonResponse({ error: "text 过大（上限 500KB）" }, 400);

  let userSettings = null;
  if (userId !== null) {
    const row = await getUserSettingsRow(env, userId);
    if (row) userSettings = { llm_api_base: row.llm_api_base, llm_api_key: row.llm_api_key, llm_model: row.llm_model, fields: row.fields };
  }
  try {
    const result = await summarizeFields(env, userSettings, text);
    if (!result) return jsonResponse({ error: "摘要服务未配置（请在扩展设置配置 LLM）" }, 501);
    return jsonResponse({ success: true, ...result }); // → {success, fields, formats, labels}
  } catch (e) {
    return jsonResponse({ error: "摘要服务调用失败: " + e.message }, 502);
  }
}
