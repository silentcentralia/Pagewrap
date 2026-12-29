/**
 * 分享服务 URL 校验、上传（POST /api/upload）与会话撤销。
 * Sidepanel 直连上传与 Background 复用同一实现，消除 64MB IPC 限制与重复逻辑。
 */

export const MAX_ONLINE_SHARE_BYTES = 50 * 1024 * 1024; // 50 MB（与 Worker 上限一致）

export function utf8ByteLength(str) {
  const s = String(str || '');
  if (typeof TextEncoder !== 'undefined') {
    try {
      return new TextEncoder().encode(s).length;
    } catch { /* fallback */ }
  }
  return s.length;
}

export function validateServerUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: true, value: '' };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: '服务器地址格式无效' };
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const isLocalDev = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalDev)) {
    return { ok: false, error: '服务器地址必须使用 HTTPS（仅本机开发允许 HTTP）' };
  }
  return { ok: true, value: u.origin + u.pathname.replace(/\/+$/, '') };
}

/**
 * 上传成品单 HTML 到单人 Worker 唯一写接口 POST /api/upload（Bearer Token 鉴权）。
 * 超过 50MB 时直接拒绝并提示用户改用「导出文件」。
 */
export async function uploadShareToServer(data, serverUrl, token) {
  const rawUrl = String(serverUrl || '').trim();
  if (!rawUrl) {
    throw new Error('请先在设置页填写分享服务地址');
  }
  const check = validateServerUrl(rawUrl);
  if (!check.ok) {
    throw new Error(check.error);
  }
  const url = new URL(check.value);
  const html = String((data && data.html) || '');
  const bytes = utf8ByteLength(html);
  if (bytes > MAX_ONLINE_SHARE_BYTES) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    const err = new Error(`页面体积 ${mb} MB，超过在线分享 50 MB 上限，请改用「分享 → 导出文件」保存到本地`);
    err.tooLarge = true;
    err.bytes = bytes;
    throw err;
  }

  const form = new FormData();
  form.append('file', new Blob([html], { type: 'text/html' }), 'page.html');
  form.append('title', (data && data.title) || '');
  form.append('url', (data && data.url) || '');
  if (data && data.meta) form.append('meta', JSON.stringify(data.meta));
  if (data && data.summaryJson) form.append('summaryJson', JSON.stringify(data.summaryJson));

  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetch(`${url.origin}/api/upload`, {
    method: 'POST',
    headers,
    body: form,
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ error: 'Server error' }));
    const err = new Error((errorData.error || 'Server error') + ' (HTTP ' + response.status + ')');
    err.status = response.status;
    throw err;
  }
  return await response.json();
}

export async function revokeServerSession(serverUrl, token) {
  if (!serverUrl || !token) return;
  const check = validateServerUrl(serverUrl);
  if (!check.ok || !check.value) return;
  try {
    await fetch(new URL('/api/logout', check.value).href, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
    });
  } catch {
    // 登出网络失败不阻断本地清理
  }
}
