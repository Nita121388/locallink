import crypto from 'node:crypto';
import fs from 'node:fs';

import { buildFingerprint, fingerprintIsStrong, fingerprintShort } from './deviceIdentity.js';

/**
 * 去账号化认证（设计 07）
 *
 * 只保留三类主体：
 *   1. device:<deviceId> —— 本机 Agent 通过 127.0.0.1 自证（device-login），自动授予 admin
 *   2. guest:<guestId>  —— 未安装 Agent 的浏览器默认访客（可发文本/隔离文件）
 *   3. token:<name>     —— CLI / Skill 使用的 Bearer API Token
 *
 * 用户名 / 密码 / 恢复码 / 邀请码 / 注册等账号体系已彻底移除；
 * 旧 config.json 里残留的 users / admin 字段在加载时直接忽略，不报错。
 */

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

const codedError = (code, msg) => {
  const err = new Error(msg);
  err.code = code;
  return err;
};

/** 本机设备主人：设备免登录固定授予的权限（设计 08 权限纠偏：不再自动含 admin） */
export const DEVICE_SCOPES = Object.freeze(['read', 'transfer', 'exec']);

/** 个人模式主人（master passphrase）会话权限 */
export const MASTER_SCOPES = Object.freeze(['read', 'transfer', 'exec', 'admin']);

/**
 * CLI/AI 凭证可授予的动作上限：故意不含 admin。
 * 凭证是「设备代理权」，不是「主人权」——批准一次不能等于永久全权，
 * 审批类操作（批别人的申请 / 签凭证 / 吊销）永远留在人手里。
 */
export const TOKEN_SCOPES = Object.freeze(['read', 'transfer', 'exec']);

const SCRYPT_DEFAULTS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64 });

/** scrypt 加盐哈希（设计 09 §3.2 / §9.2.4）：只落盘 salt + hash，绝不明文保存口令 */
function scryptHash(passphrase, saltHex, params = SCRYPT_DEFAULTS) {
  const { N, r, p, keylen } = { ...SCRYPT_DEFAULTS, ...(params || {}) };
  return crypto.scryptSync(String(passphrase), Buffer.from(String(saltHex), 'hex'), keylen, { N, r, p });
}

/** 生成主口令哈希记录（init-config 与运行时共用同一套参数） */
export function hashMasterPassphrase(passphrase) {
  const salt = crypto.randomBytes(32).toString('hex');
  return {
    enabled: true,
    salt,
    hash: scryptHash(passphrase, salt).toString('hex'),
    ...SCRYPT_DEFAULTS,
  };
}

