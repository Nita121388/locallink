import fs from 'node:fs';
import path from 'node:path';

/**
 * 路径白名单校验（对齐 Windows PathGuard 语义，Unix 版）
 * 1. 拒绝控制字符 / NUL / 过长路径；
 * 2. 相对路径一律以收件箱为基；
 * 3. 规范化后必须落在 allowedRoots 白名单内（realpath 防符号链接逃逸）。
 */
export class PathDeniedError extends Error {
  constructor(message) {
    super(message);
    this.code = 'E_DENY';
    this.isPathDenied = true;
  }
}

const WINDOWS_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export class PathGuard {
  constructor(inboxDir, allowedRoots) {
    this.inboxDir = path.resolve(inboxDir).replace(/[\\/]+$/, '');
    const raw = Array.isArray(allowedRoots) && allowedRoots.length ? allowedRoots : [inboxDir];
    // "*" = 不限目录（个人自用）。仍保留 UNC/控制字符/保留设备名这些基本防护。
    this.unrestricted = raw.some((r) => String(r).trim() === '*' || String(r).trim() === '**');
    this.roots = raw
      .filter((r) => !this.unrestricted || !['*', '**'].includes(String(r).trim()))
      .map((r) => path.resolve(String(r)).replace(/[\\/]+$/, ''))
      .filter(Boolean);
  }

  validateAndResolve(rawPath, allowEmptyAsInbox) {
    const raw = String(rawPath || '').trim();
    if (!raw) {
      if (allowEmptyAsInbox) return this.validateAndResolve(this.inboxDir, false);
      throw new PathDeniedError('路径不能为空');
    }
    if (raw.startsWith('\\\\') || raw.startsWith('//')) {
      throw new PathDeniedError('禁止 UNC 路径');
    }
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      if (c < 0x20) throw new PathDeniedError('路径包含非法控制字符');
      if (c === 0) throw new PathDeniedError('路径包含 NUL');
    }
    const candidate = path.isAbsolute(raw) ? raw : path.join(this.inboxDir, raw);
    let full;
    try {
      full = path.resolve(candidate).replace(/[\\/]+$/, '');
    } catch {
      throw new PathDeniedError('路径格式非法');
    }
    for (const seg of full.split(/[\\/]+/)) {
      const base = (seg.split('.')[0] || '').toUpperCase();
      if (WINDOWS_RESERVED.has(base)) throw new PathDeniedError(`禁止保留设备名: ${seg}`);
    }
    if (this.unrestricted) return full;
    let matchedRoot = null;
    for (const root of this.roots) {
      if (full === root || full.startsWith(root + path.sep)) {
        matchedRoot = root;
        break;
      }
    }
    if (!matchedRoot) throw new PathDeniedError(`路径越界（不在白名单目录内）: ${raw}`);
    // 符号链接逃逸防护：已存在的路径做 realpath 复核
    try {
      const real = fs.realpathSync(full);
      if (!(real === matchedRoot || real.startsWith(matchedRoot + path.sep))) {
        throw new PathDeniedError('路径经符号链接越界');
      }
    } catch (err) {
      if (err.isPathDenied) throw err;
      // 路径尚不存在（新文件/新目录）：允许，父目录已在上面的静态校验覆盖
    }
    return full;
  }
}

/** 同名冲突策略：rename 自动加 (n) / overwrite 覆盖 / reject 拒绝 */
export function resolveConflictTarget(destPath, conflict) {
  const mode = String(conflict || 'rename').toLowerCase();
  if (mode === 'reject' && fs.existsSync(destPath)) {
    const err = new Error('目标文件已存在且策略为 reject');
    err.code = 'E_EXISTS';
    throw err;
  }
  if (mode === 'overwrite') return destPath;
  if (!fs.existsSync(destPath)) return destPath;
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const base = path.basename(destPath, ext);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  const err = new Error('重命名候选已耗尽');
  err.code = 'E_BUSY';
  throw err;
}
