// worker/test/pages.test.mjs — 单人管理页 /login、/app、/privacy 脚本合法性、Cookie 鉴权与安全头回归
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { handlePage } from "../src/pages.js";

async function scriptOf(path, env = {}) {
  const res = await handlePage(path, env);
  const html = await res.text();
  const m = html.match(/<script(?:\s+nonce="([^"]+)")?>([\s\S]*?)<\/script>/);
  assert.ok(m, `${path} 应含 <script> 块`);
  return { script: m[2], nonce: m[1] || null, res, html };
}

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
      this.value = "";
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
    appendChild(child) { this.append(child); return child; }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type, ev = {}) {
      for (const fn of this.listeners[type] || []) fn(ev);
    }
    click() {
      this.dispatch("click");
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
      createDocumentFragment: () => new Node("#fragment")
    }
  };
}

test("已移除页面 /register、/admin、/settings 返回 404", () => {
  for (const p of ["/register", "/admin", "/settings"]) {
    assert.equal(handlePage(p, {}).status, 404, `${p} 应返回 404`);
  }
});

for (const p of ["/login", "/app"]) {
  test(`${p} 脚本为合法 JS、携带匹配 CSP nonce、完整安全头与隐私链接`, async () => {
    const { script, nonce, res, html } = await scriptOf(p);
    assert.doesNotThrow(() => new vm.Script(script), `${p} 脚本应合法`);
    assert.ok(nonce && nonce.length >= 16);
    const csp = res.headers.get("content-security-policy") || "";
    assert.ok(csp.includes(`script-src 'nonce-${nonce}'`));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(html.includes('href="/privacy"'));
    assert.ok(!script.includes("innerHTML"), "禁止 innerHTML");
    assert.ok(!script.includes("localStorage"), "不再使用 localStorage 存 token");
  });
}

test("/login 页面仅输密码、无用户名与注册入口，提交走 Cookie 模式并带 X-Requested-With", async () => {
  const { script, html } = await scriptOf("/login");
  assert.ok(!html.includes('id="username"'), "不应有用户名输入框");
  assert.ok(!html.includes("/register"), "不应有注册链接");

  const { document, byId } = createMockDom(["loginForm", "password", "btn", "msg"]);
  byId.password.value = "my-secret";
  const calls = [];
  const loc = { href: "/login" };

  vm.runInNewContext(script, {
    document,
    location: loc,
    fetch: async (path, opts) => {
      calls.push({ path, opts });
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
  });

  byId.loginForm.dispatch("submit", { preventDefault() {} });
  await new Promise(r => setImmediate(r));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/login");
  assert.equal(calls[0].opts.credentials, "same-origin");
  assert.equal(calls[0].opts.headers["X-Requested-With"], "1");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { password: "my-secret", mode: "cookie" });
  assert.equal(loc.href, "/app");
});

test("/app 页面使用 Cookie 同源鉴权、无复制 Token 按钮、使用 shareUrl 外链且渲染防 XSS", async () => {
  const { script, html } = await scriptOf("/app");
  assert.ok(!html.includes("copyToken"), "不再提供复制 API Token 按钮");
  assert.ok(!script.includes("location.hash"), "不再读取 /app#<token>");

  const { document, byId } = createMockDom(["shares", "msg", "logout"]);
  const calls = [];
  const copied = [];
  const untrustedTitle = `<script>alert(1)</script>'"><img src=x>`;
  const shareUrl = `https://share.example.com/abc123456789`;
  const loc = { href: "/app" };

  vm.runInNewContext(script, {
    document,
    location: loc,
    navigator: { clipboard: { writeText: async (t) => copied.push(t) } },
    encodeURIComponent,
    fetch: async (path, opts = {}) => {
      calls.push({ path, method: opts.method || "GET", opts });
      if (path === "/api/me/shares") {
        return {
          ok: true, status: 200,
          json: async () => ({
            shares: [{ shortId: "abc123456789", title: untrustedTitle, shareUrl, createdAt: "2026-12-29T00:00:00Z" }]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
  });
  await new Promise(r => setImmediate(r));

  assert.equal(calls[0].opts.credentials, "same-origin");
  assert.equal(calls[0].opts.headers["X-Requested-With"], "1");

  const table = byId.shares;
  assert.equal(table.findAll("script").length, 0);
  assert.equal(table.findAll("img").length, 0);
  const links = table.findAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, untrustedTitle);
  assert.equal(links[0].href, shareUrl, "必须直接指向内容域 shareUrl（双域互不跳转）");

  const [copyBtn, delBtn] = table.findAll("button");
  copyBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(copied, [shareUrl]);

  delBtn.click();
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.method === "DELETE" && c.path === "/api/me/shares/abc123456789"));

  byId.logout.click();
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.method === "POST" && c.path === "/api/logout"));
  assert.equal(loc.href, "/login");
});

test("/app 未登录收到 401 自动跳回 /login", async () => {
  const { script } = await scriptOf("/app");
  const { document } = createMockDom(["shares", "msg", "logout"]);
  const loc = { href: "/app" };
  vm.runInNewContext(script, {
    document,
    location: loc,
    encodeURIComponent,
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: "未登录" }) })
  });
  await new Promise(r => setImmediate(r));
  assert.equal(loc.href, "/login");
});

test("/privacy: 静态无脚本、动态展示自定义域与联系方式且 HTML 转义", async () => {
  const res = handlePage("/privacy", {
    ACCOUNT_HOST: "mgr.my.site",
    CONTENT_HOST: "s.my.site",
    PRIVACY_CONTACT: 'ops<1>@my.site'
  });
  assert.equal(res.status, 200);
  assert.ok((res.headers.get("content-security-policy") || "").includes("script-src 'none'"));
  const html = await res.text();
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes("mgr.my.site"));
  assert.ok(html.includes("s.my.site"));
  assert.ok(html.includes("ops&lt;1&gt;@my.site"));
  assert.ok(!html.includes("account.example.com"));
});
