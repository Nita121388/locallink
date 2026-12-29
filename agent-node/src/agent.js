import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { AGENT_VERSION, expandHome } from './config.js';
import { MessageCache } from './cache.js';
import { IdentityServer } from './identity.js';
import { defaultIdentityFile, forgetIdentity, rememberIdentity } from './identityStore.js';
import { PathGuard, PathDeniedError, resolveConflictTarget } from './pathGuard.js';
import { createLogger, PowerManager } from './power.js';
import { downloadToFile, uploadFile } from './tls.js';
import { sendWol } from './wol.js';
import { prepareRun, scanApps, toPublicApp } from './apps.js';
import { PluginManager } from './pluginManager.js';
import { PluginHost } from './pluginHost.js';

const MAX_CAPTURE_BYTES = 512 * 1024;
const BACKOFF_STEPS = [3_000, 10_000, 30_000, 60_000, 300_000];
const SHELL_ALIASES = {
  bash: 'bash',
  zsh: 'zsh',
  sh: 'sh',
  powershell: 'powershell',
  ps: 'powershell',
  pwsh: 'pwsh',
  cmd: 'cmd',
};

function collectMacAddresses() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const ni of list || []) {
        if (!ni || ni.internal) continue;
        const mac = String(ni.mac || '').toUpperCase();
        if (/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(mac) && !/^00(:00){5}$/.test(mac)) out.push(mac);
      }
    }
  } catch {
    // ignore
  }
  return Array.from(new Set(out));
}

function collectLocalIps() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const ni of list || []) {
        if (!ni || ni.internal || ni.family !== 'IPv4') continue;
        out.push(ni.address);
      }
    }
  } catch {
    // ignore
  }
  return Array.from(new Set(out));
}

function decodeBuffer(buf) {
  // 被控端统一按严格 UTF-8 解码；失败时（Windows 上 PowerShell 5.1 / cmd 按系统代码页输出，
  // 简中为 GBK）回退到 GBK；再不行才宽松 UTF-8，绝不把二进制写进 JSON 字符串。
  const strict = new TextDecoder('utf-8', { fatal: true });
  try {
    return strict.decode(buf);
  } catch {
    if (process.platform === 'win32') {
      try {
        return new TextDecoder('gbk', { fatal: true }).decode(buf);
      } catch {
        /* 不是合法 GBK：落到下面宽松解码 */
      }
    }
    return new TextDecoder('utf-8').decode(buf);
  }
}

function nowIsoStamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/**
 * 单个 Profile 的运行实例：一条独立 WSS 连接 + 独立收件箱 + 独立 presence。
 */
export class ProfileAgent extends EventEmitter {
  constructor(profile, options = {}) {
    super();
    this.profile = profile;
    this.configPath = options.configPath || profile.configPath || '';
    this.log = createLogger(profile.logsDir);
    this.name = profile.name;
    // 身份记（跨重新部署稳定）：可被 options 覆盖，方便测试隔离
    this.identityFile = options.identityFile || profile.identityFile || defaultIdentityFile();
    this.webLoginKey = crypto.randomBytes(32).toString('hex');
    this.presence = profile.presence || 'receive-only';
    this.presenceExpiresAt = 0;
    this.presenceTimer = null;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.suspended = false;
    this.backoffIndex = 0;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.lastActivityAt = Date.now();
    this.activeTasks = 0;
    this.startedAt = Date.now();
    this.pendingTransfers = new Map(); // transferId -> { canceled }
    this.runningExecs = new Map(); // rpcId -> child
    this.inboxWatcher = null;
    this.inboxPending = new Set();
    // 自己刚接收落盘的文件名 → 时间戳：watcher 看到时跳过，避免「上传」和「收到文件」重复两条
    this.selfWritten = new Map();
    this.inboxTimer = null;
    this.netFingerprint = this._netFingerprint();

    this.pathGuard = new PathGuard(profile.inboxDir, profile.allowedRoots);
    // file.roots 浏览器起点缓存（60s）：避免每次开下拉都枚举盘符/卷（网络盘 stat 可能慢）
    this._rootsCache = null;
    this.cache = new MessageCache({ dir: profile.cacheDir, profile: profile.name, enabled: profile.offlineCache });
    this.power = new PowerManager({
      mode: profile.powerMode,
      logsDir: profile.logsDir,
      log: (m) => this.log.info(m),
    });
    this.identity = new IdentityServer({
      deviceId: profile.deviceId,
      webLoginKey: this.webLoginKey,
      label: profile.label,
      platform: profile.platform,
      version: AGENT_VERSION,
      identityPort: options.identityPort ?? profile.identityPort,
      // 所属设备网：前端「设备网」入口的唯一成员证据（见 identity.js 注释）
      profileName: profile.name,
      baseUrl: profile.baseUrl,
      lanGroup: profile.lanGroup,
      localHandler: (pathname, method, body) => this._handleLocalApi(pathname, method, body),
    });
    this.macAddresses = collectMacAddresses();
    this.pluginManager = new PluginManager(profile.appsDir, this.log);
    this.pluginHost = new PluginHost({
      sendEvent: (type, data) => this._sendEvent(type, data),
      log: this.log,
    });
    this._loadPresence();
  }

  // ---------------------------------------------------------------- 生命周期

  async start() {
    fs.mkdirSync(this.profile.inboxDir, { recursive: true });
    fs.mkdirSync(this.profile.logsDir, { recursive: true });
    this.cache.ensure();
    const port = await this.identity.start();
    if (port) this.log.info(`identity 服务: http://127.0.0.1:${port}/identity`);
    else this.log.warn('identity 服务启动失败（8137-8146 全被占用），本机识别将退化');
    this._startInboxWatcher();
    await this.power.start();
    this._connect();
    this._startWatchdog();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    if (this.inboxTimer) clearTimeout(this.inboxTimer);
    try { this.inboxWatcher?.close(); } catch {}
    this.identity.stop();
    this.power.stop();
    this.pluginHost.closeAll();
    for (const child of this.runningExecs.values()) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
    this.runningExecs.clear();
    try { this.ws?.terminate(); } catch {}
    this.ws = null;
    this.connected = false;
  }

  status() {
    return {
      profile: this.name,
      label: this.profile.label,
      baseUrl: this.profile.baseUrl,
      deviceId: this.profile.deviceId,
      connected: this.connected,
      suspended: this.suspended,
      presence: this.presence,
      identityPort: this.identity.port,
      activeTasks: this.activeTasks,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      macAddresses: this.macAddresses,
      lanGroup: this.profile.lanGroup,
      powerMode: this.profile.powerMode,
    };
  }

  setSuspended(suspended) {
    const next = !!suspended;
    if (this.suspended === next) return;
    this.suspended = next;
    this.log.info(`profile ${this.name}: ${next ? '已挂起（work 在线策略）' : '恢复连接'}`);
    if (next) {
      try { this.ws?.close(4000, 'suspended by connectPolicy'); } catch {}
      this.connected = false;
    } else {
      this.backoffIndex = 0;
      this._connect();
    }
    this.emit('state', this.status());
  }

  // ---------------------------------------------------------------- 连接与重连

  _netFingerprint() {
    return collectLocalIps().sort().join(',');
  }

  _startWatchdog() {
    // 低功耗：每 15 秒只做一次极轻量的本地检查（网卡变化）+ 心跳超时判定，不轮询服务端
    this.watchdogTimer = setInterval(() => {
      const fp = this._netFingerprint();
      if (fp !== this.netFingerprint) {
        this.netFingerprint = fp;
        this.macAddresses = collectMacAddresses();
        this.log.info('检测到本机网卡变化，立即重连');
        this.backoffIndex = 0;
        try { this.ws?.terminate(); } catch {}
        if (!this.connected) this._connectNow();
        return;
      }
      if (this.connected) {
        const hb = (this.heartbeatSec || this.profile.heartbeatFallbackSec) * 1000;
        if (Date.now() - this.lastActivityAt > hb * 3 + 15_000) {
          this.log.warn('心跳超时，主动断连重连');
          try { this.ws?.terminate(); } catch {}
        }
      }
    }, 15_000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
  }

  _connectNow() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._connect();
  }

