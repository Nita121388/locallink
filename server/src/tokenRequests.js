import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { TOKEN_SCOPES } from './auth.js';

/**
 * CLI/AI 凭证申请（2026-12-09）
 *
 * 背景：以前「发放 API Token」是 admin 特权，导致只有管理员能开 AI/CLI；
 * 这与「设备即身份、人人可申请」的目标冲突。
 *
 * 现在把「签凭证」改成与设备授权（grant）同形状的申请流：
 *   任何已加入的设备 → 写明要什么动作 / 几天 / 为什么 → 主人批 → 自动签发绑定该设备的凭证
 *
 * 三条铁律（与 grants.js 对齐）：
 *   1. 申请人不能自批（approverDeviceId === 申请设备 → E_SELF_APPROVE）
 *   2. 凭证动作上限不含 admin —— 凭证不是主人权
 *   3. 凭证绑定设备：拿到它等于「人坐在那台机器前」，不能跨设备
 *
 * 待审批申请只存在内存（与 pairing / grants 一致，重启即丢，不写配置文件）。
 */

const codedError = (code, msg) => {
  const err = new Error(msg);
  err.code = code;
  return err;
};

const genCode6 = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
const genSecret = () => crypto.randomBytes(24).toString('hex');

/** 设备名 → Token 名（只保留 [a-zA-Z0-9._-]，避免中文/空格导致名称非法） */
function slugLabel(label, deviceId) {
  const base = String(label || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 32);
  if (base) return base;
  return `device-${String(deviceId || '').slice(0, 8)}`;
}

export class TokenRequestManager extends EventEmitter {
  constructor(config, auth, audit) {
    super();
    this.config = config;
    this.auth = auth;
    this.audit = audit;
    this.requests = new Map(); // requestId -> 待审批/已处理申请（内存）
    if (!this.config.tokenPolicy || typeof this.config.tokenPolicy !== 'object') this.config.tokenPolicy = {};

    const sweep = setInterval(() => this._sweep(), 30_000);
    sweep.unref();
  }

  // ---------------------------------------------------------------- 策略

  get policy() {
    const p = this.config.tokenPolicy || {};
    const num = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
    return {
      defaultDays: num(p.defaultDays, 30),
      maxDays: num(p.maxDays, 90),
      requestTtlSec: num(p.requestTtlSec, 3600),
      rejectCooldownSec: Number.isFinite(Number(p.rejectCooldownSec)) ? Number(p.rejectCooldownSec) : 600,
    };
  }

  _device(deviceId) {
    return (this.config.devices || []).find((d) => d.deviceId === deviceId) || null;
  }

  _label(deviceId) {
    const d = this._device(deviceId);
    return d?.label || String(deviceId || '').slice(0, 8);
  }

  // ---------------------------------------------------------------- 申请

  /**
   * 建一条凭证申请。deviceId 来自当前会话，永远不允许替别人申请。
   * 返回 { requestId, code6, pollSecret, expiresAt }（与 grant 申请同形状，前端/CLI 可复用）
   */
  create({ deviceId, scopes, days, reason, requestedBy = '', name = '' } = {}) {
    const id = String(deviceId || '');
    if (!id) {
      throw codedError('E_DENY_DEVICE', '这台电脑还没有设备身份：请先在门禁页「申请加入」，主人同意后再来申请 CLI 凭证');
    }
    const entry = this._device(id);
    if (!entry) {
      throw codedError('E_DENY_DEVICE', '这台电脑还没有设备身份：请先在门禁页「申请加入」，主人同意后再来申请 CLI 凭证');
    }

    const pol = this.policy;
    const wantDays = Number(days == null ? pol.defaultDays : days);
    if (!Number.isFinite(wantDays) || wantDays < 1 || wantDays > pol.maxDays) {
      throw codedError('E_LIMIT', `有效期必须是 1–${pol.maxDays} 天`);
    }
    const finalDays = Math.floor(wantDays);

    let finalScopes = (Array.isArray(scopes) ? scopes : scopes ? [scopes] : [])
      .map((s) => String(s).toLowerCase())
      .filter((s) => TOKEN_SCOPES.includes(s));
    finalScopes = Array.from(new Set(finalScopes));
    if (!finalScopes.length) finalScopes = ['read', 'transfer', 'exec'];

    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) throw codedError('E_BAD_REQ', '请填写申请理由（审批人需要知道你要做什么）');
    // D-04：与前端 maxlength=200 对齐——超长直接拒，不再静默截断
    if (trimmedReason.length > 200) throw codedError('E_BAD_REQ', '申请理由最长 200 字（与网页输入框一致）');
    const cleanReason = trimmedReason;

    const cleanName = String(name || '').trim();
    if (cleanName && !/^[a-zA-Z0-9._-]{1,64}$/.test(cleanName)) {
      throw codedError('E_LIMIT', '凭证名称只能包含字母/数字/._-，长度 1-64');
    }

    const now = Date.now();

