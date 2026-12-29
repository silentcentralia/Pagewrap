/**
 * SSRF 防护（F44）：只允许公网 https 字面地址。
 * background.js 与 SingleFile 抓取桥共用唯一真相。
 */

// IPv4 保留/内网/特殊段（WHATWG URL 解析器已把十进制/八进制/十六进制/短写法归一为点分四段）
const BLOCKED_IPV4 = [
  /^0\./,                                      // 0.0.0.0/8 本网络
  /^10\./,                                     // 私网 A
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,  // 100.64.0.0/10 CGNAT
  /^127\./,                                    // 回环
  /^169\.254\./,                               // 链路本地（含云元数据 169.254.169.254）
  /^172\.(1[6-9]|2\d|3[01])\./,                // 私网 B
  /^192\.0\.0\./,                              // IETF 协议分配
  /^192\.0\.2\./,                              // TEST-NET-1
  /^192\.88\.99\./,                            // 6to4 中继任播
  /^192\.168\./,                               // 私网 C
  /^198\.1[89]\./,                             // 198.18.0.0/15 基准测试
  /^198\.51\.100\./,                           // TEST-NET-2
  /^203\.0\.113\./,                            // TEST-NET-3
  /^(22[4-9]|23\d)\./,                         // 224.0.0.0/4 组播
  /^2[45]\d\./,                                // 240.0.0.0/4 保留（含 255.255.255.255）
];

const BLOCKED_HOST_SUFFIXES = [
  '.local', '.localhost', '.internal', '.home.arpa', '.lan', '.corp', '.intranet', '.localdomain',
  '.nip.io', '.sslip.io', '.xip.io', '.localtest.me', '.lvh.me', '.vcap.me',
];

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost', 'nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me',
]);

/** IPv6 字面地址（hostname 带方括号，URL 解析器已压缩成标准形式） */
export function isBlockedIpv6(host) {
  const inner = host.slice(1, -1);
  if (inner.startsWith('::') || inner.startsWith('64:ff9b:') || inner.startsWith('2002:') || inner.startsWith('100:')) {
    return true;
  }
  const groups = inner.split(':');
  const first = parseInt(groups[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (first === 0x2001 && (groups[1] === 'db8' || groups[1] === '0' || groups[1] === '0000' || groups[1] === '')) {
    return true; // 文档 / Teredo
  }
  return false;
}

/** 仅允许公网 https 字面地址（拒 http/私网/回环/单标签内网名/DNS 反射域） */
export function isSafeAssetUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;

  if (host.startsWith('[')) return !isBlockedIpv6(host);

  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return false;
  }
  if (BLOCKED_IPV4.some((re) => re.test(host))) return false;
  if (!host.includes('.')) return false;
  return true;
}
