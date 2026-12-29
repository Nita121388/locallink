/**
 * 服务端插件会话代理（Phase 3 通用双向流 plugin.stream + Phase 4 通用信令 plugin.signal）。
 *
 * 设计红线：
 * - Server 保持协议中立，绝不解析/编解码视频或终端内容，只做鉴权、限流与透传；
 * - 严格遵守 ADR-002：与 Agent 之间只传 UTF-8 JSON 文本帧，单帧 <= 1.5MB；
 * - 浏览器端通过一次性 wsToken 连接 /ws/plugin-session/:sessionId，沙箱 iframe 拿不到任何凭证；
 * - 任一端断开或设备离线时，立即向对端发 close 通知并释放资源，不留僵尸会话。
 */

import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const MAX_SESSIONS_PER_DEVICE = 4;
const MAX_FRAME_BYTES = 1536 * 1024; // 1.5 MB（低于 DeviceHub 2MB 上限留安全余量）
const MAX_CLIENT_BUFFERED_BYTES = 512 * 1024; // 慢客户端背压阈值：超过 512KB 时主动丢旧画面帧防止内存积压与排队延迟
const WS_TOKEN_TTL_MS = 60 * 1000;

export class PluginSessionBroker {
  constructor({ hub, audit }) {
    this.hub = hub;
    this.audit = audit;
    this.sessions = new Map(); // sessionId -> { sessionId, deviceId, appId, actor, wsToken, tokenExpiresAt, clientWs, closed }
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_FRAME_BYTES,
    });

    this.wss.on('connection', (ws, req, session) => this._onClientConnected(ws, session));

    this.hub.on('plugin.stream.data', ({ deviceId, data }) => this._fromAgent(deviceId, 'stream.data', data));
    this.hub.on('plugin.signal', ({ deviceId, data }) => this._fromAgent(deviceId, 'signal', data));
    this.hub.on('plugin.stream.close', ({ deviceId, data }) => this._onAgentClosed(deviceId, data));
    this.hub.on('device.offline', ({ deviceId }) => this._onDeviceOffline(deviceId));
  }

  countForDevice(deviceId) {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.deviceId === deviceId && !s.closed) n += 1;
    }
    return n;
  }

  async openSession({ deviceId, appId, actor, params = {} }) {
    if (this.countForDevice(deviceId) >= MAX_SESSIONS_PER_DEVICE) {
      const err = new Error(`该设备并发插件会话已达上限（${MAX_SESSIONS_PER_DEVICE}）`);
      err.code = 'E_LIMIT';
      err.status = 429;
      throw err;
    }
    const sessionId = `ps-${crypto.randomBytes(8).toString('hex')}`;
    const wsToken = crypto.randomBytes(24).toString('hex');
    const session = {
      sessionId,
      deviceId,
      appId,
      actor,
      wsToken,
      tokenExpiresAt: Date.now() + WS_TOKEN_TTL_MS,
      clientWs: null,
      closed: false,
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, session);

    try {
      const ack = await this.hub.sendRpc(
        deviceId,
        'plugin.session.open',
        { sessionId, appId, params },
        15000
      );
      this.audit.write({
        action: 'plugin.session_open',
        actor,
        deviceId,
        appId,
        sessionId,
        ok: true,
      });
      return {
        sessionId,
        wsPath: `/ws/plugin-session/${encodeURIComponent(sessionId)}?token=${encodeURIComponent(wsToken)}`,
        meta: ack?.meta || {},
      };
    } catch (err) {
      this.sessions.delete(sessionId);
      this.audit.write({
        action: 'plugin.session_open',
        actor,
        deviceId,
        appId,
        sessionId,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      throw err;
    }
  }

  /** 供 DeviceHub.attachUpgrade 调用：处理 /ws/plugin-session/:sessionId */
  handleUpgrade(req, socket, head, url) {
    const m = /^\/ws\/plugin-session\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (!m) return false;
    const sessionId = m[1];
    const token = url.searchParams.get('token') || '';
    const session = this.sessions.get(sessionId);
    if (
      !session ||
      session.closed ||
      !session.wsToken ||
      session.wsToken !== token ||
      session.tokenExpiresAt < Date.now() ||
      session.clientWs
    ) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return true;
    }
    // 一次性消费 token，防止重放
    session.wsToken = null;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req, session);
    });
    return true;
  }

  _onClientConnected(ws, session) {
    session.clientWs = ws;
    try {
      ws.send(JSON.stringify({ type: 'session.ready', sessionId: session.sessionId, appId: session.appId }));
    } catch {}

    ws.on('message', (raw, isBinary) => {
      if (isBinary || session.closed) return;
      if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: 'E_LIMIT', msg: '单帧超出体积上限' }));
        } catch {}
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'stream.data') {
        this.hub.sendOneWay(session.deviceId, 'plugin.stream.data', {
          sessionId: session.sessionId,
          payload: msg.payload,
        });
      } else if (msg.type === 'signal') {
        this.hub.sendOneWay(session.deviceId, 'plugin.signal', {
          sessionId: session.sessionId,
          payload: msg.payload,
        });
      } else if (msg.type === 'close') {
        this.closeSession(session.sessionId, 'client requested close');
      }
    });

    ws.on('close', () => {
      if (!session.closed) {
        this.closeSession(session.sessionId, 'client disconnected');
      }
    });
    ws.on('error', () => {
      if (!session.closed) {
        this.closeSession(session.sessionId, 'client ws error');
      }
    });
  }

  _fromAgent(deviceId, type, data) {
    const sessionId = String(data?.sessionId || '');
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || session.deviceId !== deviceId) return;
    if (session.clientWs && session.clientWs.readyState === 1) {
      // 慢客户端背压保护：只丢过期视频画面帧，绝不丢 input.ack / signal / error / close
      const payload = data?.payload;
      if (
        type === 'stream.data' &&
        payload?.kind === 'frame' &&
        session.clientWs.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES
      ) {
        if (payload.partial) {
          // 丢了增量帧时通知被控端下一帧补发完整关键帧，避免花屏
          this.hub.sendOneWay(session.deviceId, 'plugin.stream.data', {
            sessionId: session.sessionId,
            payload: { kind: 'keyframe' },
          });
        }
        return;
      }
      try {
        session.clientWs.send(JSON.stringify({ type, sessionId, payload }));
      } catch {}
    }
  }

  _onAgentClosed(deviceId, data) {
    const sessionId = String(data?.sessionId || '');
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || session.deviceId !== deviceId) return;
    session.closed = true;
    this.sessions.delete(sessionId);
    if (session.clientWs && session.clientWs.readyState === 1) {
      try {
        session.clientWs.send(
          JSON.stringify({
            type: 'close',
            sessionId,
            code: data?.code || 'E_CLOSED',
            reason: data?.reason || '插件会话已结束',
          })
        );
        session.clientWs.close(1000, 'plugin closed');
      } catch {}
    }
    this.audit.write({
      action: 'plugin.session_close',
      actor: session.actor,
      deviceId,
      appId: session.appId,
      sessionId,
      code: data?.code || 'OK',
      reason: data?.reason || '',
    });
  }

  _onDeviceOffline(deviceId) {
    for (const session of [...this.sessions.values()]) {
      if (session.deviceId !== deviceId) continue;
      this._onAgentClosed(deviceId, { sessionId: session.sessionId, code: 'E_OFFLINE', reason: '设备已离线' });
    }
  }

  closeSession(sessionId, reason = 'closed') {
    const session = this.sessions.get(String(sessionId || ''));
    if (!session || session.closed) return false;
    session.closed = true;
    this.sessions.delete(session.sessionId);
    this.hub.sendOneWay(session.deviceId, 'plugin.session.close', {
      sessionId: session.sessionId,
      reason,
    });
    if (session.clientWs && session.clientWs.readyState === 1) {
      try {
        session.clientWs.send(JSON.stringify({ type: 'close', sessionId: session.sessionId, code: 'OK', reason }));
        session.clientWs.close(1000, reason);
      } catch {}
    }
    this.audit.write({
      action: 'plugin.session_close',
      actor: session.actor,
      deviceId: session.deviceId,
      appId: session.appId,
      sessionId: session.sessionId,
      reason,
    });
    return true;
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id, 'server shutdown');
    }
    try { this.wss.close(); } catch {}
  }
}
