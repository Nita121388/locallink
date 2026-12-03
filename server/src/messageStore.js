import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_IN_MEMORY = 4000;
const LOAD_TAIL_LINES = 800;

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

  _trim() {
    if (this.messages.length <= MAX_IN_MEMORY) return;
    const dropped = this.messages.splice(0, this.messages.length - MAX_IN_MEMORY);
    for (const d of dropped) this.byId.delete(d.msgId);
  }

  add({ deviceId, kind, direction = 'outbound', actor = 'system', status = 'done', data = {}, ts }) {
    const rec = {
      msgId: `msg-${crypto.randomBytes(8).toString('hex')}`,
      deviceId,
      kind,
      direction,
      actor,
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

  list(deviceId, limit = 100) {
    const out = [];
    for (let i = this.messages.length - 1; i >= 0 && out.length < limit; i--) {
      if (this.messages[i].deviceId === deviceId) out.push(this.messages[i]);
    }
    return out.reverse();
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
