import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';

/**
 * 本机自证服务（127.0.0.1:8137-8146）
 * 同机浏览器据此拿到 { deviceId, webLoginKey } 换会话，规避 NAT 下 IP 误判。
 * 只监听 loopback，只返回 deviceId/hostname/agentVer/webLoginKey（不含 deviceToken）。
 *
 * 2026-12-08 新增 profile / baseUrl / lanGroup：这是「这台机器真的加入过哪些设备网」
 * 唯一的机器可读证据（每加入一个网 = 一个 profile = 一个自证端口）。
 * 前端据此决定设备网下拉框 / 「去我的云端」入口显示什么——不再靠 localStorage 预置，
 * 也不再读服务端 config，避免「从没加入过这个网的机器也在给别人指路」。
 */
export class IdentityServer {
  constructor({
    deviceId,
    webLoginKey,
    label,
    platform,
    version,
    identityPort = 0,
    profileName = '',
    baseUrl = '',
    lanGroup = '',
  }) {
    this.deviceId = deviceId;
    this.webLoginKey = webLoginKey;
    this.label = label;
    this.platform = platform;
    this.version = version;
    this.preferredPort = Number(identityPort) || 0;
    // 所属设备网（profile 名 + 服务端地址）：只描述「我加入了哪个网」，不含任何凭据
    this.profileName = String(profileName || '');
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.lanGroup = String(lanGroup || '');
    this.server = null;
    this.port = 0;
  }

  payload() {
    return JSON.stringify({
      deviceId: this.deviceId,
      hostname: os.hostname(),
      label: this.label,
      platform: this.platform,
      agentVer: this.version,
      webLoginKey: this.webLoginKey,
      identityPort: this.port,
      profile: this.profileName,
      baseUrl: this.baseUrl,
      lanGroup: this.lanGroup,
    });
  }

  async start() {
    const ports = [];
    if (this.preferredPort) ports.push(this.preferredPort);
    for (let p = 8137; p <= 8146; p++) if (!ports.includes(p)) ports.push(p);
    for (const port of ports) {
      const ok = await this._tryListen(port);
      if (ok) {
        this.port = port;
        return port;
      }
    }
    return 0;
  }

  _tryListen(port) {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        const headers = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
          'Access-Control-Max-Age': '600',
        };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, headers);
          return res.end();
        }
        if (!req.url || !req.url.startsWith('/identity')) {
          res.writeHead(404, headers);
          return res.end('{"ok":false}');
        }
        res.writeHead(200, headers);
        res.end(this.payload());
      });
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        resolve(true);
      });
    });
  }

  stop() {
    try {
      this.server?.close();
    } catch {
      // ignore
    }
    this.server = null;
  }

  static writePortFile(file, port) {
    try {
      fs.writeFileSync(file, String(port), 'utf8');
    } catch {
      // ignore
    }
  }
}
