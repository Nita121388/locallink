import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * 设备授权（Grant）：让「操作别人的设备」从 admin 一刀切，变成可申请、可到期、可吊销的授权。
 *
 * 三层不要混（设计 §2）：
 *   身份 deviceId      —— 你是谁（已有，靠机器指纹稳定）
 *   权限 scope         —— 你这类主体能做什么（read/transfer/exec/admin，已有）
 *   授权 grant         —— 你被同意对哪台设备做什么，到什么时候（本文件新增）
 *
 * 三条铁律：
 *   1. 授权不改变目标机的 presence。别人只能替你关，不能替你开。
 *   2. 到期与吊销都不靠定时任务：每次请求实时查表。定时器只清理内存里的待审批申请。
 *   3. fail-closed：任何异常一律判为无授权。
 */

/** 授权允许的动作：故意不含 admin —— 一次批准不能等于永久全权 */
const ALLOWED_SCOPES = ['read', 'transfer', 'exec'];

/** 授权记录是否仍然有效（唯一真相函数，任何地方判断有效性都必须走它） */
export function isActiveGrant(grant, now = Date.now()) {
  if (!grant || typeof grant !== 'object') return false;
  if (!Array.isArray(grant.scopes) || grant.scopes.length === 0) return false;
  const exp = Number(grant.expiresAt);
  if (!Number.isFinite(exp) || exp <= now) return false;
  if (grant.revokedAt) return false;
  return true;
}

const codedError = (code, msg) => {
  const err = new Error(msg);
  err.code = code;
  return err;
};

const genCode6 = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
const genSecret = () => crypto.randomBytes(24).toString('hex');

export class GrantManager extends EventEmitter {
  constructor(config, auth, audit) {
    super();
    this.config = config;
    this.auth = auth;
    this.audit = audit;
    this.requests = new Map(); // requestId -> 待审批申请（内存，重启即丢，与 pairing 一致）
    if (!Array.isArray(this.config.grants)) this.config.grants = [];
    if (!this.config.grantPolicy || typeof this.config.grantPolicy !== 'object') this.config.grantPolicy = {};

    const sweep = setInterval(() => this._sweep(), 30_000);
    sweep.unref();
  }

  // ---------------------------------------------------------------- 策略

  get policy() {
    const p = this.config.grantPolicy || {};
    return {
      enforce: ['auto', 'always', 'never'].includes(p.enforce) ? p.enforce : 'auto',
      defaultDays: Number(p.defaultDays) || 7,
      maxDays: Number(p.maxDays) || 90,
      requestTtlSec: Number(p.requestTtlSec) || 3600,
      // 0 是合法值（关掉冷却，测试/排障用），所以不能用 ||
      rejectCooldownSec: Number(p.rejectCooldownSec) >= 0 ? Number(p.rejectCooldownSec) : 600,
      execRequiresGrant: p.execRequiresGrant === true,
    };
  }

  /**
   * 解析后的强制级别：
   *   'off'    —— 不校验（personal 默认，保持「已审批设备同属 Owner」的现状）
   *   'auto'   —— 校验（lan 默认；lan 本来就禁止跨设备，授权只是多开一条路，没人被锁在外）
   *   'always' —— 校验（严格模式；exec 也可通过 execRequiresGrant 一起纳入）
   */
  enforceMode() {
    const { enforce } = this.policy;
    if (enforce === 'never') return 'off';
    if (enforce === 'always') return 'always';
    return this.config.serverMode === 'personal' ? 'off' : 'auto';
  }

  _isTargetable(deviceId) {
    const d = (this.config.devices || []).find((x) => x.deviceId === deviceId);
    if (!d) return { ok: false, code: 'E_NOFILE', msg: '目标设备不存在' };
    // 无代理身份（CI / 外部项目）只能作为申请方，不能作为目标：它没有 Agent，接不了任何东西
    if (d.agentless === true || d.deviceKind === 'service') {
      return { ok: false, code: 'E_NOT_TARGET', msg: '这是无代理身份，不能作为被操作的目标' };
    }
    return { ok: true, entry: d };
  }

  _label(deviceId) {
    const d = (this.config.devices || []).find((x) => x.deviceId === deviceId);
    return d?.label || String(deviceId || '').slice(0, 8);
  }

  // ---------------------------------------------------------------- 申请

