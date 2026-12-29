/**
 * 内置工具市场与插件包分发器（Phase 2，零新增依赖）。
 *
 * 职责：
 * 1. 扫描服务端内置 plugins/ 目录，生成确定性 JSON 插件包与 SHA-256 摘要（内网离线可用）；
 * 2. 签发一次性短 TTL 的 bundle 下载令牌（不暴露未认证下载，也不给 Agent 发 apiToken）；
 * 3. 管理「跨设备安装申请队列」（对齐 execPolicy：远端只能提申请，只有目标设备本机可批准安装）；
 * 4. 安全解析插件自带的静态 ui/* 资源（供 Phase 3/4 沙箱 iframe 加载）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const BUNDLE_TOKEN_TTL_MS = 5 * 60 * 1000;
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

const SAFE_UI_MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);

function walkPluginFiles(rootDir, curDir = rootDir, acc = []) {
  const entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(curDir, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkPluginFiles(rootDir, full, acc);
    } else if (st.isFile()) {
      if (st.size > MAX_SINGLE_FILE_BYTES) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      acc.push({ rel, full, size: st.size, executable: rel.endsWith('.sh') });
    }
  }
  return acc;
}

export class AppsCatalog {
  constructor({ catalogDir, requestsFile }) {
    this.catalogDir = catalogDir;
    this.requestsFile = requestsFile;
    this.items = new Map(); // pluginId -> { meta, dirPath, bundleBuf, bundleSha256 }
    this.bundleTokens = new Map(); // token -> { pluginId, deviceId, expiresAt }
    this.requests = new Map(); // requestId -> record
    this.reload();
    this._loadRequests();
  }

  reload() {
    this.items.clear();
    if (!this.catalogDir || !fs.existsSync(this.catalogDir)) return;
    let entries;
    try {
      entries = fs.readdirSync(this.catalogDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      const id = entry.name;
      if (!APP_ID_RE.test(id)) continue;
      const dirPath = path.join(this.catalogDir, id);
      const manifestPath = path.join(dirPath, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object' || (raw.id && raw.id !== id) || !raw.name) continue;
      const files = walkPluginFiles(dirPath);
      if (!files.length) continue;

      const bundleObj = {
        schemaVersion: 1,
        id,
        version: String(raw.version || '1.0.0'),
        files: files.map((f) => ({
          path: f.rel,
          contentBase64: fs.readFileSync(f.full).toString('base64'),
          executable: f.executable,
        })),
      };
      const bundleBuf = Buffer.from(JSON.stringify(bundleObj), 'utf8');
      if (bundleBuf.length > MAX_BUNDLE_BYTES) continue;
      const bundleSha256 = crypto.createHash('sha256').update(bundleBuf).digest('hex');

      const meta = {
        id,
        name: String(raw.name).slice(0, 60),
        version: String(raw.version || '1.0.0'),
        kind: String(raw.kind || 'action'),
        runtime: String(raw.runtime || 'script'),
        category: String(raw.category || 'utility'),
        icon: String(raw.icon || '🧩').slice(0, 8),
        description: String(raw.description || '').slice(0, 300),
        platforms: Array.isArray(raw.platforms) ? raw.platforms : ['win32', 'darwin', 'linux'],
        capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : [],
        hasUi: !!(raw.ui && raw.ui.entry),
        ui: raw.ui || null,
        artifacts: raw.artifacts?.enabled ? raw.artifacts : null,
        bundleSha256,
        bundleBytes: bundleBuf.length,
        fileCount: files.length,
      };
      this.items.set(id, { meta, dirPath, bundleBuf, bundleSha256 });
    }
  }

  list({ platform = '', category = '' } = {}) {
    const out = [];
    for (const { meta } of this.items.values()) {
      if (category && meta.category !== category) continue;
      const compatible = !platform || meta.platforms.includes(platform);
      out.push({ ...meta, compatible });
    }
    return out;
  }

  get(pluginId) {
    return this.items.get(String(pluginId || '')) || null;
  }

  issueBundleToken(pluginId, deviceId) {
    this._pruneTokens();
    const token = crypto.randomBytes(24).toString('hex');
    this.bundleTokens.set(token, {
      pluginId,
      deviceId,
      expiresAt: Date.now() + BUNDLE_TOKEN_TTL_MS,
    });
    return token;
  }

  consumeBundleToken(token, pluginId) {
    this._pruneTokens();
    const rec = this.bundleTokens.get(String(token || ''));
    if (!rec || rec.pluginId !== pluginId || rec.expiresAt < Date.now()) return null;
    this.bundleTokens.delete(token);
    return rec;
  }

  _pruneTokens() {
    const now = Date.now();
    for (const [k, v] of this.bundleTokens) {
      if (v.expiresAt < now) this.bundleTokens.delete(k);
    }
  }

  /** 安全解析插件内置 ui/* 静态资源（防路径穿越） */
  resolveUiAsset(pluginId, relPath) {
    const item = this.get(pluginId);
    if (!item) return null;
    const norm = String(relPath || 'index.html').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm || norm.includes('..') || norm.startsWith('/')) return null;
    const uiRoot = path.join(item.dirPath, 'ui');
    if (!fs.existsSync(uiRoot)) return null;
    const full = path.resolve(uiRoot, norm);
    const rel = path.relative(uiRoot, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    const ext = path.extname(full).toLowerCase();
    const mime = SAFE_UI_MIME.get(ext);
    if (!mime) return null;
    return { full, mime };
  }

  // ---------------------------------------------------------------- 安装申请队列（设备主权）

  _loadRequests() {
    if (!this.requestsFile || !fs.existsSync(this.requestsFile)) return;
    try {
      const lines = fs.readFileSync(this.requestsFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-300);
      for (const line of lines) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec?.requestId) continue;
        this.requests.set(rec.requestId, rec);
      }
    } catch {}
  }

  _persistRequest(rec) {
    if (!this.requestsFile) return;
    try {
      fs.mkdirSync(path.dirname(this.requestsFile), { recursive: true });
      fs.appendFileSync(this.requestsFile, JSON.stringify(rec) + '\n', 'utf8');
    } catch {}
  }

  createInstallRequest({ deviceId, pluginId, requestedBy, note = '' }) {
    const item = this.get(pluginId);
    if (!item) return { ok: false, status: 404, code: 'E_NOT_FOUND', msg: '市场里没有这个插件' };
    const now = Date.now();
    // 同设备同插件已有未过期的 pending 申请则复用，避免刷屏
    for (const r of this.requests.values()) {
      if (r.deviceId === deviceId && r.pluginId === pluginId && r.status === 'pending' && r.expiresAt > now) {
        return { ok: true, request: r, deduped: true };
      }
    }
    const rec = {
      requestId: `preq-${crypto.randomBytes(8).toString('hex')}`,
      deviceId,
      pluginId,
      pluginName: item.meta.name,
      version: item.meta.version,
      bundleSha256: item.bundleSha256,
      capabilities: item.meta.capabilities,
      requestedBy: String(requestedBy || 'unknown').slice(0, 80),
      note: String(note || '').slice(0, 200),
      status: 'pending',
      createdAt: now,
      expiresAt: now + REQUEST_TTL_MS,
      resolvedAt: null,
      resolvedBy: null,
    };
    this.requests.set(rec.requestId, rec);
    this._persistRequest(rec);
    return { ok: true, request: rec, deduped: false };
  }

  listRequests(deviceId, { onlyPending = true } = {}) {
    const now = Date.now();
    const out = [];
    for (const r of this.requests.values()) {
      if (deviceId && r.deviceId !== deviceId) continue;
      if (r.status === 'pending' && r.expiresAt < now) {
        r.status = 'expired';
      }
      if (onlyPending && r.status !== 'pending') continue;
      out.push(r);
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  getRequest(requestId) {
    const r = this.requests.get(String(requestId || ''));
    if (!r) return null;
    if (r.status === 'pending' && r.expiresAt < Date.now()) r.status = 'expired';
    return r;
  }

  resolveRequest(requestId, status, resolvedBy) {
    const r = this.getRequest(requestId);
    if (!r) return null;
    r.status = status;
    r.resolvedAt = Date.now();
    r.resolvedBy = String(resolvedBy || '').slice(0, 80);
    this._persistRequest(r);
    return r;
  }
}
