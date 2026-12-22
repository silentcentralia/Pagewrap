/**
 * Background Script (Service Worker)
 * 处理后台任务和消息转发
 */

// 生产分享服务地址（F50）：安装默认值 + 运行时回退（用户清空设置也仍开箱可用）。
// 与 popup-core.js / options.js 的 DEFAULT_SERVER_URL 同源字面量（跨文件守卫测试盯着；F51 前在 popup.js）。
const DEFAULT_SERVER_URL = 'https://account.example.com';

// 配置缓存
let configCache = null;

// Chrome 侧栏：点击工具栏图标直接打开侧栏（替代 popup）。service worker 可能被回收，
// 每次唤醒（模块顶层执行）都要重设该行为（Firefox 无 chrome.sidePanel，此处静默跳过）。
if (typeof chrome.sidePanel !== 'undefined' && chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

// Firefox 侧栏：无 openPanelOnActionClick，需手动监听 action 图标点击 → sidebarAction.open()。
// action.onClicked 仅在 manifest 的 action 无 default_popup 时触发（Firefox 构建已移除 default_popup）。
// 用 browser.*（Firefox 原生 Promise 命名空间），并在 browser.sidebarAction 存在时才注册（Chrome 跳过）。
// browser.action 为 MV3 命名空间（Firefox 109+），旧版本回退 browserAction。
if (typeof browser !== 'undefined' && browser.sidebarAction) {
  const actionApi = browser.action || browser.browserAction;
  if (actionApi && actionApi.onClicked) {
    actionApi.onClicked.addListener(() => {
      browser.sidebarAction.open();
    });
  }
}

// 监听扩展安装/更新
// 只保留一个 onInstalled 监听器：先写 install 默认值，再重建右键菜单。
// 菜单必须「先 removeAll 再 create」——onInstalled 在更新/重载时同样触发，而菜单 id 是持久的，
// 直接 create 会报 duplicate id（控制台报错且菜单不会更新）。
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('Web Share Helper installed');

    // 设置默认配置（includeImages 默认 false：main/selection 走 5MB JSON 路径，不默认内嵌图片；
    // full 模式由 capture 调用方恒强制 includeImages:true，见 popup 的 mode 分支）
    chrome.storage.local.set({
      serverUrl: DEFAULT_SERVER_URL, // F50：开箱可用（自建服务器仍可在设置页覆盖）
      includeImages: false
    });
  }

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'sharePage',
      title: '分享此页面',
      contexts: ['page']
    });

    chrome.contextMenus.create({
      id: 'shareSelection',
      title: '分享选中内容',
      contexts: ['selection']
    });
  });
});

// 监听配置变更，更新缓存
chrome.storage.onChanged.addListener((changes) => {
  if (changes.serverUrl || changes.includeImages || changes.authToken || changes.authUsername) {
    configCache = null; // 清除缓存，下次读取时重新加载
  }
});

// 监听来自 content script 或 popup 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // 仅允许本扩展自身发出的消息
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ success: false, error: 'Forbidden sender' });
    return;
  }

  if (request.action === 'uploadContent') {
    // 仅允许扩展特权页（popup/sidepanel/options，无 sender.tab）发起上传，防止网页内 content script 越权代理任意请求
    if (sender.tab) {
      sendResponse({ success: false, error: 'Forbidden sender' });
      return;
    }
    uploadToServer(request.data, request.serverUrl, request.token)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => {
        const expired = /401|未登录|会话已过期/.test(error.message);
        sendResponse({ success: false, authExpired: expired, error: error.message });
      });

    return true; // 保持消息通道开启
  }

  if (request.action === 'copyToClipboard') {
    if (sender.tab) {
      sendResponse({ success: false, error: 'Forbidden sender' });
      return;
    }
    // 处理剪贴板复制请求
    copyToClipboard(request.text)
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ success: false, error: error.message }));

    return true;
  }

  if (request.action === 'fetchAsset') {
    // content script 直接 fetch 被 CORS/热链保护拦（如 Schwab Akamai）→ background 跨域代抓
    //（service worker 有 host_permissions 可绕过页面 CORS，带页面 referer）
    fetchAssetForEmbed(request.url, request.referer)
      .then(dataUrl => sendResponse(dataUrl ? { success: true, dataUrl } : { success: false }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }
});

const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 与 content-assets.js 单张资源上限一致

// 通知图标（48×48 实色奶绿 PNG，内联 data URL——manifest 里没有 icons，basic 通知又必须有 iconUrl）
const NOTIFICATION_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAhklEQVR42u3YwRGAIAwF0d+OFwuhXEuwC6vRDnAGCIRkD7nvO0Gi+7nenUcAAAAAAAAAgEiAo5zVcQv4C7eCaHb4aIhWxo9AaHV8L0Ie4nsQ+QBW8a2IXADr+BYEAAAAAACYB+Al9gDgN+oBsP1CE2KlDLHUhzirhDlscRsFAAAAAAAAMgI+QlQmt3WJsUsAAAAASUVORK5CYII=';

