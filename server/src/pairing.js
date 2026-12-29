import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { sha256Hex } from './auth.js';

/**
 * 个人模式配对（设计 09 §3.2 / §6）
 *
 * 四类流程：
 *  - A 首台设备：master-login 主口令直接成为主人；
 *  - B 新电脑敲门：pair/request → 6 位码 → 旧设备 pair/decide(approve) → pair/status 一次性换凭证 + 合体安装脚本；
 *  - C 手机：pair/qr-create 生成 5 分钟一次性二维码 → 手机打开 /pair/:token 即认证（register-mobile）；
 *  - D 兜底：门禁页底部「用个人主口令直接验证」。
 */

const genCode6 = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const genSecret = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');

export class PairingManager extends EventEmitter {
  constructor(config, auth, audit) {
    super();
    this.config = config;
    this.auth = auth;
    this.audit = audit;
    this.requests = new Map(); // requestId -> pair request
    this.qrTokens = new Map(); // qrToken -> { deviceId?, label?, expiresAt }
    this.installTokens = new Map(); // installToken -> { deviceId, deviceToken, label, platform, expiresAt }

    const sweep = setInterval(() => {
      const now = Date.now();
      for (const [id, req] of this.requests) {
        if (req.expiresAt + 60_000 < now) this.requests.delete(id);
      }
      for (const [tok, sess] of this.qrTokens) {
        if (sess.expiresAt < now) this.qrTokens.delete(tok);
      }
      for (const [tok, sess] of this.installTokens) {
        if (sess.expiresAt < now) this.installTokens.delete(tok);
      }
    }, 30_000);
    sweep.unref();
  }

  // ---------------------------------------------------------------- 设备登记（config.devices 热生效）

  createDeviceEntry({ label, platform = '', deviceKind = 'desktop', deviceToken = null, avatarEmoji = '', mobileClientId = '' }) {
    const deviceId = crypto.randomUUID();
    const token = deviceToken || crypto.randomBytes(32).toString('hex');
    const cleanKind = deviceKind === 'mobile' ? 'mobile' : 'desktop';
    const cleanClientId = String(mobileClientId || '').trim().slice(0, 64);
    const entry = {
      deviceId,
      label: String(label || '').trim() || `新设备-${deviceId.slice(0, 6)}`,
      tokenSha256: sha256Hex(token),
      platform: String(platform || '').toLowerCase(),
      deviceKind: cleanKind,
      ...(cleanKind === 'mobile' ? { capabilities: ['text', 'file'] } : {}),
      ...(cleanKind === 'mobile' && cleanClientId ? { mobileClientId: cleanClientId } : {}),
      // 门禁页允许用户挑一个 emoji 作为设备头像（不传则由服务端随机分配）
      ...(avatarEmoji ? { avatar: { emoji: String(avatarEmoji).slice(0, 8), bg: '#e2e8f0' } } : {}),
      pairedAt: Date.now(),
    };
    this.config.devices.push(entry);
    this.auth._persistConfig();
    return { entry, deviceId, deviceToken: token };
  }

  // ---------------------------------------------------------------- 6 位码反向审批

  /** 新设备敲门：生成 { requestId, code6, pollSecret, expiresAt }，并向已在线主人推送 SSE pair.request */
  createRequest({ deviceName, platform = '', deviceKind = 'desktop', ip = '', avatarEmoji = '' }) {
    const requestId = crypto.randomUUID();
    const pollSecret = genSecret();
    const now = Date.now();
    const ttlSec = Number(this.config.pair?.requestTtlSec) || 300;
    const req = {
      requestId,
      code6: genCode6(),
      pollSecret,
      deviceName: String(deviceName || '').trim().slice(0, 40) || '未命名设备',
      platform: String(platform || '').toLowerCase(),
      deviceKind: deviceKind === 'mobile' ? 'mobile' : 'desktop',
      avatarEmoji: String(avatarEmoji || '').slice(0, 8),
      ip,
      createdAt: now,
      expiresAt: now + ttlSec * 1000,
      status: 'pending',
    };
    this.requests.set(requestId, req);
    this.audit.write({ action: 'pair.request_created', requestId, deviceName: req.deviceName, ip });
    this.emit('pair.request', {
      requestId,
      deviceName: req.deviceName,
      platform: req.platform,
      deviceKind: req.deviceKind,
      ip,
      code6: req.code6,
      expiresAt: req.expiresAt,
    });
    return {
      requestId,
      code6: req.code6,
      pollSecret,
      expiresAt: req.expiresAt,
      ttlSec,
    };
  }

  getRequest(requestId) {
    return this.requests.get(String(requestId || '')) || null;
  }

