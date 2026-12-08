import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_IN_MEMORY = 4000;
const LOAD_TAIL_LINES = 800;
const COMPACT_DIRTY_THRESHOLD = 50;

/**
 * 统一消息流（text / file / exec）持久化。
 *
 * 设计要点（见 04-Skills与聊天工作台设计-v1.md §4.3）：
 * - JSONL 追加写，进程重启后回读最近若干条，前端刷新即有历史；
 * - 消息不可变字段（msgId/deviceId/kind/direction/actor/ts）+ 可更新 data/status；
 * - 更新走内存 + 追加一条 `update` 记录，回读时后者覆盖前者（简单、无锁、可回放）。
 */
export class MessageStore {
  constructor(config) {
    this.config = config;
    this.file = config.storage.messagesFile;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });

    this.messages = []; // 时间序（旧 -> 新）
    this.byId = new Map(); // msgId -> record
    this._dirtyCount = 0; // 自上次 compact 以来追加的删除/更新冗余行数
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) return;
    try {
      const lines = fs
        .readFileSync(this.file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-LOAD_TAIL_LINES);
      for (const line of lines) {
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (!rec || !rec.msgId) continue;
        // 删除墓碑：回放时把对应消息从内存与索引中剔除（重启后不死灰复燃）
        if (rec.__delete) {
          const target = this.byId.get(rec.msgId);
          if (target) {
            this.byId.delete(rec.msgId);
            const idx = this.messages.indexOf(target);
            if (idx >= 0) this.messages.splice(idx, 1);
          }
          continue;
        }
        if (rec.__update) {
          const target = this.byId.get(rec.msgId);
          if (target) {
            target.status = rec.status ?? target.status;
            target.data = { ...target.data, ...(rec.data || {}) };
            target.updatedAt = rec.updatedAt || target.updatedAt;
          }
          continue;
        }
        this.byId.set(rec.msgId, rec);
        this.messages.push(rec);
      }
      if (this.messages.length > MAX_IN_MEMORY) {
        const dropped = this.messages.splice(0, this.messages.length - MAX_IN_MEMORY);
        for (const d of dropped) this.byId.delete(d.msgId);
      }
    } catch {
      // 历史损坏不影响启动
    }
  }

  _append(line) {
    fs.appendFile(this.file, JSON.stringify(line) + '\n', 'utf8', () => {});
  }

  _appendTombstone(msgId) {
    this._append({ __delete: true, msgId, deletedAt: Date.now() });
    this._dirtyCount += 1;
    if (this._dirtyCount >= COMPACT_DIRTY_THRESHOLD) {
      try {
        this.compact();
      } catch {
        // 压缩失败不影响删除语义（墓碑已落盘）
      }
    }
  }

  /**
   * 删除单条消息（仅限该设备自己的消息）。
   * 内存立即移除 + 追加墓碑；累计冗余超过阈值自动 compact。
   */
  deleteMessage(deviceId, msgId) {
    const target = this.byId.get(msgId);
    if (!target || target.deviceId !== deviceId) return null;
    this.byId.delete(msgId);
    const idx = this.messages.indexOf(target);
    if (idx >= 0) this.messages.splice(idx, 1);
    this._appendTombstone(msgId);
    return target;
  }

  /**
   * 一键清空某设备聊天框：返回被删消息数组（含 transferId / finalPath / savedPath，供清理暂存与本地文件）+ 压缩结果。
   */
  clearDevice(deviceId) {
    const removed = [];
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.deviceId !== deviceId) continue;
      removed.push(m);
      this.byId.delete(m.msgId);
      this.messages.splice(i, 1);
    }
    removed.reverse();
    // 立即原子重写：清空后磁盘占用立刻下降，且重启不会把已清消息回放回来
    this._dirtyCount = 0;
    const compactInfo = this.compact();
    return { removed, compact: compactInfo };
  }

  /**
   * 把一台设备的全部消息改挂到另一台设备（管理员合并重复身份，仪器身份稳定配套）。
   * 只改 deviceId 归属，不动消息内容与时间；返回迁移条数。
   */
  reassignDevice(fromDeviceId, toDeviceId) {
    const from = String(fromDeviceId || '');
    const to = String(toDeviceId || '');
    if (!from || !to || from === to) return 0;
    let moved = 0;
    for (const m of this.messages) {
      if (m.deviceId !== from) continue;
      m.deviceId = to;
      moved += 1;
    }
    if (moved) {
      this._dirtyCount = 0;
      this.compact();
    }
    return moved;
  }

  /**
   * 原子重写 messages.jsonl：只写当前有效消息，让磁盘占用真实下降。
   */
  compact() {
    const beforeBytes = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    const tmpPath = `${this.file}.tmp.${process.pid}`;
    const lines = this.messages.map((m) => JSON.stringify(m)).join('\n');
    const content = lines ? `${lines}\n` : '';
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, this.file);
    const afterBytes = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    this._dirtyCount = 0;
    return {
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      messageCount: this.messages.length,
    };
  }

  /** 消息库占用统计（物理体积 / 有效消息 / 冗余可压缩 / 按设备） */
  stats() {
    let fileBytes = 0;
    try {
      if (fs.existsSync(this.file)) fileBytes = fs.statSync(this.file).size;
    } catch {
      fileBytes = 0;
    }
    let estimatedActiveBytes = 0;
    const byDevice = {};
    for (const m of this.messages) {
      const bytes = Buffer.byteLength(JSON.stringify(m) + '\n', 'utf8');
      estimatedActiveBytes += bytes;
      const key = m.deviceId || 'unknown';
      if (!byDevice[key]) {
        byDevice[key] = { count: 0, textCount: 0, fileCount: 0, execCount: 0, estimatedBytes: 0 };
      }
      const d = byDevice[key];
      d.count += 1;
      d.estimatedBytes += bytes;
      if (m.kind === 'text') d.textCount += 1;
      else if (m.kind === 'file') d.fileCount += 1;
      else if (m.kind === 'exec') d.execCount += 1;
    }
    return {
      fileBytes,
      totalCount: this.messages.length,
      estimatedActiveBytes,
      reclaimableBytes: Math.max(0, fileBytes - estimatedActiveBytes),
      byDevice,
    };
  }

  _trim() {
    if (this.messages.length <= MAX_IN_MEMORY) return;
    const dropped = this.messages.splice(0, this.messages.length - MAX_IN_MEMORY);
    for (const d of dropped) this.byId.delete(d.msgId);
  }

  add({ deviceId, kind, direction = 'outbound', actor = 'system', status = 'done', data = {}, ts, sender = null, visibility = 'public' }) {
    const rec = {
      msgId: `msg-${crypto.randomBytes(8).toString('hex')}`,
      deviceId,
      kind,
      direction,
      actor,
      sender: sender || { id: `actor:${actor}`, kind: 'system', name: 'system', avatar: { emoji: '⚙️', bg: '#e2e8f0' }, trust: 'system' },
      visibility,
      ts: ts || Date.now(),
      status,
      data,
    };
    this.byId.set(rec.msgId, rec);
    this.messages.push(rec);
    this._append(rec);
    this._trim();
    return rec;
  }

  update(msgId, { status, data } = {}) {
    const target = this.byId.get(msgId);
    if (!target) return null;
    target.updatedAt = Date.now();
    if (status) target.status = status;
    if (data) target.data = { ...target.data, ...data };
    this._append({ __update: true, msgId, status: target.status, data: data || {}, updatedAt: target.updatedAt });
    return target;
  }

  findByTransferId(transferId) {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.kind === 'file' && m.data?.transferId === transferId) return m;
    }
    return null;
  }

  list(deviceId, limit = 100, viewerFilter = null) {
    const out = [];
    for (let i = this.messages.length - 1; i >= 0 && out.length < limit; i--) {
      const m = this.messages[i];
      if (m.deviceId !== deviceId) continue;
      if (viewerFilter && !viewerFilter(m)) continue;
      out.push(m);
    }
    return out.reverse();
  }

  /**
   * 会话参与者真实统计（名片展示）：按发送者聚合该设备的全部内存消息。
   * 统计范围不止 list() 的 limit 条；可见性与消息接口同口径（viewerFilter）。
   */
  senderStats(deviceId, viewerFilter = null) {
    const bySender = new Map();
    for (const m of this.messages) {
      if (m.deviceId !== deviceId) continue;
      if (viewerFilter && !viewerFilter(m)) continue;
      const id = (m.sender && m.sender.id) || `actor:${m.actor}`;
      let s = bySender.get(id);
      if (!s) {
        s = { id, firstSeenAt: m.ts, lastActiveAt: m.ts, sentCount: 0, textCount: 0, fileCount: 0, execCount: 0 };
        bySender.set(id, s);
      }
      if (m.ts < s.firstSeenAt) s.firstSeenAt = m.ts;
      const lastAt = Math.max(m.ts, m.updatedAt || 0);
      if (lastAt > s.lastActiveAt) s.lastActiveAt = lastAt;
      s.sentCount += 1;
      if (m.kind === 'text') s.textCount += 1;
      else if (m.kind === 'file') s.fileCount += 1;
      else if (m.kind === 'exec') s.execCount += 1;
    }
    return bySender;
  }

  latestPerDevice() {
    const map = new Map();
    for (const m of this.messages) {
      const prev = map.get(m.deviceId);
      if (!prev || prev.ts <= m.ts) map.set(m.deviceId, m);
    }
    return map;
  }

  unreadCount(deviceId, sinceTs = 0) {
    let n = 0;
    for (const m of this.messages) {
      if (m.deviceId === deviceId && m.direction === 'inbound' && m.ts > sinceTs) n++;
    }
    return n;
  }
}
