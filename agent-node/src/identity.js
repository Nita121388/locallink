import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';

const MAX_LOCAL_BODY = 64 * 1024;

function sameKey(expected, provided) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * 本机自证服务（127.0.0.1:8137-8146）
 * 同机浏览器据此拿到 { deviceId, webLoginKey } 换会话，规避 NAT 下 IP 误判。
 * 只监听 loopback，只返回 deviceId/hostname/agentVer/webLoginKey（不含 deviceToken）。
 *
 * 2026-12-08 新增 profile / baseUrl / lanGroup：这是「这台机器真的加入过哪些设备网」
 * 唯一的机器可读证据（每加入一个网 = 一个 profile = 一个自证端口）。
 * 前端据此决定设备网下拉框 / 「去我的云端」入口显示什么——不再靠 localStorage 预置，
 * 也不再读服务端 config，避免「从没加入过这个网的机器也在给别人指路」。
 *
 * 2026-12-08 新增 /local/*（需 X-Web-Login-Key 鉴权）：
 * 仅允许本机浏览器读取/修改实际文件位置（inboxDir / allowedRoots）及浏览本机文件夹。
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
    localHandler = null,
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
    this.localHandler = typeof localHandler === 'function' ? localHandler : null;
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
      const server = http.createServer(async (req, res) => {
        const headers = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
          'Access-Control-Max-Age': '600',
        };
        const send = (status, obj) => {
          res.writeHead(status, headers);
          res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
        };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, headers);
          return res.end();
        }
        let urlObj;
        try {
          urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          return send(400, { ok: false, msg: '无效请求地址' });
        }
        if (urlObj.pathname === '/identity' || urlObj.pathname === '/identity/') {
          return send(200, this.payload());
        }
        if (urlObj.pathname.startsWith('/local/') && this.localHandler) {
          let body = {};
          if (req.method === 'POST') {
            try {
              const chunks = [];
              let size = 0;
              for await (const chunk of req) {
                size += chunk.length;
                if (size > MAX_LOCAL_BODY) {
                  return send(413, { ok: false, msg: '请求体过大' });
                }
                chunks.push(chunk);
              }
              const raw = Buffer.concat(chunks).toString('utf8').trim();
              body = raw ? JSON.parse(raw) : {};
            } catch {
              return send(400, { ok: false, msg: 'JSON 格式非法' });
            }
          }
          const providedKey =
            req.headers['x-web-login-key'] || urlObj.searchParams.get('key') || body?.key || '';
          if (!sameKey(this.webLoginKey, providedKey)) {
            return send(401, { ok: false, code: 'E_AUTH', msg: '缺少或无效的本机密钥' });
          }
          try {
            const result = await this.localHandler(urlObj.pathname, req.method, body);
            return send(result?.status || 200, result?.body || { ok: true });
          } catch (err) {
            return send(err.status || 400, { ok: false, code: err.code || 'E_BAD_REQ', msg: err.message });
          }
        }
        return send(404, { ok: false, msg: 'Not Found' });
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