  _scheduleReconnect(reason) {
    if (this.stopped || this.suspended) return;
    // 指数退避：3s → 10s → 30s → 60s → 300s（封顶），不报错、不弹窗
    const delay = BACKOFF_STEPS[Math.min(this.backoffIndex, BACKOFF_STEPS.length - 1)];
    this.backoffIndex += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    this.log.warn(`连接断开（${reason || 'unknown'}），${Math.round(delay / 1000)}s 后重试`);
  }

  _connect() {
    if (this.stopped || this.suspended) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    const url = this.profile.wssUrl;
    let ws;
    try {
      ws = new WebSocket(url, {
        handshakeTimeout: 12_000,
        rejectUnauthorized: false,
        perMessageDeflate: false,
      });
    } catch (err) {
      this._scheduleReconnect(err.message);
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      // 证书指纹固定校验：不匹配立即断开，绝不把 deviceToken 发给假冒服务器
      try {
        const socket = ws._socket;
        const cert = socket.getPeerCertificate ? socket.getPeerCertificate(true) : null;
        const expected = this.profile.certSha256;
        if (expected) {
          if (!cert || !cert.raw) throw new Error('无法读取服务端证书');
          const fp = crypto.createHash('sha256').update(cert.raw).digest('hex');
          if (fp !== expected) {
            this._pinFail = `证书指纹不匹配（期望 ${expected.slice(0, 16)}…，实际 ${fp.slice(0, 16)}…）`;
            throw new Error(this._pinFail);
          }
        } else {
          this.log.warn('未配置 certSha256：仅依赖 TLS 防中间人（建议补齐指纹固定）');
        }
      } catch (err) {
        this.log.error(`TLS 校验失败: ${err.message}`);
        this._pinFail = err.message;
        try { ws.terminate(); } catch {}
        return;
      }
      this.lastActivityAt = Date.now();
      this._sendHello();
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      this.lastActivityAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      this._onMessage(msg).catch((err) => this.log.error(`消息处理异常: ${err.message}`));
    });

    ws.on('error', (err) => {
      if (!this.connected) this.log.warn(`连接失败: ${err.message}`);
    });

