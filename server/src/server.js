import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import express from 'express';
import { loadConfig, SERVER_ROOT } from './config.js';
import { AuditLogger } from './audit.js';
import { AuthManager, parseCookies, sha256Hex } from './auth.js';
import { DeviceHub, normalizeIp } from './deviceHub.js';
import { TransferManager } from './transferManager.js';
import { MessageStore } from './messageStore.js';
import { nameFromSeed, randomName, looksLikeHostname, avatarFor, rotateAvatar } from './names.js';
import {
  assertSkillSourceReady,
  buildSkillInstallPs1,
  buildSkillInstallSh,
  buildSkillOneLiners,
  readSkillRaw,
  buildSkillZip,
} from './skillPackager.js';
import {
  buildAgentInstallZip,
  buildOnlineInstallPs1,
  buildSingleFileCmd,
  getAgentExePath,
  renderInstallPageHtml,
} from './agentPackager.js';

export function createServerApp(configPathArg) {
  const config = loadConfig(configPathArg);
  const audit = new AuditLogger(config.storage.logsDir);
  const auth = new AuthManager(config);
  const hub = new DeviceHub(config, auth, audit);
  const transfers = new TransferManager(config, hub, audit);
  const messageStore = new MessageStore(config);

  // 消息 -> SSE（聊天视图实时滑动）
  const pushMessage = (rec) => {
    if (!rec) return;
    broadcastSse('device.message', rec);
    return rec;
  };
  const pushMessageUpdate = (rec) => {
    if (!rec) return;
    broadcastSse('device.message.update', rec);
    return rec;
  };

  // 服务端交互数据占用缓存（10 秒，传 refresh=1 强制刷新；清理操作后自动失效）
  const storageStatsCache = { at: 0, data: null };
  const invalidateStorageCache = () => {
    storageStatsCache.at = 0;
    storageStatsCache.data = null;
  };

  const auditLogStats = () => {
    let bytes = 0;
    let files = 0;
    try {
      for (const name of fs.readdirSync(config.storage.logsDir)) {
        if (!/^audit-.*\.jsonl$/.test(name)) continue;
        const full = path.join(config.storage.logsDir, name);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files += 1;
        bytes += st.size;
      }
    } catch {
      // 日志目录不可读时保持 0
    }
    // 审计日志为合规保留，仅展示占用，严禁一键清理
    return { bytes, files, readonly: true };
  };

  const diskStats = () => {
    try {
      const st = fs.statfsSync(config.storage.stagingDir);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
    } catch {
      return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
    }
  };

  /** 服务端全局交互数据占用（staging / messages / transfers 历史 / audit / 磁盘） */
  const collectServerStorageStats = () => {
    const msgStats = messageStore.stats();
    const tStats = transfers.getStorageStats();
    const auditStats = auditLogStats();
    return {
      ok: true,
      time: Date.now(),
      staging: {
        totalBytes: tStats.stagingTotalBytes,
        fileCount: tStats.stagingFileCount,
        activeBytes: tStats.stagingActiveBytes,
        activeCount: tStats.stagingActiveCount,
        reclaimableBytes: tStats.stagingReclaimableBytes,
        reclaimableCount: tStats.stagingReclaimableCount,
      },
      messages: {
        fileBytes: msgStats.fileBytes,
        totalCount: msgStats.totalCount,
        estimatedActiveBytes: msgStats.estimatedActiveBytes,
        reclaimableBytes: msgStats.reclaimableBytes,
        byDevice: msgStats.byDevice,
      },
      transfersHistory: { bytes: tStats.historyFileBytes },
      auditLogs: auditStats,
      totalInteractiveBytes:
        tStats.stagingTotalBytes + msgStats.fileBytes + tStats.historyFileBytes,
      disk: diskStats(),
    };
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // SSE 连接集合
  const sseClients = new Map(); // res -> { auth }
  const broadcastSse = (event, payload) => {
    const isMessageEvent = event === 'device.message' || event === 'device.message.update';
    for (const [res, client] of sseClients) {
      try {
        if (isMessageEvent) {
          const view = visibleMessageFor(client && client.auth, payload);
          if (!view) continue;
          res.write(`event: ${event}\ndata: ${JSON.stringify(view)}\n\n`);
        } else {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  };

  /** 访客只能看到：别人的文本气泡 + 自己发送的消息（不含 finalPath / exec / 他人文件） */
  const visibleMessageFor = (viewer, msg) => {
    if (!msg) return null;
    const isGuestViewer = !!(viewer && viewer.guestId);
    if (!isGuestViewer) return msg;
    if (msg.sender && msg.sender.id === `guest:${viewer.guestId}`) {
      // 自己的消息：去掉服务端绝对路径
      return { ...msg, data: { ...(msg.data || {}), finalPath: undefined, scriptPath: undefined } };
    }
    if (msg.kind === 'text' && msg.visibility !== 'self') {
      return { ...msg, data: { ...(msg.data || {}), savedPath: undefined } };
    }
    return null;
  };

  /** 当前请求者发送者的快照（写进消息，人走了历史仍在） */
  const senderSnapshot = (authInfo, deviceLabel) => {
    if (authInfo.guestId) {
      const gname = authInfo.displayName || nameFromSeed(`guest:${authInfo.guestId}`);
      return {
        id: `guest:${authInfo.guestId}`,
        kind: 'user',
        name: gname,
        avatar: avatarFor(`guest:${authInfo.guestId}`),
        trust: 'guest',
        displayName: gname,
      };
    }
    if (authInfo.deviceId) {
      return {
        id: `device:${authInfo.deviceId}`,
        kind: 'device',
        name: deviceLabel || nameFromSeed(`device:${authInfo.deviceId}`),
        avatar: avatarFor(`device:${authInfo.deviceId}`),
        trust: 'device',
      };
    }
    const who = String(authInfo.actor || 'system');
    const name = who.replace(/^(user|token):/, '');
    return {
      id: who,
      kind: who.startsWith('token:') ? 'bot' : 'user',
      name,
      avatar: avatarFor(who),
      trust: who.startsWith('user:') ? 'verified' : 'token',
    };
  };

  hub.on('device.online', (d) => {
    // 设备一旦成功上线，立即自动作废对应的一次性安装链接
    for (const [tok, sess] of setupSessions) {
      if (sess.deviceId === d.deviceId) {
        setupSessions.delete(tok);
      }
    }
    broadcastSse('device.online', d);
  });
  hub.on('device.offline', (d) => broadcastSse('device.offline', d));

  // 被控端本机把文件放进 inbox 时主动上报（direction=inbound，聊天视图自动出现）
  hub.on('inbox.inbound', ({ deviceId, data }) => {
    for (const f of data?.files || []) {
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'inbound',
        actor: `device:${deviceId}`,
        sender: {
          id: `device:${deviceId}`,
          kind: 'device',
          name: (config.devices.find((d) => d.deviceId === deviceId) || {}).label || nameFromSeed(`device:${deviceId}`),
          avatar: avatarFor(`device:${deviceId}`),
          trust: 'device',
        },
        visibility: 'public',
        status: 'done',
        data: {
          filename: f.name,
          size: f.size || 0,
          finalPath: f.path || null,
          inboundLocal: true,
          transferDirection: 'inbound-local',
          modifiedAt: f.modifiedAt || null,
        },
      });
      pushMessage(rec);
    }
    audit.write({ action: 'inbox.inbound', deviceId, count: (data?.files || []).length });
  });
  transfers.on('transfer.update', (t) => {
    broadcastSse('transfer.update', t);
    // 文件气泡状态与传输终态同步
    const rec = messageStore.findByTransferId(t.transferId);
    if (rec) {
      const statusMap = {
        staging: 'running',
        transferring: 'running',
        ready: 'ready',
        completed: 'done',
        failed: 'error',
        canceled: 'error',
      };
      const updated = messageStore.update(rec.msgId, {
        status: statusMap[t.status] || rec.status,
        data: {
          transferStatus: t.status,
          bytesDone: t.bytesDone,
          bytesTotal: t.bytesTotal,
          size: t.size || rec.data?.size || 0,
          sha256: t.sha256 || rec.data?.sha256 || null,
          finalPath: t.finalPath || rec.data?.finalPath || null,
          errorCode: t.errorCode || null,
          errorMsg: t.errorMsg || null,
        },
      });
      pushMessageUpdate(updated);
    }
  });

  // 短期一次性安装会话（15 分钟自动过期，且设备一上线即作废）
  const setupSessions = new Map(); // setupToken -> { deviceId, deviceToken, label, installBaseDir, expiresAt }
  const setupSweep = setInterval(() => {
    const now = Date.now();
    for (const [tok, sess] of setupSessions) {
      if (now > sess.expiresAt) setupSessions.delete(tok);
    }
  }, 60 * 1000);
  setupSweep.unref();

  const getValidSetupSession = (token) => {
    const sess = setupSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      setupSessions.delete(token);
      return null;
    }
    return sess;
  };

  const sseKeepalive = setInterval(() => {
    for (const [res] of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20000);
  sseKeepalive.unref();

  // 基础健康检查（不暴露敏感数据）
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: Date.now() });
  });

  // ========== 认证 API ==========
  const setSessionCookie = (res, token, maxAgeSec) => {
    res.setHeader(
      'Set-Cookie',
      `${auth.cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`
    );
  };

  /** 注册 / 重置 复用同一套限流，防止内网暴力猜恢复码 */
  const guardAuthRate = (req, res, action) => {
    const ip = auth.getClientIp(req);
    const limit = auth.checkRateLimit(ip, action);
    if (limit.blocked) {
      audit.write({ action: 'auth.rate_limited', ip, scope: action });
      res.status(429).json({
        ok: false,
        code: 'E_LIMIT',
        msg: `尝试次数过多，请 ${limit.retryAfterSec} 秒后再试`,
      });
      return false;
    }
    return true;
  };

  app.post('/api/auth/login', (req, res) => {
    if (!guardAuthRate(req, res, 'login')) return;
    const ip = auth.getClientIp(req);
    const { username, password, remember, deviceId } = req.body || {};

    const user = auth.verifyUser(String(username || ''), String(password || ''));
    if (!user) {
      auth.recordLoginFailure(ip, 'login');
      audit.write({ action: 'auth.login_failed', username: String(username || ''), ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '用户名或密码错误' });
    }

    auth.clearLoginFailure(ip, 'login');
    if (deviceId) auth.registerTrustedDevice(user, String(deviceId), String(req.headers['user-agent'] || ''));
    const { token, maxAgeSec } = auth.createSession(user.username, { remember: remember !== false });
    setSessionCookie(res, token, maxAgeSec);
    audit.write({ action: 'auth.login_ok', username: user.username, ip, remember: !!remember });
    res.json({
      ok: true,
      username: user.username,
      scopes: user.scopes || [],
      maxAgeSec,
      trustedDevice: deviceId ? auth.isTrustedDevice(user, String(deviceId)) : false,
    });
  });

  // 注册（内网自助）：首个账号免邀请码且自动为 admin；之后需管理员发放的邀请码
  app.post('/api/auth/register', (req, res) => {
    if (!guardAuthRate(req, res, 'register')) return;
    const ip = auth.getClientIp(req);
    const { username, password, inviteCode, deviceId } = req.body || {};
    const bootstrap = auth.isBootstrap;
    if (!bootstrap && !auth.verifyInviteCode(inviteCode)) {
      auth.recordLoginFailure(ip, 'register');
      audit.write({ action: 'auth.register_failed', username: String(username || ''), ip, reason: 'invite' });
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '邀请码不正确或未开放注册（找管理员要邀请码）' });
    }
    try {
      const { user, recoveryCode, isFirstUser } = auth.createUser({
        username,
        password,
        deviceId: deviceId ? String(deviceId) : null,
        ua: String(req.headers['user-agent'] || ''),
      });
      audit.write({ action: 'auth.register_ok', username: user.username, ip, scopes: user.scopes, bootstrap });
      res.json({
        ok: true,
        username: user.username,
        scopes: user.scopes,
        recoveryCode, // 仅此一次展示
        isFirstUser: !!isFirstUser,
      });
    } catch (err) {
      return res.status(err.code === 'E_EXISTS' ? 409 : 400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 忘记密码：用恢复码重设（不需要旧密码）/ 管理员直接重置他人也走内部调用
  app.post('/api/auth/reset', (req, res) => {
    if (!guardAuthRate(req, res, 'reset')) return;
    const ip = auth.getClientIp(req);
    const { username, recoveryCode, newPassword, deviceId, mode } = req.body || {};
    try {
      const newRecovery =
        mode === 'device'
          ? auth.resetWithTrustedDevice(username, deviceId ? String(deviceId) : '', newPassword)
          : auth.resetWithRecoveryCode(username, recoveryCode, newPassword);
      auth.clearLoginFailure(ip, 'reset');
      audit.write({ action: 'auth.reset_ok', username: String(username || ''), ip });
      res.json({ ok: true, recoveryCode: newRecovery });
    } catch (err) {
      auth.recordLoginFailure(ip, 'reset');
      audit.write({ action: 'auth.reset_failed', username: String(username || ''), ip, code: err.code });
      const status =
        err.code === 'E_AUTH' ? 401 : err.code === 'E_DENY' ? 403 : err.code === 'E_NOFILE' ? 404 : 400;
      return res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 已登录改密码（需旧密码），返回新恢复码
  app.post('/api/auth/password', auth.middleware('read'), (req, res) => {
    const { oldPassword, newPassword } = req.body || {};
    const username = req.auth.username || String(req.body?.username || '');
    if (!username) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '缺少用户名' });
    try {
      const recoveryCode = auth.changePassword(username, String(oldPassword || ''), String(newPassword || ''));
      audit.write({ action: 'auth.password_changed', username, ip: auth.getClientIp(req) });
      res.json({ ok: true, recoveryCode });
    } catch (err) {
      return res.status(err.code === 'E_AUTH' ? 401 : 400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // ========== 匿名访客（任何内网用户打开网页即可发消息）==========
  app.post('/api/auth/guest', (req, res) => {
    if (!guardAuthRate(req, res, 'guest')) return;
    const policy = auth.guestPolicy;
    if (!policy.enabled) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客发送已关闭' });
    const guestId = String(req.body?.guestId || '').trim();
    const name = String(req.body?.name || '').trim();
    try {
      const { token, maxAgeSec, scopes } = auth.createGuestSession(guestId, { name });
      const record = auth.upsertGuest(guestId, {
        name: name || auth.getGuest(guestId)?.name || nameFromSeed(`guest:${guestId}`),
      });
      setSessionCookie(res, token, maxAgeSec);
      audit.write({ action: 'auth.guest_ok', guestId, name: record.name, ip: auth.getClientIp(req) });
      res.json({
        ok: true,
        guestId,
        name: record.name,
        avatar: avatarFor(`guest:${guestId}`),
        scopes,
        maxAgeSec,
        policy: { allowRead: policy.allowRead, maxFileBytes: policy.maxFileBytes },
      });
    } catch (err) {
      res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 访客改名字 / 轮换头像（签名 Cookie 鉴权；名字可改、头像只轮换）
  app.post('/api/auth/guest/profile', auth.middleware('read'), (req, res) => {
    if (!req.auth.guestId) {
      return res.status(400).json({ ok: false, code: 'E_DENY', msg: '仅访客可调用' });
    }
    const guestId = req.auth.guestId;
    const patch = {};
    const name = String(req.body?.name || '').trim();
    if (name) {
      if (name.length > 24) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '名字最长 24 字' });
      patch.name = name;
    }
    if (req.body?.rotateAvatar) patch.avatarRound = Date.now();
    const record = auth.upsertGuest(guestId, patch);
    res.json({
      ok: true,
      guestId,
      name: record.name,
      avatar: record.avatarRound ? rotateAvatar(`guest:${guestId}`, record.avatarRound) : avatarFor(`guest:${guestId}`),
    });
  });

  // 本机/管理员查看来访者 + 拉黑
  app.get('/api/devices/:deviceId/guests', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权查看来访列表' });
    const device = config.devices.find((d) => d.deviceId === deviceId) || {};
    const blocked = Array.isArray(device.blockedGuests) ? device.blockedGuests : [];
    res.json({
      ok: true,
      guests: auth.listGuests().map((g) => ({
        ...g,
        avatar: avatarFor(`guest:${g.id}`),
        blocked: blocked.includes(g.id),
      })),
      blocked,
    });
  });

  app.post('/api/devices/:deviceId/guests/block', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权拉黑' });
    const guestId = String(req.body?.guestId || '').trim();
    const blocked = req.body?.blocked !== false;
    try {
      const list = auth.setGuestBlocked(deviceId, guestId, blocked);
      audit.write({ action: blocked ? 'guest.blocked' : 'guest.unblocked', actor: req.auth.actor, deviceId, guestId });
      res.json({ ok: true, blocked: list });
    } catch (err) {
      res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 本机接受/拒绝隔离目录里的访客文件
  app.post('/api/devices/:deviceId/guests/accept', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权接受文件' });
    const guestId = String(req.body?.guestId || '').trim();
    const filename = String(req.body?.filename || '').trim();
    const action = String(req.body?.action || 'accept');
    if (!guestId || !filename) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '缺少 guestId/filename' });
    // 用相对收件箱的路径，由被控端自己拼绝对路径（避免服务端依赖安装目录约定）
    const from = `guests\\${guestId}\\${filename}`;
    const to = filename;
    try {
      const rpcData =
        action === 'accept'
          ? await hub.sendRpc(deviceId, 'file.move', { from, to, conflict: 'rename' }, 20000)
          : await hub.sendRpc(deviceId, 'file.move', { from, to: '', deleteOnly: true }, 20000);
      audit.write({ action: `guest.file_${action}`, actor: req.auth.actor, deviceId, guestId, filename });
      res.json({ ok: true, ...rpcData });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // ========== 设备免登录（每台电脑 = 一个身份）==========
  // 浏览器同机请求 http://127.0.0.1:<identityPort>/identity 拿到 {deviceId, webLoginKey}，
  // 这里校验 key 与设备 WSS 上报的一致，通过就直接发会话 Cookie（无需密码）。
  app.post('/api/auth/device-login', (req, res) => {
    if (!guardAuthRate(req, res, 'device-login')) return;
    const ip = auth.getClientIp(req);
    const { deviceId, key } = req.body || {};
    const policy = auth.deviceLoginPolicy;
    if (!policy.enabled) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '设备免登录已关闭' });
    }
    const expected = hub.getWebLoginKey(String(deviceId || ''));
    const provided = String(key || '');
    if (!expected || !provided || expected.length !== provided.length ||
        !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
      auth.recordLoginFailure(ip, 'device-login');
      audit.write({ action: 'auth.device_login_failed', deviceId: String(deviceId || ''), ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '设备凭据无效或设备离线' });
    }
    const dev = config.devices.find((d) => d.deviceId === deviceId);
    const { token, maxAgeSec, scopes, actor } = auth.createDeviceSession(String(deviceId), { remember: true });
    setSessionCookie(res, token, maxAgeSec);
    audit.write({ action: 'auth.device_login_ok', deviceId, label: dev?.label || '', ip, actor });
    res.json({ ok: true, actor, deviceId, label: dev?.label || '', scopes, maxAgeSec, loginMode: 'device' });
  });

  app.get('/api/auth/policy', auth.middleware('admin'), (_req, res) => {
    res.json({
      ok: true,
      openRegistration: auth.config.auth.openRegistration === true,
      inviteCode: auth.getInviteCode(),
      deviceLogin: auth.deviceLoginPolicy,
    });
  });

  app.post('/api/auth/policy', auth.middleware('admin'), (req, res) => {
    const body = req.body || {};
    if (typeof body.openRegistration === 'boolean') auth.setOpenRegistration(body.openRegistration);
    if (body.deviceLogin) auth.setDeviceLoginPolicy(body.deviceLogin);
    audit.write({ action: 'auth.policy_updated', actor: req.auth.actor, policy: body });
    res.json({
      ok: true,
      openRegistration: auth.config.auth.openRegistration === true,
      inviteCode: auth.getInviteCode(),
      deviceLogin: auth.deviceLoginPolicy,
    });
  });

  // ========== 账号与邀请码管理（admin）==========
  app.get('/api/auth/users', auth.middleware('admin'), (_req, res) => {
    res.json({ ok: true, users: auth.listUsers() });
  });

  app.post('/api/auth/users/:name/reset', auth.middleware('admin'), (req, res) => {
    const name = decodeURIComponent(req.params.name);
    try {
      const recoveryCode = auth.adminResetPassword(name, String(req.body?.newPassword || ''));
      audit.write({ action: 'auth.admin_reset', username: name, actor: req.auth.actor });
      res.json({ ok: true, recoveryCode });
    } catch (err) {
      return res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.delete('/api/auth/users/:name', auth.middleware('admin'), (req, res) => {
    const name = decodeURIComponent(req.params.name);
    if (name === req.auth.username) {
      return res.status(400).json({ ok: false, code: 'E_DENY', msg: '不能删除自己' });
    }
    try {
      auth.deleteUser(name);
      audit.write({ action: 'auth.user_deleted', username: name, actor: req.auth.actor });
      res.json({ ok: true });
    } catch (err) {
      return res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/auth/invite', auth.middleware('admin'), (_req, res) => {
    res.json({
      ok: true,
      inviteCode: auth.getInviteCode(),
      openRegistration: auth.config.auth.openRegistration === true,
      bootstrap: auth.isBootstrap,
      registrationOpen: auth.registrationOpen,
    });
  });

  app.post('/api/auth/invite', auth.middleware('admin'), (req, res) => {
    const action = String(req.body?.action || 'rotate');
    let code = auth.getInviteCode();
    if (action === 'clear') {
      auth.clearInviteCode();
      code = null;
    } else if (action === 'open') {
      auth.setOpenRegistration(true);
    } else if (action === 'close') {
      auth.setOpenRegistration(false);
    } else if (action === 'rotate') {
      code = auth.rotateInviteCode();
    }
    audit.write({ action: 'auth.invite_updated', actor: req.auth.actor, mode: action });
    res.json({
      ok: true,
      inviteCode: code,
      openRegistration: auth.config.auth.openRegistration === true,
      registrationOpen: auth.registrationOpen,
    });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader(
      'Set-Cookie',
      `${auth.cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
    );
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const result = auth.authenticateRequest(req, 'read');
    if (!result.ok) {
      // 未登录时也要告诉前端「注册是否开放」，否则登录页无从判断该不该显示邀请码
      return res.status(401).json({
        ok: false,
        authenticated: false,
        bootstrap: auth.isBootstrap,
        registrationOpen: auth.registrationOpen,
        openRegistration: auth.config.auth.openRegistration === true,
        rememberTtlDays: auth.config.auth.rememberTtlDays,
      });
    }
    const user = result.username ? auth.getUser(result.username) : null;
    res.json({
      ok: true,
      authenticated: true,
      actor: result.actor,
      username: result.username || null,
      isAdmin: (result.scopes || []).includes('admin'),
      loginMode: String(result.username || '').startsWith('device:')
        ? 'device'
        : String(result.username || '').startsWith('guest:')
          ? 'guest'
          : 'account',
      actorKind: result.guestId ? 'guest' : result.deviceId ? 'device' : 'account',
      guestId: result.guestId || null,
      displayName: result.guestId
        ? (auth.getGuest(result.guestId)?.name || nameFromSeed(`guest:${result.guestId}`))
        : null,
      avatar: result.guestId
        ? avatarFor(`guest:${result.guestId}`)
        : result.deviceId
          ? avatarFor(`device:${result.deviceId}`)
          : avatarFor(`user:${result.username || 'system'}`),
      deviceId: String(result.username || '').startsWith('device:') ? String(result.username).slice(7) : null,
      deviceLabel: String(result.username || '').startsWith('device:')
        ? (config.devices.find((d) => d.deviceId === String(result.username).slice(7)) || {}).label || ''
        : '',
      deviceLoginEnabled: auth.deviceLoginPolicy.enabled,
      scopes: result.scopes,
      clientIp: normalizeIp(req.socket?.remoteAddress),
      bootstrap: auth.isBootstrap,
      hasRecovery: !!(user && user.recovery && user.recovery.hash),
      registrationOpen: auth.registrationOpen,
      openRegistration: auth.config.auth.openRegistration === true,
      rememberTtlDays: auth.config.auth.rememberTtlDays,
    });
  });

  // ========== SSE 实时推送 ==========
  app.get('/api/events', auth.middleware('read'), (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: init\ndata: ${JSON.stringify({ devices: hub.listDevices(), transfers: transfers.listTransfers(), clientIp: normalizeIp(req.socket?.remoteAddress) })}\n\n`);
    sseClients.set(res, { auth: req.auth });
    req.on('close', () => sseClients.delete(res));
  });

  // ========== 设备与业务 API ==========

  /**
   * 设备身份只能操作自己那台设备 —— 但 admin 设备会话（本机连服即管理员）
   * 允许跨设备访问（仅非 admin 的受限设备会话才会被限制在自身 deviceId）。
   */
  const assertDeviceAccess = (req, res, deviceId) => {
    const bound = req.auth && req.auth.deviceId;
    if (bound && bound !== deviceId && !(req.auth.scopes || []).includes('admin')) {
      res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机身份只能操作本机设备' });
      return false;
    }
    return true;
  };

  app.get('/api/devices', auth.middleware('read'), (req, res) => {
    const bound = req.auth && req.auth.deviceId;
    const isAdminSession = (req.auth.scopes || []).includes('admin');
    let devices = hub.listDevices().map((d) => ({
      ...d,
      avatar: avatarFor(`device:${d.deviceId}`),
      name: d.label || nameFromSeed(`device:${d.deviceId}`),
    }));
    // 仅非 admin 的受限设备会话才过滤成单台；admin 设备会话可见完整设备列表
    if (bound && !isAdminSession) devices = devices.filter((d) => d.deviceId === bound);
    // 访客只见名字/头像/在线/接单状态，不暴露主机名与内网 IP
    if (req.auth.guestId) {
      devices = devices.map((d) => ({
        deviceId: d.deviceId,
        label: d.name,
        name: d.name,
        avatar: d.avatar,
        online: d.online,
        presence: d.presence,
        capabilities: d.capabilities,
      }));
    }
    res.json({ ok: true, devices });
  });

  // ========== 自助接入（打开网页即可装本机组件，管理员不用点「新增设备」）==========
  app.post('/api/devices/self-enroll', (req, res) => {
    if (!guardAuthRate(req, res, 'self-enroll')) return;
    if (auth.config.auth.allowSelfEnroll === false) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '自助接入已关闭，请让管理员生成安装包' });
    }

    const deviceId = crypto.randomUUID();
    const label = randomName();
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;
    const installBaseDir = 'C:\\primary\\project\\locallink';

    try {
      const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
      const entry = { deviceId, label, tokenSha256: sha256Hex(deviceToken), selfEnrolled: true };
      rawCfg.devices.push(entry);
      fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
      config.devices.push(entry);
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '写入配置失败: ' + err.message });
    }

    setupSessions.set(setupToken, {
      deviceId,
      deviceToken,
      label,
      installBaseDir,
      execEnabled: req.body?.execEnabled === true,
      expiresAt,
    });

    audit.write({ action: 'device.self_enrolled', deviceId, label, ip: normalizeIp(req.socket?.remoteAddress) });
    broadcastSse('device.added', { deviceId, label, online: false });

    res.json({
      ok: true,
      deviceId,
      label,
      avatar: avatarFor(`device:${deviceId}`),
      expiresAt,
      cmdDownloadUrl: `/setup/${setupToken}/install.cmd`,
      zipDownloadUrl: `/setup/${setupToken}/package.zip`,
      installPageUrl: `/install/${setupToken}`,
    });
  });

  // ========== 生命周期：暂停 / 恢复 / 彻底移除（只能本机设备会话触发）==========
  app.post('/api/devices/:deviceId/lifecycle', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const isOwnDevice = req.auth.actor === `device:${deviceId}`;
    if (!isOwnDevice) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只能在这台机器上操作它自己的组件' });
    }
    const action = String(req.body?.action || '');
    try {
      if (action === 'pause') {
        const data = await hub.sendRpc(deviceId, 'presence.set', { mode: 'paused', ttlMinutes: 0 }, 8000);
        hub.setPresence(deviceId, data?.mode || 'paused', 0);
        broadcastSse('device.presence', { deviceId, presence: 'paused', expiresAt: 0 });
        audit.write({ action: 'device.paused', actor: req.auth.actor, deviceId });
        return res.json({ ok: true, action, presence: 'paused' });
      }
      if (action === 'resume') {
        const data = await hub.sendRpc(deviceId, 'presence.set', { mode: 'receive-only', ttlMinutes: 0 }, 8000);
        hub.setPresence(deviceId, data?.mode || 'receive-only', 0);
        broadcastSse('device.presence', { deviceId, presence: 'receive-only', expiresAt: 0 });
        audit.write({ action: 'device.resumed', actor: req.auth.actor, deviceId });
        return res.json({ ok: true, action, presence: 'receive-only' });
      }
      if (action === 'uninstall') {
        // 先告诉 agent 自删（detached），再清服务端记录并作废会话
        await hub.sendRpc(deviceId, 'system.uninstall', { keepLogs: req.body?.keepLogs !== false }, 8000).catch(() => null);
        audit.write({ action: 'device.uninstalled', actor: req.auth.actor, deviceId });
        const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
        raw.devices = (raw.devices || []).filter((d) => d.deviceId !== deviceId);
        fs.writeFileSync(config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
        config.devices = config.devices.filter((d) => d.deviceId !== deviceId);
        for (const [tok, sess] of setupSessions) {
          if (sess.deviceId === deviceId) setupSessions.delete(tok);
        }
        broadcastSse('device.removed', { deviceId });
        res.json({ ok: true, action, uninstalling: true });
        return;
      }
      res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'action 只能是 pause / resume / uninstall' });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 一键新增设备（热生效免重启）：
  // - 默认返回 JSON（含 15 分钟免登录安装短链、单文件 .cmd 下载地址、一行 PowerShell 命令、离线 .zip 下载地址）
  // - 若传 format=zip（兼容直接下载），直接返回 .zip 二进制
  app.post('/api/devices/provision', auth.middleware('admin'), (req, res) => {
    const deviceIdForName = crypto.randomUUID();
    const rawLabel = String(req.body?.label || '').trim();
    // 名字留空 -> 自动生成「形容词+名词」随机名（LocalSend 风格），写入后即固定
    const label = rawLabel || nameFromSeed(deviceIdForName);
    const installBaseDir = String(req.body?.installBaseDir || 'C:\\primary\\project\\locallink').trim();
    // ADR-003：执行器默认关闭，只在新增设备时显式勾选才写进安装包
    const execEnabled = req.body?.execEnabled === true || req.body?.execEnabled === 'true';
    void execEnabled;
    const wantZipDirect = req.body?.format === 'zip' || req.query.format === 'zip';

    const deviceId = deviceIdForName;
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const tokenSha256 = sha256Hex(deviceToken);
    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;

    try {
      // 提前校验 agent.exe 与证书存在
      const cmdInfo = buildSingleFileCmd({ config, setupToken, label });

      const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
      const newEntry = { deviceId, label, tokenSha256 };
      rawCfg.devices.push(newEntry);
      fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
      config.devices.push(newEntry);

      setupSessions.set(setupToken, {
        deviceId,
        deviceToken,
        label,
        installBaseDir,
        execEnabled,
        expiresAt,
      });

      audit.write({
        action: 'device.provisioned',
        actor: req.auth.actor,
        deviceId,
        label,
        installBaseDir,
        execEnabled,
      });
      broadcastSse('device.added', { deviceId, label, online: false });

      if (wantZipDirect) {
        const pkg = buildAgentInstallZip({ config, deviceId, deviceToken, label, installBaseDir, execEnabled });
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('X-Device-Id', deviceId);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`
        );
        return res.send(pkg.zipBuffer);
      }

      return res.json({
        ok: true,
        deviceId,
        label,
        installBaseDir,
        expiresAt,
        installPageUrl: `${config.publicBaseUrl}/install/${setupToken}`,
        cmdDownloadUrl: `/setup/${setupToken}/install.cmd`,
        zipDownloadUrl: `/setup/${setupToken}/package.zip`,
        psOneLiner: cmdInfo.psOneLiner,
      });
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  });

  // ========== API Token 动态管理与 Skill 分发（admin）==========
  const skillSetupSessions = new Map(); // skillSetupToken -> { name, tokenPlain, scopes, defaultDevice, expiresAt }
  const skillSweep = setInterval(() => {
    const now = Date.now();
    for (const [tok, sess] of skillSetupSessions) {
      if (now > sess.expiresAt) skillSetupSessions.delete(tok);
    }
  }, 60 * 1000);
  skillSweep.unref();

  const getSkillSession = (token) => {
    const sess = skillSetupSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      skillSetupSessions.delete(token);
      return null;
    }
    return sess;
  };

  const escapeForHtml = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  app.get('/api/tokens', auth.middleware('admin'), (_req, res) => {
    res.json({ ok: true, tokens: auth.listTokens() });
  });

  const createTokenAndSession = (req, res) => {
    const name = String(req.body?.name || '').trim();
    const rawScopes = Array.isArray(req.body?.scopes) ? req.body.scopes : ['read', 'transfer', 'exec'];
    const defaultDevice = String(req.body?.defaultDevice || '').trim();

    try {
      assertSkillSourceReady();
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }

    let created;
    try {
      created = auth.createToken({ name, scopes: rawScopes });
    } catch (err) {
      return res.status(err.code === 'E_EXISTS' ? 409 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }

    const skillSetupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;
    skillSetupSessions.set(skillSetupToken, {
      name: created.entry.name,
      tokenPlain: created.plaintext,
      scopes: created.entry.scopes,
      defaultDevice,
      expiresAt,
    });

    let oneLiners;
    try {
      oneLiners = buildSkillOneLiners({ config, setupToken: skillSetupToken });
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }

    audit.write({ action: 'token.created', actor: req.auth.actor, name: created.entry.name, scopes: created.entry.scopes });

    res.json({
      ok: true,
      token: created.entry, // 只回显元信息
      tokenPlaintext: created.plaintext, // 仅本次响应出现一次，服务端只存哈希
      skillSetupToken,
      expiresAt,
      installPageUrl: `/skill-setup/${skillSetupToken}`,
      psOneLiner: oneLiners.psCommandLine,
      shOneLiner: oneLiners.shCommandLine,
      zipDownloadUrl: `/skill-setup/${skillSetupToken}/package.zip`,
    });
  };

  app.post('/api/tokens', auth.middleware('admin'), createTokenAndSession);
  app.post('/api/skills/provision', auth.middleware('admin'), createTokenAndSession);

  app.delete('/api/tokens/:name', auth.middleware('admin'), (req, res) => {
    const name = decodeURIComponent(req.params.name);
    if (!auth.deleteToken(name)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: 'Token 不存在' });
    }
    for (const [tok, sess] of skillSetupSessions) {
      if (sess.name === name) skillSetupSessions.delete(tok);
    }
    audit.write({ action: 'token.deleted', actor: req.auth.actor, name });
    res.json({ ok: true });
  });

  // ========== Skill 免登录分发端点（15 分钟有效的 skillSetupToken）==========
  const noStore = (res, type) => {
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
  };

  app.get('/skill-setup/:token/install.ps1', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# skill setup token expired or already used');
    audit.write({ action: 'skill.installer_downloaded', name: sess.name, platform: 'windows' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildSkillInstallPs1({ config, token: sess.tokenPlain, setupToken: req.params.token }));
  });

  app.get('/skill-setup/:token/install.sh', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# skill setup token expired or already used');
    audit.write({ action: 'skill.installer_downloaded', name: sess.name, platform: 'unix' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildSkillInstallSh({ config, token: sess.tokenPlain, setupToken: req.params.token }));
  });

  app.get('/skill-setup/:token/raw/:file(*)', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('skill setup token expired or already used');
    const rel = String(req.params.file || '').replace(/\\/g, '/');
    try {
      const buf = readSkillRaw(rel);
      noStore(res, 'text/plain; charset=utf-8');
      res.send(buf);
    } catch (err) {
      res.status(404).json({ ok: false, code: 'E_NOFILE', msg: err.message });
    }
  });

  app.get('/skill-setup/:token/package.zip', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('skill setup token expired or already used');
    try {
      const pkg = buildSkillZip({
        config,
        token: sess.tokenPlain,
        setupToken: req.params.token,
        defaultDevice: sess.defaultDevice || '',
      });
      audit.write({ action: 'skill.package_downloaded', name: sess.name });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`);
      res.send(pkg.zipBuffer);
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/skill-setup/:token', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/html; charset=utf-8').send('<h1>安装链接已过期</h1>');
    const one = buildSkillOneLiners({ config, setupToken: req.params.token });
    const scopes = (sess.scopes || []).join(',');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>安装 LocalLink Skill</title>
<style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f4f6f9;margin:0;padding:32px;color:#1b2430}
.card{max-width:720px;margin:0 auto;background:#fff;border:1px solid #dfe4ec;border-radius:14px;padding:26px}
pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
code{background:#eef2f7;padding:2px 5px;border-radius:4px}.muted{color:#64748b;font-size:13px}</style></head><body>
<div class="card"><h1>安装 LocalLink Skill</h1>
<p class="muted">Token <code>${escapeForHtml(sess.name)}</code> · scopes <code>${escapeForHtml(scopes)}</code> · 本链接 15 分钟内有效</p>
<h3>Windows（PowerShell）</h3><pre>${escapeForHtml(one.psCommandLine)}</pre>
<h3>macOS / Linux</h3><pre>${escapeForHtml(one.shCommandLine)}</pre>
<p class="muted">安装后自检：<code>node ~/.agents/skills/locallink/scripts/ll.mjs doctor</code></p>
<p><a href="/skill-setup/${req.params.token}/package.zip">或下载离线 ZIP 包</a></p>
</div></body></html>`);
  });

  // ========== 网页直装免登录短期端点（15 分钟有效，上线即作废） ==========
  const recordSetupStep = (req, sess, step) => {
    const remoteIp = req.socket?.remoteAddress || 'unknown';
    audit.write({
      action: `setup.${step}`,
      deviceId: sess.deviceId,
      label: sess.label,
      remoteIp,
    });
    broadcastSse('setup.progress', {
      deviceId: sess.deviceId,
      label: sess.label,
      step,
      remoteIp,
      ts: Date.now(),
    });
  };

  app.get('/install/:setupToken', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) {
      return res
        .status(410)
        .type('text/html; charset=utf-8')
        .send('<h2>该安装链接已失效或设备已上线</h2><p>请在管理端重新点击「+ 新增设备」生成新链接。</p>');
    }
    recordSetupStep(req, sess, 'opened_page');
    const { psOneLiner } = buildSingleFileCmd({ config, setupToken: req.params.setupToken, label: sess.label });
    res
      .type('text/html; charset=utf-8')
      .send(renderInstallPageHtml({
        label: sess.label,
        setupToken: req.params.setupToken,
        psOneLiner,
        installBaseDir: sess.installBaseDir,
        expiresAt: sess.expiresAt,
      }));
  });

  app.get('/setup/:setupToken/install.cmd', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    recordSetupStep(req, sess, 'downloaded_cmd');
    const { filename, cmdBuffer } = buildSingleFileCmd({
      config,
      setupToken: req.params.setupToken,
      label: sess.label,
    });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(cmdBuffer);
  });

  app.get('/setup/:setupToken.ps1', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('# Install token expired or already used');
    recordSetupStep(req, sess, 'fetched_ps1');
    const { scriptBuffer } = buildOnlineInstallPs1({
      config,
      setupToken: req.params.setupToken,
      deviceId: sess.deviceId,
      deviceToken: sess.deviceToken,
      label: sess.label,
      installBaseDir: sess.installBaseDir,
      execEnabled: sess.execEnabled,
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(scriptBuffer);
  });

  app.get('/setup/:setupToken/agent.exe', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    const exePath = getAgentExePath();
    if (!fs.existsSync(exePath)) return res.status(404).send('LocalLinkAgent.exe missing');
    recordSetupStep(req, sess, 'downloaded_agent');
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(exePath).pipe(res);
  });

  app.get('/setup/:setupToken/package.zip', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    recordSetupStep(req, sess, 'downloaded_zip');
    const pkg = buildAgentInstallZip({
      config,
      deviceId: sess.deviceId,
      deviceToken: sess.deviceToken,
      label: sess.label,
      installBaseDir: sess.installBaseDir,
      execEnabled: sess.execEnabled,
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`);
    res.send(pkg.zipBuffer);
  });

  app.delete('/api/devices/:deviceId', auth.middleware('admin'), (req, res) => {
    const { deviceId } = req.params;
    if (hub.isOnline(deviceId)) {
      return res.status(400).json({ ok: false, code: 'E_BUSY', msg: '在线设备不可直接移除，请先停止被控端' });
    }
    const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    const before = Array.isArray(rawCfg.devices) ? rawCfg.devices.length : 0;
    rawCfg.devices = (rawCfg.devices || []).filter((d) => d.deviceId !== deviceId);
    config.devices = config.devices.filter((d) => d.deviceId !== deviceId);
    if (rawCfg.devices.length === before) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
    for (const [tok, sess] of setupSessions) {
      if (sess.deviceId === deviceId) setupSessions.delete(tok);
    }
    audit.write({ action: 'device.removed', actor: req.auth.actor, deviceId });
    broadcastSse('device.removed', { deviceId });
    res.json({ ok: true });
  });

  app.post('/api/devices/:deviceId/text', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    // 访客被该机器拉黑后一律拒收
    if (req.auth.guestId && auth.isGuestBlocked(deviceId, req.auth.guestId)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机已将你加入黑名单' });
    }
    const { text, target = 'inbox', title } = req.body || {};
    if (typeof text !== 'string') {
      return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'text 必须为字符串' });
    }
    if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
      return res.status(413).json({ ok: false, code: 'E_LIMIT', msg: '单条文本不能超过 1MB' });
    }
    const start = Date.now();
    try {
      const data = await hub.sendRpc(deviceId, 'text.set', { text, target, title });
      const rec = messageStore.add({
        deviceId,
        kind: 'text',
        direction: 'outbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth, hub.listDevices().find((d) => d.deviceId === deviceId)?.label),
        visibility: req.auth.guestId ? 'self' : 'public',
        status: 'done',
        data: { text, target, savedPath: data?.savedPath || null, bytes: data?.bytes || Buffer.byteLength(text, 'utf8') },
      });
      pushMessage(rec);
      audit.write({
        action: 'text.set',
        actor: req.auth.actor,
        deviceId,
        target,
        bytes: Buffer.byteLength(text, 'utf8'),
        elapsedMs: Date.now() - start,
        ok: true,
      });
      res.json({ ok: true, data });
    } catch (err) {
      audit.write({
        action: 'text.set',
        actor: req.auth.actor,
        deviceId,
        target,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      res.status(err.code === 'E_OFFLINE' ? 503 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }
  });

  app.get('/api/devices/:deviceId/text', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const target = String(req.query.target || 'inbox');
    try {
      const data = await hub.sendRpc(deviceId, 'text.get', { target });
      res.json({ ok: true, data });
    } catch (err) {
      res.status(err.code === 'E_OFFLINE' ? 503 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }
  });

  // P2 受控远程执行（需 exec scope；浏览器会话 scope=admin 亦可，全量审计）
  // ADR-003：服务端不提供"远程开关"，被控端 config.json 里 execEnabled=false 时一律 E_DENY
  app.post('/api/devices/:deviceId/exec', auth.middleware('exec'), async (req, res) => {
    const { deviceId } = req.params;
    const { shell = 'powershell', script, timeoutMs = 30000, workDir = '' } = req.body || {};

    if (typeof script !== 'string' || !script.trim()) {
      return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'script 不能为空' });
    }
    if (Buffer.byteLength(script, 'utf8') > 256 * 1024) {
      return res.status(413).json({ ok: false, code: 'E_LIMIT', msg: '脚本超过 256KB 上限' });
    }
    if (!assertDeviceAccess(req, res, deviceId)) return;

    // 只有「可执行」状态才允许下发命令；仅收件模式仍可收发文本/文件
    const presence = hub.getPresence(deviceId);
    if (presence !== 'available') {
      audit.write({ action: 'exec.blocked', actor: req.auth.actor, deviceId, presence });
      return res.status(403).json({
        ok: false,
        code: 'E_UNAVAILABLE',
        msg:
          presence === 'offline'
            ? '设备离线，无法执行命令（可先发文本/文件，等它上线）'
            : '该机器当前为「仅收件」模式：请在它自己的网页上打开「允许远程执行」，或稍等自动回退后再试',
      });
    }

    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 600000);
    const start = Date.now();

    // 先落一条 running 消息，前端立即出现命令卡片（不阻塞等待结果）
    const runningRec = messageStore.add({
      deviceId,
      kind: 'exec',
      direction: 'outbound',
      actor: req.auth.actor,
      sender: senderSnapshot(req.auth, null),
      visibility: 'public',
      status: 'running',
      data: { shell, script, timeoutMs: clampedTimeout, workDir: workDir || '' },
    });
    pushMessage(runningRec);

    try {
      const data = await hub.sendRpc(
        deviceId,
        'exec.run',
        { shell, script, timeoutMs: clampedTimeout, workDir },
        clampedTimeout + 20000
      );
      const doneRec = messageStore.update(runningRec.msgId, {
        status: data?.timedOut ? 'timeout' : data?.exitCode === 0 ? 'done' : 'error',
        data: {
          exitCode: data?.exitCode,
          durationMs: data?.durationMs,
          timedOut: !!data?.timedOut,
          stdout: data?.stdout || '',
          stderr: data?.stderr || '',
          scriptPath: data?.scriptPath || null,
          stdoutBytes: data?.stdoutBytes || 0,
          stderrBytes: data?.stderrBytes || 0,
          stdoutTruncated: !!data?.stdoutTruncated,
          stderrTruncated: !!data?.stderrTruncated,
          wallMs: Date.now() - start,
        },
      });
      pushMessageUpdate(doneRec);
      audit.write({
        action: 'exec.run',
        actor: req.auth.actor,
        deviceId,
        shell,
        workDir: workDir || null,
        script,
        exitCode: data?.exitCode,
        timedOut: data?.timedOut,
        durationMs: data?.durationMs,
        ok: true,
      });
      broadcastSse('exec.done', { deviceId, exitCode: data?.exitCode, durationMs: data?.durationMs });
      res.json({ ok: true, data, wallMs: Date.now() - start });
    } catch (err) {
      audit.write({
        action: 'exec.run',
        actor: req.auth.actor,
        deviceId,
        shell,
        script,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      pushMessageUpdate(
        messageStore.update(runningRec.msgId, {
          status: 'error',
          data: { errorCode: err.code || 'E_INTERNAL', errorMsg: err.message, wallMs: Date.now() - start },
        })
      );
      const status =
        err.code === 'E_DENY'
          ? 403
          : err.code === 'E_OFFLINE'
            ? 503
            : err.code === 'E_TIMEOUT'
              ? 504
              : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 设备改名（admin，或该设备自己的免登录会话）：支持 { action: 'random' } 重掷随机名
  app.post('/api/devices/:deviceId/label', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    const entry = config.devices.find((d) => d.deviceId === deviceId);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    const isOwnDevice = req.auth.actor === `device:${deviceId}`;
    if (!isOwnDevice && !(req.auth.scopes || []).includes('admin')) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '需要管理员权限' });
    }
    const action = String(req.body?.action || '');
    let label = String(req.body?.label || '').trim();
    if (action === 'random') label = randomName();
    if (action === 'suggest') label = nameFromSeed(deviceId);
    if (!label) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'label 不能为空' });
    if (label.length > 40) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '名字最长 40 字' });

    const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    const rawEntry = (raw.devices || []).find((d) => d.deviceId === deviceId);
    if (rawEntry) {
      rawEntry.label = label;
      fs.writeFileSync(config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    }
    entry.label = label;
    hub.setDeviceLabel(deviceId, label);
    audit.write({ action: 'device.renamed', actor: req.auth.actor, deviceId, label });
    broadcastSse('device.label', { deviceId, label });
    res.json({ ok: true, deviceId, label });
  });

  // 接单状态：只能由该设备自己的会话开启（机器自己决定），管理员可关闭（安全阀）
  app.post('/api/devices/:deviceId/presence', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const isOwnDevice = req.auth.actor === `device:${deviceId}`;
    const isAdmin = (req.auth.scopes || []).includes('admin');
    const mode = String(req.body?.mode || 'receive-only') === 'available' ? 'available' : 'receive-only';

    if (!isOwnDevice && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机可以开启/关闭接单状态' });
    }
    if (mode === 'available' && !isOwnDevice) {
      return res
        .status(403)
        .json({ ok: false, code: 'E_DENY', msg: '「允许远程执行」只能在这台机器上自己开启（管理员只能关闭）' });
    }

    const ttlMinutes = Number(req.body?.ttlMinutes) >= 0 ? Number(req.body.ttlMinutes) : 120;
    try {
      const data = await hub.sendRpc(deviceId, 'presence.set', { mode, ttlMinutes }, 8000);
      hub.setPresence(deviceId, data?.mode || mode, data?.expiresAt || 0);
      audit.write({
        action: 'device.presence',
        actor: req.auth.actor,
        deviceId,
        mode: data?.mode || mode,
        ttlMinutes,
      });
      broadcastSse('device.presence', { deviceId, presence: data?.mode || mode, expiresAt: data?.expiresAt || 0 });
      res.json({ ok: true, presence: data?.mode || mode, expiresAt: data?.expiresAt || 0 });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/devices/:deviceId/files', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const dirPath = String(req.query.path || '');
    const pattern = req.query.pattern ? String(req.query.pattern) : undefined;
    const limit = Math.min(Math.max(Number(req.query.limit || 500), 1), 2000);
    try {
      const data = await hub.sendRpc(deviceId, 'file.list', { path: dirPath, pattern, limit });
      res.json({ ok: true, data });
    } catch (err) {
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 浏览器/CLI 流式上传到设备（Raw body，零整文件内存缓冲）
  app.post('/api/devices/:deviceId/upload', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const decodeHeader = (name, fallback = '') => {
      const val = req.headers[name];
      if (!val) return fallback;
      try {
        return decodeURIComponent(String(val));
      } catch {
        return String(val);
      }
    };
    const filename = decodeHeader('x-filename', 'upload.bin');
    let destPath = decodeHeader('x-dest-path', filename);
    const conflict = decodeHeader('x-conflict', 'rename');

    // 访客上传：忽略客户端 X-Dest-Path，强制落到 guests\<guestId>\ 隔离目录
    const guestPolicy = auth.guestPolicy;
    if (req.auth.guestId) {
      if (auth.isGuestBlocked(deviceId, req.auth.guestId)) {
        return res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机已将你加入黑名单' });
      }
      const contentLength = Number(req.headers['content-length'] || 0);
      if (contentLength > guestPolicy.maxFileBytes) {
        return res.status(413).json({
          ok: false,
          code: 'E_LIMIT',
          msg: `单文件超过访客上限 ${Math.round(guestPolicy.maxFileBytes / 1024 / 1024)}MB`,
        });
      }
      const guestRecord = auth.getGuest(req.auth.guestId) || {};
      const today = new Date().toISOString().slice(0, 10);
      const usedToday = guestRecord.bytesDay === today ? guestRecord.bytesToday || 0 : 0;
      if (usedToday + contentLength > guestPolicy.dailyBytes) {
        return res.status(429).json({ ok: false, code: 'E_LIMIT', msg: '今日发送配额已用完' });
      }
      destPath = `guests\\${req.auth.guestId}\\${String(filename).replace(/[\\/]/g, '_')}`;
    }

    try {
      const transfer = await transfers.createUploadFromStream(req, {
        deviceId,
        filename,
        destPath,
        conflict,
        actor: req.auth.actor,
      });
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'outbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth, null),
        visibility: req.auth.guestId ? 'self' : 'public',
        status: 'running',
        data: {
          transferId: transfer.transferId,
          transferDirection: 'upload',
          filename: transfer.filename,
          destPath: transfer.destPath,
          size: transfer.size || 0,
          conflict,
          transferStatus: transfer.status,
        },
      });
      pushMessage(rec);
      if (req.auth.guestId) {
        auth.touchGuestUsage(req.auth.guestId, Number(transfer.size) || 0);
      }
      res.status(202).json({ ok: true, transfer, destPath, msgId: rec.msgId });
    } catch (err) {
      const status =
        err.code === 'E_DENY' ? 403 : err.code === 'E_LIMIT' ? 413 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 浏览器/CLI 流式上传到设备（Raw body，零整文件内存缓冲）
  app.post('/api/devices/:deviceId/download', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const { srcPath } = req.body || {};
    try {
      const transfer = await transfers.startDownload({
        deviceId,
        srcPath,
        actor: req.auth.actor,
      });
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'inbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth, null),
        visibility: 'public',
        status: 'running',
        data: {
          transferId: transfer.transferId,
          transferDirection: 'download',
          filename: transfer.filename,
          srcPath: transfer.srcPath,
          size: transfer.size || 0,
          transferStatus: transfer.status,
        },
      });
      pushMessage(rec);
      res.status(202).json({ ok: true, transfer, msgId: rec.msgId });
    } catch (err) {
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/devices/:deviceId/messages', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
    const messages = messageStore.list(deviceId, limit, (m) => !!visibleMessageFor(req.auth, m));
    res.json({
      ok: true,
      messages: messages.map((m) => visibleMessageFor(req.auth, m) || m).filter(Boolean),
    });
  });

  // ---------- 聊天框数据删除（单条 / 一键清空） ----------

  /** 当前会话有权删除该消息吗：admin 任意；其他会话仅限自己发出的 */
  const canDeleteMessage = (authInfo, msg) => {
    if ((authInfo.scopes || []).includes('admin')) return true;
    const owner = authInfo.guestId
      ? `guest:${authInfo.guestId}`
      : authInfo.deviceId
        ? `device:${authInfo.deviceId}`
        : authInfo.actor;
    return !!(msg.sender && msg.sender.id === owner);
  };

  // 删除单条消息：默认释放服务端暂存（deleteStaging=1），默认不删被控机本地文件（deleteLocal=0）
  app.delete('/api/devices/:deviceId/messages/:msgId', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    const msgId = String(req.params.msgId || '');
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const isAdmin = (req.auth.scopes || []).includes('admin');
    const target = messageStore.byId.get(msgId);
    if (!target || target.deviceId !== deviceId) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '消息不存在' });
    }
    if (!canDeleteMessage(req.auth, target)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '无权删除他人消息' });
    }

    const deleteStaging = String(req.query.deleteStaging ?? '1') !== '0';
    // 防误删：只有管理员才允许「同时删除被控机本地文件」，其他会话显式拒绝
    const deleteLocal = String(req.query.deleteLocal ?? '0') === '1';
    if (deleteLocal && !isAdmin) {
      return res.status(403).json({
        ok: false,
        code: 'E_DENY',
        msg: '只有管理员可以同时删除被控机本地文件（默认保留本机文件）',
      });
    }

    messageStore.deleteMessage(deviceId, msgId);

    let freedStagingBytes = 0;
    let stagingProtected = false;
    if (deleteStaging && target.data?.transferId) {
      const r = transfers.deleteStagingByTransferId(target.data.transferId, { force: true });
      freedStagingBytes = r.freedBytes || 0;
      stagingProtected = !!r.protected;
    }

    let localDeleted = false;
    let localWarning = null;
    const localPath = target.data?.finalPath || target.data?.savedPath || null;
    if (deleteLocal) {
      if (!localPath) {
        localWarning = '该消息没有可删除的本机文件路径';
      } else if (!hub.isOnline(deviceId)) {
        localWarning = '设备离线，已保留被控机本地文件';
      } else {
        try {
          await hub.sendRpc(deviceId, 'storage.clean', { scope: 'file', path: localPath }, 10000);
          localDeleted = true;
        } catch (err) {
          localWarning = `本机文件删除失败: ${err.message}`;
        }
      }
    }

    audit.write({
      action: 'message.deleted',
      actor: req.auth.actor,
      deviceId,
      msgId,
      kind: target.kind,
      deleteStaging,
      deleteLocal,
      freedStagingBytes,
      localDeleted,
    });
    invalidateStorageCache();
    broadcastSse('device.message.deleted', { deviceId, msgId });
    res.json({ ok: true, msgId, freedStagingBytes, localDeleted, localWarning, stagingProtected });
  });

  // 一键清空某设备的聊天框（仅 admin），消息库原子 compact 让磁盘占用真实下降
  app.delete('/api/devices/:deviceId/messages', auth.middleware('admin'), async (req, res) => {
    const { deviceId } = req.params;
    const body = req.body || {};
    const deleteStaging = body.deleteStaging !== false;
    const deleteGuestFiles = body.deleteGuestFiles === true;
    const deleteInboxFiles = body.deleteInboxFiles === true;

    const { removed, compact } = messageStore.clearDevice(deviceId);

    let staged = { deletedFiles: 0, freedBytes: 0 };
    if (deleteStaging) staged = transfers.purgeDeviceStaging(deviceId);

    const warnings = [];
    const localCleaned = { deletedFiles: 0, freedBytes: 0 };
    const scopes = [];
    if (deleteGuestFiles) scopes.push('guests');
    if (deleteInboxFiles) scopes.push('inbox');

    if (scopes.length) {
      if (!hub.isOnline(deviceId)) {
        warnings.push('设备离线，未执行被控机本地目录清理');
      } else {
        for (const scope of scopes) {
          try {
            const r = await hub.sendRpc(deviceId, 'storage.clean', { scope }, 30000);
            localCleaned.deletedFiles += Number(r.deletedFiles || 0);
            localCleaned.freedBytes += Number(r.freedBytes || 0);
            if (r.skippedFiles) warnings.push(`本机 ${scope} 跳过 ${r.skippedFiles} 个活跃临时文件`);
          } catch (err) {
            warnings.push(`清理本机 ${scope} 失败: ${err.message}`);
          }
        }
      }
    }

    audit.write({
      action: 'messages.cleared',
      actor: req.auth.actor,
      deviceId,
      deletedMessages: removed.length,
      compactedSavedBytes: compact.savedBytes,
      freedStagingBytes: staged.freedBytes,
      localCleaned,
      warnings,
    });
    invalidateStorageCache();
    broadcastSse('device.messages.cleared', { deviceId, deletedCount: removed.length });
    res.json({
      ok: true,
      deletedMessages: removed.length,
      compactedSavedBytes: compact.savedBytes,
      compactBeforeBytes: compact.beforeBytes,
      compactAfterBytes: compact.afterBytes,
      freedStagingBytes: staged.freedBytes,
      localCleaned,
      warnings,
    });
  });

  // ---------- 双端交互数据占用展示与清理 ----------

  /** 被控端 storage.stat 结果归一化（旧版 Agent 无此 RPC 时平滑降级） */
  const normalizeAgentStorage = (data) => {
    const pick = (v) => ({
      bytes: Number(v && v.bytes) || 0,
      files: Number(v && v.files) || 0,
    });
    const inbox = pick(data && data.inbox);
    const guests = pick(data && data.guests);
    const logs = pick(data && data.logs);
    return {
      inbox,
      guests,
      logs,
      totalBytes: Number(data && data.totalBytes) || inbox.bytes + guests.bytes + logs.bytes,
      driveFreeBytes: Number(data && data.driveFreeBytes) || 0,
      driveTotalBytes: Number(data && data.driveTotalBytes) || 0,
    };
  };

  app.get('/api/devices/:deviceId/storage', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能查看存储占用' });
    }
    if (!assertDeviceAccess(req, res, deviceId)) return;

    const msgStats = messageStore.stats();
    const devMsg = msgStats.byDevice[deviceId] || {
      count: 0,
      textCount: 0,
      fileCount: 0,
      execCount: 0,
      estimatedBytes: 0,
    };
    const tStats = transfers.getStorageStats();
    const devStaging = tStats.byDevice[deviceId] || { stagingBytes: 0, reclaimableBytes: 0, fileCount: 0 };

    let agent = { available: false, reason: 'offline' };
    if (hub.isOnline(deviceId)) {
      try {
        const data = await hub.sendRpc(deviceId, 'storage.stat', {}, 5000);
        agent = { available: true, ...normalizeAgentStorage(data) };
      } catch (err) {
        // 旧版 Agent 返回 E_INTERNAL「不支持的消息类型」——不报错，优雅降级
        agent = {
          available: false,
          reason: err.code === 'E_TIMEOUT' ? 'timeout' : 'unsupported',
          msg: err.message,
        };
      }
    }

    res.json({
      ok: true,
      deviceId,
      server: {
        messageCount: devMsg.count,
        messageTextCount: devMsg.textCount,
        messageFileCount: devMsg.fileCount,
        messageExecCount: devMsg.execCount,
        messageBytes: devMsg.estimatedBytes,
        stagingBytes: devStaging.stagingBytes,
        stagingReclaimableBytes: devStaging.reclaimableBytes,
        stagingFileCount: devStaging.fileCount,
      },
      agent,
    });
  });

  app.get('/api/storage/stats', auth.middleware('admin'), (req, res) => {
    const force = String(req.query.refresh || '') === '1';
    const now = Date.now();
    if (!force && storageStatsCache.data && now - storageStatsCache.at < 10000) {
      return res.json({ ...storageStatsCache.data, cached: true });
    }
    const data = collectServerStorageStats();
    storageStatsCache.data = data;
    storageStatsCache.at = now;
    res.json({ ...data, cached: false });
  });

  app.post('/api/storage/cleanup', auth.middleware('admin'), (req, res) => {
    const body = req.body || {};
    try {
      let freedBytes = 0;
      let stagingResult = null;
      let compactResult = null;
      if (body.purgeIdleStaging !== false) {
        stagingResult = transfers.purgeIdleStaging();
        freedBytes += stagingResult.freedBytes || 0;
      }
      if (body.compactMessages !== false) {
        compactResult = messageStore.compact();
        freedBytes += compactResult.savedBytes || 0;
      }
      invalidateStorageCache();
      audit.write({
        action: 'storage.cleanup',
        actor: req.auth.actor,
        freedBytes,
        stagingResult,
        compactResult,
      });
      res.json({ ok: true, freedBytes, staging: stagingResult, messages: compactResult, stats: collectServerStorageStats() });
    } catch (err) {
      res.status(500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.post('/api/devices/:deviceId/storage/clean', auth.middleware('admin'), async (req, res) => {
    const { deviceId } = req.params;
    const scope = String(req.body?.scope || '');
    if (scope !== 'guests' && scope !== 'inbox') {
      return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'scope 只能是 guests / inbox' });
    }
    if (!assertDeviceAccess(req, res, deviceId)) return;
    try {
      const data = await hub.sendRpc(deviceId, 'storage.clean', { scope }, 30000);
      invalidateStorageCache();
      audit.write({
        action: 'storage.clean_device',
        actor: req.auth.actor,
        deviceId,
        scope,
        deletedFiles: data?.deletedFiles || 0,
        freedBytes: data?.freedBytes || 0,
      });
      res.json({ ok: true, deviceId, scope, result: data });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/transfers', auth.middleware('read'), (_req, res) => {
    res.json({ ok: true, transfers: transfers.listTransfers() });
  });

  app.post('/api/transfers/:transferId/cancel', auth.middleware('transfer'), async (req, res) => {
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能取消传输任务' });
    try {
      const transfer = await transfers.cancelTransfer(req.params.transferId, req.auth.actor);
      res.json({ ok: true, transfer });
    } catch (err) {
      res.status(404).json({ ok: false, code: err.code || 'E_NOFILE', msg: err.message });
    }
  });

  app.get('/api/transfers/:transferId/file', auth.middleware('read'), (req, res) => {
    const t = transfers.getTransfer(req.params.transferId);
    if (!t || t.direction !== 'download' || t.status !== 'ready' || !fs.existsSync(t.stagingPath)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '下载文件尚未就绪或已过期' });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(t.filename)}`
    );
    if (t.sha256) res.setHeader('X-File-Sha256', t.sha256);
    fs.createReadStream(t.stagingPath).pipe(res);
  });

  // ========== 数据面：供 Agent 使用的一次性令牌通道 ==========
  app.get('/transfer/:token', (req, res) => transfers.handleAgentPull(req, res));
  app.put('/transfer/:token', (req, res) => transfers.handleAgentPush(req, res));

  // ========== Web 静态资源 ==========
  const webRoot = path.resolve(SERVER_ROOT, '../web');
  if (fs.existsSync(webRoot)) {
    app.use(express.static(webRoot));
  }

  const tlsOptions = {
    cert: fs.readFileSync(config.tls.certPath),
    key: fs.readFileSync(config.tls.keyPath),
    minVersion: 'TLSv1.2',
  };
  const httpsServer = https.createServer(tlsOptions, app);
  httpsServer.keepAliveTimeout = 65000;
  httpsServer.headersTimeout = 66000;
  httpsServer.on('clientError', (_err, socket) => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  hub.attachUpgrade(httpsServer);

  const shutdown = () => {
    clearInterval(sseKeepalive);
    clearInterval(setupSweep);
    transfers.stop();
    hub.closeAll();
    httpsServer.close();
  };

  return { config, app, httpsServer, hub, transfers, shutdown };
}

// 直接作为主模块启动
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const { config, httpsServer, shutdown } = createServerApp();
  httpsServer.listen(config.port, config.host, () => {
    console.log(`[LocalLink Server] HTTPS + WSS listening on https://${config.host}:${config.port}`);
    console.log(`[LocalLink Server] Public Base URL: ${config.publicBaseUrl}`);
  });
  process.on('SIGTERM', () => {
    console.log('[LocalLink Server] 收到 SIGTERM，正在优雅退出...');
    shutdown();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    console.log('[LocalLink Server] 收到 SIGINT，正在优雅退出...');
    shutdown();
    process.exit(0);
  });
}
