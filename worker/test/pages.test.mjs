// worker/test/pages.test.mjs
// 回归测试（规则 5）：/register、/login、/admin、/app 页面脚本必须是合法 JS，
// 且 /admin、/app 仅用安全 DOM API 渲染服务端数据（防账户域存储型 XSS）并携带 CSP/安全响应头。
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { handlePage } from "../src/pages.js";

async function scriptOf(path) {
  const res = await handlePage(path);
  const html = await res.text();
  const m = html.match(/<script(?:\s+nonce="([^"]+)")?>([\s\S]*?)<\/script>/);
  assert.ok(m, `${path} 应含 <script> 块`);
  return { script: m[2], nonce: m[1] || null, res, html };
}

const SCRIPTED_PAGES = ["/register", "/login", "/admin", "/app"];
const TABLE_PAGES = ["/admin", "/app"];

/** 极简 DOM 模拟：用于验证 /admin 与 /app 脚本真实执行时的渲染与事件行为（不依赖 jsdom） */
function createMockDom(ids = []) {
  class Node {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.listeners = {};
      this.style = { cssText: "" };
      this._textContent = "";
      this.className = "";
      this.href = "";
      this.target = "";
      this.rel = "";
      this.type = "";
    }
    get textContent() {
      return this.children.length
        ? this.children.map(c => c.textContent).join("")
        : this._textContent;
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v);
    }
    append(...items) {
      for (const it of items) {
        if (typeof it === "string") this.children.push(createTextNode(it));
        else if (it && it.tagName === "#fragment") this.children.push(...it.children);
        else if (it) this.children.push(it);
      }
    }
    appendChild(child) {
      this.append(child);
      return child;
    }
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    click() {
      for (const fn of this.listeners.click || []) fn();
      if (typeof this.onclick === "function") this.onclick();
    }
    findAll(tag) {
      const out = [];
      for (const c of this.children) {
        if (c.tagName === tag) out.push(c);
        out.push(...c.findAll(tag));
      }
      return out;
    }
  }
  function createTextNode(text) {
    const n = new Node("#text");
    n._textContent = String(text);
    return n;
  }
  const byId = Object.fromEntries(ids.map(id => [id, new Node("div")]));
  return {
    byId,
    document: {
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => new Node(tag.toLowerCase()),
      createTextNode,
      createDocumentFragment: () => new Node("#fragment"),
    }
  };
}

test("/settings 页废弃：返回提示文案且不再含字段编辑表单", async () => {
  const res = await handlePage("/settings");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("设置已迁移到浏览器扩展"), "含迁移提示");
  assert.ok(!html.includes("id=\"llmApiKey\""), "不再有 LLM key 输入框");
});

for (const p of SCRIPTED_PAGES) {
  test(`${p} 页面脚本为合法 JS 且 CSP nonce 与响应头匹配`, async () => {
    const { script, nonce, res } = await scriptOf(p);
    assert.doesNotThrow(() => new vm.Script(script), `${p} 脚本应能被浏览器解析`);
    assert.ok(nonce && nonce.length >= 16, `${p} <script> 应携带随机 nonce`);
    const csp = res.headers.get("content-security-policy") || "";
    assert.ok(csp.includes(`script-src 'nonce-${nonce}'`), `${p} CSP 应匹配脚本 nonce`);
    assert.ok(csp.includes("frame-ancestors 'none'"), `${p} CSP 应禁止被嵌入`);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  });
}

for (const p of TABLE_PAGES) {
  test(`${p} 不使用 innerHTML 拼接或内联 onclick（防账户域存储型 XSS）`, async () => {
    const { script } = await scriptOf(p);
    assert.ok(!script.includes("innerHTML"), `${p} 不应使用 innerHTML`);
    assert.ok(!/onclick\s*=/.test(script.replace(/\.onclick\s*=/g, "")), `${p} 不应拼接内联 onclick 属性`);
  });
}