    ws.on('close', (code, reason) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;
      if (wasConnected) {
        this.emit('state', this.status());
        this.auditLog(`离线 (${code} ${reason ? reason.toString() : ''})`);
      }
      if (!this.stopped && !this.suspended) this._scheduleReconnect(`code ${code}`);
    });
  }

  _sendHello() {
    this._send({
      v: 1,
      id: `hello-${crypto.randomBytes(4).toString('hex')}`,
      type: 'hello',
      ts: Date.now(),
      data: {
        deviceId: this.profile.deviceId,
        hostname: os.hostname(),
        os: `${os.type()} ${os.release()}`,
        arch: process.arch,
        agentVer: AGENT_VERSION,
        capabilities: this.profile.execEnabled ? ['file', 'text', 'exec'] : ['file', 'text'],
        token: this.profile.deviceToken,
        localIps: collectLocalIps(),
        identityPort: this.identity.port,
        webLoginKey: this.webLoginKey,
        presence: this.presence,
        presenceExpiresAt: this.presenceExpiresAt,
        platform: this.profile.platform,
        macAddresses: this.macAddresses,
        lanGroup: this.profile.lanGroup,
        powerMode: this.profile.powerMode,
      },
    });
  }

  _send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      this.log.warn(`发送失败: ${err.message}`);
      return false;
    }
  }

  _sendEvent(type, data) {
    return this._send({ v: 1, id: `evt-${crypto.randomBytes(5).toString('hex')}`, type, ts: Date.now(), data });
  }

  _sendOk(id, data) {
    return this._send({ v: 1, id, type: 'ok', ts: Date.now(), data: data || {} });
  }

  _sendErr(id, code, msg) {
    return this._send({ v: 1, id, type: 'err', ts: Date.now(), data: { code, msg } });
  }

  auditLog(message) {
    this.log.info(`[audit] ${message}`);
  }

  // ---------------------------------------------------------------- 消息分发

  async _onMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'hello.ok') {
      const wasConnected = this.connected;
      this.connected = true;
      this.backoffIndex = 0;
      this._pinFail = null;
      this.heartbeatSec = Number(msg.data?.heartbeatSec) || this.profile.heartbeatFallbackSec;
      // 仪器身份稳定：服务端可能在 hello.ok 里下发真实 deviceId（指纹认领时复用旧身份）
      const assignedDeviceId = String(msg.data?.deviceId || '').trim();
      if (assignedDeviceId && assignedDeviceId !== this.profile.deviceId) {
        this.log.info(
          `身份已认领：${this.profile.deviceId || '(新机器)'} → ${assignedDeviceId}` +
            (msg.data?.label ? `（${msg.data.label}）` : '')
        );
        this.profile.deviceId = assignedDeviceId;
        if (this.identity) this.identity.deviceId = assignedDeviceId;
      }
      // 每次上线都把当前身份落盘：重装/换目录后据此复用，而不是变成新机器
      rememberIdentity(
        {
          profileName: this.name,
          baseUrl: this.profile.baseUrl,
          deviceId: this.profile.deviceId,
          deviceToken: this.profile.deviceToken,
        },
        this.identityFile
      );
      this.log.info(
        `已连接 ${this.profile.baseUrl}（profile=${this.name} heartbeat=${this.heartbeatSec}s conn=${msg.data?.connId || '-'}）`
      );
      this.emit('state', this.status());
      if (!wasConnected) this.emit('connected', this.status());
      // 设备小程序清单（PRD 12-12-device-apps）：上线后自报一次；后续靠重连刷新
      this.reportApps();
      return;
    }
    if (msg.type === 'ping') {
      this._send({
        v: 1,
        id: msg.id,
        type: 'pong',
        ts: Date.now(),
        data: { uptimeSec: Math.round((Date.now() - this.startedAt) / 1000), activeTasks: this.activeTasks },
      });
      return;
    }
    if (msg.type === 'ok') return; // Agent 不主动发 RPC
    if (msg.type === 'err') {
      // 服务端拒绝了本机凭据（设备被移除 / 换了服务端）：先忘掉旧身份记，
      // 退回安装包自带的凭据重试一次；否则会卡在「认证失败 → 重连 → 再失败」死循环。
      if (msg.data?.code === 'E_AUTH' && !this._identityResetTried) {
        this._identityResetTried = true;
        const fellBack =
          this.profile.configDeviceId &&
          this.profile.configDeviceToken &&
          (this.profile.deviceId !== this.profile.configDeviceId ||
            this.profile.deviceToken !== this.profile.configDeviceToken);
        forgetIdentity(this.name, this.identityFile);
        if (fellBack) {
          this.log.warn('本机身份记被服务端拒绝，已作废并退回安装包凭据重试');
          this.profile.deviceId = this.profile.configDeviceId;
          this.profile.deviceToken = this.profile.configDeviceToken;
          if (this.identity) this.identity.deviceId = this.profile.deviceId;
          try {
            this.ws?.close(4000, 'identity reset');
          } catch {
            // ignore
          }
          this.backoffIndex = 0;
          return;
        }
        this.log.warn('本机身份记被服务端拒绝且无备用凭据，需要重新加入设备网');
      }
      return;
    }

    // exec.run 可能很久：放到后台，结果自行用同一个 id 回传（不阻塞心跳）
    if (msg.type === 'exec.run') {
      this._dispatchAsync(msg, () => this._execRun(msg), { sendOk: false });
      return;
    }
    if (msg.type === 'exec.kill') {
      this._sendOk(msg.id, { killed: this.execKill(msg.data?.id || msg.id) });
      return;
    }
    // 设备小程序执行：与 exec.run 同样放后台，结果用同一个 id 回传
    if (msg.type === 'app.run') {
      this._dispatchAsync(msg, () => this._runApp(msg), { sendOk: false });
      return;
    }
    // 独立进程插件双向流与信令（单向转发，不阻塞心跳）
    if (msg.type === 'plugin.stream.data') {
      this.pluginHost.forwardToWorker(msg.data?.sessionId, 'stream.data', msg.data?.payload);
      return;
    }
    if (msg.type === 'plugin.signal') {
      this.pluginHost.forwardToWorker(msg.data?.sessionId, 'signal', msg.data?.payload);
      return;
    }
    if (msg.type === 'plugin.session.close') {
      this.pluginHost.closeSession(msg.data?.sessionId, msg.data?.reason || 'server close');
      return;
    }

    const handler = this._handlerFor(msg.type);
    if (!handler) {
      this._sendErr(msg.id, 'E_INTERNAL', `不支持的消息类型: ${msg.type}`);
      return;
    }
    // 传输是后台长任务：立即回 ack（accepted），进度与终态走 file.progress / file.result 事件
    if (msg.type === 'file.pull' || msg.type === 'file.push') {
      this._dispatchAsync(msg, () => handler.call(this, msg.data || {}), { sendOk: true });
      return;
    }
    if (msg.type === 'system.uninstall') {
      this._sendOk(msg.id, { ok: true, mode: 'agent-node' });
      setTimeout(() => process.exit(0), 800);
      return;
    }
    try {
      const data = await handler.call(this, msg.data || {}, msg);
      this._sendOk(msg.id, data);
    } catch (err) {
      const code = err.isPathDenied || err.code === 'E_DENY'
        ? 'E_DENY'
        : err.code === 'E_NOFILE'
          ? 'E_NOFILE'
          : err.code || 'E_INTERNAL';
      this._sendErr(msg.id, code, err.message);
    }
  }

  _dispatchAsync(msg, fn, { sendOk = false } = {}) {
    this.activeTasks += 1;
    Promise.resolve()
      .then(fn)
      .then((data) => {
        if (sendOk && msg.id) this._sendOk(msg.id, data);
      })
      .catch((err) => this._sendErr(msg.id, err.code || 'E_INTERNAL', err.message))
      .finally(() => {
        this.activeTasks = Math.max(0, this.activeTasks - 1);
      });
  }

  _handlerFor(type) {
    const map = {
      'text.set': this._textSet,
      'text.get': this._textGet,
      'file.list': this._fileList,
      'file.roots': this._fileRoots,
      'file.pull': this._filePull,
      'file.push': this._filePush,
      'file.move': this._fileMove,
      'file.cancel': this._fileCancel,
      'presence.set': this._presenceSet,
      'presence.get': this._presenceGet,
      'storage.stat': this._storageStat,
      'storage.clean': this._storageClean,
      'wol.send': this._wolSend,
      'apps.refresh': this._appsRefresh,
      'app.install': this._appInstall,
      'app.setState': this._appSetState,
      'app.uninstall': this._appUninstall,
      'plugin.session.open': this._pluginSessionOpen,
    };
    return map[type] || null;
  }

  // ---------------------------------------------------------------- presence

  _presenceFile() {
    return path.join(this.profile.logsDir, '..', `presence.${this.name}.txt`);
  }

  _loadPresence() {
    try {
      const raw = fs.readFileSync(this._presenceFile(), 'utf8').trim();
      if (['available', 'receive-only', 'paused'].includes(raw)) this.presence = raw;
    } catch {
      this.presence = this.profile.presence || 'receive-only';
    }
  }

  _persistPresence() {
    try {
      fs.writeFileSync(this._presenceFile(), this.presence, 'utf8');
    } catch {
      // ignore
    }
  }

  _presenceSet(data) {
    const mode = ['available', 'receive-only', 'paused'].includes(data.mode) ? data.mode : 'receive-only';
    const ttlMinutes = Number(data.ttlMinutes) >= 0 ? Number(data.ttlMinutes) : 0;
    this.presence = mode;
    this.presenceExpiresAt = ttlMinutes > 0 ? Date.now() + ttlMinutes * 60_000 : 0;
    this._persistPresence();
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    if (ttlMinutes > 0) {
      this.presenceTimer = setTimeout(() => {
        this.presence = 'receive-only';
        this.presenceExpiresAt = 0;
        this._persistPresence();
        this._sendEvent('presence.changed', { mode: 'receive-only', expiresAt: 0 });
      }, ttlMinutes * 60_000);
      if (this.presenceTimer.unref) this.presenceTimer.unref();
    }
    this._sendEvent('presence.changed', { mode, expiresAt: this.presenceExpiresAt });
    this.log.info(`presence → ${mode}（ttl=${ttlMinutes}min）`);
    return { mode, expiresAt: this.presenceExpiresAt };
  }

  _presenceGet() {
    return { mode: this.presence, expiresAt: this.presenceExpiresAt };
  }

  _assertNotPaused(what) {
    if (this.presence === 'paused') {
      const err = new Error(`本机当前为「仅发送」，不收${what}`);
      err.code = 'E_PAUSED';
      throw err;
    }
  }

  // ---------------------------------------------------------------- 文本

  _textSet(data) {
    this._assertNotPaused('文本');
    if (String(data.target || 'inbox').toLowerCase() === 'clipboard') {
      const err = new Error('当前未安装桌面助手（agent-node 不支持剪贴板）');
      err.code = 'E_NO_SESSION';
      throw err;
    }
    const text = String(data.text ?? '');
    const inbox = fs.mkdirSync(this.profile.inboxDir, { recursive: true }) || this.profile.inboxDir;
    const latest = path.join(inbox, '.inbox-latest.txt');
    fs.writeFileSync(latest, text, 'utf8');
    const savedPath = path.join(inbox, `text-${nowIsoStamp()}.txt`);
    fs.writeFileSync(savedPath, text, 'utf8');
    this.activeTasks += 1;
    this.cache.append({
      kind: 'text',
      direction: 'inbound',
      deviceId: this.profile.deviceId,
      deviceLabel: this.profile.label,
      text,
      savedPath,
      bytes: Buffer.byteLength(text, 'utf8'),
    });
    this.activeTasks -= 1;
    return { target: 'inbox', savedPath, bytes: Buffer.byteLength(text, 'utf8') };
  }

  _textGet(data) {
    if (String(data.target || 'inbox').toLowerCase() === 'clipboard') {
      const err = new Error('当前未安装桌面助手（agent-node 不支持剪贴板）');
      err.code = 'E_NO_SESSION';
      throw err;
    }
    const latest = path.join(this.profile.inboxDir, '.inbox-latest.txt');
    if (!fs.existsSync(latest)) return { text: '', updatedAt: 0 };
    return { text: fs.readFileSync(latest, 'utf8'), updatedAt: fs.statSync(latest).mtimeMs };
  }

  // ---------------------------------------------------------------- 文件

  /**
   * 浏览起点（盘符/主目录/桌面下载文档/白名单根/收件箱）。
   * 收件箱统一用 path:'' 表达，与 file.list 的空 path 语义一致。
   */
  _fileRoots() {
    const now = Date.now();
    if (this._rootsCache && now - this._rootsCache.at < 60_000) return this._rootsCache.data;
    const inbox = this.pathGuard.inboxDir;
    const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const seen = new Set([key(inbox)]);
    const roots = [{ name: '收件箱', path: '' }];
    const allowed = (p) =>
      this.pathGuard.unrestricted ||
      p === inbox ||
      this.pathGuard.roots.some((r) => p === r || p.startsWith(r + path.sep));
    const push = (name, p) => {
      if (!p) return;
      if (!allowed(p)) return;
      if (seen.has(key(p))) return;
      seen.add(key(p));
      roots.push({ name, path: p });
    };
    for (const r of this.pathGuard.roots) push(`白名单 ${path.basename(r) || r}`, r);
    for (const q of this._listQuickLocalRoots()) push(q.name, q.path);
    const data = { roots };
    this._rootsCache = { at: now, data };
    return data;
  }

  async _fileList(data) {
    const dir = this.pathGuard.validateAndResolve(data.path || '', true);
    const st = await fs.promises.stat(dir).catch(() => null);
    if (!st || !st.isDirectory()) {
      const err = new Error(`目录不存在: ${dir}`);
      err.code = 'E_NOFILE';
      throw err;
    }
    const limit = Math.min(Math.max(Number(data.limit) || 500, 1), 2000);
    let globRegex = null;
    if (data.pattern) {
      const src = '^' + String(data.pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
      globRegex = new RegExp(src, 'i');
    }
    // 一次 readdir 拿名字 + 类型，避免同步阻塞事件循环（大目录同时卡住心跳/WSS/传输）
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    const names = [];
    for (const ent of dirents) {
      const name = ent.name;
      if (name.startsWith('.part.')) continue;
      // Agent 内部文件（最新文本镜像 / 文本落盘）与传输临时文件不属于设备内容，不展示
      if (name === '.inbox-latest.txt' || /^text-\d{8}-?\d{0,6}\.txt$/.test(name)) continue;
      if (globRegex && !globRegex.test(name)) continue;
      names.push(name);
    }
    const truncated = names.length > limit;
    const picked = truncated ? names.slice(0, limit) : names;
    const entries = [];
    // 每批 50 条并发 stat：2000 条也只是几十毫秒，且每批 await 让出事件循环
    for (let i = 0; i < picked.length; i += 50) {
      const chunk = picked.slice(i, i + 50);
      const stats = await Promise.all(chunk.map((n) => fs.promises.stat(path.join(dir, n)).catch(() => null)));
      for (let j = 0; j < chunk.length; j++) {
        const s = stats[j];
        if (!s) continue; // stat 失败（刚被删/无权限）跳过，与原版一致
        entries.push({
          name: chunk[j],
          size: s.isDirectory() ? 0 : s.size,
          mtime: s.mtimeMs,
          isDir: s.isDirectory(),
        });
      }
    }
    return { resolvedPath: dir, entries, truncated };
  }

  async _filePull(data) {
    this._assertNotPaused('文件');
    const transferId = String(data.transferId || '');
    const url = String(data.url || '');
    if (!transferId || !url) {
      const err = new Error('缺少 transferId 或 url');
      err.code = 'E_INTERNAL';
      throw err;
    }
    if (this.pendingTransfers.size >= this.profile.maxConcurrentTransfers) {
      const err = new Error('超出单设备最大并发传输数');
      err.code = 'E_LIMIT';
      throw err;
    }
    const dest = this.pathGuard.validateAndResolve(data.destPath || '', false);
    if (String(data.conflict || 'rename').toLowerCase() === 'reject' && fs.existsSync(dest)) {
      const err = new Error('目标文件已存在且策略为 reject');
      err.code = 'E_EXISTS';
      throw err;
    }
    const transfer = { canceled: false };
    this.pendingTransfers.set(transferId, transfer);
    this.power.acquire();
    const startedAt = Date.now();
    const partPath = path.join(path.dirname(dest), `.part.${transferId}`);
    (async () => {
      let result;
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        let last = 0;
        const opened = await downloadToFile({
          url,
          dest: partPath,
          certSha256: this.profile.certSha256,
          expectedSize: Number(data.size) || 0,
          onProgress: (done, total) => {
            const now = Date.now();
            if (now - last >= 500) {
              last = now;
              this._sendEvent('file.progress', { transferId, bytesDone: done, bytesTotal: total || Number(data.size) || 0 });
            }
          },
        });
        if (transfer.canceled) {
          fs.rmSync(partPath, { force: true });
          result = { ok: false, code: 'E_CANCELED', msg: '传输已取消' };
        } else {
          const expectedSha = String(data.sha256 || '').toLowerCase();
          if (expectedSha && opened.sha256 !== expectedSha) {
            fs.rmSync(partPath, { force: true });
            result = { ok: false, code: 'E_SHA', msg: `SHA-256 校验失败，期望 ${expectedSha}，实际 ${opened.sha256}` };
          } else {
            const finalPath = resolveConflictTarget(dest, data.conflict || 'rename');
            fs.renameSync(partPath, finalPath);
            this.selfWritten.set(path.basename(finalPath), { size: opened.size, at: Date.now() });
            result = { ok: true, finalPath, size: opened.size, sha256: opened.sha256 };
            this.cache.append({
              kind: 'file',
              direction: 'inbound',
              deviceId: this.profile.deviceId,
              deviceLabel: this.profile.label,
              filename: path.basename(finalPath),
              size: opened.size,
              sha256: opened.sha256,
              finalPath,
            });
          }
        }
      } catch (err) {
        try { fs.rmSync(partPath, { force: true }); } catch {}
        result = { ok: false, code: transfer.canceled ? 'E_CANCELED' : err.code || 'E_INTERNAL', msg: err.message };
      } finally {
        this.pendingTransfers.delete(transferId);
        this.power.release();
      }
      this._sendEvent('file.result', { transferId, elapsedMs: Date.now() - startedAt, ...result });
      this.auditLog(`file.pull ${transferId} ok=${result.ok} ${result.finalPath || result.code || ''}`);
    })();
    return { accepted: true, transferId };
  }

  async _filePush(data) {
    this._assertNotPaused('文件');
    const transferId = String(data.transferId || '');
    const url = String(data.url || '');
    if (!transferId || !url) {
      const err = new Error('缺少 transferId 或 url');
      err.code = 'E_INTERNAL';
      throw err;
    }
    if (this.pendingTransfers.size >= this.profile.maxConcurrentTransfers) {
      const err = new Error('超出单设备最大并发传输数');
      err.code = 'E_LIMIT';
      throw err;
    }
    const srcPath = this.pathGuard.validateAndResolve(data.srcPath || '', false);
    if (!fs.existsSync(srcPath)) {
      const err = new Error(`文件不存在: ${srcPath}`);
      err.code = 'E_NOFILE';
      throw err;
    }
    const stat = fs.statSync(srcPath);
    const sha256 = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(srcPath)
        .on('data', (c) => h.update(c))
        .on('end', () => resolve(h.digest('hex')))
        .on('error', reject);
    });
    const transfer = { canceled: false };
    this.pendingTransfers.set(transferId, transfer);
    this.power.acquire();
    const startedAt = Date.now();
    (async () => {
      let result;
      try {
        let last = 0;
        await uploadFile({
          url,
          srcPath,
          certSha256: this.profile.certSha256,
          onProgress: (done, total) => {
            const now = Date.now();
            if (now - last >= 500) {
              last = now;
              this._sendEvent('file.progress', { transferId, bytesDone: done, bytesTotal: total });
            }
          },
        });
        if (transfer.canceled) result = { ok: false, code: 'E_CANCELED', msg: '传输已取消' };
        else {
          result = { ok: true, size: stat.size, sha256 };
          this.cache.append({
            kind: 'file',
            direction: 'outbound',
            deviceId: this.profile.deviceId,
            deviceLabel: this.profile.label,
            filename: path.basename(srcPath),
            size: stat.size,
            sha256,
            srcPath,
          });
        }
      } catch (err) {
        result = { ok: false, code: transfer.canceled ? 'E_CANCELED' : err.code || 'E_INTERNAL', msg: err.message };
      } finally {
        this.pendingTransfers.delete(transferId);
        this.power.release();
      }
      this._sendEvent('file.result', { transferId, elapsedMs: Date.now() - startedAt, ...result });
      this.auditLog(`file.push ${transferId} ok=${result.ok} ${result.code || ''}`);
    })();
    return { accepted: true, transferId, size: stat.size, mtime: stat.mtimeMs };
  }

  _fileMove(data) {
    const rawFrom = String(data.from || '');
    if (!rawFrom) {
      const err = new Error('缺少 from');
      err.code = 'E_INTERNAL';
      throw err;
    }
    const from = this.pathGuard.validateAndResolve(rawFrom, false);
    if (!fs.existsSync(from)) {
      const err = new Error(`源文件不存在: ${from}`);
      err.code = 'E_NOFILE';
      throw err;
    }
    if (data.deleteOnly) {
      const size = fs.statSync(from).size;
      fs.rmSync(from, { force: true });
      return { deleted: from, size };
    }
    let to = this.pathGuard.validateAndResolve(String(data.to || ''), false);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    to = resolveConflictTarget(to, data.conflict || 'rename');
    fs.renameSync(from, to);
    return { from, finalPath: to, size: fs.statSync(to).size };
  }

  _fileCancel(data) {
    const t = this.pendingTransfers.get(String(data.transferId || ''));
    if (t) t.canceled = true;
    return { canceled: !!t, transferId: data.transferId || '' };
  }

  // ---------------------------------------------------------------- 执行

  _execRun(msg) {
    const data = msg.data || {};
    return this._runExec({ id: msg.id, ...data });
  }

  /**
   * 启动子进程并捕获输出（exec 与 app 共用的执行内核）。
   * 超时杀整个进程组；输出按 MAX_CAPTURE_BYTES 截断；返回结果与开始时间。
   */
  async _captureProcess({ bin, args, cwd, env, timeout, rpcId }) {
    const startedAt = Date.now();
    this.power.acquire();
    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, args, {
          cwd,
          // Windows 上 detached=true 会让 PowerShell 的 stdout 丢失（实测 Node 22/24），
          // 且 process.kill(-pid) 在 Windows 本来就无效；改用 taskkill /T 杀进程树。
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        });
      } catch (err) {
        resolve({ exitCode: -1, stdout: '', stderr: err.message, timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0 });
        return;
      }
      this.runningExecs.set(rpcId, child);
      const out = [];
      const errOut = [];
      let outBytes = 0;
      let errBytes = 0;
      let outTrunc = false;
      let errTrunc = false;
      child.stdout.on('data', (chunk) => {
        outBytes += chunk.length;
        if (outBytes <= MAX_CAPTURE_BYTES) out.push(chunk);
        else outTrunc = true;
      });
      child.stderr.on('data', (chunk) => {
        errBytes += chunk.length;
        if (errBytes <= MAX_CAPTURE_BYTES) errOut.push(chunk);
        else errTrunc = true;
      });
      let timedOut = false;
      let settled = false;
      let forceTimer = null;
      const finish = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(forceTimer);
        this.runningExecs.delete(rpcId);
        resolve(r);
      };
      const killTree = () => {
        if (process.platform === 'win32') {
          // Windows 没有进程组信号：用 taskkill /T 杀整棵进程树（含 PowerShell 派生的子进程）
          try {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          } catch {
            try { child.kill(); } catch {}
          }
          return;
        }
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        forceTimer = setTimeout(() => {
          finish({
            exitCode: -1,
            stdout: decodeBuffer(Buffer.concat(out)),
            stderr: decodeBuffer(Buffer.concat(errOut)) || '',
            timedOut: true,
            stdoutTruncated: outTrunc,
            stderrTruncated: errTrunc,
            stdoutBytes: outBytes,
            stderrBytes: errBytes,
          });
        }, 2000);
        if (forceTimer.unref) forceTimer.unref();
      }, timeout);
      child.on('error', (err) => {
        finish({ exitCode: -1, stdout: Buffer.concat(out).toString('utf8'), stderr: err.message, timedOut, stdoutTruncated: outTrunc, stderrTruncated: errTrunc, stdoutBytes: outBytes, stderrBytes: errBytes });
      });
      child.on('close', (code, signal) => {
        finish({
          exitCode: timedOut ? -1 : code === null ? -1 : code,
          stdout: decodeBuffer(Buffer.concat(out)),
          stderr: decodeBuffer(Buffer.concat(errOut)),
          timedOut,
          signal: signal || null,
          stdoutTruncated: outTrunc,
          stderrTruncated: errTrunc,
          stdoutBytes: outBytes,
          stderrBytes: errBytes,
        });
      });
    });
    this.power.release();
    return { result, startedAt };
  }

  async _runExec({ id, shell, script, timeoutMs = 30000, workDir = '' }) {
    if (this.presence !== 'available') {
      this._sendErr(id, 'E_UNAVAILABLE', '本机当前为「仅收发」模式，未开启允许执行命令');
      return;
    }
    const normalized = SHELL_ALIASES[String(shell || '').toLowerCase()] || (process.platform === 'win32' ? 'powershell' : 'bash');
    const execDir = path.join(this.profile.logsDir, 'exec');
    fs.mkdirSync(execDir, { recursive: true });
    this._pruneExecDir(execDir);
    const ext = normalized === 'cmd' ? '.bat' : normalized === 'powershell' ? '.ps1' : '.sh';
    const scriptPath = path.join(execDir, `exec-${nowIsoStamp()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
    fs.writeFileSync(scriptPath, String(script ?? ''), { encoding: 'utf8', mode: 0o700 });

    let bin = normalized;
    let args = [scriptPath];
    if (normalized === 'powershell') {
      bin = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
    } else if (normalized === 'cmd') {
      bin = process.platform === 'win32' ? 'cmd.exe' : 'sh';
      args = process.platform === 'win32' ? ['/c', scriptPath] : [scriptPath];
    }
    const cwd = workDir ? this.pathGuard.validateAndResolve(workDir, true) : execDir;
    const timeout = Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 600000);
    const { result, startedAt } = await this._captureProcess({
      bin,
      args,
      cwd: fs.existsSync(cwd) ? cwd : execDir,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', LANG: process.env.LANG || 'en_US.UTF-8' },
      timeout,
      rpcId: id,
    });

    const payload = {
      shell: normalized,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
      timedOut: !!result.timedOut,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      scriptPath,
      stdoutBytes: result.stdoutBytes || 0,
      stderrBytes: result.stderrBytes || 0,
      stdoutTruncated: !!result.stdoutTruncated,
      stderrTruncated: !!result.stderrTruncated,
    };
    this.cache.append({
      kind: 'exec',
      direction: 'outbound',
      deviceId: this.profile.deviceId,
      deviceLabel: this.profile.label,
      shell: normalized,
      script: String(script ?? '').slice(0, 8000),
      exitCode: payload.exitCode,
      durationMs: payload.durationMs,
      stdout: payload.stdout.slice(0, 8000),
      stderr: payload.stderr.slice(0, 8000),
    });
    this._sendOk(id, payload);
    this.auditLog(`exec.run shell=${normalized} exit=${payload.exitCode} ${payload.durationMs}ms`);
  }

  /** apps.refresh：免重连重扫本机小程序目录并返回最新清单 */
  _appsRefresh() {
    const { apps, invalid } = this.pluginManager.getPublicList();
    this.log.info(
      `小程序清单已刷新：${apps.length} 个可用${invalid.length ? `，${invalid.length} 个无效` : ''}（目录 ${this.profile.appsDir}）`
    );
    return { apps, invalid };
  }

  /** app.install：从服务端一次性 bundleUrl 拉包、验 SHA-256、原子安装并更新 plugins.json */
  async _appInstall(data) {
    const res = await this.pluginManager.installFromBundle({
      pluginId: data?.pluginId,
      expectedSha256: data?.expectedSha256,
      bundleUrl: data?.bundleUrl,
      certSha256: this.profile.certSha256,
    });
    this.auditLog(`app.install id=${data?.pluginId} ver=${res.plugin?.version || ''}`);
    return res;
  }

  /** app.setState：启用或停用本机插件 */
  _appSetState(data) {
    if (!data?.enabled && data?.pluginId) {
      this.pluginHost.closeByAppId(data.pluginId, 'plugin disabled');
    }
    const res = this.pluginManager.setEnabled(data?.pluginId, !!data?.enabled);
    this.auditLog(`app.state id=${data?.pluginId} enabled=${!!data?.enabled}`);
    return res;
  }

  /** app.uninstall：干净卸载本机插件 */
  _appUninstall(data) {
    if (data?.pluginId) {
      this.pluginHost.closeByAppId(data.pluginId, 'plugin uninstalled');
    }
    const res = this.pluginManager.uninstall(data?.pluginId);
    this.auditLog(`app.uninstall id=${data?.pluginId}`);
    return res;
  }

  /** plugin.session.open：拉起独立隔离 Worker 进程建立双向流/信令会话 */
  async _pluginSessionOpen(data) {
    if (this.presence !== 'available') {
      const err = new Error('本机当前为「仅收发」模式，未开启允许执行');
      err.code = 'E_UNAVAILABLE';
      throw err;
    }
    const appId = String(data?.appId || '');
    const { apps } = this.pluginManager.scan();
    const app = apps.find((a) => a.id === appId);
    if (!app) {
      const err = new Error(`本机未安装该插件: ${appId}`);
      err.code = 'E_NOT_FOUND';
      throw err;
    }
    if (app.enabled === false) {
      const err = new Error(`插件 ${appId} 已被本机停用`);
      err.code = 'E_DENY';
      throw err;
    }
    const opened = await this.pluginHost.openSession({
      sessionId: String(data?.sessionId || ''),
      app,
      params: data?.params || {},
    });
    this.auditLog(`plugin.session.open id=${appId} sid=${opened.sessionId} pid=${opened.pid}`);
    return opened;
  }

  /**
   * 扫描本次运行独占的产物目录并上传首个最新普通文件（Phase 1）：
   * - 用 lstatSync 严格拒绝符号链接与目录穿越，绝不外泄本机任意文件；
   * - 体积上限取 manifest 与服务端下发值的较小值；
   * - 无论成功失败，调用方负责在 finally 清理 artifactDir。
   */
  async _collectAndUploadArtifact(artifactDir, artifactUpload, maxBytes) {
    let entries;
    try {
      entries = fs.readdirSync(artifactDir);
    } catch {
      return { artifact: null, artifactError: null };
    }
    let best = null;
    for (const name of entries) {
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue;
      const full = path.join(artifactDir, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        return { artifact: null, artifactError: { code: 'E_DENY', msg: '拒绝上传符号链接产物' } };
      }
      if (!st.isFile() || st.size <= 0) continue;
      if (!best || st.mtimeMs >= best.mtimeMs) {
        best = { name, full, size: st.size, mtimeMs: st.mtimeMs };
      }
    }
    if (!best) return { artifact: null, artifactError: null };
    if (best.size > maxBytes) {
      return {
        artifact: null,
        artifactError: { code: 'E_LIMIT', msg: `产物超出体积上限（${best.size} > ${maxBytes} 字节）` },
      };
    }
    const sha256 = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(best.full)
        .on('data', (c) => h.update(c))
        .on('end', () => resolve(h.digest('hex')))
        .on('error', reject);
    });
    const rawUrl = String(artifactUpload.url || '');
    const uploadUrl = rawUrl.startsWith('/')
      ? `${String(this.profile.baseUrl || '').replace(/\/+$/, '')}${rawUrl}`
      : rawUrl;
    try {
      await uploadFile({
        url: uploadUrl,
        srcPath: best.full,
        certSha256: this.profile.certSha256,
        sha256,
      });
      return {
        artifact: {
          transferId: artifactUpload.transferId,
          filename: best.name,
          size: best.size,
          sha256,
        },
        artifactError: null,
      };
    } catch (err) {
      return {
        artifact: null,
        artifactError: { code: err.code || 'E_TRANSFER', msg: `产物上传失败: ${err.message}` },
      };
    }
  }

  /** 上报本机已注册的小程序清单（设备上线后调用一次）。 */
  reportApps() {
    try {
      const { apps, invalid } = this.pluginManager.getPublicList();
      this._send({
        v: 1,
        id: `evt-${crypto.randomBytes(5).toString('hex')}`,
        type: 'apps.list',
        ts: Date.now(),
        data: { apps, invalid },
      });
      this.log.info(
        `小程序清单已上报：${apps.length} 个可用${invalid.length ? `，${invalid.length} 个无效` : ''}（目录 ${this.profile.appsDir}）`
      );
    } catch (err) {
      // 清单是辅数据：上报失败不影响主流程，下次上线再试
      this.log.warn(`上报小程序清单失败: ${err.message}`);
    }
  }

  /** 解释器与参数：按脚本扩展名选，参数只走环境变量，绝不拼接命令行。 */
  _appLauncher(runPath) {
    const ext = path.extname(runPath).toLowerCase();
    if (ext === '.ps1') {
      return {
        bin: process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runPath],
      };
    }
    if (ext === '.bat' || ext === '.cmd') {
      return process.platform === 'win32'
        ? { bin: 'cmd.exe', args: ['/c', runPath] }
        : { bin: 'sh', args: [runPath] };
    }
    return { bin: 'sh', args: [runPath] };
  }

  async _runApp(msg) {
    const appId = String(msg.data?.appId || '');
    const inputParams = msg.data?.params || {};
    if (this.presence !== 'available') {
      this._sendErr(msg.id, 'E_UNAVAILABLE', '本机当前为「仅收发」模式，未开启允许执行命令');
      return;
    }
    // 每次都重新扫描：设备主人删掉目录或停用后，下一次调用立即失效
    const { apps } = this.pluginManager.scan();
    const app = apps.find((a) => a.id === appId);
    if (!app) {
      this._sendErr(msg.id, 'E_NOT_FOUND', `本机没有这个已注册的小程序: ${appId}`);
      return;
    }
    if (app.enabled === false) {
      this._sendErr(msg.id, 'E_DENY', `小程序 ${appId} 已被本机停用`);
      return;
    }
    const prepared = prepareRun(app, inputParams);
    if (!prepared.ok) {
      this._sendErr(msg.id, prepared.code, prepared.msg);
      return;
    }
    const { bin, args } = this._appLauncher(app.runPath);
    const declaredMs = Math.min(Math.max(Number(app.timeoutSec) || 300, 1), 3600) * 1000;
    const askedMs = Number(msg.data?.timeoutMs);
    const timeout = Number.isFinite(askedMs) && askedMs > 0 ? Math.min(Math.max(askedMs, 1000), declaredMs) : declaredMs;

    const artifactUpload = msg.data?.artifactUpload;
    const canUploadArtifact = !!(
      app.artifacts?.enabled &&
      artifactUpload &&
      typeof artifactUpload.url === 'string' &&
      artifactUpload.url &&
      artifactUpload.transferId
    );
    const artifactMaxBytes = canUploadArtifact
      ? Math.min(
          Number(app.artifacts.maxBytes) || 20 * 1024 * 1024,
          Number(artifactUpload.maxBytes) || 20 * 1024 * 1024
        )
      : 0;
    const artifactDir = canUploadArtifact ? fs.mkdtempSync(path.join(os.tmpdir(), 'anydoor-art-')) : null;

    let result;
    let startedAt;
    let artifact = null;
    let artifactError = null;
    try {
      const env = {
        ...process.env,
        ...prepared.env,
        PYTHONIOENCODING: 'utf-8',
        LANG: process.env.LANG || 'en_US.UTF-8',
      };
      if (artifactDir) {
        env.LL_ARTIFACT_DIR = artifactDir;
        env.LL_ARTIFACT_MAX_BYTES = String(artifactMaxBytes);
      }
      ({ result, startedAt } = await this._captureProcess({
        bin,
        args,
        cwd: app.dirPath,
        env,
        timeout,
        rpcId: msg.id,
      }));
      if (artifactDir && result.exitCode === 0 && !result.timedOut) {
        const up = await this._collectAndUploadArtifact(artifactDir, artifactUpload, artifactMaxBytes);
        artifact = up.artifact;
        artifactError = up.artifactError;
      }
    } finally {
      if (artifactDir) {
        try { fs.rmSync(artifactDir, { recursive: true, force: true }); } catch {}
      }
    }

    const payload = {
      appId,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
      timedOut: !!result.timedOut,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      stdoutBytes: result.stdoutBytes || 0,
      stderrBytes: result.stderrBytes || 0,
      stdoutTruncated: !!result.stdoutTruncated,
      stderrTruncated: !!result.stderrTruncated,
      paramsEcho: prepared.echo,
    };
    if (artifact) payload.artifact = artifact;
    if (artifactError) payload.artifactError = artifactError;
    this.cache.append({
      kind: 'exec',
      direction: 'outbound',
      deviceId: this.profile.deviceId,
      deviceLabel: this.profile.label,
      shell: 'app',
      script: `[app] ${app.name} (${appId})`,
      exitCode: payload.exitCode,
      durationMs: payload.durationMs,
      stdout: payload.stdout.slice(0, 8000),
      stderr: payload.stderr.slice(0, 8000),
    });
    this._sendOk(msg.id, payload);
    this.auditLog(`app.run id=${appId} exit=${payload.exitCode} ${payload.durationMs}ms`);
  }

  _pruneExecDir(execDir) {
    try {
      const files = fs.readdirSync(execDir).filter((f) => f.startsWith('exec-'));
      if (files.length <= 200) return;
      files
        .map((f) => ({ f, t: fs.statSync(path.join(execDir, f)).mtimeMs }))
        .sort((a, b) => a.t - b.t)
        .slice(0, files.length - 200)
        .forEach(({ f }) => {
          try { fs.rmSync(path.join(execDir, f), { force: true }); } catch {}
        });
    } catch {
      // ignore
    }
  }

  /** exec.kill：按 rpc id 杀进程组 */
  execKill(id) {
    const child = this.runningExecs.get(String(id || ''));
    if (!child) return false;
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    return true;
  }

  // ---------------------------------------------------------------- 存储

  _dirStats(dir) {
    let bytes = 0;
    let files = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isDirectory()) {
          const sub = this._dirStats(full);
          bytes += sub.bytes;
          files += sub.files;
        } else {
          bytes += st.size;
          files += 1;
        }
      }
    } catch {
      // 目录不可读
    }
    return { bytes, files };
  }

  _storageStat() {
    const inbox = this._dirStats(this.profile.inboxDir);
    const guests = this._dirStats(path.join(this.profile.inboxDir, 'guests'));
    const logs = this._dirStats(this.profile.logsDir);
    let driveFreeBytes = 0;
    let driveTotalBytes = 0;
    try {
      const st = fs.statfsSync(this.profile.inboxDir);
      driveTotalBytes = Number(st.blocks) * Number(st.bsize);
      driveFreeBytes = Number(st.bavail) * Number(st.bsize);
    } catch {
      // ignore
    }
    return {
      inbox,
      guests,
      logs,
      totalBytes: inbox.bytes + guests.bytes + logs.bytes,
      driveFreeBytes,
      driveTotalBytes,
    };
  }

  _storageClean(data) {
    const scope = String(data.scope || '');
    let deletedFiles = 0;
    let freedBytes = 0;
    let skippedFiles = 0;
    const removeFile = (full) => {
      try {
        const st = fs.statSync(full);
        fs.rmSync(full, { force: true });
        deletedFiles += 1;
        freedBytes += st.size;
      } catch {
        skippedFiles += 1;
      }
    };
    if (scope === 'file') {
      const full = this.pathGuard.validateAndResolve(String(data.path || ''), false);
      removeFile(full);
      return { deletedFiles, freedBytes, skippedFiles };
    }
    if (scope === 'guests' || scope === 'inbox') {
      const dir = scope === 'guests' ? path.join(this.profile.inboxDir, 'guests') : this.profile.inboxDir;
      const walk = (d) => {
        let names = [];
        try { names = fs.readdirSync(d); } catch { return; }
        for (const name of names) {
          const full = path.join(d, name);
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          if (st.isDirectory()) {
            walk(full);
            continue;
          }
          if (name.startsWith('.part.')) { skippedFiles += 1; continue; }
          if (scope === 'inbox' && name === '.inbox-latest.txt') continue;
          removeFile(full);
        }
      };
      walk(dir);
      return { deletedFiles, freedBytes, skippedFiles };
    }
    const err = new Error('scope 只能是 file / guests / inbox');
    err.code = 'E_INTERNAL';
    throw err;
  }

  // ---------------------------------------------------------------- WoL

  async _wolSend(data) {
    const result = await sendWol({
      mac: data.mac,
      macAddresses: data.macAddresses || [],
      broadcastIp: data.broadcastIp || '255.255.255.255',
      port: data.port || 9,
    });
    this.log.info(`wol.send → ${result.mac} targets=${result.targets.join('|')} port=${result.port}`);
    return result;
  }

  // ---------------------------------------------------------------- inbox 监听

  _startInboxWatcher() {
    try {
      this.inboxWatcher = fs.watch(this.profile.inboxDir, { persistent: false }, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (name.startsWith('.part.') || name === '.inbox-latest.txt' || /^text-.*\.txt$/.test(name)) return;
        this.inboxPending.add(name);
        if (this.inboxTimer) clearTimeout(this.inboxTimer);
        this.inboxTimer = setTimeout(() => this._flushInbox(), 800);
        if (this.inboxTimer.unref) this.inboxTimer.unref();
      });
      this.inboxWatcher.on('error', () => {});
    } catch (err) {
      this.log.warn(`inbox 监听失败（不影响主流程）: ${err.message}`);
    }
  }

  _flushInbox() {
    const names = Array.from(this.inboxPending);
    this.inboxPending.clear();
    const files = [];
    for (const name of names) {
      // 自己刚拉取落盘的文件不再上报（否则同一次传输会出现「上传完成」+「收到文件」两条）
      // 记录含 size：同名但大小不同（用户后来自己又放了同名文件）不会误拦；窗口 60s。
      // 服务端另有按传输记录的兜底去重，这里漏拦也不会造成回显。
      const wrote = this.selfWritten.get(name);
      const full = path.join(this.profile.inboxDir, name);
      let st = null;
      try {
        st = fs.statSync(full);
      } catch {
        // 文件可能已被移走
      }
      if (wrote && Date.now() - wrote.at < 60000 && (!wrote.size || !st || wrote.size === st.size)) {
        this.selfWritten.delete(name);
        continue;
      }
      if (!st || !st.isFile()) continue;
      files.push({ name, size: st.size, mtime: st.mtimeMs, modifiedAt: st.mtimeMs, path: full });
    }
    if (files.length && this.connected) {
      this._sendEvent('inbox.inbound', { files });
      for (const f of files) {
        this.cache.append({
          kind: 'file',
          direction: 'inbound',
          deviceId: this.profile.deviceId,
          deviceLabel: this.profile.label,
          filename: f.name,
          size: f.size,
          finalPath: f.path,
        });
      }
    }
  }

  // ---------------------------------------------------------------- 本机管理接口（127.0.0.1 + X-Web-Login-Key）

  _resolveLocalInputPath(raw) {
    let s = expandHome(String(raw || '').trim());
    if (!s) return '';
    if (process.platform === 'win32') {
      s = s.replace(/%([^%]+)%/g, (m, name) => process.env[name] || process.env[name.toUpperCase()] || m);
    }
    if (!path.isAbsolute(s)) {
      const err = new Error(`目录必须是绝对路径：${raw}`);
      err.status = 400;
      throw err;
    }
    const resolved = path.resolve(s);
    if (resolved === path.parse(resolved).root) return resolved;
    return resolved.replace(/[\\/]+$/, '') || resolved;
  }

  /**
   * 系统关键目录黑名单：本机目录设置接口可以"授权"任意目录，
   * 但绝不能把 inboxDir / allowedRoots 指到系统目录——那等于把整台机器的
   * /etc、C:\Windows 通过 file.* 协议开放给对端。
   * 不拦"浏览"（目录选择器需要看全盘），只拦"设为共享根 / 在里头建目录"。
   */
  static SYSTEM_DIR_BLACKLIST = [
    '/bin', '/sbin', '/usr', '/etc', '/var', '/dev', '/proc', '/sys', '/boot', '/root',
    '/System', '/Library', '/private/etc', '/private/var', '/private/var/root', '/Applications',
  ];

  static WIN_SYSTEM_PREFIXES = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\programdata',
    'c:\\system volume information',
    'c:\\$recycle.bin',
  ];

  static SENSITIVE_HOME_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker'];

  _normalizeForCompare(p) {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }

  /** true = 该路径是系统关键目录或敏感目录，禁止作为共享根 */
  _isProtectedLocalPath(p) {
    const norm = this._normalizeForCompare(p);
    const sep = process.platform === 'win32' ? '\\' : '/';
    const isWin = process.platform === 'win32';
    // 根目录单独判等：把它放进黑名单列表会让 under('/') 命中所有绝对路径
    const root = isWin ? norm.slice(0, 3) : '/';
    if (norm === path.parse(norm).root) return true;
    const under = (base) => {
      const b = this._normalizeForCompare(base);
      if (b === root) return norm === b;
      return norm === b || norm.startsWith(b.endsWith(sep) ? b : b + sep);
    };
    for (const sys of this.constructor.SYSTEM_DIR_BLACKLIST) {
      if (under(sys)) return true;
    }
    for (const pre of this.constructor.WIN_SYSTEM_PREFIXES) {
      if (norm === pre || norm.startsWith(pre.endsWith('\\') ? pre : pre + '\\')) return true;
    }
    const home = os.homedir();
    for (const rel of this.constructor.SENSITIVE_HOME_DIRS) {
      if (under(path.join(home, rel))) return true;
    }
    return false;
  }

  _assertSafeLocalPath(p, what) {
    if (!this._isProtectedLocalPath(p)) return;
    const err = new Error(`${what}不能是系统目录或敏感目录：${p}`);
    err.status = 403;
    err.code = 'E_PROTECTED_PATH';
    throw err;
  }

  _listQuickLocalRoots() {
    const candidates = [];
    const seen = new Set();
    const push = (label, dirPath) => {
      if (!dirPath) return;
      const full = path.resolve(dirPath);
      const key = process.platform === 'win32' ? full.toLowerCase() : full;
      if (seen.has(key)) return;
      try {
        if (!fs.statSync(full).isDirectory()) return;
      } catch {
        return;
      }
      seen.add(key);
      candidates.push({ name: label, path: full });
    };
    const home = os.homedir();
    push('当前收件箱', this.profile.inboxDir);
    push('用户主目录', home);
    push('桌面 (Desktop)', path.join(home, 'Desktop'));
    push('下载 (Downloads)', path.join(home, 'Downloads'));
    push('文档 (Documents)', path.join(home, 'Documents'));
    if (process.platform === 'win32') {
      if (process.env.LOCALAPPDATA) push('LocalAppData', process.env.LOCALAPPDATA);
      for (let c = 67; c <= 90; c++) {
        const drive = `${String.fromCharCode(c)}:\\`;
        push(drive, drive);
      }
    } else {
      push('根目录 /', '/');
      try {
        if (fs.existsSync('/Volumes')) {
          for (const vol of fs.readdirSync('/Volumes')) {
            push(`卷 ${vol}`, path.join('/Volumes', vol));
          }
        }
      } catch {
        // ignore
      }
    }
    return candidates;
  }

  _persistLocalDirs(inboxDir, allowedRoots) {
    if (!this.configPath || !fs.existsSync(this.configPath)) return false;
    const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    if (raw.profiles && typeof raw.profiles === 'object') {
      if (!raw.profiles[this.name]) return false;
      raw.profiles[this.name].inboxDir = inboxDir;
      raw.profiles[this.name].allowedRoots = allowedRoots;
    } else {
      raw.inboxDir = inboxDir;
      raw.allowedRoots = allowedRoots;
    }
    fs.writeFileSync(this.configPath, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    this._rootsCache = null; // 白名单/收件箱变了，浏览起点立即重算
    return true;
  }

  async _handleLocalApi(pathname, method, body = {}) {
    if (pathname === '/local/config' && method === 'GET') {
      const installDir = this.configPath ? path.dirname(path.dirname(this.configPath)) : '';
      return {
        status: 200,
        body: {
          ok: true,
          profile: this.name,
          platform: this.profile.platform,
          configPath: this.configPath,
          installDir,
          inboxDir: this.profile.inboxDir,
          allowedRoots: this.profile.allowedRoots,
          logsDir: this.profile.logsDir,
        },
      };
    }

    if (pathname === '/local/list-dirs' && method === 'POST') {
      const reqPath = String(body.path || '').trim();
      if (!reqPath) {
        const dirs = this._listQuickLocalRoots();
        return { status: 200, body: { ok: true, current: '', parent: '', dirs } };
      }
      const target = this._resolveLocalInputPath(reqPath);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        const err = new Error(`目录不存在: ${target}`);
        err.status = 404;
        throw err;
      }
      const entries = fs.readdirSync(target, { withFileTypes: true });
      const dirs = [];
      for (const ent of entries) {
        const full = path.join(target, ent.name);
        let isDir = ent.isDirectory();
        if (!isDir && ent.isSymbolicLink()) {
          try {
            isDir = fs.statSync(full).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir) dirs.push({ name: ent.name, path: full });
      }
      dirs.sort((a, b) => {
        const ad = a.name.startsWith('.') ? 1 : 0;
        const bd = b.name.startsWith('.') ? 1 : 0;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
      const parentRaw = path.dirname(target);
      const parent = parentRaw && parentRaw !== target ? parentRaw : '';
      return { status: 200, body: { ok: true, current: target, parent, dirs: dirs.slice(0, 400) } };
    }

    if (pathname === '/local/mkdir' && method === 'POST') {
      const target = this._resolveLocalInputPath(body.path);
      if (!target) {
        const err = new Error('请填写要创建的目录路径');
        err.status = 400;
        throw err;
      }
      // 允许在系统目录里建文件夹没有正当理由，直接拦掉
      this._assertSafeLocalPath(target, '新建目录位置');
      fs.mkdirSync(target, { recursive: true });
      return { status: 200, body: { ok: true, path: target } };
    }

    if (pathname === '/local/config' && method === 'POST') {
      const prevInbox = this.profile.inboxDir;
      const nextInbox = this._resolveLocalInputPath(body.inboxDir || prevInbox);
      if (!nextInbox) {
        const err = new Error('接收目录不能为空');
        err.status = 400;
        throw err;
      }
      // 越界防护：inboxDir 与所有新 shared root 都不得是系统/敏感目录
      this._assertSafeLocalPath(nextInbox, '接收目录');
      const rawRoots = Array.isArray(body.allowedRoots) ? body.allowedRoots : this.profile.allowedRoots;
      const nextRoots = [];
      const seen = new Set();
      const addRoot = (r) => {
        const resolved = this._resolveLocalInputPath(r);
        if (!resolved) return;
        this._assertSafeLocalPath(resolved, '共享目录');
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) return;
        seen.add(key);
        nextRoots.push(resolved);
      };
      addRoot(nextInbox);
      for (const r of rawRoots) addRoot(r);
      if (body.keepOldInbox !== false && prevInbox) addRoot(prevInbox);
      if (this.profile.logsDir) addRoot(this.profile.logsDir);

      fs.mkdirSync(nextInbox, { recursive: true });
      this.profile.inboxDir = nextInbox;
      this.profile.allowedRoots = nextRoots;
      this.pathGuard = new PathGuard(nextInbox, nextRoots);
      this._rootsCache = null; // 目录刚换，浏览起点缓存立即失效
      try {
        this.inboxWatcher?.close();
      } catch {}
      this.inboxWatcher = null;
      this._startInboxWatcher();
      const persisted = this._persistLocalDirs(nextInbox, nextRoots);
      this.log.info(`本机目录已更新 (persisted=${persisted}): inboxDir=${nextInbox}, allowedRoots=${JSON.stringify(nextRoots)}`);
      return {
        status: 200,
        body: {
          ok: true,
          persisted,
          inboxDir: nextInbox,
          allowedRoots: nextRoots,
          logsDir: this.profile.logsDir,
        },
      };
    }

    const err = new Error(`不支持的本机接口: ${method} ${pathname}`);
    err.status = 404;
    throw err;
  }
}
