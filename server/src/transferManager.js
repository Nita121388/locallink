import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export class TransferManager extends EventEmitter {
  constructor(config, deviceHub, auditLogger) {
    super();
    this.config = config;
    this.hub = deviceHub;
    this.audit = auditLogger;

    fs.mkdirSync(this.config.storage.stagingDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.config.storage.historyFile), { recursive: true });

    this.transfers = new Map(); // transferId -> transfer record
    this.tokens = new Map(); // token -> { transferId, deviceId, direction, expiresAt }
    this.history = this._loadRecentHistory();

    this.hub.on('file.progress', ({ deviceId, data }) => this._onAgentProgress(deviceId, data));
    this.hub.on('file.result', ({ deviceId, data }) => this._onAgentResult(deviceId, data));

    this.cleanupTimer = setInterval(() => this._maintenanceSweep(), 60 * 1000);
    this.cleanupTimer.unref();
  }

  _loadRecentHistory() {
    if (!fs.existsSync(this.config.storage.historyFile)) return [];
    try {
      const lines = fs
        .readFileSync(this.config.storage.historyFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean);
      return lines
        .slice(-200)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .reverse();
    } catch {
      return [];
    }
  }

  _appendHistory(record) {
    const summary = this._publicView(record);
    this.history.unshift(summary);
    if (this.history.length > 200) this.history.length = 200;
    fs.appendFile(this.config.storage.historyFile, JSON.stringify(summary) + '\n', 'utf8', () => {});
  }

  /**
   * 合并重复身份（仪器身份稳定配套）：把一台设备的传输记录改挂到另一台。
   * 暂存文件名按 transferId 命名，所以只改 deviceId 即可，无需移动文件。
   */
  reassignDevice(fromDeviceId, toDeviceId) {
    const from = String(fromDeviceId || '');
    const to = String(toDeviceId || '');
    if (!from || !to || from === to) return 0;
    let moved = 0;
    for (const [, t] of this.transfers) {
      if (t.deviceId !== from) continue;
      t.deviceId = to;
      moved += 1;
    }
    for (const h of this.history) {
      if (h.deviceId !== from) continue;
      h.deviceId = to;
      moved += 1;
    }
    for (const [, tok] of this.tokens) {
      if (tok.deviceId === from) tok.deviceId = to;
    }
    return moved;
  }

  _publicView(t) {
    return {
      transferId: t.transferId,
      deviceId: t.deviceId,
      direction: t.direction, // 'upload' (to agent) | 'download' (from agent)
      filename: t.filename,
      destPath: t.destPath || null,
      srcPath: t.srcPath || null,
      finalPath: t.finalPath || null,
      size: t.size || 0,
      sha256: t.sha256 || null,
      status: t.status, // 'staging' | 'transferring' | 'ready' | 'completed' | 'failed' | 'canceled'
      bytesDone: t.bytesDone || 0,
      bytesTotal: t.bytesTotal || t.size || 0,
      errorCode: t.errorCode || null,
      errorMsg: t.errorMsg || null,
      actor: t.actor,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      completedAt: t.completedAt || null,
    };
  }

  _issueToken(transferId, deviceId, direction) {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + this.config.transferTokenTtlSec * 1000;
    this.tokens.set(token, { transferId, deviceId, direction, expiresAt });
    return token;
  }

  _revokeTokenForTransfer(transfer) {
    if (transfer.token) {
      this.tokens.delete(transfer.token);
      transfer.token = null;
    }
  }

  validateToken(token, expectedDirection) {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.tokens.delete(token);
      return null;
    }
    if (expectedDirection && entry.direction !== expectedDirection) return null;
    const transfer = this.transfers.get(entry.transferId);
    if (!transfer) return null;
    return { entry, transfer };
  }

  /**
   * 浏览器/CLI 流式上传到服务端暂存，落盘后立刻下发 file.pull 通知 Agent 拉取
   */
  async createUploadFromStream(req, { deviceId, filename, destPath, conflict = 'rename', actor }) {
    if (!this.hub.isOnline(deviceId)) {
      const err = new Error('目标设备当前离线');
      err.code = 'E_OFFLINE';
      throw err;
    }

    const safeName = path.basename(filename || 'unnamed.bin').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'unnamed.bin';
    const transferId = `tr-${crypto.randomBytes(8).toString('hex')}`;
    const stagingPath = path.join(this.config.storage.stagingDir, `${transferId}.bin`);
    const now = Date.now();

    const transfer = {
      transferId,
      deviceId,
      direction: 'upload',
      filename: safeName,
      destPath: destPath || safeName,
      conflict,
      stagingPath,
      size: 0,
      sha256: null,
      status: 'staging',
      bytesDone: 0,
      bytesTotal: Number(req.headers['content-length'] || 0),
      actor,
      token: null,
      createdAt: now,
      updatedAt: now,
    };
    this.transfers.set(transferId, transfer);

    const hash = crypto.createHash('sha256');
    const writeStream = fs.createWriteStream(stagingPath);
    let totalBytes = 0;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          reject(err);
        };

        req.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > this.config.storage.maxFileSizeBytes) {
            const err = new Error(`超过单文件大小上限 (${this.config.storage.maxFileSizeBytes} bytes)`);
            err.code = 'E_LIMIT';
            req.pause();
            fail(err);
            return;
          }
          hash.update(chunk);
          if (!writeStream.write(chunk)) {
            req.pause();
            writeStream.once('drain', () => req.resume());
          }
        });

        req.on('aborted', () => {
          const err = new Error('上传连接被客户端中断');
          err.code = 'E_CANCELED';
          fail(err);
        });

        req.on('error', fail);
        writeStream.on('error', fail);

        req.on('end', () => {
          if (!settled) writeStream.end();
        });

        writeStream.on('finish', () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      });
    } catch (err) {
      fs.rmSync(stagingPath, { force: true });
      transfer.status = 'failed';
      transfer.errorCode = err.code || 'E_INTERNAL';
      transfer.errorMsg = err.message;
      transfer.updatedAt = Date.now();
      this._appendHistory(transfer);
      this.transfers.delete(transferId);
      throw err;
    }

    transfer.size = totalBytes;
    transfer.bytesTotal = totalBytes;
    transfer.sha256 = hash.digest('hex');
    transfer.status = 'transferring';
    transfer.updatedAt = Date.now();

    const token = this._issueToken(transferId, deviceId, 'pull');
    transfer.token = token;
    const downloadUrl = `${this.config.publicBaseUrl}/transfer/${token}`;

    this.emit('transfer.update', this._publicView(transfer));

    try {
      await this.hub.sendRpc(deviceId, 'file.pull', {
        transferId,
        url: downloadUrl,
        token,
        destPath: transfer.destPath,
        size: transfer.size,
        sha256: transfer.sha256,
        conflict: transfer.conflict,
      });
      this.audit.write({
        action: 'file.upload_started',
        actor,
        deviceId,
        transferId,
        destPath: transfer.destPath,
        size: transfer.size,
        sha256: transfer.sha256,
      });
      return this._publicView(transfer);
    } catch (err) {
      this._revokeTokenForTransfer(transfer);
      transfer.status = 'failed';
      transfer.errorCode = err.code || 'E_INTERNAL';
      transfer.errorMsg = err.message;
      transfer.updatedAt = Date.now();
      transfer.completedAt = Date.now();
      this._appendHistory(transfer);
      this.emit('transfer.update', this._publicView(transfer));
      this.audit.write({
        action: 'file.upload_failed',
        actor,
        deviceId,
        transferId,
        code: transfer.errorCode,
        msg: transfer.errorMsg,
      });
      throw err;
    }
  }

  /**
   * 发起从被控端下载文件：发 file.push 给 Agent，等待 Agent PUT 到 /transfer/:token
   */
  async startDownload({ deviceId, srcPath, actor }) {
    if (!this.hub.isOnline(deviceId)) {
      const err = new Error('目标设备当前离线');
      err.code = 'E_OFFLINE';
      throw err;
    }
    if (!srcPath || typeof srcPath !== 'string') {
      const err = new Error('缺少 srcPath');
      err.code = 'E_NOFILE';
      throw err;
    }

    const transferId = `tr-${crypto.randomBytes(8).toString('hex')}`;
    const filename = path.win32.basename(srcPath) || 'download.bin';
    const stagingPath = path.join(this.config.storage.stagingDir, `${transferId}.bin`);
    const now = Date.now();

    const transfer = {
      transferId,
      deviceId,
      direction: 'download',
      filename,
      srcPath,
      stagingPath,
      size: 0,
      sha256: null,
      status: 'transferring',
      bytesDone: 0,
      bytesTotal: 0,
      actor,
      token: null,
      createdAt: now,
      updatedAt: now,
    };
    this.transfers.set(transferId, transfer);

    const token = this._issueToken(transferId, deviceId, 'push');
    transfer.token = token;
    const uploadUrl = `${this.config.publicBaseUrl}/transfer/${token}`;

    try {
      const ack = await this.hub.sendRpc(deviceId, 'file.push', {
        transferId,
        url: uploadUrl,
        token,
        srcPath,
      });
      if (typeof ack.size === 'number') {
        transfer.size = ack.size;
        transfer.bytesTotal = ack.size;
      }
      transfer.updatedAt = Date.now();
      this.emit('transfer.update', this._publicView(transfer));
      this.audit.write({
        action: 'file.download_started',
        actor,
        deviceId,
        transferId,
        srcPath,
        size: transfer.size,
      });
      return this._publicView(transfer);
    } catch (err) {
      this._revokeTokenForTransfer(transfer);
      transfer.status = 'failed';
      transfer.errorCode = err.code || 'E_INTERNAL';
      transfer.errorMsg = err.message;
      transfer.updatedAt = Date.now();
      transfer.completedAt = Date.now();
      this._appendHistory(transfer);
      this.emit('transfer.update', this._publicView(transfer));
      throw err;
    }
  }

  /**
   * 数据面：Agent GET /transfer/:token（支持 Range 断点续传）
   */
  handleAgentPull(req, res) {
    const found = this.validateToken(req.params.token, 'pull');
    if (!found) {
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: 'transferToken 无效或已过期' });
    }
    const { transfer } = found;
    if (!fs.existsSync(transfer.stagingPath)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '暂存文件不存在' });
    }

    const stat = fs.statSync(transfer.stagingPath);
    const total = stat.size;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    if (transfer.sha256) res.setHeader('X-File-Sha256', transfer.sha256);

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
      if (!m) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (start >= total || start > end) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(transfer.stagingPath, { start, end }).pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(total));
    fs.createReadStream(transfer.stagingPath).pipe(res);
  }

  /**
   * 数据面：Agent PUT /transfer/:token（流式接收并校验 SHA-256）
   */
  handleAgentPush(req, res) {
    const found = this.validateToken(req.params.token, 'push');
    if (!found) {
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: 'transferToken 无效或已过期' });
    }
    const { transfer } = found;
    const partPath = `${transfer.stagingPath}.part`;
    const hash = crypto.createHash('sha256');
    const writeStream = fs.createWriteStream(partPath);
    let totalBytes = 0;
    let settled = false;
    let lastEmit = 0;

    const fail = (status, code, msg) => {
      if (settled) return;
      settled = true;
      writeStream.destroy();
      fs.rmSync(partPath, { force: true });
      if (!res.headersSent) {
        res.status(status).json({ ok: false, code, msg });
      }
    };

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      const maxBytes = transfer.maxBytes || this.config.storage.maxFileSizeBytes;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(413, 'E_LIMIT', '文件超出服务端大小上限');
        return;
      }
      hash.update(chunk);
      transfer.bytesDone = totalBytes;
      transfer.updatedAt = Date.now();
      if (Date.now() - lastEmit > 400) {
        lastEmit = Date.now();
        this.emit('transfer.update', this._publicView(transfer));
      }
      if (!writeStream.write(chunk)) {
        req.pause();
        writeStream.once('drain', () => req.resume());
      }
    });

    req.on('aborted', () => fail(499, 'E_CANCELED', '上传中断'));
    req.on('error', (err) => fail(500, 'E_INTERNAL', err.message));
    writeStream.on('error', (err) => fail(500, 'E_INTERNAL', err.message));

    req.on('end', () => {
      if (!settled) writeStream.end();
    });

    writeStream.on('finish', () => {
      if (settled) return;
      const actualSha = hash.digest('hex');
      const expectedSha = (req.headers['x-file-sha256'] || '').toString().trim().toLowerCase();
      if (expectedSha && expectedSha !== actualSha) {
        fail(400, 'E_SHA', 'SHA-256 校验不匹配');
        return;
      }
      try {
        fs.renameSync(partPath, transfer.stagingPath);
      } catch (err) {
        fail(500, 'E_INTERNAL', err.message);
        return;
      }
      settled = true;
      transfer.size = totalBytes;
      transfer.bytesDone = totalBytes;
      transfer.bytesTotal = totalBytes;
      transfer.sha256 = actualSha;
      transfer.updatedAt = Date.now();
      res.status(200).json({ ok: true, size: totalBytes, sha256: actualSha });
    });
  }

  _onAgentProgress(deviceId, data) {
    const transfer = this.transfers.get(data.transferId);
    if (!transfer || transfer.deviceId !== deviceId) return;
    transfer.bytesDone = Number(data.bytesDone || 0);
    if (data.bytesTotal) transfer.bytesTotal = Number(data.bytesTotal);
    transfer.updatedAt = Date.now();
    this.emit('transfer.update', this._publicView(transfer));
  }

  _onAgentResult(deviceId, data) {
    const transfer = this.transfers.get(data.transferId);
    if (!transfer || transfer.deviceId !== deviceId) return;
    this._revokeTokenForTransfer(transfer);

    if (data.ok) {
      if (transfer.direction === 'download') {
        if (data.sha256 && transfer.sha256 && data.sha256.toLowerCase() !== transfer.sha256.toLowerCase()) {
          transfer.status = 'failed';
          transfer.errorCode = 'E_SHA';
          transfer.errorMsg = '服务端与被控端 SHA-256 不一致';
        } else {
          transfer.status = 'ready';
        }
      } else {
        transfer.status = 'completed';
        transfer.finalPath = data.finalPath || transfer.destPath;
        transfer.bytesDone = transfer.size;
      }
    } else {
      transfer.status = data.code === 'E_CANCELED' ? 'canceled' : 'failed';
      transfer.errorCode = data.code || 'E_INTERNAL';
      transfer.errorMsg = data.msg || '传输失败';
    }

    transfer.updatedAt = Date.now();
    transfer.completedAt = Date.now();
    this._appendHistory(transfer);
    this.emit('transfer.update', this._publicView(transfer));
    this.audit.write({
      action: `file.${transfer.direction}_${transfer.status}`,
      actor: transfer.actor,
      deviceId,
      transferId: transfer.transferId,
      size: transfer.size,
      sha256: transfer.sha256,
      finalPath: transfer.finalPath,
      code: transfer.errorCode,
      msg: transfer.errorMsg,
      elapsedMs: data.elapsedMs,
    });
  }

  /**
   * 为小程序产物预留一次性上传槽位（Phase 1）：
   * 复用 PUT /transfer/:token 与 GET /api/transfers/:id/file 既有数据面，不给 Agent 发 apiToken。
   */
  reserveArtifactUpload({ deviceId, actor, maxBytes, baseUrl = '' }) {
    const transferId = `art-${crypto.randomBytes(8).toString('hex')}`;
    const stagingPath = path.join(this.config.storage.stagingDir, `${transferId}.bin`);
    const now = Date.now();
    const effectiveMax = Math.min(
      Math.max(Number(maxBytes) || 20 * 1024 * 1024, 1024),
      this.config.storage.maxFileSizeBytes
    );
    const transfer = {
      transferId,
      deviceId,
      direction: 'download',
      source: 'app-artifact',
      filename: 'artifact.bin',
      srcPath: null,
      stagingPath,
      maxBytes: effectiveMax,
      size: 0,
      sha256: null,
      status: 'transferring',
      bytesDone: 0,
      bytesTotal: 0,
      actor,
      token: null,
      createdAt: now,
      updatedAt: now,
    };
    this.transfers.set(transferId, transfer);
    const token = this._issueToken(transferId, deviceId, 'push');
    transfer.token = token;
    const origin = String(baseUrl || this.config.publicBaseUrl || '').replace(/\/+$/, '');
    return {
      transferId,
      token,
      url: `${origin}/transfer/${token}`,
      maxBytes: effectiveMax,
    };
  }

  /**
   * 清洗产物文件名：剔除路径分隔符、控制字符与目录穿越，确保落盘/下载头安全。
   */
  _safeArtifactFilename(rawName) {
    const base = path.win32.basename(path.posix.basename(String(rawName || '').trim()));
    const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '').trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') return 'artifact.bin';
    return cleaned.slice(0, 120);
  }

  /**
   * 收尾小程序产物上传：吊销一次性令牌、校验文件存在与 SHA-256、置 ready 并记历史。
   */
  finalizeArtifactUpload(transferId, { filename, sha256 } = {}) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return { ok: false, code: 'E_NOFILE', msg: '产物上传槽位不存在' };
    this._revokeTokenForTransfer(transfer);

    if (!fs.existsSync(transfer.stagingPath) || !transfer.size) {
      this.abortArtifactUpload(transferId);
      return { ok: false, code: 'E_NOFILE', msg: '未收到产物文件' };
    }
    const wantSha = String(sha256 || '').trim().toLowerCase();
    if (wantSha && transfer.sha256 && wantSha !== transfer.sha256.toLowerCase()) {
      transfer.status = 'failed';
      transfer.errorCode = 'E_SHA';
      transfer.errorMsg = '服务端与被控端 SHA-256 不一致';
      transfer.updatedAt = Date.now();
      transfer.completedAt = Date.now();
      try { fs.rmSync(transfer.stagingPath, { force: true }); } catch {}
      this._appendHistory(transfer);
      this.emit('transfer.update', this._publicView(transfer));
      return { ok: false, code: 'E_SHA', msg: transfer.errorMsg };
    }

    transfer.filename = this._safeArtifactFilename(filename);
    transfer.status = 'ready';
    transfer.bytesDone = transfer.size;
    transfer.bytesTotal = transfer.size;
    transfer.updatedAt = Date.now();
    transfer.completedAt = Date.now();
    this._appendHistory(transfer);
    const view = this._publicView(transfer);
    this.emit('transfer.update', view);
    return { ok: true, transfer: view };
  }

  /**
   * 回收未使用或失败的小程序产物上传槽位与暂存文件（不污染历史列表）。
   */
  abortArtifactUpload(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;
    this._revokeTokenForTransfer(transfer);
    this.transfers.delete(transferId);
    try { fs.rmSync(transfer.stagingPath, { force: true }); } catch {}
    try { fs.rmSync(`${transfer.stagingPath}.part`, { force: true }); } catch {}
  }

  async cancelTransfer(transferId, actor) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) {
      const err = new Error('传输任务不存在');
      err.code = 'E_NOFILE';
      throw err;
    }
    this._revokeTokenForTransfer(transfer);
    if (transfer.status === 'transferring' && this.hub.isOnline(transfer.deviceId)) {
      try {
        await this.hub.sendRpc(transfer.deviceId, 'file.cancel', { transferId }, 5000);
      } catch {
        // ignore if device already stopped
      }
    }
    transfer.status = 'canceled';
    transfer.updatedAt = Date.now();
    transfer.completedAt = Date.now();
    this._appendHistory(transfer);
    this.emit('transfer.update', this._publicView(transfer));
    this.audit.write({ action: 'file.canceled', actor, deviceId: transfer.deviceId, transferId });
    return this._publicView(transfer);
  }

  getTransfer(transferId) {
    const active = this.transfers.get(transferId);
    if (active) return active;
    return null;
  }

  // ---------------------------------------------------------------- 存储清理

  /** 正在传输的任务：暂存文件一律不得被清理（铁律） */
  _isHardActive(transfer) {
    return !!transfer && (transfer.status === 'staging' || transfer.status === 'transferring');
  }

  /** 刚拉取、尚未超时的下载任务：默认不清理，只有显式删单条消息（force）才允许 */
  _isSoftActive(transfer) {
    return !!transfer && transfer.status === 'ready';
  }

  _stagingPathOf(transferId, transfer) {
    if (transfer && transfer.stagingPath) return transfer.stagingPath;
    return path.join(this.config.storage.stagingDir, `${transferId}.bin`);
  }

  /**
   * 判断某个出现在设备 inbox 里的文件，是否就是最近由本服务端投递给该设备的同一文件
   * （微信式语义：自己刚发过去的文件不能被 agent 的 inbox 监听回显成「设备发来文件」）。
   * 匹配键：deviceId + 完成的 upload 传输 + 大小一致 + 文件名一致
   * （文件名比对传输的落地名 finalPath，因此冲突改名后的 image (1).png 也能命中）。
   */
  wasJustDeliveredToDevice(deviceId, { name, size } = {}, windowMs = 30 * 60 * 1000) {
    const base = path.basename(String(name || ''));
    if (!deviceId || !base) return null;
    const now = Date.now();
    const sizeNum = Number(size || 0);
    const match = (t) => {
      if (!t || t.deviceId !== deviceId || t.direction !== 'upload') return false;
      if (!['completed'].includes(t.status)) return false;
      if (now - (t.completedAt || t.updatedAt || 0) > windowMs) return false;
      if (sizeNum && (Number(t.size) || 0) !== sizeNum) return false;
      return (
        path.basename(String(t.finalPath || '')) === base ||
        String(t.filename || '') === base ||
        path.basename(String(t.destPath || '')) === base
      );
    };
    for (const [, t] of this.transfers) {
      if (match(t)) return this._publicView(t);
    }
    for (const h of this.history) {
      if (match(h)) return h;
    }
    return null;
  }

  _rmCounting(fullPath) {
    try {
      if (!fs.existsSync(fullPath)) return 0;
      const size = fs.statSync(fullPath).size;
      fs.rmSync(fullPath, { force: true });
      return size;
    } catch {
      return 0;
    }
  }

  /**
   * 删除单条消息关联的服务端暂存（撤销一次性 token）。
   * staging/transferring 中的活跃任务即使 force 也不删；ready 只在 force 时删。
   */
  deleteStagingByTransferId(transferId, { force = false } = {}) {
    if (!transferId) return { deleted: false, freedBytes: 0, protected: false, reason: 'no-transfer' };
    const transfer = this.transfers.get(transferId) || null;
    if (this._isHardActive(transfer)) {
      return { deleted: false, freedBytes: 0, protected: true, reason: 'active' };
    }
    if (this._isSoftActive(transfer) && !force) {
      return { deleted: false, freedBytes: 0, protected: true, reason: 'ready' };
    }
    if (transfer) this._revokeTokenForTransfer(transfer);
    const target = this._stagingPathOf(transferId, transfer);
    const existed = fs.existsSync(target);
    const freedBytes = this._rmCounting(target);
    // 同时清掉可能残留的半成品
    this._rmCounting(`${target}.part`);
    return { deleted: existed, freedBytes, protected: false, reason: null };
  }

  /** 清理某台设备已结束传输的暂存文件（跳过活跃任务） */
  purgeDeviceStaging(deviceId) {
    let deletedFiles = 0;
    let freedBytes = 0;
    const seen = new Set();

    for (const [transferId, t] of this.transfers) {
      if (t.deviceId !== deviceId) continue;
      seen.add(transferId);
      if (this._isHardActive(t) || this._isSoftActive(t)) continue;
      this._revokeTokenForTransfer(t);
      const before = fs.existsSync(this._stagingPathOf(transferId, t));
      const freed = this._rmCounting(this._stagingPathOf(transferId, t));
      this._rmCounting(`${this._stagingPathOf(transferId, t)}.part`);
      if (before) deletedFiles += 1;
      freedBytes += freed;
    }

    // 已在内存中淘汰、只剩历史记录的任务：按命名约定尝试清理
    for (const h of this.history) {
      if (h.deviceId !== deviceId) continue;
      if (!h.transferId || seen.has(h.transferId)) continue;
      if (h.status === 'staging' || h.status === 'transferring' || h.status === 'ready') continue;
      seen.add(h.transferId);
      const target = this._stagingPathOf(h.transferId, null);
      const existed = fs.existsSync(target);
      freedBytes += this._rmCounting(target);
      this._rmCounting(`${target}.part`);
      if (existed) deletedFiles += 1;
    }

    if (deletedFiles) {
      this.audit.write({ action: 'storage.purge_device_staging', deviceId, deletedFiles, freedBytes });
    }
    return { deletedFiles, freedBytes };
  }

  /** 服务端全局清理：删除所有非活跃暂存（保留 staging / transferring / ready） */
  purgeIdleStaging() {
    const keep = new Set();
    for (const [, t] of this.transfers) {
      if (!t.stagingPath) continue;
      if (this._isHardActive(t) || this._isSoftActive(t)) {
        const base = path.basename(t.stagingPath);
        keep.add(base);
        keep.add(`${base}.part`);
      }
    }

    let deletedFiles = 0;
    let freedBytes = 0;
    let skippedFiles = 0;
    let names = [];
    try {
      names = fs.readdirSync(this.config.storage.stagingDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (keep.has(name)) {
        skippedFiles += 1;
        continue;
      }
      const freed = this._rmCounting(path.join(this.config.storage.stagingDir, name));
      if (freed > 0 || !fs.existsSync(path.join(this.config.storage.stagingDir, name))) {
        deletedFiles += 1;
        freedBytes += freed;
      }
    }
    if (deletedFiles) {
      this.audit.write({ action: 'storage.purge_idle_staging', deletedFiles, freedBytes, skippedFiles });
    }
    return { deletedFiles, freedBytes, skippedFiles };
  }

  /** 服务端中转暂存占用概览（总/活跃/可释放 + 按设备） */
  getStorageStats() {
    const deviceOf = new Map();
    const activeIds = new Set();
    for (const [transferId, t] of this.transfers) {
      deviceOf.set(transferId, t.deviceId);
      if (this._isHardActive(t) || this._isSoftActive(t)) activeIds.add(transferId);
    }
    for (const h of this.history) {
      if (!h.transferId) continue;
      if (!deviceOf.has(h.transferId)) deviceOf.set(h.transferId, h.deviceId);
    }

    const stats = {
      stagingTotalBytes: 0,
      stagingFileCount: 0,
      stagingActiveBytes: 0,
      stagingActiveCount: 0,
      stagingReclaimableBytes: 0,
      stagingReclaimableCount: 0,
      byDevice: {},
      historyFileBytes: 0,
    };

    let names = [];
    try {
      names = fs.readdirSync(this.config.storage.stagingDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      const full = path.join(this.config.storage.stagingDir, name);
      let size = 0;
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue;
      }
      const base = name.replace(/\.part$/, '').replace(/\.bin$/, '');
      const isPart = name.endsWith('.part');
      const active = isPart || activeIds.has(base);
      const deviceId = deviceOf.get(base) || 'unknown';

      stats.stagingTotalBytes += size;
      stats.stagingFileCount += 1;
      if (active) {
        stats.stagingActiveBytes += size;
        stats.stagingActiveCount += 1;
      } else {
        stats.stagingReclaimableBytes += size;
        stats.stagingReclaimableCount += 1;
      }
      if (!stats.byDevice[deviceId]) {
        stats.byDevice[deviceId] = { stagingBytes: 0, reclaimableBytes: 0, fileCount: 0 };
      }
      const d = stats.byDevice[deviceId];
      d.stagingBytes += size;
      d.fileCount += 1;
      if (!active) d.reclaimableBytes += size;
    }

    try {
      if (fs.existsSync(this.config.storage.historyFile)) {
        stats.historyFileBytes = fs.statSync(this.config.storage.historyFile).size;
      }
    } catch {
      stats.historyFileBytes = 0;
    }

    return stats;
  }

  listTransfers() {
    const map = new Map();
    for (const item of this.history) {
      map.set(item.transferId, item);
    }
    for (const [, active] of this.transfers) {
      map.set(active.transferId, this._publicView(active));
    }
    return Array.from(map.values())
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 100);
  }

  _maintenanceSweep() {
    const now = Date.now();
    const orphanMs = this.config.transferTokenTtlSec * 1000;
    const activeFiles = new Set();

    // 1. 回收超时无进度的活跃传输
    for (const [id, t] of this.transfers) {
      if (t.status === 'staging' || t.status === 'transferring') {
        activeFiles.add(path.basename(t.stagingPath));
        activeFiles.add(`${path.basename(t.stagingPath)}.part`);
        if (now - t.updatedAt > orphanMs) {
          this._revokeTokenForTransfer(t);
          t.status = 'failed';
          t.errorCode = 'E_TIMEOUT';
          t.errorMsg = '超过 30 分钟无进度，服务端超时回收';
          t.updatedAt = now;
          t.completedAt = now;
          this._appendHistory(t);
          this.emit('transfer.update', this._publicView(t));
          this.audit.write({ action: 'file.orphan_timeout', deviceId: t.deviceId, transferId: id });
        }
      } else if (t.status === 'ready') {
        activeFiles.add(path.basename(t.stagingPath));
      }
    }

    // 2. 清理过期 token
    for (const [tok, info] of this.tokens) {
      if (now > info.expiresAt) this.tokens.delete(tok);
    }

    // 3. 清理超过 24h 的暂存文件（跳过活跃任务）
    const retentionMs = this.config.storage.stagingRetentionHours * 3600 * 1000;
    try {
      for (const name of fs.readdirSync(this.config.storage.stagingDir)) {
        if (activeFiles.has(name)) continue;
        const full = path.join(this.config.storage.stagingDir, name);
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > retentionMs) {
          fs.rmSync(full, { force: true });
        }
      }
    } catch {
      // ignore
    }
  }

  stop() {
    clearInterval(this.cleanupTimer);
  }
}
