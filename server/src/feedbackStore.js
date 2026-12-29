import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 用户/CLI 建议与反馈存储（支持图片/文件附件）
 *
 * 持久化布局：
 *  - 元数据：config.storage.feedbackFile（默认 server/data/feedbacks.jsonl，0600）
 *  - 附件实体：config.storage.feedbackFilesDir/<feedbackId>/<attId><safeExt>（0700 / 0600）
 *
 * 安全红线：
 *  - 校验前置、不静默截断（超长标题/正文/非法分类直接返回 E_BAD_REQ）；
 *  - 附件文件名做严格清洗，落盘使用随机 attId，绝不把用户输入直接拼进磁盘路径；
 *  - 仅安全位图格式（png/jpg/gif/webp/bmp/avif）允许 inline 预览，SVG 与其他文件强制 attachment 下载防 XSS。
 */

export const FEEDBACK_CATEGORIES = ['suggestion', 'bug', 'question', 'other'];
export const FEEDBACK_STATUSES = ['open', 'resolved'];
export const MAX_FEEDBACK_TITLE = 120;
export const MAX_FEEDBACK_CONTENT = 8000;
export const MAX_FEEDBACK_NOTE = 500;
export const MAX_FEEDBACK_ATTACHMENTS = 10;
export const MAX_FEEDBACK_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 单附件上限 20 MB

const MAX_RECORDS = 500;

const SAFE_INLINE_IMAGE_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
]);

const MIME_TO_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['image/bmp', '.bmp'],
  ['image/avif', '.avif'],
  ['application/pdf', '.pdf'],
  ['text/plain', '.txt'],
  ['application/json', '.json'],
  ['application/zip', '.zip'],
]);

const RESERVED_WIN_NAME = /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\.|$)/i;

const codedError = (code, msg, status = 400) => {
  const err = new Error(msg);
  err.code = code;
  err.status = status;
  return err;
};

function makeFeedbackId() {
  const now = new Date();
  const ymd = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  return `fb-${ymd}-${crypto.randomBytes(3).toString('hex')}`;
}

export function sanitizeAttachmentFilename(rawName, mimeType = '') {
  let name = String(rawName || '').trim();
  // 只取 basename，剥离路径分隔符与控制字符
  name = name.replace(/\\/g, '/').split('/').pop() || '';
  name = name.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
  if (!name || name === '.' || name === '..' || RESERVED_WIN_NAME.test(name)) {
    const ext = MIME_TO_EXT.get(String(mimeType || '').split(';')[0].trim().toLowerCase()) || '.bin';
    name = `attachment-${Date.now()}${ext}`;
  }
  if (name.length > 140) {
    const ext = path.extname(name).slice(0, 16);
    name = name.slice(0, 140 - ext.length) + ext;
  }
  return name;
}

export function resolveAttachmentMedia(filename, rawMime = '') {
  const ext = path.extname(filename).toLowerCase();
  const safeInlineMime = SAFE_INLINE_IMAGE_EXT.get(ext);
  if (safeInlineMime) {
    return { mimeType: safeInlineMime, isImage: true, safeInline: true };
  }
  const cleanMime = String(rawMime || '').split(';')[0].trim().toLowerCase();
  // 注意：image/svg+xml 刻意不置 safeInline，防止存储型 XSS
  if (cleanMime && SAFE_INLINE_IMAGE_EXT.size > 0 && [...SAFE_INLINE_IMAGE_EXT.values()].includes(cleanMime)) {
    return { mimeType: cleanMime, isImage: true, safeInline: true };
  }
  return {
    mimeType: cleanMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(cleanMime) ? cleanMime : 'application/octet-stream',
    isImage: false,
    safeInline: false,
  };
}