  /**
   * 建待审批申请。支持一次申请多台（每台一条独立请求，共用同一个 6 位码与 pollSecret）。
   * 返回 { requests: [{ requestId, targetDeviceId, status }], code6, pollSecret, expiresAt }
   */
  createRequest({
    granteeDeviceId,
    targetDeviceIds,
    scopes,
    days,
    reason,
    requestedBy = '',
  } = {}) {
    const grantee = String(granteeDeviceId || '');
    if (!grantee || !(this.config.devices || []).some((d) => d.deviceId === grantee)) {
      throw codedError('E_DENY_DEVICE', '申请授权需要以设备身份发起（当前会话没有绑定设备）');
    }

    const targets = Array.from(new Set((Array.isArray(targetDeviceIds) ? targetDeviceIds : [targetDeviceIds]).map(String).filter(Boolean)));
    if (!targets.length) throw codedError('E_NOFILE', '缺少 targetDeviceId');
    if (targets.length > 20) throw codedError('E_LIMIT', '一次最多申请 20 台设备');

    const pol = this.policy;
    const wantDays = Number(days == null ? pol.defaultDays : days);
    if (!Number.isFinite(wantDays) || wantDays < 1 || wantDays > pol.maxDays) {
      throw codedError('E_LIMIT', `有效期必须是 1–${pol.maxDays} 天`);
    }
    const finalDays = Math.floor(wantDays);

    // scopes 永远不含 admin；空则退化为最小权限 read
    let finalScopes = (Array.isArray(scopes) ? scopes : scopes ? [scopes] : [])
      .map((s) => String(s).toLowerCase())
      .filter((s) => ALLOWED_SCOPES.includes(s));
    finalScopes = Array.from(new Set(finalScopes));
    if (!finalScopes.length) finalScopes = ['read'];

    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) throw codedError('E_BAD_REQ', '请填写申请理由（审批人需要知道你要做什么）');
    // D-04：与前端 maxlength=200 对齐——超长直接拒，不再静默截断（否则审批台账里理由两头对不上）
    if (trimmedReason.length > 200) throw codedError('E_BAD_REQ', '申请理由最长 200 字（与网页输入框一致）');
    const cleanReason = trimmedReason;

    const now = Date.now();
    const code6 = genCode6();
    const pollSecret = genSecret();
    const ttlSec = pol.requestTtlSec;
    const created = [];

    // 先全量校验，再统一落请求：批量申请时不能「前两台建好了、第三台报错」留下半截状态
    for (const targetDeviceId of targets) {
      if (targetDeviceId === grantee) throw codedError('E_SELF', '不能给自己申请自己设备的授权');
      const t = this._isTargetable(targetDeviceId);
      if (!t.ok) throw codedError(t.code, t.msg);

      // 已有有效授权且已覆盖本次要的动作 → 不必重复申请；
      // 只是「补一个动作」（比如已有 read、现在要 exec）是合法申请，不能挡。
      const activeForPair = (this.config.grants || []).filter(
        (g) => g.granteeDeviceId === grantee && g.targetDeviceId === targetDeviceId && isActiveGrant(g, now)
      );
      const covered = new Set(activeForPair.flatMap((g) => g.scopes || []));
      if (finalScopes.every((sc) => covered.has(sc))) {
        const latest = Math.max(...activeForPair.map((g) => Number(g.expiresAt) || 0));
        throw codedError('E_EXISTS', `已有覆盖这些动作的授权（剩余 ${Math.max(1, Math.ceil((latest - now) / 86400000))} 天）`);
      }

      // 已有一条待审批 → 不重复打扰审批人
      const pending = Array.from(this.requests.values()).find(
        (r) =>
          r.status === 'pending' &&
          r.expiresAt > now &&
          r.granteeDeviceId === grantee &&
          r.targetDeviceId === targetDeviceId
      );
      if (pending) throw codedError('E_EXISTS', '已有待审批的同目标申请，请等待或稍后用 grant wait 继续等');

      // 刚被拒绝 → 冷却期内不再受理（防止 agent 循环申请骚扰人）
      const recentlyRejected = Array.from(this.requests.values()).find(
        (r) =>
          r.status === 'rejected' &&
          r.granteeDeviceId === grantee &&
          r.targetDeviceId === targetDeviceId &&
          now - (r.decidedAt || 0) < pol.rejectCooldownSec * 1000
      );
      if (recentlyRejected) {
        const waitSec = Math.ceil((pol.rejectCooldownSec * 1000 - (now - recentlyRejected.decidedAt)) / 1000);
        throw codedError('E_COOLDOWN', `刚被拒绝，请 ${waitSec} 秒后再申请`);
      }
    }