test("/admin 运行时安全渲染：含 HTML 标签与引号的标题/归属只作纯文本，按钮回调正确编码", async () => {
  const { script } = await scriptOf("/admin");
  const { document, byId } = createMockDom(["users", "shares", "msg", "migrate"]);
  const calls = [];
  const untrustedTitle = `<img src=x onerror="steal()">'<b>bold</b>`;
  const untrustedOwner = `<svg onload="x">`;
  const weirdId = `id'"><a/b`;

  const fetchMock = async (path, opts = {}) => {
    calls.push({ path, method: opts.method || "GET" });
    if (path === "/api/admin/users") {
      return {
        ok: true, status: 200,
        json: async () => ({
          users: [
            { id: 1, username: "admin", status: "approved", shareCount: 0 },
            { id: 2, username: "alice", status: "pending", shareCount: 3 }
          ]
        })
      };
    }
    if (path === "/api/admin/shares") {
      return {
        ok: true, status: 200,
        json: async () => ({
          shares: [
            { shortId: weirdId, title: untrustedTitle, owner: untrustedOwner, createdAt: "2026-09-22T00:00:00Z" }
          ]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };

  const sandbox = {
    document,
    localStorage: { getItem: (k) => (k === "ws_admin_token" ? "adm-tok" : null) },
    fetch: fetchMock,
    encodeURIComponent,
    location: { href: "" },
  };
  vm.runInNewContext(script, sandbox);
  await new Promise(r => setImmediate(r));

  const sharesTable = byId.shares;
  assert.equal(sharesTable.findAll("img").length, 0, "不可信标题不应生成 <img> 节点");
  assert.equal(sharesTable.findAll("svg").length, 0, "不可信归属不应生成 <svg> 节点");
  const links = sharesTable.findAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, untrustedTitle, "标题应原样作为纯文本渲染");
  assert.equal(links[0].href, "/" + encodeURIComponent(weirdId), "shortId 应经 URL 编码");
  assert.equal(links[0].rel, "noopener noreferrer");

  const delBtn = sharesTable.findAll("button")[0];
  delBtn.click();
  await new Promise(r => setImmediate(r));
  assert.ok(
    calls.some(c => c.method === "DELETE" && c.path === "/api/admin/shares/" + encodeURIComponent(weirdId)),
    "点击删除按钮应调用编码后的删除接口"
  );

  const approveBtn = byId.users.findAll("button")[0];
  approveBtn.click();
  await new Promise(r => setImmediate(r));
  assert.ok(
    calls.some(c => c.method === "POST" && c.path === "/api/admin/users/2/approve"),
    "点击批准按钮应调用审批接口"
  );
});

test("/app 运行时安全渲染：含 HTML 标签与引号的标题/链接只作纯文本且复制/删除回调安全", async () => {
  const { script } = await scriptOf("/app");
  const { document, byId } = createMockDom(["shares", "msg", "copyToken", "logout"]);
  const calls = [];
  const copied = [];
  const untrustedTitle = `<script>alert(1)</script>'"><img src=x>`;
  const shareUrl = `https://share.example.com/abc'"><script>`;

  const fetchMock = async (path, opts = {}) => {
    calls.push({ path, method: opts.method || "GET" });
    if (path === "/api/me/shares") {
      return {
        ok: true, status: 200,
        json: async () => ({
          shares: [
            { shortId: "abc123456789", title: untrustedTitle, shareUrl, createdAt: "2026-09-22T00:00:00Z" }
          ]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };

  const sandbox = {
    document,
    localStorage: { getItem: (k) => (k === "ws_user_token" ? "usr-tok" : null), setItem() {}, removeItem() {} },
    location: { hash: "", href: "" },
    history: { replaceState() {} },
    navigator: { clipboard: { writeText: async (t) => { copied.push(t); } } },
    fetch: fetchMock,
    encodeURIComponent,
  };
  vm.runInNewContext(script, sandbox);
  await new Promise(r => setImmediate(r));

  const sharesTable = byId.shares;
  assert.equal(sharesTable.findAll("script").length, 0, "不可信标题不应生成 <script> 节点");
  assert.equal(sharesTable.findAll("img").length, 0, "不可信标题不应生成 <img> 节点");
  const links = sharesTable.findAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, untrustedTitle, "标题应原样作为纯文本渲染");

  const [copyBtn, delBtn] = sharesTable.findAll("button");
  copyBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(copied, [shareUrl], "复制按钮应按原值复制 shareUrl，不受引号破坏");

  delBtn.click();
  await new Promise(r => setImmediate(r));
  assert.ok(
    calls.some(c => c.method === "DELETE" && c.path === "/api/me/shares/abc123456789"),
    "删除按钮应调用个人删除接口"
  );
});

// ---- F45 隐私政策页 /privacy ----

test("/privacy：返回 200 且含商店要求的关键段落（数据类别/删除方式/第三方/联系方式）", async () => {
  const res = await handlePage("/privacy", {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.ok((res.headers.get("content-security-policy") || "").includes("script-src 'none'"), "静态政策页应禁脚本");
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

test("/privacy：联系方式可用 env.PRIVACY_CONTACT 覆盖且经 HTML 转义", async () => {
  const html = await (await handlePage("/privacy", { PRIVACY_CONTACT: "ops@example.org" })).text();
  assert.ok(html.includes("ops@example.org"), "使用配置的邮箱");
  assert.ok(!html.includes("privacy@example.com"), "默认邮箱被替换");

  const htmlEsc = await (await handlePage("/privacy", { PRIVACY_CONTACT: 'a"b<c>@example.org' })).text();
  assert.ok(!htmlEsc.includes('<c>'), "PRIVACY_CONTACT 应经 HTML 转义");
  assert.ok(htmlEsc.includes('&lt;c&gt;'), "包含转义后的实体");
});

test("注册/登录/管理/我的剪辑页脚都含隐私政策链接（商店要求可发现）", async () => {
  for (const p of ["/register", "/login", "/admin", "/app"]) {
    const html = await (await handlePage(p, {})).text();
    assert.ok(html.includes('href="/privacy"'), `${p} 页脚应有隐私政策链接`);
  }
});
