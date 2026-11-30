// worker/src/pages.js
const PAGE_STYLE = `
  body { font-family: -apple-system, "PingFang SC", sans-serif; max-width: 420px; margin: 60px auto; padding: 0 16px; color: #1f2329; }
  a { color: #97b981; }
  h2 { color: #1f2329; }
  input { width: 100%; padding: 10px; margin: 6px 0; box-sizing: border-box; border: 1px solid #e5e8ed; border-radius: 8px; font-size: 14px; font-family: inherit; }
  input:focus { outline: none; border-color: #97b981; box-shadow: 0 0 0 3px rgba(151,185,129,.18); }
  button { width: 100%; padding: 10px; margin-top: 10px; background: #c2d9b2; color: #294a2e; border: none; border-radius: 8px; cursor: pointer; font-size: 14px; font-family: inherit; font-weight: 600; transition: background .2s; }
  button:hover { background: #aecba0; }
  button.small { width: auto; padding: 4px 10px; font-size: 13px; font-weight: 400; background: #f2f4f7; color: #1f2329; margin-top: 0; }
  button.small:hover { background: #e5e8ed; }
  .msg { margin-top: 12px; padding: 10px; border-radius: 8px; display: none; }
  .msg.error { display: block; background: #fee2e2; color: #b91c1c; }
  .msg.ok { display: block; background: #dcfce7; color: #15803d; }
  .footer-link { margin-top: 22px; font-size: 12.5px; }
  .footer-link a { color: #8a9199; }
`;

