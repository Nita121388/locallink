import fs from 'node:fs';
import path from 'node:path';

function todayDateStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class AuditLogger {
  constructor(logsDir) {
    this.logsDir = logsDir;
    fs.mkdirSync(this.logsDir, { recursive: true });
  }

  write(entry) {
    const record = {
      ts: new Date().toISOString(),
      ...entry,
    };
    const filePath = path.join(this.logsDir, `audit-${todayDateStr()}.jsonl`);
    fs.appendFile(filePath, JSON.stringify(record) + '\n', 'utf8', (err) => {
      if (err) {
        console.error('[audit] 写入失败:', err.message);
      }
    });
  }
}
