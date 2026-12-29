/**
 * 设备侧插件生命周期管理器（Phase 2：plugins.json + 原子安装/验签/回滚/启停/卸载）。
 *
 * 借鉴 DeepSeek Harness 的声明式设备配置（plugins.json）与干净生命周期：
 * - 拉包走证书固定（certSha256）流式下载，上限 10MB；
 * - 强制 SHA-256 验签，不匹配直接拒绝且不碰既有安装目录；
 * - 解包到隐藏 .staging-* 目录，先校验全部路径与 manifest.json 再原子替换，失败回滚旧目录。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ID_RE, parseManifest, scanApps, toPublicApp } from './apps.js';
import { requestStream } from './tls.js';

const STATE_FILE = 'plugins.json';
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_IN_BUNDLE = 128;

function codedError(code, msg) {
  const err = new Error(msg);
  err.code = code;
  return err;
}

export class PluginManager {
  constructor(appsDir, log = console) {
    this.appsDir = appsDir;
    this.log = log;
    this.stateFile = path.join(this.appsDir, STATE_FILE);
    this.state = { version: 1, plugins: {} };
    this._loadState();
  }

  _loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (raw && typeof raw === 'object' && raw.plugins && typeof raw.plugins === 'object') {
        this.state = { version: 1, plugins: { ...raw.plugins } };
      }
    } catch (err) {
      this.log?.warn?.(`[pluginManager] 读取 plugins.json 失败，按空状态继续: ${err.message}`);
      this.state = { version: 1, plugins: {} };
    }
  }

  _saveState() {
    fs.mkdirSync(this.appsDir, { recursive: true });
    const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  scan() {
    this._loadState();
    return scanApps(this.appsDir, this.state);
  }

  getPublicList() {
    const { apps, invalid } = this.scan();
    return { apps: apps.map(toPublicApp), invalid };
  }

  isEnabled(appId) {
    this._loadState();
    const rec = this.state.plugins[appId];
    return rec ? rec.enabled !== false : true;
  }

  async _downloadBuffer({ url, certSha256 }) {
    const res = await requestStream({ url, method: 'GET', certSha256, timeoutMs: 30000 });
    if (res.statusCode !== 200) {
      res.resume();
      throw codedError('E_TRANSFER', `下载插件包失败 HTTP ${res.statusCode}`);
    }
    const chunks = [];
    let total = 0;
    await new Promise((resolve, reject) => {
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BUNDLE_BYTES) {
          res.destroy(codedError('E_LIMIT', '插件包超过 10MB 上限'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', resolve);
      res.on('error', reject);
    });
    return Buffer.concat(chunks);
  }

  /**
   * 校验相对路径安全：禁止绝对路径、盘符、UNC、..、隐藏起点（除正常子目录）。
   */
  _safeRelPath(rel) {
    const norm = String(rel || '').replace(/\\/g, '/').trim();
    if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return null;
    const parts = norm.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..')) return null;
    return parts.join('/');
  }

  async installFromBundle({ pluginId, expectedSha256, bundleUrl, certSha256 }) {
    const id = String(pluginId || '').trim();
    if (!APP_ID_RE.test(id)) throw codedError('E_BAD_REQ', `非法插件 id: ${id}`);
    const wantSha = String(expectedSha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(wantSha)) throw codedError('E_BAD_REQ', '缺少合法的 SHA-256 摘要');
    if (!bundleUrl || typeof bundleUrl !== 'string') throw codedError('E_BAD_REQ', '缺少插件包下载地址');

    fs.mkdirSync(this.appsDir, { recursive: true });
    const rawBuf = await this._downloadBuffer({ url: bundleUrl, certSha256 });
    const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
    if (actualSha !== wantSha) {
      throw codedError('E_SHA', `插件包 SHA-256 校验失败（期望 ${wantSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
    }

    let bundle;
    try {
      bundle = JSON.parse(rawBuf.toString('utf8'));
    } catch (err) {
      throw codedError('E_BAD_REQ', `插件包 JSON 解析失败: ${err.message}`);
    }
    if (!bundle || bundle.id !== id || !Array.isArray(bundle.files) || !bundle.files.length) {
      throw codedError('E_BAD_REQ', '插件包结构无效或 id 不匹配');
    }
    if (bundle.files.length > MAX_FILES_IN_BUNDLE) {
      throw codedError('E_LIMIT', `插件包文件数量超过上限 ${MAX_FILES_IN_BUNDLE}`);
    }

    const manifestEntry = bundle.files.find((f) => this._safeRelPath(f.path) === 'manifest.json');
    if (!manifestEntry) throw codedError('E_BAD_REQ', '插件包缺少 manifest.json');
    const manifestText = Buffer.from(String(manifestEntry.contentBase64 || ''), 'base64').toString('utf8');
    const parsed = parseManifest(id, manifestText);
    if (!parsed.ok) throw codedError('E_BAD_REQ', `插件 manifest 校验失败: ${parsed.reason}`);

    const stagingDir = path.join(this.appsDir, `.staging-${id}-${crypto.randomBytes(4).toString('hex')}`);
    const targetDir = path.join(this.appsDir, id);
    const backupDir = path.join(this.appsDir, `.bak-${id}-${crypto.randomBytes(4).toString('hex')}`);

    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      for (const f of bundle.files) {
        const safeRel = this._safeRelPath(f.path);
        if (!safeRel) throw codedError('E_DENY', `插件包内含非法路径: ${f.path}`);
        const dest = path.join(stagingDir, safeRel);
        const relCheck = path.relative(stagingDir, dest);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw codedError('E_DENY', `路径穿越拦截: ${f.path}`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const data = Buffer.from(String(f.contentBase64 || ''), 'base64');
        fs.writeFileSync(dest, data);
        if (process.platform !== 'win32' && (safeRel.endsWith('.sh') || f.executable)) {
          try { fs.chmodSync(dest, 0o755); } catch {}
        }
      }

      // 原子切换：先备份旧目录，再移入新目录，失败回滚
      let hadOld = false;
      if (fs.existsSync(targetDir)) {
        fs.renameSync(targetDir, backupDir);
        hadOld = true;
      }
      try {
        fs.renameSync(stagingDir, targetDir);
      } catch (swapErr) {
        if (hadOld && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
          try { fs.renameSync(backupDir, targetDir); } catch {}
        }
        throw swapErr;
      }
      if (hadOld) {
        try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      }

      const now = Date.now();
      const prev = this.state.plugins[id];
      this.state.plugins[id] = {
        id,
        version: parsed.app.version || bundle.version || '1.0.0',
        enabled: true,
        managed: true,
        bundleSha256: actualSha,
        installedAt: prev?.installedAt || now,
        updatedAt: now,
      };
      this._saveState();
      const list = this.getPublicList();
      return { ok: true, plugin: this.state.plugins[id], ...list };
    } finally {
      if (fs.existsSync(stagingDir)) {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  setEnabled(pluginId, enabled) {
    const id = String(pluginId || '').trim();
    if (!APP_ID_RE.test(id)) throw codedError('E_BAD_REQ', `非法插件 id: ${id}`);
    const targetDir = path.join(this.appsDir, id);
    if (!fs.existsSync(targetDir)) throw codedError('E_NOT_FOUND', `本机未安装该插件: ${id}`);
    this._loadState();
    const now = Date.now();
    const prev = this.state.plugins[id] || { id, version: '', managed: false, installedAt: now };
    this.state.plugins[id] = {
      ...prev,
      enabled: !!enabled,
      updatedAt: now,
    };
    this._saveState();
    const list = this.getPublicList();
    return { ok: true, plugin: this.state.plugins[id], ...list };
  }

  uninstall(pluginId) {
    const id = String(pluginId || '').trim();
    if (!APP_ID_RE.test(id)) throw codedError('E_BAD_REQ', `非法插件 id: ${id}`);
    const targetDir = path.join(this.appsDir, id);
    const rel = path.relative(this.appsDir, targetDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw codedError('E_DENY', '路径越界拦截');
    }
    this._loadState();
    if (!fs.existsSync(targetDir) && !this.state.plugins[id]) {
      throw codedError('E_NOT_FOUND', `本机未安装该插件: ${id}`);
    }
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    delete this.state.plugins[id];
    this._saveState();
    const list = this.getPublicList();
    return { ok: true, uninstalled: id, ...list };
  }
}
