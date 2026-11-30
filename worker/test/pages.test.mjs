// worker/test/pages.test.mjs
// 回归测试（规则 5）：/admin、/app 页面脚本必须是合法 JS，且 onclick 参数保留正确转义。
//
// 背景 bug：页面脚本嵌在模板字符串（反引号）里，模板解析器会把 `\'` 当转义吃掉反斜杠，
// 输出到 HTML 的 script 变成 `,'approve')` → 浏览器 SyntaxError → 整个脚本不执行 →
// 表格空白且无任何错误提示（生产环境实测症状：/api/admin/users 200 但页面空白）。
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { handlePage } from "../src/pages.js";

async function scriptOf(path) {
  const res = await handlePage(path);
  const html = await res.text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, `${path} 应含 <script> 块`);
  return m[1];
}

const SCRIPT_ESCAPE_PAGES = ["/admin", "/app"];
// /settings 已废弃为无脚本的提示页（不再属于 "页面脚本必须合法 JS" 的范畴）。
const ALL_PAGES = SCRIPT_ESCAPE_PAGES;

test("/settings 页废弃：返回提示文案且不再含字段编辑表单", async () => {
  const res = await handlePage("/settings");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("设置已迁移到浏览器扩展"), "含迁移提示");
  assert.ok(!html.includes("id=\"llmApiKey\""), "不再有 LLM key 输入框");
});

for (const p of ALL_PAGES) {
  test(`${p} 页面脚本为合法 JS（回归：模板转义 bug）`, async () => {
    const script = await scriptOf(p);
    // 只编译不执行（vm.Script）：服务端静态模板输出的脚本语法必须合法，
    // 否则浏览器整块 <script> 失效 → 页面空白无提示。
    assert.doesNotThrow(() => new vm.Script(script), `${p} 脚本应能被浏览器解析`);
  });
}

for (const p of SCRIPT_ESCAPE_PAGES) {
  test(`${p} onclick 参数保留反斜杠转义（如 act(id,'approve')）`, async () => {
    const script = await scriptOf(p);
    // 按钮 onclick 字符串里必须有 `\'` 转义（模板渲染后仍存留），
    // 否则 onclick="act(1,approve)" 是运行时 ReferenceError。
    assert.ok(script.includes("\\'"), `${p} 脚本应含转义后的单引号`);
  });
}

// ---- F45 隐私政策页 /privacy ----

test("/privacy：返回 200 且含商店要求的关键段落（数据类别/删除方式/第三方/联系方式）", async () => {
  const res = await handlePage("/privacy", {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  for (const needle of [
    "隐私政策",
    "我们处理哪些数据",        // 数据类别表
    "数据去向（第三方）",       // 第三方处理者
    "你的权利与控制",          // 删除/导出
    "删除账号",                // 账号删除路径
    "不植入遥测",              // 无遥测声明（与商店数据用途勾选一致）
    "English summary",        // 英文摘要（国际评审）
    "生效日期",                // 生效日期
    "privacy@example.com",   // 默认联系方式
    'href="/app"',            // 删除分享入口
  ]) {
    assert.ok(html.includes(needle), `应包含「${needle}」`);
  }
  assert.ok(!/<script/i.test(html), "政策页不含脚本（纯静态文档）");
});

test("/privacy：联系方式可用 env.PRIVACY_CONTACT 覆盖", async () => {
  const html = await (await handlePage("/privacy", { PRIVACY_CONTACT: "ops@example.org" })).text();
  assert.ok(html.includes("ops@example.org"), "使用配置的邮箱");
  assert.ok(!html.includes("privacy@example.com"), "默认邮箱被替换");
});

test("注册/登录/管理/我的剪辑页脚都含隐私政策链接（商店要求可发现）", async () => {
  for (const p of ["/register", "/login", "/admin", "/app"]) {
    const html = await (await handlePage(p, {})).text();
    assert.ok(html.includes('href="/privacy"'), `${p} 页脚应有隐私政策链接`);
  }
});