  listPending() {
    const now = Date.now();
    return Array.from(this.requests.values())
      .filter((r) => r.status === 'pending' && r.expiresAt > now)
      .map((r) => ({
        requestId: r.requestId,
        deviceName: r.deviceName,
        platform: r.platform,
        deviceKind: r.deviceKind,
        ip: r.ip,
        code6: r.code6,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 主人审批：approve 时登记设备 + 生成一次性安装 Token */
  decide(requestId, action, { deviceKind } = {}) {
    const req = this.getRequest(requestId);
    if (!req) {
      const err = new Error('配对请求不存在或已过期');
      err.code = 'E_NOFILE';
      throw err;
    }
    if (Date.now() > req.expiresAt) {
      this.requests.delete(requestId);
      const err = new Error('确认码已过期，请在新设备上重新敲门');
      err.code = 'E_EXPIRED';
      throw err;
    }
    if (req.status !== 'pending') {
      const err = new Error('该请求已处理过');
      err.code = 'E_BUSY';
      throw err;
    }
    if (action !== 'approve' && action !== 'reject') {
      const err = new Error('action 只能是 approve / reject');
      err.code = 'E_USAGE';
      throw err;
    }
    if (action === 'reject') {
      req.status = 'rejected';
      req.decidedAt = Date.now();
      this.audit.write({ action: 'pair.rejected', requestId, deviceName: req.deviceName });
      this.emit('pair.decided', { requestId, status: 'rejected' });
      return { status: 'rejected' };
    }

    const kind = deviceKind === 'mobile' || req.deviceKind === 'mobile' ? 'mobile' : 'desktop';
    const { deviceId, deviceToken } = this.createDeviceEntry({
      label: req.deviceName,
      platform: req.platform,
      deviceKind: kind,
      avatarEmoji: req.avatarEmoji || '',
    });
    const installToken = this.createInstallToken({ deviceId, deviceToken, label: req.deviceName, platform: req.platform });

    req.status = 'approved';
    req.decidedAt = Date.now();
    req.deviceId = deviceId;
    req.deviceToken = deviceToken;
    req.installToken = installToken;
    req.deviceKind = kind;

    this.audit.write({
      action: 'pair.approved',
      requestId,
      deviceId,
      deviceName: req.deviceName,
      deviceKind: kind,
    });
    this.emit('pair.decided', { requestId, status: 'approved', deviceId, deviceKind: kind });
    return { status: 'approved', deviceId, deviceKind: kind };
  }

  /** 新设备轮询；获批后一次性换凭证（二次消费失败） */
  consumeStatus(requestId, pollSecret) {
    const req = this.getRequest(requestId);
    if (!req) {
      const err = new Error('配对请求不存在或已过期');
      err.code = 'E_NOFILE';
      throw err;
    }
    if (!pollSecret || pollSecret !== req.pollSecret) {
      const err = new Error('轮询密钥不正确');
      err.code = 'E_AUTH';
      throw err;
    }
    if (req.status === 'pending') {
      if (Date.now() > req.expiresAt) {
        this.requests.delete(requestId);
        const err = new Error('确认码已过期，请重新敲门');
        err.code = 'E_EXPIRED';
        throw err;
      }
      return { status: 'pending', expiresAt: req.expiresAt };
    }
    if (req.status === 'rejected') {
      return { status: 'rejected' };
    }
    if (req.status === 'approved') {
      // 一次性消费：首次返回凭证，之后 410
      const payload = {
        status: 'approved',
        deviceId: req.deviceId,
        deviceToken: req.deviceToken,
        deviceKind: req.deviceKind,
        install: this.installUrls(req.installToken),
        serverTime: Date.now(),
      };
      req.status = 'consumed';
      this.requests.delete(requestId);
      this.audit.write({ action: 'pair.credential_issued', requestId, deviceId: req.deviceId });
      return payload;
    }
    const err = new Error('凭证已领取过，请重新敲门');
    err.code = 'E_EXPIRED';
    throw err;
  }

  // ---------------------------------------------------------------- 一次性安装 Token（合体安装脚本）

  createInstallToken({ deviceId, deviceToken, label, platform }) {
    const token = `p-${genSecret(20)}`;
    this.installTokens.set(token, {
      deviceId,
      deviceToken,
      label,
      platform,
      expiresAt: Date.now() + (Number(this.config.pair?.installTokenTtlSec) || 1800) * 1000,
    });
    return token;
  }

  getInstallToken(token) {
    const sess = this.installTokens.get(String(token || ''));
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      this.installTokens.delete(String(token));
      return null;
    }
    return sess;
  }

  consumeInstallToken(token) {
    const sess = this.getInstallToken(token);
    if (sess) this.installTokens.delete(String(token));
    return sess;
  }

  installUrls(token) {
    return {
      installPageUrl: `/pair/${token}`,
      shUrl: `/pair/${token}/install.sh`,
      ps1Url: `/pair/${token}/install.ps1`,
      bundleUrl: `/pair/${token}/bundle.json`,
    };
  }

  // ---------------------------------------------------------------- 手机二维码（5 分钟一次性）

  createQrToken({ label = '' } = {}) {
    const token = `q-${genSecret(20)}`;
    const now = Date.now();
    const ttlSec = Number(this.config.pair?.qrTtlSec) || 300;
    this.qrTokens.set(token, { label: String(label || '').slice(0, 40), createdAt: now, expiresAt: now + ttlSec * 1000 });
    return {
      token,
      url: `${this.config.publicBaseUrl}/pair/${token}`,
      expiresAt: now + ttlSec * 1000,
      ttlSec,
    };
  }

  /** 手机扫码打开 /pair/:token：优先复用该浏览器已绑定的 mobile 身份，避免重复扫码产生幽灵手机设备 */
  claimQrToken(token, { existingDeviceId = null, clientId = '' } = {}) {
    const sess = this.qrTokens.get(String(token || ''));
    if (!sess || Date.now() > sess.expiresAt) {
      this.qrTokens.delete(String(token || ''));
      const err = new Error('二维码已过期或已被使用，请在电脑上重新生成');
      err.code = 'E_EXPIRED';
      throw err;
    }
    // 一次性使用
    this.qrTokens.delete(String(token));
    const cleanClientId = String(clientId || '').trim().slice(0, 64);
    const existing = this._findReusableMobile({ existingDeviceId, clientId: cleanClientId });
    if (existing) {
      let dirty = false;
      if (cleanClientId && existing.mobileClientId !== cleanClientId) {
        existing.mobileClientId = cleanClientId;
        dirty = true;
      }
      existing.lastSeenAt = Date.now();
      dirty = true;
      if (dirty) this.auth._persistConfig();
      this.audit.write({ action: 'pair.qr_reused_mobile', deviceId: existing.deviceId });
      return { deviceId: existing.deviceId, deviceToken: null, existing: true };
    }
    const { deviceId, deviceToken } = this.createDeviceEntry({
      label: sess.label || `手机-${new Date().toISOString().slice(5, 10)}`,
      platform: 'mobile',
      deviceKind: 'mobile',
      mobileClientId: cleanClientId,
    });
    this.audit.write({ action: 'pair.qr_claimed', deviceId });
    this.emit('device.added', { deviceId, label: sess.label, deviceKind: 'mobile', online: false });
    return { deviceId, deviceToken, existing: false };
  }

  _findReusableMobile({ existingDeviceId = null, clientId = '', knownDeviceId = '' } = {}) {
    const devices = this.config.devices || [];
    if (existingDeviceId) {
      const hit = devices.find((d) => d.deviceId === existingDeviceId && d.deviceKind === 'mobile');
      if (hit) return hit;
    }
    if (clientId) {
      const hit = devices.find((d) => d.deviceKind === 'mobile' && d.mobileClientId === clientId);
      if (hit) return hit;
    }
    if (knownDeviceId) {
      const hit = devices.find((d) => d.deviceId === knownDeviceId && d.deviceKind === 'mobile');
      if (hit) return hit;
    }
    return null;
  }

  /** 已认证浏览器升级/续绑为固定 mobile 身份（POST /api/devices/register-mobile） */
  registerMobile({ label = '', existingDeviceId = null, clientId = '', knownDeviceId = '' } = {}) {
    const cleanClientId = String(clientId || '').trim().slice(0, 64);
    const cleanKnownId = String(knownDeviceId || '').trim();
    const reused = this._findReusableMobile({
      existingDeviceId,
      clientId: cleanClientId,
      knownDeviceId: cleanKnownId,
    });
    if (reused) {
      let dirty = false;
      if (cleanClientId && reused.mobileClientId !== cleanClientId) {
        reused.mobileClientId = cleanClientId;
        dirty = true;
      }
      reused.lastSeenAt = Date.now();
      dirty = true;
      if (dirty) this.auth._persistConfig();
      return { deviceId: reused.deviceId, label: reused.label, existing: true };
    }
    const { entry, deviceId, deviceToken } = this.createDeviceEntry({
      label: label || `手机-${new Date().toISOString().slice(5, 10)}`,
      platform: 'mobile',
      deviceKind: 'mobile',
      mobileClientId: cleanClientId,
    });
    this.audit.write({ action: 'pair.mobile_registered', deviceId, label: entry.label });
    this.emit('device.added', { deviceId, label: entry.label, deviceKind: 'mobile', online: false });
    return { deviceId, label: entry.label, deviceToken, existing: false };
  }
}