function pageShell(title, bodyHtml, script) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - 网页分享</title><style>${PAGE_STYLE}</style></head>
<body>${bodyHtml}<div class="msg" id="msg"></div><p class="footer-link"><a href="/privacy">隐私政策</a></p><script>${script}<\/script></body></html>`;
}

const MSG_HELPER = `
function showMsg(text, ok) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'error');
}
`;

const REGISTER_PAGE = pageShell("注册", `
<h2>注册账号</h2>
<input id="username" placeholder="用户名（3-32 位字母/数字/_/-）" autocomplete="username">
<input id="password" type="password" placeholder="密码（至少 6 位）" autocomplete="new-password">
<button id="btn">注册</button>
<p style="color:#666;font-size:13px">注册后需管理员审批才能使用。已有账号？<a href="/login">去登录</a></p>
`, MSG_HELPER + `
document.getElementById('btn').onclick = async () => {
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  const res = await fetch('/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const data = await res.json().catch(() => ({}));
  showMsg(data.message || data.error || ('HTTP ' + res.status), res.ok);
};
`);

const LOGIN_PAGE = pageShell("登录", `
<h2>登录</h2>
<input id="username" placeholder="用户名" autocomplete="username">
<input id="password" type="password" placeholder="密码" autocomplete="current-password">
<button id="btn">登录</button>
<p style="color:#666;font-size:13px">没有账号？<a href="/register">去注册</a></p>
`, MSG_HELPER + `
document.getElementById('btn').onclick = async () => {
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showMsg(data.error || ('HTTP ' + res.status), false); return; }
  if (data.role === 'admin') {
    localStorage.setItem('ws_admin_token', data.token);
    location.href = '/admin';
  } else {
    localStorage.setItem('ws_user_token', data.token);
    location.href = '/app';
  }
};
`);

const ADMIN_PAGE = pageShell("管理后台", `
<h2>管理后台 <a href="/login" style="font-size:13px;float:right">重新登录</a></h2>
<h3>用户</h3>
<table id="users" style="width:100%;border-collapse:collapse;font-size:14px"></table>
<h3 style="margin-top:24px">全部分享 <button id="migrate" class="small">迁移存量分享</button></h3>
<table id="shares" style="width:100%;border-collapse:collapse;font-size:14px"></table>
`, MSG_HELPER + `
const token = localStorage.getItem('ws_admin_token');
if (!token) { showMsg('未登录，请先从 /login 登录', false); }
async function call(path, method = 'GET') {
  const res = await fetch(path, { method, headers: { 'Authorization': 'Bearer ' + token } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showMsg(data.error || ('HTTP ' + res.status), false); throw new Error(data.error); }
  return data;
}
function row(cells) {
  return '<tr>' + cells.map(c => '<td style="padding:6px;border-bottom:1px solid #eee">' + c + '</td>').join('') + '</tr>';
}
async function loadUsers() {
  const data = await call('/api/admin/users');
  document.getElementById('users').innerHTML =
    row(['<b>用户名</b>', '<b>状态</b>', '<b>分享数</b>', '<b>操作</b>']) +
    data.users.map(u => row([
      u.username + (u.status === 'pending' ? ' (待审批)' : ''),
      u.status, u.shareCount,
      u.username === 'admin' ? '—' :
        '<button class="small" onclick="act(' + u.id + ',\\'approve\\')">批准</button> ' +
        '<button class="small" onclick="act(' + u.id + ',\\'disable\\')">禁用</button> ' +
        '<button class="small" onclick="act(' + u.id + ',\\'delete\\')">删除</button>'
    ])).join('');
}
async function loadShares() {
  const data = await call('/api/admin/shares');
  document.getElementById('shares').innerHTML =
    row(['<b>标题</b>', '<b>归属</b>', '<b>时间</b>', '<b>操作</b>']) +
    data.shares.map(s => row([
      '<a href="/' + s.shortId + '" target="_blank">' + (s.title || s.shortId) + '</a>',
      s.owner || '<i>无主</i>',
      (s.createdAt || '').slice(0, 10),
      '<button class="small" onclick="delShare(\\'' + s.shortId + '\\')">删除</button>'
    ])).join('');
}
window.act = async (id, action) => { await call('/api/admin/users/' + id + '/' + action, 'POST'); loadUsers(); };
window.delShare = async (id) => { await call('/api/admin/shares/' + id, 'DELETE'); loadShares(); };
document.getElementById('migrate').onclick = async () => {
  const data = await call('/api/admin/migrate-shares', 'POST');
  showMsg('迁移完成：新增 ' + data.migrated + ' 条无主记录', true);
  loadShares();
};
if (token) { loadUsers().catch(() => {}); loadShares().catch(() => {}); }
`);
const APP_PAGE = pageShell("我的剪辑", `
<h2>我的剪辑 <a href="/login" style="font-size:13px;float:right">重新登录</a></h2>
<p>
  <button id="copyToken" class="small">复制 API Token</button>
  <button id="logout" class="small">退出登录</button>
</p>
<table id="shares" style="width:100%;border-collapse:collapse;font-size:14px"></table>
`, MSG_HELPER + `
// 从 URL fragment 接入 token（扩展「管理我的剪辑」入口），随后清除地址栏
const hash = location.hash.slice(1);
if (hash) { localStorage.setItem('ws_user_token', hash); history.replaceState(null, '', '/app'); }
const token = localStorage.getItem('ws_user_token');
if (!token) { showMsg('未登录，请先从 /login 登录或从扩展进入', false); }
async function call(path, method = 'GET') {
  const res = await fetch(path, { method, headers: { 'Authorization': 'Bearer ' + token } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showMsg(data.error || ('HTTP ' + res.status), false); throw new Error(data.error); }
  return data;
}
async function load() {
  const data = await call('/api/me/shares');
  document.getElementById('shares').innerHTML =
    '<tr><td><b>标题</b></td><td><b>时间</b></td><td><b>操作</b></td></tr>' +
    data.shares.map(s =>
      '<tr><td style="padding:6px;border-bottom:1px solid #eee"><a href="/' + s.shortId + '" target="_blank">' + (s.title || s.shortId) + '</a></td>' +
      '<td style="padding:6px;border-bottom:1px solid #eee">' + (s.createdAt || '').slice(0, 10) + '</td>' +
      '<td style="padding:6px;border-bottom:1px solid #eee">' +
      '<button class="small" onclick="copyLink(\\'' + s.shareUrl + '\\')">复制链接</button> ' +
      '<button class="small" onclick="del(\\'' + s.shortId + '\\')">删除</button></td></tr>'
    ).join('');
}
window.copyLink = async (url) => { await navigator.clipboard.writeText(url); showMsg('链接已复制', true); };
window.del = async (id) => { await call('/api/me/shares/' + id, 'DELETE'); load(); };
document.getElementById('copyToken').onclick = async () => {
  await navigator.clipboard.writeText(token);
  showMsg('token 已复制，可用于脚本/API 调用', true);
};
document.getElementById('logout').onclick = async () => {
  try { await call('/api/logout', 'POST'); } catch {}
  localStorage.removeItem('ws_user_token');
  location.href = '/login';
};
if (token) { load().catch(() => {}); }
`);
// /settings 已废弃：设置 UI 迁入浏览器扩展 options 页（改动经 /api/me/settings 同步）。
// 此页仅提示用户迁移，不再渲染编辑表单。
const SETTINGS_NOTICE_PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>设置已迁移</title></head>
<body style="font-family:system-ui;max-width:520px;margin:80px auto;padding:0 20px;color:#333;line-height:1.8">
  <h1 style="font-size:20px">设置已迁移到浏览器扩展</h1>
  <p>LLM 连接与 AI 字段设置现已内置于浏览器扩展：点击工具栏扩展图标 →「设置」，在扩展设置页中编辑，改动会自动同步到服务器。</p>
  <p style="color:#888;font-size:13px">本网页 /settings 页已停用。</p>
</body></html>`;

// ---- 隐私政策（F45）----
// 三店共用同一个 URL（Chrome/Edge 要求隐私政策 URL 可公开访问且与「数据用途」勾选一致；
// Firefox 140+ 另走内置 data_collection_permissions 同意）。文案口径必须与商店 listing、
// 扩展内披露（F46）保持一致：无遥测、不出售数据、LLM key 只存本机。
// 联系方式可用 [vars] PRIVACY_CONTACT 覆盖（默认 privacy@example.com）。
const PRIVACY_STYLE = `
  body { font-family: -apple-system, "PingFang SC", system-ui, sans-serif; max-width: 760px; margin: 0 auto; padding: 40px 20px 80px; color: #1f2329; line-height: 1.75; background: #f5f7fa; }
  main { background: #fff; border-radius: 12px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
  h1 { font-size: 22px; margin: 0 0 6px; }
  h2 { font-size: 16px; margin: 28px 0 8px; color: #294a2e; }
  p, li { font-size: 14px; color: #313a44; }
  ul { padding-left: 22px; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13px; }
  th, td { border: 1px solid #e5e8ed; padding: 7px 9px; text-align: left; vertical-align: top; }
  th { background: #eef1f6; font-weight: 600; }
  code { background: #f2f4f7; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
  a { color: #6f9a58; }
  .muted { color: #8a9199; font-size: 12.5px; }
  .tldr { background: #f2f7ef; border-left: 3px solid #c2d9b2; padding: 10px 14px; border-radius: 6px; margin: 14px 0; }
  .tldr p { margin: 0; }
`;

function privacyPage(contact) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>隐私政策 - 网页分享</title><style>${PRIVACY_STYLE}</style></head>
<body><main>
<h1>隐私政策</h1>
<p class="muted">适用于「网页分享」浏览器扩展（Chrome / Firefox / Edge）与网页分享服务（账户域 account.example.com、内容域 share.example.com）。生效日期：2026-09-22。最近更新：2026-09-22。</p>

<div class="tldr"><p><strong>一句话摘要：</strong>本服务只处理你主动抓取并保存的网页内容、你注册的账号信息，以及你自行配置的 AI 服务调用；<strong>没有遥测、没有广告、不向第三方出售或共享数据、不用你的数据训练模型</strong>。AI 摘要/问答使用你自己的 API Key 直连你自己配置的服务商，Key 只存在你的浏览器本地。</p></div>

<h2>1. 我们处理哪些数据</h2>
<table>
<tr><th>数据类别</th><th>具体内容</th><th>来源</th><th>用途</th><th>存放位置与保留期</th></tr>
<tr><td>网页内容</td><td>你点击抓取时该页面的 HTML、正文文本、图片与元数据（标题/作者/发布时间等）</td><td>你主动点击抓取按钮时从当前标签页读取</td><td>生成分享页、生成 AI 摘要/问答</td><td>分享服务存储（Cloudflare R2 / D1）；保留至你或管理员删除，无自动过期</td></tr>
<tr><td>页面 URL</td><td>被分享页面的原始网址</td><td>同上</td><td>在分享页与「我的剪辑」中标注来源</td><td>同上</td></tr>
<tr><td>账号信息</td><td>用户名、密码（以 PBKDF2 哈希存储，不存明文）、会话 Token（仅存哈希）</td><td>你在注册/登录时提交</td><td>身份验证与数据隔离</td><td>分享服务数据库（Cloudflare D1）；账号存续期间</td></tr>
<tr><td>分享内容</td><td>你保存的页面快照、图片、AI 摘要与问答记录</td><td>你的抓取与 AI 生成结果</td><td>渲染分享页、在「我的剪辑」中管理</td><td>同上；保留至你删除</td></tr>
<tr><td>AI 请求内容</td><td>用于生成摘要/问答的页面文本与你的提问</td><td>你的操作</td><td>发送给你<strong>自行配置</strong>的 AI 服务商以生成结果</td><td>由该服务商按其隐私政策处理；本服务不经手、不存储你的 API Key</td></tr>
<tr><td>扩展本地设置</td><td>服务器地址、登录 Token、AI 服务地址/模型/API Key、摘要字段配置、抓取偏好</td><td>你在扩展设置页填写</td><td>让扩展正常工作</td><td><strong>仅存于你的浏览器本地</strong>（<code>chrome.storage.local</code>），不上传到本服务（账号 Token 除外，用于访问你自己的工作区）</td></tr>
</table>
<p class="muted">我们<strong>不</strong>收集：浏览历史（除你主动抓取的那一页）、位置、通讯录、剪贴板、键盘输入、设备指纹、崩溃日志或使用统计。</p>

<h2>2. 数据去向（第三方）</h2>
<ul>
<li><strong>Cloudflare</strong>：本服务的托管方（Workers 计算、R2 对象存储、D1 数据库），数据存放在 Cloudflare 基础设施上。</li>
<li><strong>你自行配置的 AI 服务商</strong>（如 OpenAI、DeepSeek、OpenCode 等）：仅在你要生成摘要或问答时，由你的浏览器<strong>直接</strong>发送页面文本与提问；是否用于训练、保留多久，取决于你与该服务商的协议——请阅读其隐私政策。</li>
<li><strong>你自行配置的分享服务器</strong>（若你把扩展指向自建实例）：数据存于你自己的服务器，本服务不参与。</li>
</ul>
<p>除上述情形与法律要求外，我们不会向任何第三方披露你的数据。</p>

<h2>3. 浏览器扩展的权限与本地存储</h2>
<ul>
<li>扩展<strong>不会在后台读取你的网页</strong>：内容读取只发生在你点击「抓取」之后，针对当前标签页。</li>
<li>跨域网络权限仅用于两件事：内嵌被抓取页面里的图片/样式，以及把分享内容上传到你自己配置的服务器。代抓资源时会拒绝指向本机、内网与保留网段的地址（SSRF 防护），并且不跟随重定向。</li>
<li>你可以随时在扩展设置页清除本地数据，或在浏览器扩展管理页卸载扩展（本地数据随之删除）。</li>
</ul>

<h2>4. 我们不做的事</h2>
<ul>
<li>不植入遥测、分析或广告 SDK；不做用户画像；不读取与功能无关的数据。</li>
<li>不出售、出租或交易你的数据；不用你的分享内容训练任何模型。</li>
<li>不把你的数据用于与「保存并分享网页」无关的目的。</li>
</ul>

<h2>5. 你的权利与控制</h2>
<ul>
<li><strong>删除分享</strong>：登录后打开 <a href="/app">我的剪辑</a>，逐条删除；删除后 R2 对象与数据库记录一并移除。</li>
<li><strong>删除账号</strong>：发送邮件至下方联系方式，我们会在 30 天内删除你的账号、分享与关联数据。</li>
<li><strong>导出/查询</strong>：可邮件索取我们持有的与你账号相关的数据副本。</li>
<li><strong>撤回 AI 处理</strong>：不使用摘要/问答功能即可；或清空扩展设置页中的 AI 配置。</li>
</ul>

<h2>6. 安全措施</h2>
<ul>
<li>全站 HTTPS；密码用 PBKDF2（10 万次迭代）哈希，会话 Token 只存哈希。</li>
<li>分享内容在<strong>独立内容域</strong>渲染，与账号界面不同源，避免用户上传内容里的脚本影响账号安全。</li>
<li>抓取内容在源头与渲染前均剥离可执行脚本、事件处理器与危险 URL（防存储型 XSS）。</li>
<li>登录接口有失败次数限制（防暴力破解）。</li>
</ul>

<h2>7. 儿童与敏感内容</h2>
<p>本服务不面向 13 岁以下儿童，也不应被用于分享违法内容或他人的敏感个人信息。我们会对滥用行为（如钓鱼页面托管）采取删除与封禁措施。</p>

<h2>8. 政策变更</h2>
<p>政策如有变更，我们会更新本页顶部的「最近更新」日期；涉及数据用途的重大变更会在扩展内显著提示。</p>

<h2>9. 联系方式</h2>
<p>隐私相关问题、数据删除请求：<a href="mailto:${contact}">${contact}</a></p>

<h2>English summary</h2>
<p class="muted">This extension saves a web page you choose and creates a share link. Data processed: the page you capture, your account credentials (hashed), and the content you save. AI summaries are generated by calling <em>your own</em> configured AI provider directly from your browser — your API key is stored only locally. We run no analytics or ads, never sell data, and never use your content for model training. Sharing content is rendered on a separate content domain from the account UI. You can delete any share in <a href="/app">My clips</a> or email us to delete your account. Contact: <a href="mailto:${contact}">${contact}</a>.</p>
<p class="muted" style="margin-top:24px"><a href="/">返回首页</a></p>
</main></body></html>`;
}

export function handlePage(path, env) {
  const contact = String((env && env.PRIVACY_CONTACT) || "privacy@example.com").trim() || "privacy@example.com";
  const pages = {
    "/register": REGISTER_PAGE,
    "/login": LOGIN_PAGE,
    "/admin": ADMIN_PAGE,
    "/app": APP_PAGE,
    "/settings": SETTINGS_NOTICE_PAGE,
    "/privacy": privacyPage(contact)
  };
  const html = pages[path];
  if (!html) return new Response("Not Found", { status: 404 });
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}