import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 仪器身份记（identity.json）—— 身份跨重新部署稳定
 *
 * 为什么需要它：安装包与 config.json 都是「一次性」产物，重装/重新加入就会生成新的
 * deviceId，服务端于是把同一台仪器当成新机器（聊天、传输、拉黑、头像全部断开）。
 * 把 deviceId + deviceToken 存到**机器级**位置（不在安装目录里），重装后自动复用，
 * 服务端就能认出「还是那台仪器」。
 *
 * 位置（安装目录被删也不影响）：
 *   Windows: %ProgramData%\LocalLink\identity.json
 *   macOS/Linux: ~/.locallink/identity.json
 *
 * 内容按 profile 分开存（一台机器可以加入多个设备网，每个网一个身份）：
 *   { "version": 1, "profiles": { "work": { "deviceId": "...", "deviceToken": "...", "baseUrl": "..." } } }
 *
 * 安全：权限 0600；只存凭据，不存任何聊天内容。
 */

const FILE_NAME = 'identity.json';

function expandUser(v) {
  const s = String(v || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function defaultIdentityFile() {
  if (process.platform === 'win32') {
    const base = process.env.ProgramData || process.env.ALLUSERSPROFILE || 'C:\\ProgramData';
    return path.join(base, 'LocalLink', FILE_NAME);
  }
  // 2026-12-08 路径统一：新装写 ~/.anydoor；旧装（~/.locallink）继续沿用，
  // 避免升级后 deviceId 丢失、历史记录变成离线孤儿。
  const home = os.homedir();
  const next = path.join(home, '.anydoor');
  const legacy = path.join(home, '.locallink');
  if (process.env.ANYDOOR_HOME) return path.join(expandUser(process.env.ANYDOOR_HOME), FILE_NAME);
  if (process.env.LOCALLINK_HOME) return path.join(expandUser(process.env.LOCALLINK_HOME), FILE_NAME);
  if (fs.existsSync(path.join(next, FILE_NAME))) return path.join(next, FILE_NAME);
  if (fs.existsSync(legacy)) return path.join(legacy, FILE_NAME);   // 旧装优先保住身份
  return path.join(next, FILE_NAME);
}

/** 读取整本身份记；损坏时返回空账本（绝不因为坏文件卡住启动） */
export function loadIdentityBook(file = defaultIdentityFile()) {
  const empty = { version: 1, profiles: {} };
  try {
    if (!fs.existsSync(file)) return empty;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return empty;
    return {
      version: 1,
      profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {},
    };
  } catch {
    return empty;
  }
}

export function saveIdentityBook(book, file = defaultIdentityFile()) {
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    profiles: (book && book.profiles) || {},
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows 上 chmod 语义不同，忽略
    }
    return true;
  } catch {
    return false;
  }
}

/** 取某个 profile 记住的身份（按 baseUrl 归一化匹配，避免同名 profile 串网） */
export function getRememberedIdentity(profileName, baseUrl, file = defaultIdentityFile()) {
  const book = loadIdentityBook(file);
  const entry = book.profiles[profileName];
  if (!entry || !entry.deviceId || !entry.deviceToken) return null;
  const want = String(baseUrl || '').replace(/\/+$/, '');
  const have = String(entry.baseUrl || '').replace(/\/+$/, '');
  if (want && have && want !== have) return null;
  return { deviceId: entry.deviceId, deviceToken: entry.deviceToken, baseUrl: have || want };
}

export function rememberIdentity({ profileName, baseUrl, deviceId, deviceToken }, file = defaultIdentityFile()) {
  if (!profileName || !deviceId || !deviceToken) return false;
  const book = loadIdentityBook(file);
  book.profiles[profileName] = {
    deviceId,
    deviceToken,
    baseUrl: String(baseUrl || '').replace(/\/+$/, ''),
    savedAt: new Date().toISOString(),
  };
  return saveIdentityBook(book, file);
}

/** 忘掉某个 profile 的身份（服务端已拒绝该凭据时调用，避免卡在认证失败循环） */
export function forgetIdentity(profileName, file = defaultIdentityFile()) {
  const book = loadIdentityBook(file);
  if (!book.profiles[profileName]) return false;
  delete book.profiles[profileName];
  return saveIdentityBook(book, file);
}