export class FeedbackStore {
  constructor(filePath, filesDir) {
    this.filePath = filePath;
    this.filesDir = filesDir;
    this._records = [];
    this._load();
  }

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const lines = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const map = new Map();
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (!item || !item.id) continue;
          if (item._deleted) map.delete(item.id);
          else map.set(item.id, item);
        } catch {
          // 忽略损坏行
        }
      }
      this._records = [...map.values()].slice(-MAX_RECORDS);
    } catch {
      this._records = [];
    }
  }

  _persistAll() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const body = this._records.map((r) => JSON.stringify(r)).join('\n') + (this._records.length ? '\n' : '');
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch {}
  }

  create({
    category = 'suggestion',
    title = '',
    content = '',
    source = 'web',
    actor = '',
    actorLabel = '',
    deviceId = '',
    remoteIp = '',
    expectAttachments = false,
  }) {
    if (typeof category !== 'string' || !FEEDBACK_CATEGORIES.includes(category)) {
      throw codedError('E_BAD_REQ', `非法分类（可选: ${FEEDBACK_CATEGORIES.join(' / ')}）`, 400);
    }
    if (typeof title !== 'string') {
      throw codedError('E_BAD_REQ', '标题必须是字符串', 400);
    }
    if (typeof content !== 'string') {
      throw codedError('E_BAD_REQ', '内容必须是字符串', 400);
    }
    const cleanTitle = title.replace(/[\r\n]+/g, ' ').trim();
    const cleanContent = content.trim();
    if (cleanTitle.length > MAX_FEEDBACK_TITLE) {
      throw codedError('E_BAD_REQ', `标题不能超过 ${MAX_FEEDBACK_TITLE} 字`, 400);
    }
    if (cleanContent.length > MAX_FEEDBACK_CONTENT) {
      throw codedError('E_BAD_REQ', `内容不能超过 ${MAX_FEEDBACK_CONTENT} 字`, 400);
    }
    if (!cleanTitle && !cleanContent && !expectAttachments) {
      throw codedError('E_BAD_REQ', '请填写建议内容，或至少附带一个图片/文件', 400);
    }
    const cleanSource = source === 'cli' ? 'cli' : 'web';
    const derivedTitle = cleanTitle || (cleanContent.split(/\r?\n/)[0] || '（附带文件的建议）').slice(0, 60);

    const record = {
      id: makeFeedbackId(),
      ts: Date.now(),
      updatedAt: Date.now(),
      category,
      title: derivedTitle,
      content: cleanContent,
      source: cleanSource,
      status: 'open',
      replyNote: '',
      actor: String(actor || '').slice(0, 100),
      actorLabel: String(actorLabel || '').slice(0, 80),
      deviceId: String(deviceId || '').slice(0, 80),
      remoteIp: String(remoteIp || '').slice(0, 64),
      attachments: [],
    };

    this._records.push(record);
    if (this._records.length > MAX_RECORDS) {
      const dropped = this._records.shift();
      if (dropped) this._removeAttachmentDir(dropped.id);
    }
    this._persistAll();
    return structuredClone(record);
  }

  get(id) {
    const target = String(id || '').trim();
    if (!target) return null;
    if (target === 'latest') {
      return this._records.length ? structuredClone(this._records[this._records.length - 1]) : null;
    }
    const hit = this._records.find((r) => r.id === target);
    return hit ? structuredClone(hit) : null;
  }

  list({ limit = 50, status = '', category = '', actor = '' } = {}) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_RECORDS);
    let items = this._records;
    if (status) items = items.filter((r) => r.status === status);
    if (category) items = items.filter((r) => r.category === category);
    if (actor) items = items.filter((r) => r.actor === actor);
    return items.slice(-n).reverse().map((r) => structuredClone(r));
  }

  update(id, { status, replyNote }) {
    const rec = this._records.find((r) => r.id === id);
    if (!rec) throw codedError('E_NOFILE', '未找到该条建议', 404);
    if (status !== undefined) {
      if (typeof status !== 'string' || !FEEDBACK_STATUSES.includes(status)) {
        throw codedError('E_BAD_REQ', `非法状态（可选: ${FEEDBACK_STATUSES.join(' / ')}）`, 400);
      }
      rec.status = status;
    }
    if (replyNote !== undefined) {
      if (typeof replyNote !== 'string') throw codedError('E_BAD_REQ', '备注必须是字符串', 400);
      const cleanNote = replyNote.trim();
      if (cleanNote.length > MAX_FEEDBACK_NOTE) {
        throw codedError('E_BAD_REQ', `备注不能超过 ${MAX_FEEDBACK_NOTE} 字`, 400);
      }
      rec.replyNote = cleanNote;
    }
    rec.updatedAt = Date.now();
    this._persistAll();
    return structuredClone(rec);
  }

  remove(id) {
    const idx = this._records.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    const [removed] = this._records.splice(idx, 1);
    this._removeAttachmentDir(removed.id);
    this._persistAll();
    return removed;
  }

  _removeAttachmentDir(feedbackId) {
    if (!this.filesDir || !feedbackId) return;
    const dir = path.resolve(this.filesDir, feedbackId);
    const rootPrefix = path.resolve(this.filesDir) + path.sep;
    if (!dir.startsWith(rootPrefix)) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  /**
   * 将流式上传的附件落盘并登记到指定建议下。
   * @param {string} feedbackId
   * @param {{ rawName: string, mimeType: string, stream: import('node:stream').Readable }} opts
   */
  async addAttachmentFromStream(feedbackId, { rawName, mimeType = '', stream }) {
    const rec = this._records.find((r) => r.id === feedbackId);
    if (!rec) throw codedError('E_NOFILE', '未找到该条建议', 404);
    if (rec.attachments.length >= MAX_FEEDBACK_ATTACHMENTS) {
      throw codedError('E_LIMIT', `单条建议最多上传 ${MAX_FEEDBACK_ATTACHMENTS} 个附件`, 400);
    }

    const filename = sanitizeAttachmentFilename(rawName, mimeType);
    const media = resolveAttachmentMedia(filename, mimeType);
    const attId = `att-${crypto.randomBytes(4).toString('hex')}`;
    const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
    const storedName = `${attId}${ext || '.bin'}`;

    const dir = path.resolve(this.filesDir, rec.id);
    const rootPrefix = path.resolve(this.filesDir) + path.sep;
    if (!dir.startsWith(rootPrefix)) throw codedError('E_BAD_REQ', '非法路径', 400);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const partPath = path.join(dir, `${storedName}.part.${process.pid}`);
    const finalPath = path.join(dir, storedName);

    let size = 0;
    const hash = crypto.createHash('sha256');
    const ws = fs.createWriteStream(partPath, { mode: 0o600 });

    try {
      await new Promise((resolve, reject) => {
        let failed = false;
        const abort = (err) => {
          if (failed) return;
          failed = true;
          try { ws.destroy(); } catch {}
          reject(err);
        };
        stream.on('data', (chunk) => {
          if (failed) return;
          size += chunk.length;
          if (size > MAX_FEEDBACK_ATTACHMENT_BYTES) {
            abort(codedError('E_FILES', `单个附件不能超过 ${Math.round(MAX_FEEDBACK_ATTACHMENT_BYTES / 1024 / 1024)} MB`, 413));
            return;
          }
          hash.update(chunk);
          if (!ws.write(chunk)) stream.pause();
        });
        ws.on('drain', () => {
          if (!failed) stream.resume();
        });
        stream.on('end', () => {
          if (!failed) ws.end();
        });
        stream.on('aborted', () => abort(codedError('E_BAD_REQ', '上传连接中断', 400)));
        stream.on('error', (err) => abort(err));
        ws.on('error', (err) => abort(err));
        ws.on('finish', () => {
          if (!failed) resolve();
        });
      });

      if (size === 0) {
        throw codedError('E_BAD_REQ', '不能上传空文件', 400);
      }

      fs.renameSync(partPath, finalPath);
      try { fs.chmodSync(finalPath, 0o600); } catch {}
    } catch (err) {
      try { fs.rmSync(partPath, { force: true }); } catch {}
      throw err;
    }

    const attachment = {
      id: attId,
      filename,
      storedName,
      mimeType: media.mimeType,
      isImage: media.isImage,
      safeInline: media.safeInline,
      size,
      sha256: hash.digest('hex'),
      uploadedAt: Date.now(),
    };

    rec.attachments.push(attachment);
    rec.updatedAt = Date.now();
    this._persistAll();

    return { attachment: structuredClone(attachment), feedback: structuredClone(rec) };
  }

  resolveAttachmentPath(feedbackId, attId) {
    const rec = this._records.find((r) => r.id === feedbackId);
    if (!rec) return null;
    const att = (rec.attachments || []).find((a) => a.id === attId);
    if (!att || !att.storedName) return null;
    const filePath = path.resolve(this.filesDir, rec.id, att.storedName);
    const rootPrefix = path.resolve(this.filesDir) + path.sep;
    if (!filePath.startsWith(rootPrefix)) return null;
    if (!fs.existsSync(filePath)) return null;
    return { feedback: rec, attachment: att, filePath };
  }
}
