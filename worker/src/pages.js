/**
 * 账户域管理页面与隐私政策页（v2 单人版）
 * - /login：单管理员密码登录（下发 HttpOnly Cookie，不暴露明文 Token）
 * - /app：我的剪辑（Cookie 同源鉴权，仅展示列表、复制链接、删除、退出登录）
 * - /privacy：静态隐私政策页（适配单人自托管与客户端渲染事实）
 */

import { escapeHtml, normalizeHost } from "./util.js";

const PAGE_STYLE = `
  body { font-family: -apple-system, "PingFang SC", system-ui, sans-serif; max-width: 560px; margin: 56px auto; padding: 0 16px; color: #1f2329; background: #fff; }
  a { color: #176b4b; }
  h2 { color: #1f2329; margin-bottom: 16px; }
  input { width: 100%; padding: 10px 12px; margin: 6px 0; box-sizing: border-box; border: 1px solid #d1d8d3; border-radius: 8px; font-size: 14px; font-family: inherit; }
  input:focus { outline: none; border-color: #176b4b; box-shadow: 0 0 0 3px rgba(23,107,75,.15); }
  button { width: 100%; padding: 10px; margin-top: 10px; background: #176b4b; color: #fff; border: none; border-radius: 8px; cursor: pointer; font-size: 14px; font-family: inherit; font-weight: 600; transition: background .2s; }
  button:hover { background: #135a3f; }
  button.small { width: auto; padding: 5px 10px; font-size: 13px; font-weight: 500; background: #f2f4f7; color: #1f2329; margin-top: 0; }
  button.small:hover { background: #e5e8ed; }
  .toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .msg { margin-top: 12px; padding: 10px 12px; border-radius: 8px; font-size: 13px; display: none; }
  .msg.error { display: block; background: #fee2e2; color: #b91c1c; }
  .msg.ok { display: block; background: #dcfce7; color: #15803d; }
  .empty { color: #747d77; font-size: 13px; padding: 16px 0; }
  .footer-link { margin-top: 24px; font-size: 12.5px; }
  .footer-link a { color: #8a9199; }
`;

function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function pageShell(title, bodyHtml, script, nonce) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Pagewrap</title><style>${PAGE_STYLE}</style></head>
<body>${bodyHtml}<div class="msg" id="msg"></div><p class="footer-link"><a href="/privacy">隐私政策</a></p><script nonce="${nonce}">${script}<\/script></body></html>`;
}

const MSG_HELPER = `
function showMsg(text, ok) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'error');
}
`;

// 安全 DOM 构建辅助：所有服务端返回数据一律经 textContent / addEventListener 挂载，禁止 innerHTML
const DOM_HELPERS = `
function mkCell(content) {
  const td = document.createElement('td');
  td.style.cssText = 'padding:8px 6px;border-bottom:1px solid #eee;vertical-align:middle';
  if (typeof content === 'string' || typeof content === 'number') {
    td.textContent = String(content);
  } else if (Array.isArray(content)) {
    for (const item of content) td.append(item);
  } else if (content) {
    td.append(content);
  }
  return td;
}
function mkRow(cells) {
  const tr = document.createElement('tr');
  for (const c of cells) tr.appendChild(mkCell(c));
  return tr;
}
function mkHeaderRow(labels) {
  return mkRow(labels.map(text => {
    const b = document.createElement('b');
    b.textContent = text;
    return b;
  }));
}
function mkBtn(label, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'small';
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}
function safeShareHref(shareUrl, shortId) {
  if (typeof shareUrl === 'string' && /^https?:\\/\\//i.test(shareUrl)) return shareUrl;
  return '/' + encodeURIComponent(shortId);
}
function mkShareLink(shareUrl, shortId, title) {
  const a = document.createElement('a');
  a.href = safeShareHref(shareUrl, shortId);
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = title || shortId;
  return a;
}
`;

const LOGIN_SPEC = {
  title: "登录",
  body: `
<h2>管理员登录</h2>
<form id="loginForm">
  <input id="password" type="password" placeholder="请输入管理员密码" autocomplete="current-password" required>
  <button id="btn" type="submit">登录</button>
</form>
`,
  script: MSG_HELPER + `
const form = document.getElementById('loginForm');
async function doLogin(ev) {
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const password = document.getElementById('password').value;
  if (!password) { showMsg('请输入密码', false); return; }
  const res = await fetch('/api/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': '1' },
    body: JSON.stringify({ password, mode: 'cookie' })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showMsg(data.error || ('HTTP ' + res.status), false); return; }
  location.href = '/app';
}
if (form) form.addEventListener('submit', doLogin);
const btn = document.getElementById('btn');
if (btn && !form) btn.onclick = doLogin;
`
};

const APP_SPEC = {
  title: "我的剪辑",
  body: `
