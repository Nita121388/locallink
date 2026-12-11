import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB：十万级改名事件，改名是低频人工操作，正常永远到不了
const DEFAULT_KEEP_LINES = 20000;

/**
 * 设备改名历史（label-history.jsonl）：
 * - append：异步 appendFile（与 audit 同模式），写失败只打日志，绝不影响改名主流程
 *   （名字是主数据，历史是辅数据）；文件超过 maxBytes 时按「保留最近 keepLines 行」compact 兜底。
 * - list：低频查询，直接同步读全文 → 按设备过滤 → 取尾部 limit 条（新→旧），不常驻内存。
 * - 坏行（手改/断电半截）一律跳过，不 500。
 *
 * 注意：ts 用 ISO 字符串（与 audit 同口径）；排序只依赖文件行序，不解析 ts。
 */
export class LabelHistoryStore {
  constructor(filePath, { maxBytes = DEFAULT_MAX_BYTES, keepLines = DEFAULT_KEEP_LINES } = {}) {
    this.file = filePath;
    this.maxBytes = maxBytes;
    this.keepLines = keepLines;
    this._compacting = false; // 防止并发 append 回调同时触发 compact
    this._queue = Promise.resolve(); // 串行化 append：并发 appendFile 可能乱序写入
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  /**
   * 追加一条改名事件。不抛错：调用方（改名路由）无需等待或兜底。
   * from 为空串表示原本没有名字；新旧同名也原样记录（保留「用户点过」的事实）。
   *
   * 写入串行化（排队而不是并发 appendFile）：并发 appendFile 没有顺序保证，
   * 快速连改两次时历史可能颠倒（实测 2026-12-11：两条同毫秒记录被调换）。
   */
  append({ deviceId, from = '', to = '', actor = '' }) {
    const rec = {
      ts: new Date().toISOString(),
      deviceId: String(deviceId || ''),
      from: String(from ?? ''),
      to: String(to ?? ''),
      actor: String(actor ?? ''),
    };
    const line = JSON.stringify(rec) + '\n';
    this._queue = this._queue.then(
      () =>
        new Promise((resolve) => {
          fs.appendFile(this.file, line, 'utf8', (err) => {
            if (err) {
              // 历史是辅数据：磁盘满等情况只报错，改名主流程已成功，不补偿不重试
              console.error('[labelHistory] 写入失败:', err.message);
            } else {
              this._maybeCompact();
            }
            resolve();
          });
        })
    );
    return this._queue;
  }

  /**
   * 查询某设备的改名历史（新→旧）。limit 上限由调用方（路由）截断。
   */
  list(deviceId, { limit = 50 } = {}) {
    const want = String(deviceId || '');
    if (!want) return [];
    let text;
    try {
      if (!fs.existsSync(this.file)) return [];
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      console.error('[labelHistory] 读取失败:', err.message);
      return [];
    }
    const lines = text.split(/\r?\n/);
    const out = [];
    // 从尾部往前扫：天然新→旧，凑够 limit 条即停
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      const line = lines[i];
      if (!line) continue;
      // 便宜的预过滤：deviceId 不在行里就不必 JSON.parse（1 万行实测提速数倍）；
      // 命中后仍以 rec.deviceId 严格比对，避免 from/to 里恰好含设备名的误判。
      if (!line.includes(want)) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 坏行跳过
      }
      if (!rec || rec.deviceId !== want) continue;
      out.push({ ts: rec.ts, from: rec.from ?? '', to: rec.to ?? '', actor: rec.actor ?? '' });
    }
    return out;
  }

  _maybeCompact() {
    if (this._compacting) return;
    try {
      if (fs.statSync(this.file).size <= this.maxBytes) return;
      this.compact();
    } catch (err) {
      console.error('[labelHistory] compact 前置检查失败:', err.message);
    }
  }

  /** 超过 maxBytes 时原子重写：只保留最后 keepLines 行（.tmp + rename，避免半截文件） */
  compact() {
    if (this._compacting) return;
    this._compacting = true;
    try {
      const lines = fs
        .readFileSync(this.file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-this.keepLines);
      const content = lines.length ? lines.join('\n') + '\n' : '';
      const tmpPath = `${this.file}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, this.file);
    } catch (err) {
      console.error('[labelHistory] compact 失败:', err.message);
    } finally {
      this._compacting = false;
    }
  }
}
