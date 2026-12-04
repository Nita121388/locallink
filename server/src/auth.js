import crypto from 'node:crypto';
import fs from 'node:fs';

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hashPasswordScrypt(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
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

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混的 I/O/0/1
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const MIN_PASSWORD_LEN = 8;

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
    this._migrateLegacyAdmin();
  }

  // ---------------------------------------------------------------- 配置与迁移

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
      this.config.auth.rememberTtlDays = 365; // 一年内免登录：不用记密码
    }
    if (typeof this.config.auth.openRegistration !== 'boolean') {
      this.config.auth.openRegistration = false;
    }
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
    // 设备免登录（每台装了 agent 的电脑＝一个用户，打开网页即进入）
    // autoAdmin !== false 时本机连服默认即管理员（免密跨设备管理，铁律 2）
    if (!this.config.auth.deviceLogin || typeof this.config.auth.deviceLogin !== 'object') {
      this.config.auth.deviceLogin = { enabled: true, scopes: ['read', 'transfer', 'exec', 'admin'] };
    } else if (
      this.config.auth.deviceLogin.autoAdmin !== false &&
      Array.isArray(this.config.auth.deviceLogin.scopes) &&
      !this.config.auth.deviceLogin.scopes.includes('admin')
    ) {
      // 旧版配置只写了 ['read','transfer','exec']：平滑升级，自动合并 admin
      this.config.auth.deviceLogin.scopes = [...this.config.auth.deviceLogin.scopes, 'admin'];
    }
    if (this.config.auth.inviteCode === undefined) {
      this.config.auth.inviteCode = null;
    }
    if (!Array.isArray(this.config.users)) {
      this.config.users = [];
    }
  }

  /** 兼容旧版单管理员配置（admin.passwordSalt/passwordHash） */
  _migrateLegacyAdmin() {
    if (this.config.users.length > 0) return;
    const legacy = this.config.admin || {};
    if (legacy.passwordHash && legacy.passwordSalt) {
      this.config.users.push({
        username: legacy.username || 'admin',
        salt: legacy.passwordSalt,
        hash: legacy.passwordHash,
        scopes: ['admin'],
        createdAt: Date.now(),
        recovery: null,
        source: 'legacy',
      });
      this._persistConfig();
    }
  }

  _persistConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
      if (this.config.users) raw.users = this.config.users;
      if (this.config.auth) raw.auth = this.config.auth;
      // 设备侧也有需要持久化的字段（如 blockedGuests）
      if (Array.isArray(this.config.devices)) raw.devices = this.config.devices;
      // 同步回 legacy 字段，老脚本（init-config 之外的运维习惯）仍可用
      const primary = this.config.users.find((u) => (u.scopes || []).includes('admin')) || this.config.users[0];
      if (primary) {
        raw.admin = {
          ...(raw.admin || {}),
          username: primary.username,
          passwordSalt: primary.salt,
          passwordHash: primary.hash,
        };
      }
      fs.writeFileSync(this.config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    } catch {
      // 配置只读时不影响内存态运行
    }
  }

  /**
   * config.json 被外部改动（npm run passwd / 手工编辑）后自动重载，
   * 不用重启服务。按 mtime 判断，开销只有一次 stat。
   */
  _reloadIfChanged() {
    try {
      const st = fs.statSync(this.config.configPath);
      if (st.mtimeMs <= this._configStamp) return;
      this._configStamp = st.mtimeMs;
      const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
      if (Array.isArray(raw.users) && raw.users.length > 0) this.config.users = raw.users;
      if (raw.auth && typeof raw.auth === 'object') Object.assign(this.config.auth, raw.auth);
      if (Array.isArray(raw.apiTokens)) this.config.apiTokens = raw.apiTokens;
      if (Array.isArray(raw.devices)) this.config.devices = raw.devices;
    } catch {
      // 文件正在写入/不可读时忽略，下次再试
    }
  }

  // ---------------------------------------------------------------- 用户

  get users() {
    return this.config.users;
  }

  getUser(username) {
    this._reloadIfChanged();
    return this.config.users.find((u) => u.username === username) || null;
  }

  listUsers() {
    this._reloadIfChanged();
    return this.config.users.map((u) => ({
      username: u.username,
      scopes: u.scopes || [],
      createdAt: u.createdAt || null,
      hasRecovery: !!(u.recovery && u.recovery.hash),
      passwordUpdatedAt: u.passwordUpdatedAt || null,
      source: u.source || 'register',
    }));
  }

  get isBootstrap() {
    return this.config.users.length === 0;
  }

  verifyUser(username, password) {
    const u = this.getUser(username);
    if (!u || !u.salt || !u.hash) return null;
    const { hash } = hashPasswordScrypt(password, u.salt);
    if (!timingSafeEqualHex(hash, u.hash)) return null;
    return u;
  }

  verifyAdmin(username, password) {
    const u = this.verifyUser(username, password);
    return !!(u && (u.scopes || []).includes('admin'));
  }

  static generateRecoveryCode() {
    const groups = [];
    for (let g = 0; g < 4; g++) {
      let s = '';
      for (let i = 0; i < 4; i++) s += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
      groups.push(s);
    }
    return groups.join('-');
  }

  static normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  _setPassword(user, password) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
      throw codedError('E_INTERNAL', `密码至少 ${MIN_PASSWORD_LEN} 位`);
    }
    const { salt, hash } = hashPasswordScrypt(password);
    user.salt = salt;
    user.hash = hash;
    user.passwordUpdatedAt = Date.now();
    const recoveryCode = AuthManager.generateRecoveryCode();
    const rec = hashPasswordScrypt(AuthManager.normalizeRecoveryCode(recoveryCode));
    user.recovery = { salt: rec.salt, hash: rec.hash, createdAt: Date.now() };
    return recoveryCode;
  }

  /** 注册（首个用户自动成为 admin；之后需要邀请码，由调用方校验） */
  createUser({ username, password, scopes, deviceId, ua }) {
    const clean = String(username || '').trim();
    if (!USERNAME_RE.test(clean)) {
      throw codedError('E_INTERNAL', '用户名只能包含字母/数字/._-，长度 3-32');
    }
    if (this.getUser(clean)) {
      throw codedError('E_EXISTS', '用户名已存在');
    }
    const finalScopes = this.isBootstrap ? ['admin'] : scopes || ['read', 'transfer'];
    const user = { username: clean, scopes: finalScopes, createdAt: Date.now(), recovery: null, source: 'register' };
    const recoveryCode = this._setPassword(user, password);
    this.config.users.push(user);
    if (deviceId) this.registerTrustedDevice(user, deviceId, ua);
    this._persistConfig();
    return { user: { username: user.username, scopes: user.scopes }, recoveryCode, isFirstUser: finalScopes.includes('admin') && this.config.users.length === 1 };
  }

  /** 已登录改密码（需要旧密码） */
  changePassword(username, oldPassword, newPassword) {
    const user = this.verifyUser(username, oldPassword);
    if (!user) throw codedError('E_AUTH', '原密码不正确');
    const recoveryCode = this._setPassword(user, newPassword);
    this._persistConfig();
    return recoveryCode;
  }

  /** 忘记密码：用恢复码重新设定（不需要旧密码） */
  resetWithRecoveryCode(username, recoveryCode, newPassword) {
    const user = this.getUser(String(username || '').trim());
    if (!user) throw codedError('E_NOFILE', '该用户名不存在');
    if (!user.recovery || !user.recovery.hash) {
      throw codedError('E_NOFILE', '该账号没有可用的恢复码，请在服务器上执行 npm run passwd 重置');
    }
    const normalized = AuthManager.normalizeRecoveryCode(recoveryCode);
    if (!normalized) throw codedError('E_AUTH', '请输入恢复码');
    const { hash } = hashPasswordScrypt(normalized, user.recovery.salt);
    if (!timingSafeEqualHex(hash, user.recovery.hash)) {
      throw codedError('E_AUTH', '恢复码不正确');
    }
    const newRecovery = this._setPassword(user, newPassword);
    this._persistConfig();
    return newRecovery;
  }

  /** 管理员直接重置他人密码（返回一次性恢复码） */
  adminResetPassword(targetUsername, newPassword) {
    const user = this.getUser(String(targetUsername || '').trim());
    if (!user) throw codedError('E_NOFILE', '该用户名不存在');
    const recoveryCode = this._setPassword(user, newPassword);
    this._persistConfig();
    return recoveryCode;
  }

  deleteUser(targetUsername) {
    const idx = this.config.users.findIndex((u) => u.username === targetUsername);
    if (idx < 0) throw codedError('E_NOFILE', '该用户名不存在');
    const target = this.config.users[idx];
    const adminCount = this.config.users.filter((u) => (u.scopes || []).includes('admin')).length;
    if ((target.scopes || []).includes('admin') && adminCount <= 1) {
      throw codedError('E_DENY', '不能删除最后一个管理员账号');
    }
    this.config.users.splice(idx, 1);
    this._persistConfig();
  }

  // ---------------------------------------------------------------- 邀请码

  getInviteCode() {
    this._reloadIfChanged();
    return this.config.auth.inviteCode || null;
  }

  rotateInviteCode() {
    this.config.auth.inviteCode = crypto.randomBytes(4).toString('hex').toUpperCase().replace(/(.{4})/, '$1-');
    this._persistConfig();
    return this.config.auth.inviteCode;
  }

  clearInviteCode() {
    this.config.auth.inviteCode = null;
    this._persistConfig();
  }

  get registrationOpen() {
    this._reloadIfChanged();
    return this.isBootstrap || this.config.auth.openRegistration === true || !!this.config.auth.inviteCode;
  }

  setOpenRegistration(value) {
    this.config.auth.openRegistration = !!value;
    this._persistConfig();
    return this.config.auth.openRegistration;
  }

  verifyInviteCode(code) {
    this._reloadIfChanged();
    if (this.isBootstrap) return true; // 全新部署第一个账号免邀请码
    if (this.config.auth.openRegistration === true) return true; // 内网开放注册
    const current = this.getInviteCode();
    if (!current) return false;
    const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return norm(code) === norm(current);
  }

  // ---------------------------------------------------------------- 受信设备（免记忆凭证）

  /** 设备指纹（浏览器生成并存在 localStorage），用于「本机免密重置」 */
  registerTrustedDevice(user, deviceId, ua = '') {
    if (!user || !deviceId) return false;
    const now = Date.now();
    if (!Array.isArray(user.trustedDevices)) user.trustedDevices = [];
    const existing = user.trustedDevices.find((d) => d.id === deviceId);
    if (existing) {
      existing.lastUsedAt = now;
      existing.ua = ua || existing.ua;
    } else {
      user.trustedDevices.push({ id: deviceId, ua, createdAt: now, lastUsedAt: now });
      if (user.trustedDevices.length > 5) {
        user.trustedDevices.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
        user.trustedDevices.length = 5;
      }
    }
    this._persistConfig();
    return true;
  }

  /** 该设备是否在 180 天内成功登录过此账号 */
  isTrustedDevice(user, deviceId) {
    if (!user || !deviceId || !Array.isArray(user.trustedDevices)) return false;
    const rec = user.trustedDevices.find((d) => d.id === deviceId);
    if (!rec) return false;
    return Date.now() - (rec.lastUsedAt || 0) < 180 * 24 * 3600 * 1000;
  }

  /**
   * 本机免密重置：不需要恢复码，只要是这台浏览器曾登录过的账号。
   * 重置后旧会话全部失效（passwordUpdatedAt），但保留当前设备信任，方便继续登录。
   */
  resetWithTrustedDevice(username, deviceId, newPassword) {
    const user = this.getUser(String(username || '').trim());
    if (!user) throw codedError('E_NOFILE', '该用户名不存在');
    if (!this.isTrustedDevice(user, deviceId)) {
      throw codedError('E_DENY', '这台设备没有该账号的登录记录，无法免密重置（请用恢复码或让管理员/服务器重置）');
    }
    const recoveryCode = this._setPassword(user, newPassword);
    this.config.users.forEach((u) => {
      if (u !== user && Array.isArray(u.trustedDevices)) u.trustedDevices = [];
    });
    this.registerTrustedDevice(user, deviceId);
    return recoveryCode;
  }

  // ---------------------------------------------------------------- 限流

  getClientIp(req) {
    return req.socket?.remoteAddress || 'unknown';
  }

  /**
   * 限流按「动作」分开计数（login / register / reset）：
   * 注册填错邀请码不应该把登录也锁掉，反之亦然。
   */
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

  recordLoginFailure(ip, scope = 'login') {
    const key = this._rlKey(ip, scope);
    const rec = this.loginFailures.get(key) || { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= 5) {
      rec.lockedUntil = Date.now() + 5 * 60 * 1000;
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
    // 设备免登录会话
    if (payload.d) {
      const device = (this.config.devices || []).find((x) => x.deviceId === payload.d);
      if (!device) return null;
      return {
        username: `device:${payload.d}`,
        isDevice: true,
        deviceId: payload.d,
        scopes: Array.isArray(payload.s) ? payload.s : ['read'],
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
    if (!payload.u) return null;
    const user = this.getUser(payload.u);
    if (!user) return null;
    // 改过密码后，旧会话立即失效
    if (user.passwordUpdatedAt && payload.iat < user.passwordUpdatedAt) return null;
    return user;
  }

  get deviceLoginPolicy() {
    this._reloadIfChanged();
    const cfg = this.config.auth.deviceLogin || {};
    // autoAdmin !== false：本机连服即管理员（旧配置未显式关闭时自动合并 admin）
    let scopes = Array.isArray(cfg.scopes) && cfg.scopes.length ? cfg.scopes : ['read', 'transfer', 'exec'];
    if (cfg.autoAdmin !== false && !scopes.includes('admin')) scopes = [...scopes, 'admin'];
    return {
      enabled: cfg.enabled !== false,
      scopes,
    };
  }

  setDeviceLoginPolicy({ enabled, scopes }) {
    const cfg = this.config.auth.deviceLogin || {};
    if (typeof enabled === 'boolean') cfg.enabled = enabled;
    if (Array.isArray(scopes) && scopes.length) cfg.scopes = scopes;
    this.config.auth.deviceLogin = cfg;
    this._persistConfig();
    return this.deviceLoginPolicy;
  }

  get guestPolicy() {
    this._reloadIfChanged();
    const cfg = this.config.auth.guest || {};
    return {
      enabled: cfg.enabled !== false,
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
    if (!/^g-[A-Za-z0-9-]{6,64}$/.test(id)) throw codedError('E_INTERNAL', 'guestId 格式不合法');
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
  createDeviceSession(deviceId, { remember = true } = {}) {
    const policy = this.deviceLoginPolicy;
    if (!policy.enabled) throw codedError('E_DENY', '设备免登录已关闭');
    const hours = remember ? this.config.auth.rememberTtlDays * 24 : this.config.auth.sessionTtlHours;
    const iat = Date.now();
    const exp = iat + hours * 3600 * 1000;
    return {
      token: this._sign({ d: deviceId, iat, exp, s: policy.scopes }),
      maxAgeSec: Math.floor(hours * 3600),
      scopes: policy.scopes,
      actor: `device:${deviceId}`,
    };
  }

  createSession(username, { remember = false } = {}) {
    const user = this.getUser(username);
    if (!user) throw codedError('E_AUTH', '用户不存在');
    const hours = remember
      ? this.config.auth.rememberTtlDays * 24
      : this.config.auth.sessionTtlHours;
    const iat = Date.now();
    const exp = iat + hours * 3600 * 1000;
    return {
      token: this._sign({ u: username, iat, exp }),
      maxAgeSec: Math.floor(hours * 3600),
      scopes: user.scopes || [],
    };
  }

  /** 兼容旧接口：无状态 Cookie 无需服务端撤销，改为客户端清 Cookie */
  deleteSession() {
    return true;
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
          const scopes = Array.isArray(item.scopes) ? item.scopes : [];
          if (requiredScope && !scopes.includes(requiredScope) && !scopes.includes('admin')) {
            return { ok: false, status: 403, code: 'E_DENY', msg: `Token 缺少权限: ${requiredScope}` };
          }
          return { ok: true, actor: `token:${item.name}`, authType: 'bearer', scopes, isAdmin: scopes.includes('admin') };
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
          return { ok: false, status: 403, code: 'E_DENY', msg: `账号缺少权限: ${requiredScope}` };
        }
        return {
          ok: true,
          actor: user.isDevice
            ? `device:${user.deviceId}`
            : user.isGuest
              ? `guest:${user.guestId}`
              : `user:${user.username}`,
          authType: 'cookie',
          scopes,
          isAdmin: scopes.includes('admin'),
          username: user.username,
          deviceId: user.deviceId || null,
          guestId: user.guestId || null,
          displayName: user.displayName || '',
        };
      }
    }

    return { ok: false, status: 401, code: 'E_AUTH', msg: '未登录或会话已过期' };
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
    return this.config.apiTokens.map((t) => ({
      name: t.name,
      scopes: Array.isArray(t.scopes) ? t.scopes : [],
      createdAt: t.createdAt || null,
      lastUsedAt: t.lastUsedAt || null,
    }));
  }

  _persistTokens() {
    const raw = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8'));
    raw.apiTokens = this.config.apiTokens;
    fs.writeFileSync(this.config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  }

  createToken({ name, scopes = ['read', 'transfer'] } = {}) {
    const cleanName = String(name || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanName)) {
      throw codedError('E_INTERNAL', 'Token 名称只能包含字母/数字/._-，长度 1-64');
    }
    if (this.config.apiTokens.some((t) => t.name === cleanName)) {
      throw codedError('E_EXISTS', `Token 名称已存在: ${cleanName}`);
    }
    const allowScopes = new Set(['read', 'transfer', 'exec', 'admin']);
    const finalScopes = Array.from(new Set(scopes.filter((s) => allowScopes.has(s))));
    if (finalScopes.length === 0) finalScopes.push('read');

    const plaintext = crypto.randomBytes(32).toString('hex');
    const entry = {
      name: cleanName,
      tokenSha256: sha256Hex(plaintext),
      scopes: finalScopes,
      createdAt: Date.now(),
    };
    this.config.apiTokens.push(entry);
    this._persistTokens();
    return { plaintext, entry: { name: entry.name, scopes: entry.scopes, createdAt: entry.createdAt } };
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