<div class="toolbar">
  <h2 style="margin:0">我的剪辑</h2>
  <button id="logout" type="button" class="small">退出登录</button>
</div>
<table id="shares" style="width:100%;border-collapse:collapse;font-size:14px"></table>
`,
  script: MSG_HELPER + DOM_HELPERS + `
async function call(path, method = 'GET') {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'X-Requested-With': '1' }
  });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('未登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showMsg(data.error || ('HTTP ' + res.status), false);
    throw new Error(data.error || ('HTTP ' + res.status));
  }
  return data;
}
async function copyLink(url) {
  try {
    await navigator.clipboard.writeText(url);
    showMsg('链接已复制', true);
  } catch {
    showMsg('复制失败，请手动复制链接', false);
  }
}
async function del(id) {
  await call('/api/me/shares/' + encodeURIComponent(id), 'DELETE');
  showMsg('已删除', true);
  load();
}
async function load() {
  const data = await call('/api/me/shares');
  const table = document.getElementById('shares');
  const frag = document.createDocumentFragment();
  if (!data.shares || !data.shares.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = '暂无分享，请通过浏览器扩展保存页面。';
    table.replaceChildren(p);
    return;
  }
  frag.appendChild(mkHeaderRow(['标题', '时间', '操作']));
  for (const s of data.shares) {
    frag.appendChild(mkRow([
      mkShareLink(s.shareUrl, s.shortId, s.title),
      (s.createdAt || '').slice(0, 10),
      [
        mkBtn('复制链接', () => copyLink(s.shareUrl)),
        document.createTextNode(' '),
        mkBtn('删除', () => del(s.shortId))
      ]
    ]));
  }
  table.replaceChildren(frag);
}
document.getElementById('logout').addEventListener('click', async () => {
  try { await call('/api/logout', 'POST'); } catch {}
  location.href = '/login';
});
load().catch(() => {});
`
};

const PRIVACY_STYLE = `
  body { font-family: -apple-system, "PingFang SC", system-ui, sans-serif; max-width: 760px; margin: 0 auto; padding: 40px 20px 80px; color: #1f2329; line-height: 1.75; background: #f5f7fa; }
  main { background: #fff; border-radius: 12px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
  h1 { font-size: 22px; margin: 0 0 6px; }
  h2 { font-size: 16px; margin: 28px 0 8px; color: #176b4b; }
  p, li { font-size: 14px; color: #313a44; }
  ul { padding-left: 22px; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13px; }
  th, td { border: 1px solid #e5e8ed; padding: 7px 9px; text-align: left; vertical-align: top; }
  th { background: #eef1f6; font-weight: 600; }
  code { background: #f2f4f7; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
  a { color: #176b4b; }
  .muted { color: #8a9199; font-size: 12.5px; }
  .tldr { background: #eaf5ee; border-left: 3px solid #176b4b; padding: 10px 14px; border-radius: 6px; margin: 14px 0; }
  .tldr p { margin: 0; }
`;

function privacyPage(env) {
  const contact = String((env && env.PRIVACY_CONTACT) || "privacy@example.com").trim() || "privacy@example.com";
  const accountHost = normalizeHost(env && env.ACCOUNT_HOST);
  const contentHost = normalizeHost(env && env.CONTENT_HOST);
  const hostNote = accountHost && contentHost
    ? `（账户域 <code>${escapeHtml(accountHost)}</code>、内容域 <code>${escapeHtml(contentHost)}</code>）`
    : "（自托管单人实例）";
  const safeContact = escapeHtml(contact);

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>隐私政策 - Pagewrap</title><style>${PRIVACY_STYLE}</style></head>
<body><main>
<h1>隐私政策</h1>
<p class="muted">适用于 Pagewrap 浏览器扩展与自托管单人网页分享服务${hostNote}。</p>

<div class="tldr"><p><strong>一句话摘要：</strong>本服务为单人自托管实例，只处理你主动抓取并上传的网页快照与会话凭证；<strong>不植入遥测、没有广告、不向第三方出售或共享数据、不用你的数据训练模型</strong>。AI 摘要与问答由浏览器扩展直连你自己配置的 AI 服务商，API Key 仅保存在你的浏览器本地。</p></div>

<h2>1. 我们处理哪些数据</h2>
<table>
<tr><th>数据类别</th><th>具体内容</th><th>来源</th><th>用途</th><th>存放位置与保留期</th></tr>
<tr><td>网页快照与元数据</td><td>你主动上传的单文件 HTML 快照，以及标题、原网址、摘要预览与元数据</td><td>你主动在浏览器扩展中点击抓取并上传</td><td>生成公开分享短链接与管理列表</td><td>你自建的 Cloudflare R2 / D1；保留至你在管理页删除</td></tr>
<tr><td>会话凭证</td><td>随机生成的会话令牌哈希（不存明文密码或明文令牌）与登录限流 IP 计数</td><td>管理员登录时生成</td><td>单人身份验证与防爆破保护</td><td>Cloudflare D1；会话有效期 30 天，登出或改密码后失效</td></tr>
<tr><td>AI 请求内容</td><td>用于摘要/问答的页面文本与提问</td><td>你的主动操作</td><td>由扩展直接发往你自行配置的 AI 服务商</td><td>由对应服务商处理；本分享服务不经手、不存储你的 API Key</td></tr>
<tr><td>扩展本地设置</td><td>服务器地址、扩展会话 Token、AI 配置、抓取偏好</td><td>你在扩展设置页填写</td><td>支持扩展正常工作</td><td>仅存于你的浏览器本地（<code>chrome.storage.local</code>）</td></tr>
</table>

<h2>2. 数据去向（第三方）</h2>
<ul>
<li><strong>Cloudflare</strong>：自托管服务所部署的 Workers、R2 与 D1 基础设施。</li>
<li><strong>你自行配置的 AI 服务商</strong>：仅在你主动发起摘要/问答时由浏览器扩展直连，分享服务不参与中转。</li>
</ul>

<h2>3. 你的控制权</h2>
<ul>
<li><strong>删除分享</strong>：登录 <a href="/app">我的剪辑</a> 可随时删除任意分享，同步移除 R2 文件与 D1 记录。</li>
<li><strong>撤销登录</strong>：在管理页或扩展设置页点击退出登录即可立即销毁对应会话；更换服务端的 <code>ADMIN_PASSWORD</code> 可立刻使全端会话失效。</li>
<li><strong>清除本地数据</strong>：可在扩展设置页清除本地凭据与 AI 配置，或直接卸载扩展。</li>
</ul>

<h2>4. 安全措施</h2>
<ul>
<li>管理域与分享内容域彻底隔离、互不跳转；管理页使用 <code>HttpOnly; SameSite=Strict</code> Cookie 并叠加严格同源校验，上传接口仅接受扩展 Bearer Token。</li>
<li>分享内容在客户端完成净化与组装，内容域响应强制下发 <code>script-src 'none'</code> 严格 CSP，阻断被抓网页中的任意脚本执行。</li>
<li>登录接口按 IP 限流防爆破，密码采用恒时哈希校验。</li>
</ul>

<h2>5. 联系方式</h2>
<p>隐私相关问题或数据处理请求：<a href="mailto:${safeContact}">${safeContact}</a></p>

<h2>English summary</h2>
<p class="muted">This self-hosted single-user Pagewrap instance stores only web snapshots you explicitly upload and hashed session tokens for authentication. AI summaries/Q&amp;A connect directly from your browser extension to your own configured AI provider; API keys never leave your browser. No telemetry, no ads, and no data selling. Shared snapshots are served on an isolated content domain with strict <code>script-src 'none'</code> CSP. Contact: <a href="mailto:${safeContact}">${safeContact}</a>.</p>
</main></body></html>`;
}

export function accountPageHeaders(nonce) {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'none'";
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'self'; script-src ${scriptSrc}; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer"
  };
}

export function handlePage(path, env = {}) {
  const scriptedPages = {
    "/login": LOGIN_SPEC,
    "/app": APP_SPEC
  };
  if (scriptedPages[path]) {
    const spec = scriptedPages[path];
    const nonce = generateNonce();
    const html = pageShell(spec.title, spec.body, spec.script, nonce);
    return new Response(html, {
      headers: {
        ...accountPageHeaders(nonce),
        "Cache-Control": "no-store"
      }
    });
  }
  if (path === "/privacy") {
    return new Response(privacyPage(env), { headers: accountPageHeaders(null) });
  }
  return new Response("Not Found", { status: 404 });
}