    // 已有待审批 → 不重复打扰主人
    const pending = Array.from(this.requests.values()).find(
      (r) => r.status === 'pending' && r.expiresAt > now && r.deviceId === id
    );
    if (pending) throw codedError('E_EXISTS', '已有一条待审批的凭证申请，请等待或稍后再看');

    // 已有有效凭证且覆盖本次动作 → 不必重复申请（补动作除外）
    const active = this.auth.listTokensForDevice(id).filter((t) => t.status === 'active');
    const covered = new Set(active.flatMap((t) => t.scopes || []));
    if (finalScopes.every((sc) => covered.has(sc))) {
      const latest = Math.max(...active.map((t) => Number(t.expiresAt) || 0));
      throw codedError(
        'E_EXISTS',
        latest ? `已有覆盖这些动作的凭证（剩余 ${Math.max(1, Math.ceil((latest - now) / 86400000))} 天）` : '已有覆盖这些动作的长期凭证'
      );
    }

    // 刚被拒绝 → 冷却期内不再受理（防止 agent 循环申请骚扰人）
    const rejected = Array.from(this.requests.values()).find(
      (r) =>
        r.status === 'rejected' &&
        r.deviceId === id &&
        now - (r.decidedAt || 0) < pol.rejectCooldownSec * 1000
    );
    if (rejected) {
      const waitSec = Math.ceil((pol.rejectCooldownSec * 1000 - (now - rejected.decidedAt)) / 1000);
      throw codedError('E_COOLDOWN', `刚被拒绝，请 ${waitSec} 秒后再申请`);
    }

    const requestId = crypto.randomUUID();
    const code6 = genCode6();
    const pollSecret = genSecret();
    const req = {
      requestId,
      deviceId: id,
      deviceLabel: this._label(id),
      name: cleanName,
      scopes: finalScopes,
      days: finalDays,
      reason: cleanReason,
      requestedBy: String(requestedBy || `device:${id}`),
      code6,
      pollSecret,
      createdAt: now,
      expiresAt: now + pol.requestTtlSec * 1000,
      status: 'pending',
      decidedAt: 0,
      note: '',
      // 批准后填充
      tokenName: '',
      tokenScopes: [],
      tokenExpiresAt: 0,
      tokenPlaintext: '',
      plaintextConsumed: false,
      install: null,
    };
    this.requests.set(requestId, req);

    this.audit.write({
      action: 'token.requested',
      requestId,
      deviceId: id,
      scopes: finalScopes,
      days: finalDays,
      code6,
      actor: req.requestedBy,
    });

