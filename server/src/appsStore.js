import fs from 'node:fs';
import path from 'node:path';

/**
 * 设备小程序清单缓存（data/apps.json）。
 *
 * - 设备上线后自报清单（apps.list），这里按 deviceId 覆盖保存；
 * - 落盘用「整文件覆盖 + 临时文件 rename」，避免断电写半个 JSON；
 * - 启动时回放，设备离线也能展示上次的清单（前端标「上次在线」）；
 * - 清单是辅数据：读写失败只打日志，绝不影响连接与消息主流程。
 *
 * 与 labelHistory 的区别：那边是追加型事件流，这边是「每设备一份快照」，故用覆盖写。
 */
export class AppsStore {
  constructor(filePath) {
    this.file = filePath;
    this.byDevice = new Map();
    this._writing = false;
    this._dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
    } catch (err) {
      console.error('[appsStore] 创建目录失败:', err.message);
    }
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const devices = raw && typeof raw === 'object' && raw.devices && typeof raw.devices === 'object' ? raw.devices : {};
      for (const [deviceId, payload] of Object.entries(devices)) {
        if (!payload || typeof payload !== 'object') continue;
        this.byDevice.set(deviceId, {
          apps: Array.isArray(payload.apps) ? payload.apps : [],
          invalid: Array.isArray(payload.invalid) ? payload.invalid : [],
          reportedAt: Number(payload.reportedAt) || 0,
        });
      }
    } catch (err) {
      // 坏文件不阻塞启动：当成空缓存，下次上报会覆盖
      console.error('[appsStore] 回放失败，按空清单处理:', err.message);
    }
  }

  /** 覆盖某设备的清单。payload: { apps, invalid } */
  set(deviceId, payload) {
    if (!deviceId) return null;
    const rec = {
      apps: Array.isArray(payload?.apps) ? payload.apps : [],
      invalid: Array.isArray(payload?.invalid) ? payload.invalid : [],
      reportedAt: Date.now(),
    };
    this.byDevice.set(String(deviceId), rec);
    this._flush();
    return rec;
  }

  /** 读取清单；不存在时返回 null（用于区分「从未上报」与「上报了空清单」）。 */
  get(deviceId) {
    const rec = this.byDevice.get(String(deviceId));
    if (!rec) return null;
    return {
      apps: rec.apps,
      invalid: rec.invalid,
      reportedAt: rec.reportedAt,
      cached: true, // 调用方按设备在线状态改写成 false
    };
  }

  /** 删除某设备缓存（设备被移除时用）。 */
  remove(deviceId) {
    if (this.byDevice.delete(String(deviceId))) this._flush();
  }

  _flush() {
    if (this._writing) {
      this._dirty = true;
      return;
    }
    this._writing = true;
    const snapshot = { version: 1, devices: Object.fromEntries(this.byDevice) };
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      // 清单是辅数据：写失败不影响主流程，下次上报再试
      console.error('[appsStore] 写入失败:', err.message);
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* 忽略清理失败 */
      }
    } finally {
      this._writing = false;
      if (this._dirty) {
        this._dirty = false;
        this._flush();
      }
    }
  }
}
