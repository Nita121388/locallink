import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';

/**
 * 本机自证服务（127.0.0.1:8137-8146）
 * 同机浏览器据此拿到 { deviceId, webLoginKey } 换会话，规避 NAT 下 IP 误判。
 * 只监听 loopback，只返回 deviceId/hostname/agentVer/webLoginKey（不含 deviceToken）。
 */
export class IdentityServer {
  constructor({ deviceId, webLoginKey, label, platform, version, identityPort = 0 }) {
    this.deviceId = deviceId;
    this.webLoginKey = webLoginKey;
    this.label = label;
    this.platform = platform;
    this.version = version;
    this.preferredPort = Number(identityPort) || 0;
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
