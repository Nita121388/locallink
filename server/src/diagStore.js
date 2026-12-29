import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 安装/连接失败诊断报告存储（自动回传 → 脱敏落盘 → 远程拉取排障）
 *
 * 解决痛点：内网新电脑安装或首次握手报错时，不必人工拍照/U 盘拷贝诊断文本；
 * 只要机器能连通 AnyDoor 服务端，安装脚本自动把完整诊断日志 POST 到服务端，
 * 运维或 AI 用 `ad.mjs diags` 一条命令直接拉回分析。
 *
 * 安全红线：
 *  - 写入前强制脱敏（剔除 deviceToken / apiToken / pollSecret / webLoginKey / Bearer / 私钥块）；
 *  - 单条正文上限 64 KB（超长截断并标注，避免恶意撑爆内存/磁盘）；
 *  - 最多保留最近 200 条，文件权限 0600。
 */

const MAX_REPORT_BYTES = 64 * 1024;
const MAX_RECORDS = 200;
const COMPACT_THRESHOLD = 260;

const REDACT_RULES = [
  [/("?(?:deviceToken|apiToken|token|pollSecret|webLoginKey|passphrase|password|secret)"?\s*[:=]\s*"?)([A-Za-z0-9._-]{12,})("?)/gi, '$1[REDACTED]$3'],
  [/(Authorization\s*:\s*Bearer\s+)([^\s\r\n]+)/gi, '$1[REDACTED]'],
  [/(\/setup\/|\/pair\/|\/skill-setup\/)([A-Za-z0-9._-]{12,})(\/|\.)/gi, '$1[REDACTED_TOKEN]$3'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
];

export function redactDiagText(input) {
  let s = String(input == null ? '' : input);
  for (const [re, repl] of REDACT_RULES) {
    s = s.replace(re, repl);
  }
  const buf = Buffer.from(s, 'utf8');
  if (buf.length > MAX_REPORT_BYTES) {
    const sliced = buf.subarray(0, MAX_REPORT_BYTES).toString('utf8');
    return `${sliced}\n\n[... 已截断，原始长度 ${buf.length} bytes ...]`;
  }
  return s;
}

const cleanField = (v, maxLen = 120) =>
  String(v == null ? '' : v)
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);

function makeDiagId() {
  const now = new Date();
  const ymd = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  return `diag-${ymd}-${crypto.randomBytes(3).toString('hex')}`;
}

export class InstallDiagStore {
  constructor(filePath) {
    this.filePath = filePath;
    this._records = [];
    this._lineCount = 0;
    this._load();
  }

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const lines = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      this._lineCount = lines.length;
      const parsed = [];
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item && item.id) parsed.push(item);
        } catch {
          // 跳过损坏行，不阻塞启动
        }
      }
      this._records = parsed.slice(-MAX_RECORDS);
    } catch {
      this._records = [];
    }
  }

  _compact() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const body = this._records.map((r) => JSON.stringify(r)).join('\n') + (this._records.length ? '\n' : '');
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch {}
    this._lineCount = this._records.length;
  }

  save({
    source = 'unknown',
    deviceId = '',
    label = '',
    hostname = '',
    platform = '',
    stage = 'unknown',
    reason = '',
    remoteIp = '',
    report = '',
  }) {
    const cleanReport = redactDiagText(report);
    const cleanReason = redactDiagText(cleanField(reason, 300));
    const record = {
      id: makeDiagId(),
      ts: Date.now(),
      source: cleanField(source, 40) || 'unknown',
      deviceId: cleanField(deviceId, 80),
      label: cleanField(label, 80),
      hostname: cleanField(hostname, 80),
      platform: cleanField(platform, 40),
      stage: cleanField(stage, 40) || 'unknown',
      reason: cleanReason || '(未填写原因)',
      remoteIp: cleanField(remoteIp, 64),
      reportBytes: Buffer.byteLength(cleanReport, 'utf8'),
      report: cleanReport,
    };

    this._records.push(record);
    if (this._records.length > MAX_RECORDS) {
      this._records = this._records.slice(-MAX_RECORDS);
    }

    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, JSON.stringify(record) + '\n', { mode: 0o600 });
      try { fs.chmodSync(this.filePath, 0o600); } catch {}
      this._lineCount += 1;
      if (this._lineCount >= COMPACT_THRESHOLD) {
        this._compact();
      }
    }
    return record;
  }

  list({ limit = 20 } = {}) {
    const n = Math.min(Math.max(Number(limit) || 20, 1), MAX_RECORDS);
    return this._records
      .slice(-n)
      .reverse()
      .map(({ report: _omitted, ...summary }) => summary);
  }

  get(id) {
    const target = String(id || '').trim();
    if (!target) return null;
    if (target === 'latest') {
      return this._records.length ? this._records[this._records.length - 1] : null;
    }
    for (let i = this._records.length - 1; i >= 0; i -= 1) {
      if (this._records[i].id === target) return this._records[i];
    }
    return null;
  }
}
