import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { WebSocketServer } from 'ws';

import { buildFingerprint, fingerprintIsStrong, fingerprintShort } from './deviceIdentity.js';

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

/** 设备在线状态（设计 09 §9.2.1）：online / sleep-wakeable / mobile-standby / offline */
export const DEVICE_STATUS = Object.freeze({
  ONLINE: 'online',
  SLEEP_WAKEABLE: 'sleep-wakeable',
  MOBILE_STANDBY: 'mobile-standby',
  OFFLINE: 'offline',
});
export const PLATFORM_LABELS = Object.freeze({ macos: 'macOS', linux: 'Linux', windows: 'Windows', mobile: '手机' });

export function normalizePlatform(raw) {
  const v = String(raw || '').toLowerCase();
  if (v === 'darwin' || v === 'mac' || v === 'macos' || v === 'osx') return 'macos';
  if (v === 'win' || v === 'win32' || v === 'windows') return 'windows';
  if (v === 'linux' || v === 'ubuntu' || v === 'debian') return 'linux';
  if (v === 'ios' || v === 'android' || v === 'mobile') return 'mobile';
  return v || '';
}

export function normalizeMacList(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = [];
  for (const item of list) {
    const mac = String(item || '').trim().toUpperCase().replace(/-/g, ':');
    if (/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(mac) && !/^00(:00){5}$/.test(mac)) out.push(mac);
  }
  return Array.from(new Set(out));
}

