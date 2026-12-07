import dgram from 'node:dgram';
import os from 'node:os';

/** 标准 102 字节 WoL Magic Packet：6 × 0xFF + 16 × MAC */
export function buildMagicPacket(mac) {
  const clean = String(mac || '').replace(/[^0-9a-fA-F]/g, '');
  if (clean.length !== 12) {
    const err = new Error(`MAC 地址非法: ${mac}`);
    err.code = 'E_USAGE';
    throw err;
  }
  const macBuf = Buffer.from(clean, 'hex');
  const packet = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) macBuf.copy(packet, 6 + i * 6);
  return packet;
}

/** 本机各网卡的广播地址（用于跨网段兜底广播） */
export function localBroadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const ni of list || []) {
        if (ni.family !== 'IPv4' || ni.internal) continue;
        if (!ni.netmask || !ni.address) continue;
        const ip = ni.address.split('.').map(Number);
        const mask = ni.netmask.split('.').map(Number);
        const bcast = ip.map((v, i) => (v & mask[i]) | (~mask[i] & 255));
        out.add(bcast.join('.'));
      }
    }
  } catch {
    // 网卡枚举失败时只保留全局广播
  }
  return Array.from(out);
}

/**
 * 广播 Magic Packet（设计 09 §9.2.2）
 * @returns {Promise<{sent:boolean, mac:string, targets:string[], port:number}>}
 */
export function sendWol({ mac, macAddresses = [], broadcastIp = '255.255.255.255', port = 9 } = {}) {
  const macs = (Array.isArray(macAddresses) && macAddresses.length ? macAddresses : [mac]).filter(Boolean);
  const targets = Array.from(new Set([broadcastIp, ...localBroadcastAddresses()]));
  const packets = macs.map((m) => buildMagicPacket(m));
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let closed = false;
    const finish = (err) => {
      if (closed) return;
      closed = true;
      try { socket.close(); } catch {}
      if (err) reject(err);
      else resolve({ sent: true, mac: macs[0], targets, port: Number(port) || 9 });
    };
    socket.once('error', finish);
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch {
        // 某些容器/受限网络下不允许设置广播，继续尝试发送
      }
      let pending = packets.length * targets.length;
      if (!pending) return finish(new Error('没有可发送的 MAC 地址'));
      let failed = null;
      for (const packet of packets) {
        for (const ip of targets) {
          socket.send(packet, 0, packet.length, Number(port) || 9, ip, (err) => {
            if (err) failed = failed || err;
            pending -= 1;
            if (pending === 0) finish(failed && failed.code === 'EACCES' ? failed : null);
          });
        }
      }
    });
  });
}