    const payload = {
      requestId,
      code6,
      pollSecret,
      expiresAt: req.expiresAt,
      deviceId: id,
      deviceLabel: req.deviceLabel,
      scopes: finalScopes,
      days: finalDays,
      reason: cleanReason,
    };
    this.emit('token.request', payload);
    return { requestId, code6, pollSecret, expiresAt: req.expiresAt };
  }

  getRequest(requestId) {
    const req = this.requests.get(String(requestId || ''));
    if (!req) return null;
    if (req.status === 'pending' && req.expiresAt <= Date.now()) req.status = 'withdrawn';
    return req;
  }

  listPending() {
    const now = Date.now();
    return Array.from(this.requests.values())
      .filter((r) => r.status === 'pending' && r.expiresAt > now)
      .map((r) => ({
        requestId: r.requestId,
        deviceId: r.deviceId,
        deviceLabel: r.deviceLabel,
        scopes: r.scopes,
        days: r.days,
        reason: r.reason,
        code6: r.code6,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }));
  }

  /** 申请方视角：我的待审批 + 已批准尚未领取的凭证 */
  listForDevice(deviceId) {
    const id = String(deviceId || '');
    return Array.from(this.requests.values())
      .filter((r) => r.deviceId === id && r.status === 'pending')
      .map((r) => ({
        requestId: r.requestId,
        scopes: r.scopes,
        days: r.days,
        code6: r.code6,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }));
  }

  /**
   * 轮询审批结果（免 Cookie，凭 pollSecret）。
   * 「不存在」与「凭据不对」返回同一错误，避免被用来探测 requestId。
   */
  status(requestId, pollSecret) {
    const req = this.getRequest(requestId);
    const given = String(pollSecret || '');
    const expect = req ? req.pollSecret : '';
    const same =
      !!req &&
      given.length === expect.length &&
      given.length > 0 &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expect));
    if (!same) throw codedError('E_DENY', '凭证申请不存在或凭据无效');

    const out = {
      status: req.status,
      requestId: req.requestId,
      deviceId: req.deviceId,
      deviceLabel: req.deviceLabel,
    };
    if (req.status === 'approved') {
      out.token = {
        name: req.tokenName,
        scopes: req.tokenScopes,
        expiresAt: req.tokenExpiresAt,
      };
      // 明文只交付一次（服务端只存哈希，丢了就要重新申请）
      if (!req.plaintextConsumed && req.tokenPlaintext) {
        out.tokenPlaintext = req.tokenPlaintext;
        req.plaintextConsumed = true;
      }
      out.install = req.install || null;
    }
    if (req.status === 'rejected') out.note = req.note;
    return out;
  }

  /** 审批通过后，由 server 挂上「一键安装」载荷（15 分钟有效） */
  setInstall(requestId, install) {
    const req = this.getRequest(requestId);
    if (req && req.status === 'approved') req.install = install;
  }

  // ---------------------------------------------------------------- 审批

  /**
   * 批准 / 拒绝。
   * approverDeviceId：审批人若是设备身份，必须与申请设备不同（申请人不能自批）。
   */
  decide(requestId, { action, days, scopes, actor = '', approverDeviceId = null, note = '' } = {}) {
    const req = this.getRequest(requestId);
    if (!req) throw codedError('E_NOFILE', '申请不存在或已处理');
    if (req.status !== 'pending') throw codedError('E_NOFILE', `该申请已处理（${req.status}）`);
    if (approverDeviceId && String(approverDeviceId) === req.deviceId) {
      this.audit.write({
        action: 'token.self_approve_blocked',
        requestId: req.requestId,
        actor,
        deviceId: req.deviceId,
      });
      throw codedError('E_SELF_APPROVE', '不能批准自己发起的凭证申请');
    }

    if (action === 'reject') {
      const cleanNote = String(note || '').trim().slice(0, 200);
      if (!cleanNote) throw codedError('E_LIMIT', '拒绝时必须填写理由（可短）');
      req.status = 'rejected';
      req.decidedAt = Date.now();
      req.note = cleanNote;
      this.audit.write({
        action: 'token.rejected',
        requestId: req.requestId,
        actor,
        deviceId: req.deviceId,
        note: cleanNote,
      });
      this.emit('token.decided', {
        requestId: req.requestId,
        status: 'rejected',
        deviceId: req.deviceId,
        deviceLabel: req.deviceLabel,
        note: cleanNote,
      });
      return { status: 'rejected', requestId: req.requestId };
    }

    if (action !== 'approve') throw codedError('E_LIMIT', 'action 只能是 approve / reject');

    const pol = this.policy;
    const wantDays = Number(days == null ? req.days : days);
    if (!Number.isFinite(wantDays) || wantDays < 1 || wantDays > pol.maxDays) {
      throw codedError('E_LIMIT', `有效期必须是 1–${pol.maxDays} 天`);
    }
    // 批准时只能收窄，不能给申请时没要的动作
    let finalScopes = (Array.isArray(scopes) && scopes.length ? scopes : req.scopes)
      .map((s) => String(s).toLowerCase())
      .filter((s) => TOKEN_SCOPES.includes(s) && req.scopes.includes(s));
    finalScopes = Array.from(new Set(finalScopes));
    if (!finalScopes.length) finalScopes = req.scopes.slice();

    const now = Date.now();
    const expiresAt = now + Math.floor(wantDays) * 86400000;
    const tokenName = req.name || `cli-${slugLabel(req.deviceLabel, req.deviceId)}-${crypto.randomBytes(2).toString('hex')}`;

    let created;
    try {
      created = this.auth.createToken({
        name: tokenName,
        scopes: finalScopes, // 不传 allowAdmin：审批流永远签不出 admin
        boundDeviceId: req.deviceId,
        expiresAt,
        issuedBy: actor || 'unknown',
        purpose: req.reason,
        requestId: req.requestId,
      });
    } catch (err) {
      throw codedError(err.code || 'E_INTERNAL', err.message);
    }

    req.status = 'approved';
    req.decidedAt = now;
    req.tokenName = created.entry.name;
    req.tokenScopes = created.entry.scopes;
    req.tokenExpiresAt = expiresAt;
    req.tokenPlaintext = created.plaintext;
    req.plaintextConsumed = false;

    this.audit.write({
      action: 'token.approved',
      requestId: req.requestId,
      actor,
      deviceId: req.deviceId,
      tokenName: created.entry.name,
      scopes: created.entry.scopes,
      expiresAt,
    });
    this.emit('token.decided', {
      requestId: req.requestId,
      status: 'approved',
      deviceId: req.deviceId,
      deviceLabel: req.deviceLabel,
      tokenName: created.entry.name,
      scopes: created.entry.scopes,
      expiresAt,
    });
    return {
      status: 'approved',
      requestId: req.requestId,
      deviceId: req.deviceId,
      token: { name: created.entry.name, scopes: created.entry.scopes, expiresAt },
      tokenPlaintext: created.plaintext,
    };
  }

  // ---------------------------------------------------------------- 清理

  _sweep() {
    const now = Date.now();
    for (const [requestId, req] of this.requests) {
      if (req.status === 'pending' && req.expiresAt <= now) req.status = 'withdrawn';
      // 终态申请留 24 小时供 status 查询，之后清掉
      if (req.status !== 'pending' && req.expiresAt + 24 * 3600 * 1000 < now) this.requests.delete(requestId);
    }
  }
}