/** 会话 Cookie：无状态签名 token（服务端重启不掉登录） */
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export class AuthManager {
  constructor(config) {
    this.config = config;
    this.loginFailures = new Map(); // ip -> { count, lockedUntil }
    this.cookieName = 'll_session';
    this._configStamp = 0;
    this._ensureAuthConfig();
  }

  // ---------------------------------------------------------------- 配置

  _ensureAuthConfig() {
    if (!this.config.auth || typeof this.config.auth !== 'object') {
      this.config.auth = {};
    }
    if (!this.config.auth.secret) {
      this.config.auth.secret = crypto.randomBytes(32).toString('hex');
      this._persistConfig();
    }
    if (typeof this.config.auth.sessionTtlHours !== 'number') {
      this.config.auth.sessionTtlHours = 12;
    }
    if (typeof this.config.auth.rememberTtlDays !== 'number') {
      this.config.auth.rememberTtlDays = 365; // 一年内免登录：电脑即用户
    }
    // 仪器身份稳定：默认在 hello 时记录指纹（认证通过后绑定，不改变任何权限）
    if (!this.config.auth.identity || typeof this.config.auth.identity !== 'object') {
      this.config.auth.identity = {};
    }
    const idn = this.config.auth.identity;
    if (typeof idn.bindOnHello !== 'boolean') idn.bindOnHello = true;
    if (typeof idn.adopt !== 'boolean') idn.adopt = true;
    if (typeof idn.adoptPersonal !== 'boolean') idn.adoptPersonal = false;

    // 设备免登录（每台装了 agent 的电脑＝本机主人，打开网页即进入）
    // 权限纠偏（设计 08）：普通设备不再默认 admin，全局管理员改走 SSH 免密认证
    const dl = this.config.auth.deviceLogin && typeof this.config.auth.deviceLogin === 'object'
      ? this.config.auth.deviceLogin
      : {};
    dl.enabled = dl.enabled !== false;
    dl.scopes = DEVICE_SCOPES.slice();
    this.config.auth.deviceLogin = dl;

    // SSH 免密管理员认证（设计 08 §3）：sshUser/host 用于拼挑战命令与核销脚本提示
    if (!this.config.auth.sshAdmin || typeof this.config.auth.sshAdmin !== 'object') {
      this.config.auth.sshAdmin = {};
    }
    const sa = this.config.auth.sshAdmin;
    if (!sa.sshUser) sa.sshUser = this.config.serverMode === 'personal' ? 'root' : 'mengzhonghua';
    if (!sa.host) {
      try {
        const u = new URL(this.config.publicBaseUrl || '');
        sa.host = u.hostname || '192.168.11.15';
      } catch {
        sa.host = '192.168.11.15';
      }
    }
    if (!sa.scriptPath) sa.scriptPath = '~/primary/projects/locallink/server/scripts/approve-admin.js';
    if (typeof sa.adminTtlDays !== 'number') sa.adminTtlDays = 365;

    // 匿名访客（任何内网用户打开网页即可发文本/文件，不注册）
    if (!this.config.auth.guest || typeof this.config.auth.guest !== 'object') {
      this.config.auth.guest = {
        enabled: true,
        allowRead: false, // 访客不可读设备内容
        ratePerMinute: 20,
        maxFileBytes: 200 * 1024 * 1024,
        dailyBytes: 2 * 1024 * 1024 * 1024,
      };
    }
    // 个人模式红线（设计 09 §3.1）：彻底关闭匿名访客
    if (this.config.serverMode === 'personal') {
      this.config.auth.guest.enabled = false;
    }
    // 个人主口令（master passphrase）：已设置则保留，未设置则 enabled=false
    if (!this.config.auth.master || typeof this.config.auth.master !== 'object') {
      this.config.auth.master = { enabled: false, salt: '', hash: '', ...SCRYPT_DEFAULTS };
    }
    // 旧账号体系残留字段：忽略但保留在文件里不报错
    this.config.users = [];
    this.config.admin = undefined;
  }

  // ---------------------------------------------------------------- 仪器身份稳定（指纹）

  /**
   * 认领策略（设计：同一台仪器重装后仍是同一条记录）
   * - `adopt`：是否允许「无凭据但指纹命中离线记录」自动认领，默认 true；
   * - `adoptPersonal`：个人公网模式默认 false（指纹可伪造，公网只走管理员合并）；
   * - `bindOnHello`：认证通过时记录指纹，默认 true。
   */
  get identityPolicy() {
    this._reloadIfChanged();
    const cfg = (this.config.auth && this.config.auth.identity) || {};
    const personal = this.config.serverMode === 'personal';
    return {
      adopt: personal ? cfg.adoptPersonal === true : cfg.adopt !== false,
      adoptPersonal: cfg.adoptPersonal === true,
      bindOnHello: cfg.bindOnHello !== false,
    };
  }

  /** 按指纹找候选记录（可能多条：克隆镜像 / 同型号同主机名） */
  findDevicesByFingerprint(fingerprint) {
    const fp = String(fingerprint || '').trim();
    if (!fp) return [];
    this._reloadIfChanged();
    return (this.config.devices || []).filter((d) => d.fingerprint === fp);
  }

  /** 具体某台设备的指纹（视图/诊断用） */
  getDeviceFingerprint(deviceId) {
    const d = (this.config.devices || []).find((x) => x.deviceId === deviceId);
    return d ? d.fingerprint || '' : '';
  }

  /**
   * 认证通过时把指纹绑到记录上。
   * 只在「首次绑定」或「指纹确实变了」时落盘，避免每次重连都重写 config.json。
   * 换网卡会改变指纹：旧指纹保留在 fingerprintAlt 里供诊断，不覆盖主指纹，
   * 否则一台机器插拔一次 USB 网卡就会丢掉身份锚点。
   */
  bindDeviceFingerprint(deviceId, fingerprint) {
    const fp = String(fingerprint || '').trim();
    if (!fp) return { bound: false, reason: 'no_fingerprint' };
    const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry) return { bound: false, reason: 'no_device' };
    if (entry.fingerprint === fp) return { bound: false, reason: 'unchanged' };
    if (!entry.fingerprint) {
      entry.fingerprint = fp;
      entry.fingerprintAt = Date.now();
      try {
        this._persistConfig();
      } catch {
        // 配置只读时不影响在线运行
      }
      return { bound: true, reason: 'first_bind' };
    }
    entry.fingerprintAlt = fp;
    entry.fingerprintAltAt = Date.now();
    try {
      this._persistConfig();
    } catch {
      // ignore
    }
    return { bound: false, reason: 'fingerprint_changed' };
  }

  /**
   * 认领预判（纯函数，不做任何写入）：把「这次 hello 该不该复用旧身份」的判断集中在一处。
   * 返回 { ok:true, entry } 或 { ok:false, reason }。
   * 调用方必须自己再确认「该记录当前不在线」，否则会顶掉正在运行的仪器。
   */
  resolveAdoption({ fingerprint, isOnline = () => false, excludeDeviceId = null } = {}) {
    const policy = this.identityPolicy;
    if (!policy.adopt) return { ok: false, reason: 'adopt_disabled' };
    const fp = String(fingerprint || '').trim();
    if (!fp) return { ok: false, reason: 'no_fingerprint' };
    if (!fingerprintIsStrong(fp)) return { ok: false, reason: 'weak_fingerprint' };
    const matches = this.findDevicesByFingerprint(fp).filter((d) => d.deviceId !== excludeDeviceId);
    if (!matches.length) return { ok: false, reason: 'no_match' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous', matches };
    const entry = matches[0];
    if (entry.deviceKind === 'mobile') return { ok: false, reason: 'mobile' };
    if (isOnline(entry.deviceId)) return { ok: false, reason: 'target_online', entry };
    return { ok: true, entry };
  }

  /** 删除若干条设备记录（认领占位记录时用；只动配置，不动消息数据） */
  dropDevices(deviceIds) {
    const ids = new Set((Array.isArray(deviceIds) ? deviceIds : [deviceIds]).filter(Boolean));
    if (!ids.size) return 0;
    const before = (this.config.devices || []).length;
    this.config.devices = (this.config.devices || []).filter((d) => !ids.has(d.deviceId));
    const removed = before - this.config.devices.length;
    if (removed) {
      try {
        this._persistConfig();
      } catch {
        // ignore
      }
    }
    return removed;
  }

  /**
   * 把提交上来的 deviceToken 绑到已存在的记录上（认领）：旧 token 立即失效。
   * 这是唯一会改写既有记录凭据的入口，只应由 deviceHub 在 resolveAdoption 通过后调用。
   */
  adoptDeviceIdentity(deviceId, deviceToken) {
    const token = String(deviceToken || '');
    if (token.length < 32) {
      const err = new Error('认领凭据长度不足');
      err.code = 'E_AUTH';
      throw err;
    }
    const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry) {
      const err = new Error('设备不存在');
      err.code = 'E_NOFILE';
      throw err;
    }
    entry.tokenSha256 = sha256Hex(token);
    entry.adoptedAt = Date.now();
    entry.adoptCount = (Number(entry.adoptCount) || 0) + 1;
    this._persistConfig();
    return entry;
  }

  /** 审计用：指纹短哈希 */
  fingerprintShort(fingerprint) {
    return fingerprintShort(fingerprint);
  }

  /** 由 hello 字段直接算指纹（避免各调用点口径不一致） */
  fingerprintOf(payload) {
    return buildFingerprint(payload || {});
  }

  /** 是否已设置个人主口令 */
  hasMasterPassphrase() {
    const m = this._master();
    return !!(m.enabled && m.salt && m.hash);
  }

  _master() {
    this._reloadIfChanged();
    if (!this.config.auth.master || typeof this.config.auth.master !== 'object') {
      this.config.auth.master = { enabled: false, salt: '', hash: '', ...SCRYPT_DEFAULTS };
    }
    return this.config.auth.master;
  }

  /** 设置/轮换主口令（scrypt 加盐，落盘仅哈希） */
  setMasterPassphrase(passphrase) {
    const pass = String(passphrase || '');
    if (pass.length < 8) throw codedError('E_USAGE', '主口令至少 8 个字符');
    const salt = crypto.randomBytes(32).toString('hex');
    const hash = scryptHash(pass, salt).toString('hex');
    const m = this._master();
    m.enabled = true;
    m.salt = salt;
    m.hash = hash;
    Object.assign(m, SCRYPT_DEFAULTS);
    this._persistConfig();
    return true;
  }

  /** 校验主口令（常数时间比较） */
  verifyMasterPassphrase(passphrase) {
    const m = this._master();
    if (!m.enabled || !m.salt || !m.hash) return false;
    let actual;
    try {
      actual = scryptHash(String(passphrase || ''), m.salt, m).toString('hex');
    } catch {
      return false;
    }
    return timingSafeEqualHex(actual, String(m.hash));
  }

  _persistConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
      if (this.config.auth) raw.auth = this.config.auth;
      // 设备侧也有需要持久化的字段（如 blockedGuests）
      if (Array.isArray(this.config.devices)) raw.devices = this.config.devices;
      if (this.config.guests && typeof this.config.guests === 'object') raw.guests = this.config.guests;
      if (Array.isArray(this.config.apiTokens)) raw.apiTokens = this.config.apiTokens;
      if (Array.isArray(this.config.grants)) raw.grants = this.config.grants;
      // 旧字段不再回写；若文件里仍残留 users/admin，原样保留不影响运行
      fs.writeFileSync(this.config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    } catch {
      // 配置只读时不影响内存态运行
    }
  }

  /**
   * config.json 被外部改动（手工编辑）后自动重载，不用重启服务。
   * 旧版残留的 users 字段直接忽略。
   */
  _reloadIfChanged() {
    try {
      const st = fs.statSync(this.config.configPath);
      if (st.mtimeMs <= this._configStamp) return;
      this._configStamp = st.mtimeMs;
      const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
      if (raw.auth && typeof raw.auth === 'object') {
        Object.assign(this.config.auth, raw.auth);
        // 强制维持去账号化后的固定策略
        const dl = this.config.auth.deviceLogin || {};
        dl.enabled = dl.enabled !== false;
        dl.scopes = DEVICE_SCOPES.slice();
        this.config.auth.deviceLogin = dl;
      }
      if (Array.isArray(raw.apiTokens)) this.config.apiTokens = raw.apiTokens;
      if (Array.isArray(raw.devices)) this.config.devices = raw.devices;
      if (Array.isArray(raw.grants)) this.config.grants = raw.grants;
      if (raw.guests && typeof raw.guests === 'object') this.config.guests = raw.guests;
    } catch {
      // 文件正在写入/不可读时忽略，下次再试
    }
  }

  // ---------------------------------------------------------------- 限流

  getClientIp(req) {
    return req.socket?.remoteAddress || 'unknown';
  }

  _rlKey(ip, scope) {
    return `${scope || 'login'}:${ip}`;
  }

  checkRateLimit(ip, scope = 'login') {
    const rec = this.loginFailures.get(this._rlKey(ip, scope));
    if (!rec) return { blocked: false };
    if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
      return { blocked: true, retryAfterSec: Math.ceil((rec.lockedUntil - Date.now()) / 1000) };
    }
    if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
      this.loginFailures.delete(this._rlKey(ip, scope));
    }
    return { blocked: false };
  }

  recordLoginFailure(ip, scope = 'login', { limit = 5, lockMs = 5 * 60 * 1000 } = {}) {
    const key = this._rlKey(ip, scope);
    const rec = this.loginFailures.get(key) || { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= limit) {
      rec.lockedUntil = Date.now() + lockMs;
      rec.count = 0;
    }
    this.loginFailures.set(key, rec);
  }

  clearLoginFailure(ip, scope = 'login') {
    this.loginFailures.delete(this._rlKey(ip, scope));
  }

  // ---------------------------------------------------------------- 会话（无状态签名 Cookie）

  _sign(payload) {
    const body = b64url(JSON.stringify(payload));
    const mac = crypto.createHmac('sha256', this.config.auth.secret).update(body).digest('hex');
    return `${body}.${mac}`;
  }

  _verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const idx = token.lastIndexOf('.');
    const body = token.slice(0, idx);
    const mac = token.slice(idx + 1);
    const expected = crypto.createHmac('sha256', this.config.auth.secret).update(body).digest('hex');
    if (!timingSafeEqualHex(mac, expected)) return null;
    let payload;
    try {
      payload = JSON.parse(unb64url(body).toString('utf8'));
    } catch {
      return null;
    }
    if (!payload || !payload.exp || Date.now() > payload.exp) return null;
    // 设备免登录会话（含 SSH 认证后绑定本机的管理员会话）
    if (payload.d) {
      const device = (this.config.devices || []).find((x) => x.deviceId === payload.d);
      if (!device) return null;
      // 令牌轮换（deviceSessionEpoch）：轮换后旧会话立即失效，否则「轮换」只是换了张纸
      if ((payload.e || 0) !== (device.sessionEpoch || 0)) return null;
      return {
        username: `device:${payload.d}`,
        isDevice: true,
        deviceId: payload.d,
        scopes: Array.isArray(payload.s) ? payload.s : DEVICE_SCOPES.slice(),
      };
    }
    // 访客会话
    if (payload.g) {
      return {
        username: `guest:${payload.g}`,
        isGuest: true,
        guestId: payload.g,
        displayName: payload.n || '',
        scopes: ['read', 'transfer', 'send'],
      };
    }
    // SSH 免密认证的管理员会话（未绑定本机设备：纯管理员）
    if (payload.admin) {
      return {
        username: 'admin:ssh',
        isAdminSession: true,
        scopes: Array.isArray(payload.s) ? payload.s : MASTER_SCOPES.slice(),
      };
    }
    // 个人模式主人会话（主口令登录 / 首个认领设备）：365 天，无需 SSH
    if (payload.m) {
      return {
        username: 'owner:master',
        isMaster: true,
        scopes: Array.isArray(payload.s) ? payload.s : MASTER_SCOPES.slice(),
      };
    }
    // 账号会话已彻底移除：旧 Cookie 一律视为未认证
    return null;
  }

  get deviceLoginPolicy() {
    this._reloadIfChanged();
    const cfg = this.config.auth.deviceLogin || {};
    return {
      enabled: cfg.enabled !== false,
      scopes: DEVICE_SCOPES.slice(),
    };
  }

  get guestPolicy() {
    this._reloadIfChanged();
    const cfg = this.config.auth.guest || {};
    return {
      // 个人模式：无论配置怎么改都强制关闭匿名访客（红线）
      enabled: this.config.serverMode === 'personal' ? false : cfg.enabled !== false,
      allowRead: cfg.allowRead === true,
      ratePerMinute: Number(cfg.ratePerMinute) || 20,
      maxFileBytes: Number(cfg.maxFileBytes) || 200 * 1024 * 1024,
      dailyBytes: Number(cfg.dailyBytes) || 2 * 1024 * 1024 * 1024,
    };
  }

  // ---------------------------------------------------------------- 访客名录（名字/头像/计数持久化）

  get guests() {
    this._reloadIfChanged();
    if (!this.config.guests || typeof this.config.guests !== 'object') this.config.guests = {};
    return this.config.guests;
  }

  getGuest(guestId) {
    const g = this.guests[guestId];
    return g || null;
  }

  upsertGuest(guestId, patch = {}) {
    const guests = this.guests;
    const now = Date.now();
    const prev = guests[guestId] || { createdAt: now, sentCount: 0, bytesToday: 0, bytesDay: '' };
    guests[guestId] = {
      ...prev,
      ...patch,
      lastActiveAt: patch.lastActiveAt || now,
    };
    this._persistConfig();
    return guests[guestId];
  }

  /** 记录一次发送（用于名片统计与每日配额） */
  touchGuestUsage(guestId, bytes = 0) {
    const guests = this.guests;
    const today = new Date().toISOString().slice(0, 10);
    const prev = guests[guestId] || { createdAt: Date.now(), sentCount: 0, bytesToday: 0, bytesDay: today };
    if (prev.bytesDay !== today) {
      prev.bytesDay = today;
      prev.bytesToday = 0;
    }
    prev.sentCount = (prev.sentCount || 0) + 1;
    prev.bytesToday = (prev.bytesToday || 0) + bytes;
    prev.lastActiveAt = Date.now();
    guests[guestId] = prev;
    this._persistConfig();
    return prev;
  }

  listGuests() {
    const guests = this.guests;
    return Object.entries(guests)
      .map(([id, g]) => ({
        id,
        name: g.name || '',
        firstSeenAt: g.createdAt || null,
        lastActiveAt: g.lastActiveAt || null,
        sentCount: g.sentCount || 0,
      }))
      .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
  }

  /** 拉黑/解除（按设备维度：config.devices[].blockedGuests） */
  setGuestBlocked(deviceId, guestId, blocked) {
    const device = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    if (!device) throw codedError('E_NOFILE', '设备不存在');
    if (!Array.isArray(device.blockedGuests)) device.blockedGuests = [];
    const idx = device.blockedGuests.indexOf(guestId);
    if (blocked && idx < 0) device.blockedGuests.push(guestId);
    if (!blocked && idx >= 0) device.blockedGuests.splice(idx, 1);
    this._persistConfig();
    return device.blockedGuests;
  }

  isGuestBlocked(deviceId, guestId) {
    const device = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    return !!(device && Array.isArray(device.blockedGuests) && device.blockedGuests.includes(guestId));
  }

  /** 访客会话：匿名但持久（guestId 存浏览器 localStorage），scope 仅 send */
  createGuestSession(guestId, { name, remember = true } = {}) {
    const policy = this.guestPolicy;
    if (!policy.enabled) throw codedError('E_DENY', '访客发送已关闭');
    const id = String(guestId || '').trim();
    if (!/^g-[A-Za-z0-9-]{6,64}$/.test(id)) throw codedError('E_BAD_REQ', 'guestId 格式不合法');
    const hours = remember ? this.config.auth.rememberTtlDays * 24 : this.config.auth.sessionTtlHours;
    const iat = Date.now();
    const exp = iat + hours * 3600 * 1000;
    return {
      token: this._sign({ g: id, n: String(name || '').slice(0, 40), iat, exp }),
      maxAgeSec: Math.floor(hours * 3600),
      scopes: ['read', 'transfer', 'send'],
      actor: `guest:${id}`,
    };
  }

  /** 设备免登录会话：主体是 device:<deviceId>，不是某个真人账号 */
  createDeviceSession(deviceId, { remember = true, admin = true } = {}) {
    const policy = this.deviceLoginPolicy;
    if (!policy.enabled) throw codedError('E_DENY', '设备免登录已关闭');
    const hours = remember ? this.config.auth.rememberTtlDays * 24 : this.config.auth.sessionTtlHours;
    const iat = Date.now();
    const exp = iat + hours * 3600 * 1000;
    // 服务端本机设备（init-config 生成的 builtin 记录）＝ 管理员：
    // 登录前提仍是「能读到本机 127.0.0.1:8137/identity 的 webLoginKey」，
    // 不是按请求 IP 判断，所以反向代理伪造 X-Forwarded-For 拿不到这个身份。
    const entry = (this.config.devices || []).find((d) => d.deviceId === deviceId);
    let scopes = entry && entry.builtin === true ? MASTER_SCOPES.slice() : policy.scopes.slice();
    // 个人模式：这台云是你自己的，本机组件自证就是管理员。
    // 服务端 isOwnerSession 早就这么判定（personal && deviceId 即 owner），
    // 但会话 scopes 里没有 admin，界面就会显示「不是管理员」——两边必须对齐。
    if (admin && this.config.serverMode === 'personal' && !scopes.includes('admin')) scopes = [...scopes, 'admin'];
    if (!admin) scopes = scopes.filter((sc) => sc !== 'admin');
    return {
      token: this._sign({ d: deviceId, iat, exp, s: scopes, e: entry?.sessionEpoch || 0 }),
      maxAgeSec: Math.floor(hours * 3600),
      scopes,
      actor: `device:${deviceId}`,
    };
  }

  /**
   * SSH 免密认证后的管理员会话（设计 08 §3）：
   * - 1 年免登（adminTtlDays，默认 365 天）；
   * - 若当前浏览器同时绑定本机 Agent（deviceId），一并保留本机 deviceId
   *   （既全局管理，又可在选中自己电脑时切换本机执行权限）；
   */
  createAdminSession({ deviceId = null, ttlDays = null } = {}) {
    const days = Number(ttlDays) || Number(this.config.auth.sshAdmin?.adminTtlDays) || 365;
    const scopes = ['read', 'transfer', 'exec', 'admin'];
    const iat = Date.now();
    const exp = iat + days * 24 * 3600 * 1000;
    const payload = deviceId ? { d: deviceId, iat, exp, s: scopes } : { iat, exp, s: scopes, admin: true };
    return {
      token: this._sign(payload),
      maxAgeSec: Math.floor(days * 24 * 3600),
      scopes,
      actor: deviceId ? `device:${deviceId}` : 'admin:ssh',
    };
  }

  /**
   * 个人模式主人会话（主口令登录，设计 09 §3.2 场景 B）
   * - 1 年免登（记住 TTL，默认 365 天）；
   * - 固定全量权限，但不绑定任何设备（管理全部个人设备与工作区）。
   */
  createMasterSession({ ttlDays = null } = {}) {
    const days = Number(ttlDays) || Number(this.config.auth.rememberTtlDays) || 365;
    const scopes = MASTER_SCOPES.slice();
    const iat = Date.now();
    const exp = iat + days * 24 * 3600 * 1000;
    return {
      token: this._sign({ m: 1, iat, exp, s: scopes }),
      maxAgeSec: Math.floor(days * 24 * 3600),
      scopes,
      actor: 'owner:master',
    };
  }

  verifyDevice(deviceId, token) {
    if (!deviceId || !token) return null;
    const entry = this.config.devices.find((d) => d.deviceId === deviceId);
    if (!entry) return null;
    const actualHash = sha256Hex(token);
    if (!timingSafeEqualHex(actualHash, entry.tokenSha256)) return null;
    return entry;
  }

  authenticateRequest(req, requiredScope) {
    this._reloadIfChanged();
    // 1. Bearer API Token
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const tokenHash = sha256Hex(token);
      for (const item of this.config.apiTokens) {
        if (timingSafeEqualHex(tokenHash, item.tokenSha256)) {
          if (item.revokedAt) {
            return { ok: false, status: 401, code: 'E_REVOKED', msg: 'CLI 凭证已被吊销，请重新申请' };
          }
          if (Number(item.expiresAt) > 0 && Number(item.expiresAt) <= Date.now()) {
            return { ok: false, status: 401, code: 'E_EXPIRED', msg: 'CLI 凭证已到期，请重新申请' };
          }
          const scopes = Array.isArray(item.scopes) ? item.scopes : [];
          if (requiredScope && !scopes.includes(requiredScope) && !scopes.includes('admin')) {
            return { ok: false, status: 403, code: 'E_DENY', msg: `Token 缺少权限: ${requiredScope}` };
          }
          this._touchToken(item);
          return {
            ok: true,
            actor: `token:${item.name}`,
            authType: 'bearer',
            scopes,
            isAdmin: scopes.includes('admin'),
            // 凭证代表哪台设备：让它和「人坐在那台机器前」等价（本机免授权、可开 presence）
            deviceId: item.boundDeviceId ? String(item.boundDeviceId) : null,
            tokenName: item.name,
          };
        }
      }
      return { ok: false, status: 401, code: 'E_AUTH', msg: '无效的 API Token' };
    }

    // 2. 浏览器会话 Cookie（签名 token，服务端重启不掉登录）
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[this.cookieName];
    if (raw) {
      const user = this._verify(raw);
      if (user) {
        const scopes = user.scopes || ['read'];
        if (requiredScope && !scopes.includes(requiredScope) && !scopes.includes('admin')) {
          return { ok: false, status: 403, code: 'E_DENY', msg: `身份缺少权限: ${requiredScope}` };
        }
        return {
          ok: true,
          actor: user.isDevice
            ? `device:${user.deviceId}`
            : user.isGuest
              ? `guest:${user.guestId}`
              : user.isMaster
                ? 'owner:master'
                : 'admin:ssh',
          authType: 'cookie',
          scopes,
          isAdmin: scopes.includes('admin'),
          isMaster: !!user.isMaster,
          username: user.username,
          deviceId: user.deviceId || null,
          guestId: user.guestId || null,
          displayName: user.displayName || '',
        };
      }
    }

    return { ok: false, status: 401, code: 'E_AUTH', msg: '未认证或会话已过期' };
  }

  middleware(requiredScope = 'read') {
    return (req, res, next) => {
      const result = this.authenticateRequest(req, requiredScope);
      if (!result.ok) {
        return res.status(result.status).json({ ok: false, code: result.code, msg: result.msg });
      }
      req.auth = result;
      next();
    };
  }

  // ---------------------------------------------------------------- API Token（原有能力）

  listTokens() {
    const now = Date.now();
    const labelOf = (deviceId) => {
      const d = deviceId ? (this.config.devices || []).find((x) => x.deviceId === deviceId) : null;
      return d ? d.label || String(deviceId).slice(0, 8) : '';
    };
    return this.config.apiTokens.map((t) => {
      const expiresAt = Number(t.expiresAt) || 0;
      return {
        name: t.name,
        scopes: Array.isArray(t.scopes) ? t.scopes : [],
        createdAt: t.createdAt || null,
        lastUsedAt: t.lastUsedAt || null,
        boundDeviceId: t.boundDeviceId || null,
        boundDeviceLabel: labelOf(t.boundDeviceId),
        expiresAt,
        issuedBy: t.issuedBy || '',
        purpose: t.purpose || '',
        status: t.revokedAt
          ? 'revoked'
          : expiresAt > 0 && expiresAt <= now
            ? 'expired'
            : 'active',
        // 剩余期限（秒），前端直接展示，不重复算
        remainingSec: expiresAt > 0 ? Math.max(0, Math.floor((expiresAt - now) / 1000)) : null,
      };
    });
  }

  /** 当前设备自己名下的凭证（非主人也能看自己的，不暴露别人的） */
  listTokensForDevice(deviceId) {
    const id = String(deviceId || '');
    if (!id) return [];
    return this.listTokens().filter((t) => t.boundDeviceId === id);
  }

  /** 记录一次凭证使用（内存里更新；最多 1 分钟落盘一次，避免每请求都写文件） */
  _touchToken(entry) {
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    if (Date.now() - (this._lastTokenPersist || 0) < 60_000) return;
    this._lastTokenPersist = Date.now();
    try {
      this._persistTokens();
    } catch {
      /* 只影响「最近使用」这行展示，不影响鉴权 */
    }
  }

  _persistTokens() {
    const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
    raw.apiTokens = this.config.apiTokens;
    fs.writeFileSync(this.config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  }

  /**
   * 签一张 CLI/AI 凭证。
   *
   * 与旧版的区别：可以绑定到某台设备、带到期时间、记录谁批的。
   * allowAdmin 只给「人」（master / SSH 管理员）自签时使用；请求审批流永远拿不到 admin。
   */
  createToken({
    name,
    scopes = ['read', 'transfer'],
    allowAdmin = false,
    boundDeviceId = '',
    expiresAt = 0,
    issuedBy = '',
    purpose = '',
    requestId = '',
  } = {}) {
    const cleanName = String(name || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanName)) {
      throw codedError('E_INTERNAL', 'Token 名称只能包含字母/数字/._-，长度 1-64');
    }
    if (this.config.apiTokens.some((t) => t.name === cleanName)) {
      throw codedError('E_EXISTS', `Token 名称已存在: ${cleanName}`);
    }
    const allowScopes = new Set(allowAdmin ? ['read', 'transfer', 'exec', 'admin'] : TOKEN_SCOPES);
    const finalScopes = Array.from(new Set((Array.isArray(scopes) ? scopes : []).filter((s) => allowScopes.has(s))));
    if (finalScopes.length === 0) finalScopes.push('read');

    const plaintext = crypto.randomBytes(32).toString('hex');
    const entry = {
      name: cleanName,
      tokenSha256: sha256Hex(plaintext),
      scopes: finalScopes,
      createdAt: Date.now(),
    };
    if (boundDeviceId) entry.boundDeviceId = String(boundDeviceId);
    if (Number(expiresAt) > 0) entry.expiresAt = Number(expiresAt);
    if (issuedBy) entry.issuedBy = String(issuedBy);
    if (purpose) entry.purpose = String(purpose).slice(0, 200);
    if (requestId) entry.requestId = String(requestId);

    this.config.apiTokens.push(entry);
    this._persistTokens();
    return {
      plaintext,
      entry: {
        name: entry.name,
        scopes: entry.scopes,
        createdAt: entry.createdAt,
        boundDeviceId: entry.boundDeviceId || null,
        expiresAt: entry.expiresAt || 0,
      },
    };
  }

  deleteToken(name) {
    const idx = this.config.apiTokens.findIndex((t) => t.name === name);
    if (idx < 0) return false;
    this.config.apiTokens.splice(idx, 1);
    this._persistTokens();
    return true;
  }

  touchTokenUsage(name) {
    const entry = this.config.apiTokens.find((t) => t.name === name);
    if (entry) entry.lastUsedAt = Date.now();
  }
}