    for (const targetDeviceId of targets) {
      const requestId = crypto.randomUUID();
      const req = {
        requestId,
        granteeDeviceId: grantee,
        targetDeviceId,
        scopes: finalScopes,
        days: finalDays,
        reason: cleanReason,
        requestedBy: String(requestedBy || `device:${grantee}`),
        code6,
        pollSecret,
        createdAt: now,
        expiresAt: now + ttlSec * 1000,
        status: 'pending',
        decidedAt: 0,
        note: '',
        grantId: null,
      };
      this.requests.set(requestId, req);
      created.push({ requestId, targetDeviceId, status: 'pending' });

      this.audit.write({
        action: 'grant.requested',
        requestId,
        granteeDeviceId: grantee,
        targetDeviceId,
        scopes: finalScopes,
        days: finalDays,
        code6,
        actor: req.requestedBy,
      });
    }

    const payload = {
      requests: created,
      code6,
      pollSecret,
      expiresAt: now + ttlSec * 1000,
    };
    // 申请方与审批人都要知道：审批人靠它弹待办，申请方靠它等结果
    this.emit('grant.request', {
      ...payload,
      granteeDeviceId: grantee,
      granteeLabel: this._label(grantee),
      targetLabel: this._label(created[0]?.targetDeviceId),
      targets: created.map((c) => ({ targetDeviceId: c.targetDeviceId, targetLabel: this._label(c.targetDeviceId) })),
      scopes: finalScopes,
      days: finalDays,
      reason: cleanReason,
      requestIds: created.map((c) => c.requestId),
    });
    return payload;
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
        granteeDeviceId: r.granteeDeviceId,
        granteeLabel: this._label(r.granteeDeviceId),
        targetDeviceId: r.targetDeviceId,
        targetLabel: this._label(r.targetDeviceId),
        scopes: r.scopes,
        days: r.days,
        reason: r.reason,
        code6: r.code6,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }));
  }

  /**
   * 免 Cookie 轮询审批结果（供 CLI 的 grant wait 用）。
   * 「不存在」与「凭据不对」必须返回完全相同的错误，避免被用来探测 requestId 是否存在。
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
    if (!same) throw codedError('E_DENY', '授权申请不存在或凭据无效');
    return {
      status: req.status,
      scopes: req.scopes,
      ...(req.status === 'approved' ? { grantId: req.grantId, expiresAt: this._grantById(req.grantId)?.expiresAt || 0 } : {}),
      ...(req.status === 'rejected' ? { note: req.note } : {}),
    };
  }

  // ---------------------------------------------------------------- 审批

  /**
   * 批准 / 拒绝。
   * approverDeviceId：调用方若是设备身份，必须与申请方不同（R11 申请人不能自批）。
   */
  decide(requestId, { action, days, scopes, actor = '', approverDeviceId = null, note = '' } = {}) {
    const req = this.getRequest(requestId);
    if (!req) throw codedError('E_NOFILE', '申请不存在或已处理');
    if (req.status !== 'pending') throw codedError('E_NOFILE', `该申请已处理（${req.status}）`);
    if (approverDeviceId && approverDeviceId === req.granteeDeviceId) {
      this.audit.write({
        action: 'grant.self_approve_blocked',
        requestId: req.requestId,
        actor,
        granteeDeviceId: req.granteeDeviceId,
      });
      throw codedError('E_SELF_APPROVE', '不能批准自己发起的授权申请');
    }

    if (action === 'reject') {
      const cleanNote = String(note || '').trim().slice(0, 200);
      if (!cleanNote) throw codedError('E_LIMIT', '拒绝时必须填写理由（可短）');
      req.status = 'rejected';
      req.decidedAt = Date.now();
      req.note = cleanNote;
      this.audit.write({
        action: 'grant.rejected',
        requestId: req.requestId,
        actor,
        granteeDeviceId: req.granteeDeviceId,
        targetDeviceId: req.targetDeviceId,
        note: cleanNote,
      });
      this.emit('grant.decided', {
        requestId: req.requestId,
        status: 'rejected',
        granteeDeviceId: req.granteeDeviceId,
        targetDeviceId: req.targetDeviceId,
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
    // 批准时可以收窄，但不能申请时没要的动作也给（避免「顺手多给」）
    let finalScopes = (Array.isArray(scopes) && scopes.length ? scopes : req.scopes)
      .map((s) => String(s).toLowerCase())
      .filter((s) => ALLOWED_SCOPES.includes(s) && req.scopes.includes(s));
    finalScopes = Array.from(new Set(finalScopes));
    if (!finalScopes.length) finalScopes = req.scopes.slice();

    const now = Date.now();
    const grant = {
      grantId: crypto.randomUUID(),
      granteeDeviceId: req.granteeDeviceId,
      targetDeviceId: req.targetDeviceId,
      scopes: finalScopes,
      reason: req.reason,
      requestedBy: req.requestedBy,
      issuedBy: actor || 'unknown',
      issuedAt: now,
      expiresAt: now + Math.floor(wantDays) * 86400000,
      revokedAt: null,
      revokedBy: null,
    };
    this.config.grants.push(grant);
    this.auth._persistConfig();

    req.status = 'approved';
    req.decidedAt = now;
    req.grantId = grant.grantId;

    this.audit.write({
      action: 'grant.approved',
      grantId: grant.grantId,
      requestId: req.requestId,
      actor,
      granteeDeviceId: grant.granteeDeviceId,
      targetDeviceId: grant.targetDeviceId,
      scopes: grant.scopes,
      expiresAt: grant.expiresAt,
    });
    this.emit('grant.decided', {
      requestId: req.requestId,
      status: 'approved',
      grantId: grant.grantId,
      expiresAt: grant.expiresAt,
      granteeDeviceId: grant.granteeDeviceId,
      targetDeviceId: grant.targetDeviceId,
    });
    return { status: 'approved', requestId: req.requestId, grantId: grant.grantId, expiresAt: grant.expiresAt };
  }

  // ---------------------------------------------------------------- 查询

  _grantById(grantId) {
    return (this.config.grants || []).find((g) => g.grantId === grantId) || null;
  }

  _decorate(g) {
    const now = Date.now();
    const active = isActiveGrant(g, now);
    const status = g.revokedAt ? 'revoked' : Number(g.expiresAt) <= now ? 'expired' : 'active';
    return {
      grantId: g.grantId,
      granteeDeviceId: g.granteeDeviceId,
      granteeLabel: this._label(g.granteeDeviceId),
      targetDeviceId: g.targetDeviceId,
      targetLabel: this._label(g.targetDeviceId),
      scopes: g.scopes,
      reason: g.reason || '',
      issuedBy: g.issuedBy || '',
      issuedAt: g.issuedAt || 0,
      expiresAt: g.expiresAt || 0,
      revokedAt: g.revokedAt || null,
      remainingSec: active ? Math.max(0, Math.floor((g.expiresAt - now) / 1000)) : 0,
      active,
      status,
    };
  }

  listAll({ status = 'all' } = {}) {
    const all = (this.config.grants || []).map((g) => this._decorate(g));
    const items = status === 'all' ? all : all.filter((g) => g.status === status);
    items.sort((a, b) => (b.issuedAt || 0) - (a.issuedAt || 0));
    return { items, requests: this.listPending() };
  }

  listForDevice(deviceId) {
    const id = String(deviceId || '');
    const mine = (this.config.grants || []).filter((g) => g.granteeDeviceId === id || g.targetDeviceId === id);
    const decorated = mine.map((g) => this._decorate(g));
    return {
      enforce: this.enforceMode(),
      outgoing: decorated.filter((g) => g.granteeDeviceId === id),
      incoming: decorated.filter((g) => g.targetDeviceId === id),
      // 别人批准给我、我还没批准的请求：申请方等结果用
      pendingMine: Array.from(this.requests.values())
        .filter((r) => r.status === 'pending' && r.granteeDeviceId === id)
        .map((r) => ({
          requestId: r.requestId,
          targetDeviceId: r.targetDeviceId,
          targetLabel: this._label(r.targetDeviceId),
          scopes: r.scopes,
          days: r.days,
          expiresAt: r.expiresAt,
        })),
    };
  }

  // ---------------------------------------------------------------- 判定（唯一入口）

  /** 是否有有效授权；返回 grant 或 null。fail-closed。 */
  hasGrant(granteeDeviceId, targetDeviceId, need = 'read') {
    try {
      const grantee = String(granteeDeviceId || '');
      const target = String(targetDeviceId || '');
      if (!grantee || !target || grantee === target) return null;
      const now = Date.now();
      for (const g of this.config.grants || []) {
        if (g.granteeDeviceId !== grantee || g.targetDeviceId !== target) continue;
        if (!isActiveGrant(g, now)) {
          // 过期懒写一次审计，避免每请求都遍历写日志
          if (!g.lapsedAt && Number(g.expiresAt) <= now && !g.revokedAt) {
            g.lapsedAt = now;
            this.audit.write({ action: 'grant.lapsed', grantId: g.grantId, expiredAt: g.expiresAt });
          }
          continue;
        }
        if (need && !g.scopes.includes(need)) continue;
        return g;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** 区分「没授权」和「授权过期/被吊销」，只为了让 403 的文案对人有帮助 */
  explainDenied(granteeDeviceId, targetDeviceId, need = 'read') {
    const grantee = String(granteeDeviceId || '');
    const target = String(targetDeviceId || '');
    const now = Date.now();
    const candidates = (this.config.grants || []).filter(
      (g) => g.granteeDeviceId === grantee && g.targetDeviceId === target
    );
    // 先只看「覆盖本次动作」的授权：否则一条被吊销的 read 授权会把 exec 的拒绝也说成「已吊销」
    const withNeed = candidates.filter((g) => (g.scopes || []).includes(need));
    if (withNeed.length) {
      const revoked = withNeed.find((g) => g.revokedAt);
      if (revoked) return { code: 'E_REVOKED', msg: '这台设备的操作授权已被吊销' };
      const lapsed = withNeed.find((g) => !g.revokedAt && Number(g.expiresAt) <= now);
      if (lapsed) return { code: 'E_EXPIRED', msg: '这台设备的操作授权已到期，请重新申请' };
    }
    const activeAny = candidates.find((g) => isActiveGrant(g, now));
    if (activeAny && need) {
      return { code: 'E_NO_GRANT', msg: `当前授权不含「${need}」动作，请申请更宽的授权` };
    }
    return { code: 'E_NO_GRANT', msg: '需要先向管理员申请这台设备的操作授权' };
  }

  // ---------------------------------------------------------------- 吊销

  /** 吊销是幂等的：已吊销再调也返回成功，方便前端重试 */
  revoke(grantId, { actor = '', byRole = 'admin' } = {}) {
    const grant = this._grantById(String(grantId || ''));
    if (!grant) throw codedError('E_NOFILE', '授权不存在');
    if (grant.revokedAt) return { grantId: grant.grantId, revokedAt: grant.revokedAt, already: true };
    grant.revokedAt = Date.now();
    grant.revokedBy = actor || byRole;
    this.auth._persistConfig();
    this.audit.write({
      action: 'grant.revoked',
      grantId: grant.grantId,
      actor,
      byRole,
      granteeDeviceId: grant.granteeDeviceId,
      targetDeviceId: grant.targetDeviceId,
    });
    this.emit('grant.revoked', {
      grantId: grant.grantId,
      granteeDeviceId: grant.granteeDeviceId,
      targetDeviceId: grant.targetDeviceId,
      revokedBy: grant.revokedBy,
    });
    return { grantId: grant.grantId, revokedAt: grant.revokedAt, already: false };
  }

  /** 设备被删除时级联清理，避免留下指向不存在设备的「幽灵权限」 */
  purgeForDevice(deviceId) {
    const id = String(deviceId || '');
    const before = (this.config.grants || []).length;
    this.config.grants = (this.config.grants || []).filter(
      (g) => g.granteeDeviceId !== id && g.targetDeviceId !== id
    );
    for (const [requestId, req] of this.requests) {
      if (req.granteeDeviceId === id || req.targetDeviceId === id) this.requests.delete(requestId);
    }
    const removed = before - this.config.grants.length;
    if (removed > 0) {
      this.auth._persistConfig();
      this.audit.write({ action: 'grant.purged', deviceId: id, removed });
    }
    return removed;
  }

  /** 记录一次「授权被用于放行」的审计（read 不记，否则日志会被淹没） */
  noteUsage(grant, { actor = '', deviceId = '', need = '' } = {}) {
    if (!grant) return;
    if (!['exec', 'transfer'].includes(need)) return;
    this.audit.write({
      action: 'grant.used',
      grantId: grant.grantId,
      actor,
      deviceId,
      need,
    });
  }

  _sweep() {
    const now = Date.now();
    for (const [requestId, req] of this.requests) {
      if (req.status === 'pending' && req.expiresAt <= now) req.status = 'withdrawn';
      // 终态申请留 24 小时供 grant wait / status 查询，之后清掉
      if (req.status !== 'pending' && req.expiresAt + 24 * 3600 * 1000 < now) this.requests.delete(requestId);
    }
  }
}
