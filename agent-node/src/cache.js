import fs from 'node:fs';
import path from 'node:path';

/**
 * 本机只读离线缓存（设计 09 §5.3）
 *  - 只写本机磁盘 cache/<profile>/messages.jsonl，没有任何接口把它推送到其他 Profile；
 *  - CLI `ll.mjs history --profile work --offline` 直接读它；
 *  - 每行一条 JSON：{ v, profile, ts, kind, deviceId, deviceLabel, ... }。
 */
export class MessageCache {
  constructor({ dir, profile, enabled = true }) {
    this.dir = dir;
    this.profile = profile;
    this.enabled = enabled !== false;
    this.file = path.join(dir, 'messages.jsonl');
    this.devicesFile = path.join(dir, 'devices.json');
  }

  ensure() {
    if (!this.enabled) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      // ignore
    }
  }

  append(record) {
    if (!this.enabled) return;
    this.ensure();
    const line = JSON.stringify({ v: 1, profile: this.profile, ts: record.ts || Date.now(), ...record }) + '\n';
    try {
      fs.appendFileSync(this.file, line, 'utf8');
    } catch {
      // 磁盘只读时静默降级
    }
  }

  /** 设备快照（在线时由 Agent/CLI 覆盖写入，离线只读展示用） */
  writeDeviceSnapshot(devices) {
    if (!this.enabled) return;
    this.ensure();
    try {
      fs.writeFileSync(
        this.devicesFile,
        JSON.stringify({ v: 1, profile: this.profile, updatedAt: Date.now(), devices: devices || [] }, null, 2),
        'utf8'
      );
    } catch {
      // ignore
    }
  }

  readAll({ deviceId = '', label = '', limit = 200 } = {}) {
    const out = [];
    if (!fs.existsSync(this.file)) return out;
    let lines;
    try {
      lines = fs.readFileSync(this.file, 'utf8').split(/\r?\n/);
    } catch {
      return out;
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (deviceId && rec.deviceId !== deviceId) continue;
      if (label && !`${rec.deviceLabel || ''}`.toLowerCase().includes(label.toLowerCase())) continue;
      out.push(rec);
    }
    return out.slice(-limit);
  }

  readDevices() {
    try {
      const data = JSON.parse(fs.readFileSync(this.devicesFile, 'utf8'));
      return Array.isArray(data.devices) ? data.devices : [];
    } catch {
      return [];
    }
  }
}