export class DeviceHub extends EventEmitter {
  constructor(config, authManager, auditLogger) {
    super();
    this.config = config;
    this.auth = authManager;
    this.audit = auditLogger;
    this.connections = new Map(); // deviceId -> connection state
    this.mobileSse = new Map(); // deviceId -> 活跃 SSE 连接数（手机端在线判定）
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 2 * 1024 * 1024, // 控制面最大 2MB，防异常大帧
    });

    this.wss.on('connection', (ws, req) => this._handleConnection(ws, req));
  }

  attachUpgrade(httpsServer, extraUpgrade = null) {
    httpsServer.on('upgrade', (req, socket, head) => {
      // 防止被控端突然强杀/断电导致底层 TLS socket 抛未捕获 ECONNRESET
      socket.on('error', () => {});
      const url = new URL(req.url || '/', 'https://localhost');
      if (url.pathname === '/agent') {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.wss.emit('connection', ws, req);
        });
        return;
      }
      if (typeof extraUpgrade === 'function' && extraUpgrade(req, socket, head, url) === true) {
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    });
  }

  /** 向在线设备发送单向 JSON 事件（不占 pendingRpcs，供 plugin.stream / plugin.signal 转发）。 */
  sendOneWay(deviceId, type, data = {}) {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.ws.readyState !== 1) return false;
    return this._sendJson(conn.ws, {
      v: 1,
      id: `evt-${crypto.randomBytes(5).toString('hex')}`,
      type,
      ts: Date.now(),
      data,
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
          platform,
          macAddresses,
          lanGroup,
          powerMode,
        } = msg.data || {};
        const deviceCfg = this.auth.verifyDevice(deviceId, token);
        let resolvedCfg = deviceCfg;
        /** 本次 hello 是否通过「指纹认领」复用了已有身份（仪器身份稳定） */
        let identityAdopted = null;
        /** 需要从 config.devices 里删掉的占位记录（认领时新装包生成的临时身份） */
        let dropPlaceholderIds = [];

        if (resolvedCfg) {
          // 情形 A：凭据有效，但这条记录是**刚生成、从未上线过**的占位记录
          // （机器被重装/清空后 identity.json 也没了，安装包又写了一个新 deviceId）。
          // 此时按指纹找回更早的同指纹记录，把身份和数据一起接回去。
          const placeholder = resolvedCfg;
          const neverOnline = placeholder.selfEnrolled === true && !placeholder.lastSeenAt;
          const fingerprint = neverOnline ? buildFingerprint({ platform, hostname, macAddresses }) : '';
          if (fingerprint) {
            const verdict = this.auth.resolveAdoption({
              fingerprint,
              isOnline: (id) => this.connections.has(id),
              excludeDeviceId: placeholder.deviceId,
            });
            if (verdict.ok && fingerprintIsStrong(fingerprint)) {
              try {
                const adopted = this.auth.adoptDeviceIdentity(verdict.entry.deviceId, token);
                resolvedCfg = adopted;
                dropPlaceholderIds = [placeholder.deviceId];
                identityAdopted = {
                  deviceId: adopted.deviceId,
                  label: adopted.label || '',
                  previousDeviceId: placeholder.deviceId,
                };
                this.audit.write({
                  action: 'device.identity_reclaimed',
                  deviceId: adopted.deviceId,
                  placeholderDeviceId: placeholder.deviceId,
                  label: adopted.label || '',
                  fingerprint: fingerprintShort(fingerprint),
                  hostname,
                  remoteIp,
                });
              } catch (err) {
                this.audit.write({
                  action: 'device.identity_reclaim_failed',
                  deviceId: verdict.entry.deviceId,
                  msg: err.message,
                  remoteIp,
                });
              }
            }
          }
        }

        if (!resolvedCfg) {
          // 只有「服务端根本不认识的 deviceId」才走指纹认领。
          // 已知 deviceId + 错 token 一律 E_AUTH：否则旧 token / 伪造 token 都能靠指纹
          // 重新抢到身份，凭据轮换就形同虚设。
          const deviceKnown = (this.config.devices || []).some((d) => d.deviceId === deviceId);
          const fingerprint = deviceKnown ? '' : buildFingerprint({ platform, hostname, macAddresses });
          if (fingerprint) {
            const verdict = this.auth.resolveAdoption({
              fingerprint,
              isOnline: (id) => this.connections.has(id),
            });
            if (verdict.ok) {
              try {
                const adopted = this.auth.adoptDeviceIdentity(verdict.entry.deviceId, token);
                resolvedCfg = adopted;
                identityAdopted = {
                  deviceId: adopted.deviceId,
                  label: adopted.label || '',
                  previousDeviceId: deviceId || '',
                };
                this.audit.write({
                  action: 'device.identity_adopted',
                  deviceId: adopted.deviceId,
                  previousDeviceId: deviceId || '',
                  label: adopted.label || '',
                  fingerprint: fingerprintShort(fingerprint),
                  hostname,
                  remoteIp,
                });
              } catch (err) {
                this.audit.write({
                  action: 'device.identity_adopt_failed',
                  deviceId: verdict.entry.deviceId,
                  msg: err.message,
                  remoteIp,
                });
              }
            } else if (verdict.reason !== 'no_match' && verdict.reason !== 'no_fingerprint') {
              // 有指纹但不认领：记下原因，方便排查「为什么重装后又多了一台」
              this.audit.write({
                action: 'device.identity_adopt_skipped',
                deviceId,
                reason: verdict.reason,
                fingerprint: fingerprintShort(fingerprint),
                hostname,
                remoteIp,
              });
            }
          }
        }

        if (!resolvedCfg) {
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

        const deviceCfgFinal = resolvedCfg;
        // 认领成功时 authedDeviceId 必须是被复用的旧 deviceId（仪器身份稳定的核心）
        authedDeviceId = deviceCfgFinal.deviceId;
        connId = crypto.randomUUID();

        // 占位记录已用不上了：删掉它，避免同一台仪器又留一条离线孤儿
        if (dropPlaceholderIds.length) {
          this.auth.dropDevices(dropPlaceholderIds);
          for (const id of dropPlaceholderIds) this.emit('device.offline', { deviceId: id, connId: null });
        }

        // 认证通过后绑定指纹：同一台仪器重装前后指纹一致，这条记录就被钉住了
        if (this.auth.identityPolicy.bindOnHello) {
          const bind = this.auth.bindDeviceFingerprint(
            deviceCfgFinal.deviceId,
            buildFingerprint({ platform, hostname, macAddresses })
          );
          if (bind.bound) {
            this.audit.write({
              action: 'device.fingerprint_bound',
              deviceId: deviceCfgFinal.deviceId,
              reason: bind.reason,
              hostname,
              remoteIp,
            });
          }
        }

        // 防重连顶号竞态：若已有旧连接，先记下并在替换后关闭旧连接
        const prev = this.connections.get(authedDeviceId);
        const connState = {
          connId,
          deviceId: authedDeviceId,
          label: deviceCfgFinal.label || hostname || authedDeviceId,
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
          platform: normalizePlatform(platform || os),
          macAddresses: normalizeMacList(macAddresses),
          lanGroup: String(lanGroup || '').trim(),
          powerMode: String(powerMode || '').trim(),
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

        // 持久化 hello 扩展字段（设计 09 §9.2.1）：供设备离线后展示「休眠可唤醒」与 WoL 信令路由
        this._persistDeviceMeta(authedDeviceId, {
          platform: connState.platform,
          macAddresses: connState.macAddresses,
          lanGroup: connState.lanGroup,
          powerMode: connState.powerMode,
          hostname: connState.hostname,
          lastSeenAt: Date.now(),
        });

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
            // 仪器身份稳定：认领后告知 agent 真实 deviceId（agent 应落盘到 identity.json）
            deviceId: authedDeviceId,
            label: connState.label,
            ...(identityAdopted ? { identityAdopted } : {}),
          },
        });

        this._startHeartbeat(connState);
        this.audit.write({
          action: 'device.online',
          deviceId: authedDeviceId,
          connId,
          hostname,
          agentVer,
          remoteIp,
          ...(identityAdopted ? { adoptedFrom: identityAdopted.previousDeviceId } : {}),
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
        msg.type === 'inbox.inbound' ||
        msg.type === 'apps.list' ||
        msg.type === 'plugin.stream.data' ||
        msg.type === 'plugin.stream.close' ||
        msg.type === 'plugin.signal'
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
    const entry = (this.config.devices || []).find((d) => d.deviceId === conn.deviceId) || {};
    return {
      deviceId: conn.deviceId,
      label: conn.label,
      online: true,
      status: DEVICE_STATUS.ONLINE,
      deviceKind: entry.deviceKind || 'desktop',
      agentless: entry.agentless === true,
      platform: conn.platform || normalizePlatform(conn.os) || entry.platform || '',
      platformLabel: PLATFORM_LABELS[conn.platform || normalizePlatform(conn.os) || entry.platform] || '',
      macAddresses: conn.macAddresses || entry.macAddresses || [],
      lanGroup: conn.lanGroup || entry.lanGroup || '',
      powerMode: conn.powerMode || entry.powerMode || '',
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

  /** 离线设备可唤醒判定：已记录 MAC + 同 lanGroup 至少 1 台在线桌面 Agent */
  isSleepWakeable(entry) {
    const macs = normalizeMacList(entry.macAddresses);
    if (!macs.length) return false;
    if (entry.deviceKind === 'mobile') return false;
    const group = String(entry.lanGroup || '').trim();
    for (const [, conn] of this.connections) {
      if (group && conn.lanGroup && conn.lanGroup !== group) continue;
      if (!group && conn.lanGroup) continue; // 无分组信息时不猜测跨网段
      if (conn.deviceId === entry.deviceId) continue;
      return true;
    }
    return false;
  }

  /** 离线设备视图（保留最近上报的平台/网卡/电源信息供 UI 展示） */
  _offlineView(cfg) {
    const isMobile = cfg.deviceKind === 'mobile';
    const sseActive = (this.mobileSse.get(cfg.deviceId) || 0) > 0;
    let status = DEVICE_STATUS.OFFLINE;
    if (isMobile) status = sseActive ? DEVICE_STATUS.ONLINE : DEVICE_STATUS.MOBILE_STANDBY;
    else if (this.isSleepWakeable(cfg)) status = DEVICE_STATUS.SLEEP_WAKEABLE;
    const platform = normalizePlatform(cfg.platform) || (isMobile ? 'mobile' : '');
    return {
      deviceId: cfg.deviceId,
      label: cfg.label || cfg.deviceId,
      online: isMobile ? sseActive : false,
      status,
      deviceKind: cfg.deviceKind || 'desktop',
      // 无代理身份（CI / 外部项目）：只有身份，没有 Agent，不能作为被操作目标
      agentless: cfg.agentless === true,
      platform,
      platformLabel: PLATFORM_LABELS[platform] || '',
      macAddresses: normalizeMacList(cfg.macAddresses),
      lanGroup: cfg.lanGroup || '',
      powerMode: cfg.powerMode || '',
      hostname: cfg.hostname || '',
      os: '',
      arch: '',
      agentVer: '',
      capabilities: isMobile ? ['text', 'file'] : [],
      localIps: [],
      remoteIp: '',
      presence: 'offline',
      presenceExpiresAt: 0,
      lastSeenAt: cfg.lastSeenAt || null,
    };
  }

  listDevices() {
    return this.config.devices.map((cfg) => {
      const conn = this.connections.get(cfg.deviceId);
      if (conn) return this._toDeviceView(conn);
      return this._offlineView(cfg);
    });
  }

  /** 手机端（纯 Web/PWA）在线判定：由 SSE 连接计数驱动，并同步刷新 lastSeenAt */
  markMobileSse(deviceId, delta) {
    if (!deviceId) return;
    const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry || entry.deviceKind !== 'mobile') return;
    const next = Math.max(0, (this.mobileSse.get(deviceId) || 0) + Number(delta || 0));
    if (next === 0) this.mobileSse.delete(deviceId);
    else this.mobileSse.set(deviceId, next);
    if (Number(delta || 0) > 0) {
      entry.lastSeenAt = Date.now();
    }
  }

  /** hello 扩展字段持久化到 config.devices（设备离线后仍可用于 WoL / 平台微标） */
  _persistDeviceMeta(deviceId, meta) {
    try {
      const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
      if (!entry) return;
      Object.assign(entry, meta);
      this.auth._persistConfig();
    } catch {
      // 配置只读时不影响在线运行
    }
  }

  /**
   * 向同 lanGroup 的在线 Agent 下发 wol.send（设计 09 §9.2.2）
   * 返回 { sent, via, mac, alreadyOnline }
   */
  async sendWol(deviceId, { broadcastIp, port } = {}) {
    const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry) {
      const err = new Error('设备不存在');
      err.code = 'E_NOFILE';
      throw err;
    }
    if (this.connections.has(deviceId)) return { sent: false, alreadyOnline: true, mac: '' };
    const macs = normalizeMacList(entry.macAddresses);
    if (!macs.length) {
      const err = new Error('这台设备尚未上报网卡 MAC 地址，无法唤醒');
      err.code = 'E_UNAVAILABLE';
      throw err;
    }
    const group = String(entry.lanGroup || '').trim();
    const proxies = [];
    for (const [peerId, conn] of this.connections) {
      if (peerId === deviceId) continue;
      if (group && conn.lanGroup && conn.lanGroup !== group) continue;
      if (!group && conn.lanGroup) continue;
      proxies.push(peerId);
    }
    if (!proxies.length) {
      const err = new Error('同一局域网内没有在线的常开设备，无法发送唤醒包');
      err.code = 'E_UNAVAILABLE';
      throw err;
    }
    const target = String(broadcastIp || entry.broadcastIp || this.config.wol?.broadcastIp || '255.255.255.255');
    const targetPort = Number(port || this.config.wol?.port) || 9;
    const via = [];
    let lastErr = null;
    for (const peerId of proxies) {
      try {
        const data = await this.sendRpc(
          peerId,
          'wol.send',
          { mac: macs[0], macAddresses: macs, broadcastIp: target, port: targetPort },
          8000
        );
        if (data && (data.sent === true || data.sent === undefined)) via.push(peerId);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!via.length) {
      const err = new Error(lastErr ? `唤醒包发送失败: ${lastErr.message}` : '唤醒包发送失败');
      err.code = lastErr?.code || 'E_UNAVAILABLE';
      throw err;
    }
    return { sent: true, via, mac: macs[0], lanGroup: group, broadcastIp: target, port: targetPort };
  }

  /** 等待设备重连上线（POST /api/devices/:id/wake?waitMs=15000） */
  waitOnline(deviceId, waitMs = 15000) {
    if (this.connections.has(deviceId)) return Promise.resolve(true);
    const timeoutMs = Math.min(Math.max(Number(waitMs) || 15000, 0), 120000);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('device.online', onOnline);
        resolve(ok);
      };
      const onOnline = (d) => {
        if (d && d.deviceId === deviceId) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      if (timer.unref) timer.unref();
      this.on('device.online', onOnline);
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
