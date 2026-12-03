import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { WebSocketServer } from 'ws';

export function normalizePresence(raw) {
  const v = String(raw || '').toLowerCase();
  if (v === 'available') return 'available';
  if (v === 'paused') return 'paused';
  return 'receive-only';
}

export function normalizeIp(raw) {
  if (!raw) return 'unknown';
  let ip = String(raw).trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || 'unknown';
}

export class DeviceHub extends EventEmitter {
  constructor(config, authManager, auditLogger) {
    super();
    this.config = config;
    this.auth = authManager;
    this.audit = auditLogger;
    this.connections = new Map(); // deviceId -> connection state
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 2 * 1024 * 1024, // 控制面最大 2MB，防异常大帧
    });

    this.wss.on('connection', (ws, req) => this._handleConnection(ws, req));
  }

  attachUpgrade(httpsServer) {
    httpsServer.on('upgrade', (req, socket, head) => {
      // 防止被控端突然强杀/断电导致底层 TLS socket 抛未捕获 ECONNRESET
      socket.on('error', () => {});
      const url = new URL(req.url || '/', 'https://localhost');
      if (url.pathname !== '/agent') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });
  }

  _sendJson(ws, msg) {
    if (ws.readyState !== 1) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  _handleConnection(ws, req) {
    const remoteIp = normalizeIp(req.socket?.remoteAddress);
    let authedDeviceId = null;
    let connId = null;

    const helloTimer = setTimeout(() => {
      if (!authedDeviceId && ws.readyState === 1) {
        ws.close(4000, 'hello timeout');
      }
    }, 5000);

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        // ADR-002: 控制面严禁二进制帧
        this.audit.write({
          action: 'ws.reject_binary',
          deviceId: authedDeviceId,
          remoteIp,
        });
        ws.close(1003, 'control plane accepts UTF-8 JSON text frames only');
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        ws.close(1007, 'invalid json');
        return;
      }

      if (!msg || msg.v !== 1 || typeof msg.type !== 'string') {
        if (msg?.id) {
          this._sendJson(ws, {
            v: 1,
            id: msg.id,
            type: 'err',
            ts: Date.now(),
            data: { code: 'E_INTERNAL', msg: '非法消息信封' },
          });
        }
        return;
      }

      // 尚未完成 hello 鉴权
      if (!authedDeviceId) {
        if (msg.type !== 'hello') {
          ws.close(4002, 'expected hello');
          return;
        }
        clearTimeout(helloTimer);
        const {
          deviceId,
          hostname,
          os,
          arch,
          agentVer,
          capabilities,
          token,
          localIps,
          identityPort,
          webLoginKey,
          presence,
          presenceExpiresAt,
        } = msg.data || {};
        const deviceCfg = this.auth.verifyDevice(deviceId, token);
        if (!deviceCfg) {
          this._sendJson(ws, {
            v: 1,
            id: msg.id || 'hello',
            type: 'err',
            ts: Date.now(),
            data: { code: 'E_AUTH', msg: '设备认证失败' },
          });
          this.audit.write({ action: 'device.auth_failed', deviceId, remoteIp });
          ws.close(4003, 'auth failed');
          return;
        }

        authedDeviceId = deviceId;
        connId = crypto.randomUUID();

        // 防重连顶号竞态：若已有旧连接，先记下并在替换后关闭旧连接
        const prev = this.connections.get(deviceId);
        const connState = {
          connId,
          deviceId,
          label: deviceCfg.label || hostname || deviceId,
          hostname: hostname || '',
          os: os || '',
          arch: arch || '',
          agentVer: agentVer || '',
          capabilities: Array.isArray(capabilities) ? capabilities : ['file', 'text'],
          localIps: Array.isArray(localIps) ? localIps.map((x) => normalizeIp(x)).filter((x) => x !== 'unknown') : [],
          identityPort: Number(identityPort) || 0,
          webLoginKey: typeof webLoginKey === 'string' ? webLoginKey : '',
          presence: normalizePresence(presence),
          presenceExpiresAt: Number(presenceExpiresAt) || 0,
          remoteIp,
          ws,
          connectedAt: Date.now(),
          lastSeenAt: Date.now(),
          uptimeSec: 0,
          activeTasks: 0,
          missedPongs: 0,
          pendingRpcs: new Map(), // msgId -> { resolve, reject, timer }
          pingTimer: null,
        };

        this.connections.set(deviceId, connState);

        if (prev) {
          this._cleanupConnectionState(prev, 'replaced by newer connection');
          try {
            prev.ws.close(4001, 'replaced');
          } catch {
            // ignore
          }
        }

        this._sendJson(ws, {
          v: 1,
          id: msg.id || 'hello',
          type: 'hello.ok',
          ts: Date.now(),
          data: {
            connId,
            serverTime: Date.now(),
            heartbeatSec: this.config.heartbeatSec,
          },
        });

        this._startHeartbeat(connState);
        this.audit.write({
          action: 'device.online',
          deviceId,
          connId,
          hostname,
          agentVer,
          remoteIp,
        });
        this.emit('device.online', this._toDeviceView(connState));
        return;
      }

      // 已认证连接的消息路由
      const connState = this.connections.get(authedDeviceId);
      if (!connState || connState.connId !== connId) {
        return;
      }
      connState.lastSeenAt = Date.now();

      if (msg.type === 'pong') {
        connState.missedPongs = 0;
        if (typeof msg.data?.uptimeSec === 'number') connState.uptimeSec = msg.data.uptimeSec;
        if (typeof msg.data?.activeTasks === 'number') connState.activeTasks = msg.data.activeTasks;
        return;
      }

      if (msg.type === 'ok' || msg.type === 'err') {
        const pending = connState.pendingRpcs.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          connState.pendingRpcs.delete(msg.id);
          if (msg.type === 'ok') {
            pending.resolve(msg.data || {});
          } else {
            const err = new Error(msg.data?.msg || '设备返回错误');
            err.code = msg.data?.code || 'E_INTERNAL';
            pending.reject(err);
          }
        }
        return;
      }

      // 异步事件消息：file.progress / file.result / exec.done / inbox.inbound
      if (msg.type === 'presence.changed') {
        connState.presence = normalizePresence(msg.data?.mode);
        connState.presenceExpiresAt = Number(msg.data?.expiresAt) || 0;
        this.emit('device.presence', { deviceId: authedDeviceId, ...msg.data, presence: connState.presence });
        return;
      }

      if (
        msg.type === 'file.progress' ||
        msg.type === 'file.result' ||
        msg.type === 'exec.done' ||
        msg.type === 'inbox.inbound'
      ) {
        this.emit(msg.type, { deviceId: authedDeviceId, connId, data: msg.data || {} });
      }
    });

    ws.on('close', (code, reasonBuf) => {
      clearTimeout(helloTimer);
      if (!authedDeviceId || !connId) return;
      const current = this.connections.get(authedDeviceId);
      // 关键：仅当当前在线连接就是本 connId 时才标记离线，避免旧连接误杀新连接
      if (current && current.connId === connId) {
        this.connections.delete(authedDeviceId);
        this._cleanupConnectionState(current, `device disconnected (${code})`);
        this.audit.write({
          action: 'device.offline',
          deviceId: authedDeviceId,
          connId,
          code,
          reason: reasonBuf ? reasonBuf.toString('utf8') : '',
        });
        this.emit('device.offline', { deviceId: authedDeviceId, connId });
      }
    });

    ws.on('error', (err) => {
      this.audit.write({
        action: 'device.ws_error',
        deviceId: authedDeviceId,
        connId,
        msg: err.message,
      });
    });
  }

  _startHeartbeat(connState) {
    const intervalMs = this.config.heartbeatSec * 1000;
    connState.pingTimer = setInterval(() => {
      const current = this.connections.get(connState.deviceId);
      if (!current || current.connId !== connState.connId) {
        clearInterval(connState.pingTimer);
        return;
      }
      if (connState.missedPongs >= 3) {
        clearInterval(connState.pingTimer);
        try {
          connState.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      connState.missedPongs += 1;
      this._sendJson(connState.ws, {
        v: 1,
        id: `ping-${crypto.randomBytes(4).toString('hex')}`,
        type: 'ping',
        ts: Date.now(),
        data: {},
      });
    }, intervalMs);
  }

  _cleanupConnectionState(connState, reason) {
    if (connState.pingTimer) {
      clearInterval(connState.pingTimer);
      connState.pingTimer = null;
    }
    for (const [, pending] of connState.pendingRpcs) {
      clearTimeout(pending.timer);
      const err = new Error(reason);
      err.code = 'E_OFFLINE';
      pending.reject(err);
    }
    connState.pendingRpcs.clear();
  }

  _toDeviceView(conn) {
    return {
      deviceId: conn.deviceId,
      label: conn.label,
      online: true,
      connId: conn.connId,
      hostname: conn.hostname,
      os: conn.os,
      arch: conn.arch,
      agentVer: conn.agentVer,
      capabilities: conn.capabilities,
      localIps: conn.localIps || [],
      identityPort: conn.identityPort || 0,
      presence: normalizePresence(conn.presence),
      presenceExpiresAt: conn.presenceExpiresAt || 0,
      remoteIp: conn.remoteIp,
      connectedAt: conn.connectedAt,
      lastSeenAt: conn.lastSeenAt,
      uptimeSec: conn.uptimeSec,
      activeTasks: conn.activeTasks,
    };
  }

  listDevices() {
    return this.config.devices.map((cfg) => {
      const conn = this.connections.get(cfg.deviceId);
      if (conn) return this._toDeviceView(conn);
      return {
        deviceId: cfg.deviceId,
        label: cfg.label || cfg.deviceId,
        online: false,
        hostname: '',
        os: '',
        arch: '',
        agentVer: '',
        capabilities: [],
        localIps: [],
        remoteIp: '',
        presence: 'offline',
        presenceExpiresAt: 0,
      };
    });
  }

  isOnline(deviceId) {
    return this.connections.has(deviceId);
  }

  /** 接单状态：available（可执行）/ receive-only（仅收件）；离线设备视为 receive-only */
  getPresence(deviceId) {
    const conn = this.connections.get(deviceId);
    if (!conn) return 'offline';
    return normalizePresence(conn.presence);
  }

  setPresence(deviceId, presence, expiresAt) {
    const conn = this.connections.get(deviceId);
    if (!conn) return;
    conn.presence = normalizePresence(presence);
    conn.presenceExpiresAt = Number(expiresAt) || 0;
    this.emit('device.presence', { deviceId, presence: conn.presence, expiresAt: conn.presenceExpiresAt });
  }

  /** 免登录校验用：取该设备当前连接上报的 webLoginKey（设备离线则为空） */
  getWebLoginKey(deviceId) {
    const conn = this.connections.get(deviceId);
    return conn && conn.webLoginKey ? conn.webLoginKey : '';
  }

  /** 改名后同步在线连接的展示名 */
  setDeviceLabel(deviceId, label) {
    const conn = this.connections.get(deviceId);
    if (conn) conn.label = label;
    this.emit('device.label', { deviceId, label });
  }

  getIdentityPort(deviceId) {
    const conn = this.connections.get(deviceId);
    return conn ? conn.identityPort || 0 : 0;
  }

  sendRpc(deviceId, type, data = {}, timeoutMs = this.config.rpcTimeoutMs) {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.ws.readyState !== 1) {
      const err = new Error('设备当前离线');
      err.code = 'E_OFFLINE';
      return Promise.reject(err);
    }

    const id = `msg-${crypto.randomBytes(6).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pendingRpcs.delete(id);
        const err = new Error(`信令 ${type} 超时 (${timeoutMs}ms)`);
        err.code = 'E_TIMEOUT';
        reject(err);
      }, timeoutMs);

      conn.pendingRpcs.set(id, { resolve, reject, timer });
      const sent = this._sendJson(conn.ws, {
        v: 1,
        id,
        type,
        ts: Date.now(),
        data,
      });
      if (!sent) {
        clearTimeout(timer);
        conn.pendingRpcs.delete(id);
        const err = new Error('发送信令失败：连接未就绪');
        err.code = 'E_OFFLINE';
        reject(err);
      }
    });
  }

  closeAll() {
    for (const [, conn] of this.connections) {
      this._cleanupConnectionState(conn, 'server shutting down');
      try {
        conn.ws.close(1001, 'server shutting down');
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.wss.close();
  }
}