/**
 * 为内嵌代抓资源（仅 https 公共地址——SSRF 防护：拒绝 localhost/私网，防恶意页面借扩展
 * 读取本机/内网资源）。background 的 fetch 有 host_permissions 可跨域（绕过页面 CORS）。
 */
async function fetchAssetForEmbed(url, referer) {
  if (!isSafeAssetUrl(url)) return null;
  // redirect: 'error'（F44 SSRF 收口）：浏览器无法在 redirect:'manual' 下读到 Location
  //（opaqueredirect，status 0/headers 空），跟跳就等于放弃逐跳校验 → 直接拒绝任何重定向。
  // 代价：被 CDN 重定向的图片不内嵌（保留原远程链接，在线仍能显示）；换来的是
  // 「公开地址 → 内网地址」这条盲 SSRF 链路被彻底切断。
  const opts = referer
    ? { credentials: 'omit', referrerPolicy: 'unsafe-url', referrer: referer, redirect: 'error' }
    : { credentials: 'omit', redirect: 'error' };
  const resp = await fetch(url, opts);
  if (!resp.ok) return null;
  const len = resp.headers && resp.headers.get ? Number(resp.headers.get('content-length') || 0) : 0;
  if (len > MAX_ASSET_BYTES) return null;
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_ASSET_BYTES) return null;
  const type = (resp.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
  return `data:${type};base64,${arrayBufferToBase64(buf)}`;
}

// ---- SSRF 防护（F44）：只允许公网 https 字面地址 ----

// IPv4 保留/内网/特殊段（按 WHATWG URL 规范化后的点分四段判定——十进制/八进制/十六进制/短写法
// 都会被 URL 解析器归一，如 https://2130706433/ → 127.0.0.1、https://0x7f000001/ → 127.0.0.1）
const BLOCKED_IPV4 = [
  /^0\./,                            // 0.0.0.0/8「本网络」
  /^10\./,                           // 私网 A
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // 100.64.0.0/10 CGNAT（64–127，128 起已出段）
  /^127\./,                          // 回环
  /^169\.254\./,                     // 链路本地（含云元数据 169.254.169.254）
  /^172\.(1[6-9]|2\d|3[01])\./,     // 私网 B
  /^192\.0\.0\./,                   // IETF 协议分配
  /^192\.0\.2\./,                   // TEST-NET-1
  /^192\.88\.99\./,                 // 6to4 中继任播
  /^192\.168\./,                     // 私网 C
  /^198\.1[89]\./,                   // 198.18.0.0/15 基准测试
  /^198\.51\.100\./,                // TEST-NET-2
  /^203\.0\.113\./,                 // TEST-NET-3
  /^(22[4-9]|23\d)\./,              // 224.0.0.0/4 组播
  /^2[45]\d\./,                      // 240.0.0.0/4 保留（含 255.255.255.255）
];

// 内网专用/不可路由域名后缀与常见 DNS 反射/本机回环泛解析域（无法在 SW 中本地解析 DNS，显式封禁）
const BLOCKED_HOST_SUFFIXES = [
  '.local', '.localhost', '.internal', '.home.arpa', '.lan', '.corp', '.intranet', '.localdomain',
  '.nip.io', '.sslip.io', '.xip.io', '.localtest.me', '.lvh.me', '.vcap.me',
];
const BLOCKED_EXACT_HOSTS = new Set(['localhost', 'nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me']);

/** IPv6 字面地址（hostname 带方括号，URL 解析器已压缩成标准形式）：拒回环/ULA/链路本地/组播/内嵌 IPv4 等 */
function isBlockedIpv6(host) {
  const inner = host.slice(1, -1);
  // 任意 :: 前缀（含 :: 未指定、::1 回环、::ffff: IPv4-mapped、::7f00:1 IPv4-compatible）及 NAT64/6to4/Discard 一律拒
  if (inner.startsWith('::') || inner.startsWith('64:ff9b:') || inner.startsWith('2002:') || inner.startsWith('100:')) return true;
  const groups = inner.split(':');
  const first = parseInt(groups[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (first === 0x2001 && (groups[1] === 'db8' || groups[1] === '0' || groups[1] === '0000' || groups[1] === '')) return true; // 文档 / Teredo
  return false;
}

function isSafeAssetUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false; // 只抓 https（挡 http://localhost/私网明文）
  // 剥离尾部点号（防 https://localhost./、https://intra.local./ 绕过后缀与等值判定）
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;

  if (host.startsWith('[')) return !isBlockedIpv6(host);

  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  if (BLOCKED_IPV4.some((re) => re.test(host))) return false;
  // 单标签主机名（https://intranet/、https://wiki/）= 典型内网短名，且公网无法解析 → 直接拒
  if (!host.includes('.')) return false;
  return true;
}

// service worker 无 FileReader，用 arrayBuffer + btoa 分块转 base64
function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * 上传内容到服务器
 */
async function uploadToServer(data, serverUrl, token) {
  try {
    const url = new URL(serverUrl);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    const isLocalDev = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalDev)) {
      throw new Error('服务器地址必须使用 HTTPS（仅本机开发允许 HTTP）');
    }

    // full 自包含抓取：multipart 上传最终 HTML（信息栏 + meta + 字段区 + 排序脚本已烘进页面）→ /api/upload
    if (data && data.wrapped) {
      const form = new FormData();
      form.append('file', new Blob([data.html], { type: 'text/html' }), 'page.html');
      form.append('wrapped', '1');
      form.append('title', data.title || '');
      form.append('url', data.url || '');
      if (data.meta) form.append('meta', JSON.stringify(data.meta));
      if (data.summaryJson) form.append('summaryJson', JSON.stringify(data.summaryJson));
      if (data.qaJson) form.append('qaJson', JSON.stringify(data.qaJson)); // 网页问答（F37）：勾选轮次随分享上传（分享页只读问答区已烘进 page.html）
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const response = await fetch(`${url.origin}/api/upload`, {
        method: 'POST',
        headers: headers,
        body: form
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: 'Server error' }));
        throw new Error((errorData.error || 'Server error') + ' (HTTP ' + response.status + ')');
      }
      return await response.json();
    }

    const endpoint = `${url.origin}/api/share`;

    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(data)
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: 'Server error' }));
      throw new Error((errorData.error || 'Server error') + ' (HTTP ' + response.status + ')');
    }

    return await response.json();
  } catch (error) {
    console.error('Upload error:', error);
    throw error;
  }
}

