import crypto from 'node:crypto';

/**
 * 仪器身份稳定（2026-12-08）
 *
 * 目标不变量：同一台仪器重装 / 重新加入 / 换安装目录后，仍是同一条设备记录。
 * 聊天、文件、传输、拉黑、改名与头像都不丢，名字也不回退成随机名。
 *
 * 判据是「指纹」：平台 + 主机名 + 物理网卡 MAC（排序去重）。
 * 指纹只用于**找回**已有记录，绝不用于自动创建或自动合并：
 *   - 有可用凭据（identity.json 里的 deviceId+token）→ 直接 hello 认证通过，最优先；
 *   - 无凭据但指纹命中一条**离线**记录 → 服务端发新 token 让 agent 认领（可审计、可关）；
 *   - 指纹命中但记录在线 → 不认领（防顶号），让管理员裁决；
 *   - 指纹命中多条 → 不自动合并（克隆镜像/同型号），交管理员。
 */

/** 常见虚拟网卡前缀/厂商特征：这些 MAC 会随环境变化，不能进指纹 */
const VIRTUAL_MAC_PREFIXES = [
  '00:50:56', // VMware
  '00:0C:29', // VMware
  '00:1C:14', // VMware
  '08:00:27', // VirtualBox
  '00:15:5D', // Hyper-V
  '02:42', // Docker
  '00:16:3E', // Xen
  '52:54:00', // QEMU / KVM
  '00:FF', // TAP-Windows (OpenVPN)
  '0A:00:27', // VirtualBox host-only
];

/** 归一化单个 MAC：大写、冒号分隔、必须是合法单播地址 */
export function normalizeMac(raw) {
  const mac = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/-/g, ':');
  if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(mac)) return '';
  if (/^00(:00){5}$/.test(mac)) return '';
  // 组播位（第一个字节最低位为 1）不是物理网卡
  if (parseInt(mac.slice(0, 2), 16) & 1) return '';
  return mac;
}

export function isVirtualMac(mac) {
  const m = normalizeMac(mac);
  if (!m) return false;
  return VIRTUAL_MAC_PREFIXES.some((p) => m.startsWith(p));
}

/**
 * 指纹用的 MAC 列表：去掉虚拟网卡后排序去重。
 * 若过滤后为空，退回全部合法 MAC（极端环境下也不能让指纹变成空串）。
 */
export function fingerprintMacs(rawList) {
  const all = Array.from(
    new Set(
      (Array.isArray(rawList) ? rawList : rawList ? [rawList] : []).map(normalizeMac).filter(Boolean)
    )
  ).sort();
  const physical = all.filter((m) => !isVirtualMac(m));
  return physical.length ? physical : all;
}

/**
 * 生成指纹：`platform|hostname|mac1,mac2`
 * 空 MAC 时不写空段，避免 "windows|pc|" 与 "windows|pc" 被当成两台机器。
 */
export function buildFingerprint({ platform, hostname, macAddresses } = {}) {
  const p = String(platform || '').toLowerCase().trim() || 'unknown';
  const h = String(hostname || '').toLowerCase().trim();
  const macs = fingerprintMacs(macAddresses);
  if (!h && !macs.length) return ''; // 什么都不知道时不给指纹，绝不误配
  return [p, h, macs.join(',')].join('|');
}

/** 指纹 → 稳定的 UUID 形态（v5 风格），供「按指纹建号」的部署方式使用 */
export function deviceIdFromFingerprint(fingerprint) {
  const hash = crypto.createHash('sha256').update(String(fingerprint)).digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // variant
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 指纹是否「够可信」：至少要有主机名，或至少两块物理 MAC */
export function fingerprintIsStrong(fingerprint) {
  const parts = String(fingerprint || '').split('|');
  if (parts.length < 3) return false;
  const hostname = parts[1] || '';
  const macs = (parts[2] || '').split(',').filter(Boolean);
  return !!hostname || macs.length >= 2;
}

/** 指纹脱敏展示（审计日志用）：只留前 8 位哈希，避免日志里出现完整 MAC 清单 */
export function fingerprintShort(fingerprint) {
  if (!fingerprint) return '';
  return crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);
}