/**
 * 复制到剪贴板
 * Firefox Service Worker 不支持 navigator.clipboard，需要降级处理
 */
async function copyToClipboard(text) {
  try {
    // Chrome 和 Firefox popup 页面支持 navigator.clipboard
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    // Firefox Service Worker 降级：通过 offscreen document 或跳过
    // 用户可在 popup 中手动复制链接
    return false;
  } catch (error) {
    console.error('Clipboard error:', error);
    return false;
  }
}

/**
 * 显示通知。
 * iconUrl 必填：basic 类型的通知缺 iconUrl 时 Chrome/Firefox 直接建不出通知（只置 lastError），
 * 用户什么都看不到——右键分享的成功/失败反馈全靠它。这里用内联 data URL，免新增图标资产。
 */
function showNotification(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: NOTIFICATION_ICON,
    title: title,
    message: message
  }, () => {
    if (chrome.runtime.lastError) {
      console.warn('[web-share] notification failed:', chrome.runtime.lastError.message);
    }
  });
}

/**
 * 获取配置（带缓存）
 */
async function getConfig() {
  if (configCache) return configCache;
  // includeImages 也必须读：右键菜单分支要用它决定 main/selection 是否内嵌图片（曾漏读 → 恒 undefined →
  // 右键分享永远不内嵌图片，无视面板上的开关）
  const cfg = await chrome.storage.local.get(['serverUrl', 'authToken', 'includeImages']);
  // 空/缺键回退到生产默认值（旧版本安装的存储里是空串；右键分享不能因此静默失败）
  configCache = { ...cfg, serverUrl: (cfg.serverUrl || '').trim() || DEFAULT_SERVER_URL };
  return configCache;
}

// 创建右键菜单（已移至上方 onInstalled 监听器内，先 removeAll 再 create）
// 处理右键菜单点击
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const config = await getConfig();

  // F50：serverUrl 现在恒有值（getConfig 已回退默认），保留分支仅作最后兜底
  if (!config.serverUrl) {
    showNotification('网页分享助手', '请先在扩展设置中配置服务器地址');
    return;
  }

  // 菜单只有两个：sharePage / shareSelection（无 full 入口——完整页自包含抓取需要拼分享页外壳
  // 与 multipart 上传，只在 popup/侧栏里做）。故这里不再写 mode === 'full' 分支。
  const mode = info.menuItemId === 'sharePage' ? 'main' : 'selection';

  chrome.tabs.sendMessage(tab.id, {
    action: 'capture',
    mode: mode,
    // main/selection 跟随存储的「包含图片」偏好（默认 false，避免图片直入 5MB JSON 路径）
    includeImages: !!config.includeImages
  }, async (response) => {
    if (response?.success) {
      try {
        const result = await uploadToServer(response.data, config.serverUrl, config.authToken || null);
        const shareUrl = result.shareUrl;
        if (shareUrl) {
          const copied = await copyToClipboard(shareUrl);
          if (copied) {
            showNotification('分享成功', '链接已复制到剪贴板');
          } else {
            // Firefox Service Worker 无法直接复制剪贴板，显示链接让用户手动复制
            showNotification('分享成功', `链接: ${shareUrl}`);
          }
        } else {
          showNotification('分享失败', result.error || '未知错误');
        }
      } catch (error) {
        if (/401|未登录|会话已过期/.test(error.message)) {
          showNotification('登录已过期', '请在扩展弹窗中重新登录');
        } else {
          showNotification('分享失败', error.message);
        }
      }
    }
  });
});