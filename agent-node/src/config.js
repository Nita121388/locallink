import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultIdentityFile, getRememberedIdentity } from './identityStore.js';

/**
 * Agent 配置加载（向后兼容单配置 + 新增 profiles 多环境）
 *
 * 兼容三种输入：
 *  1) 旧 Windows 风格单配置：{ serverWssUrl, deviceId, deviceToken, pinnedCertSha256: [], inboxDir, ... }
 *  2) 合体安装脚本写入的单 Profile：{ baseUrl, certSha256, deviceId, deviceToken, inboxDir, ... }
 *  3) 多环境：{ defaultProfile, profiles: { work: {...}, personal: {...} } }
 */

export const AGENT_VERSION = '0.1.0';

export function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return s;
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function detectPlatform() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function deriveBaseUrl(profile) {
  if (profile.baseUrl) return String(profile.baseUrl).replace(/\/+$/, '');
  if (profile.serverWssUrl) {
    return String(profile.serverWssUrl)
      .replace(/^wss:/, 'https:')
      .replace(/^ws:/, 'http:')
      .replace(/\/agent\/?$/, '')
      .replace(/\/+$/, '');
  }
  return '';
}

function deriveWssUrl(profile, baseUrl) {
  if (profile.serverWssUrl) return String(profile.serverWssUrl);
  if (!baseUrl) return '';
  return `${baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')}/agent`;
}

export function normalizeProfile(name, raw, configDir) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const baseUrl = deriveBaseUrl(p);
  const wssUrl = deriveWssUrl(p, baseUrl);
  const certSha256 = String(
    p.certSha256 || (Array.isArray(p.pinnedCertSha256) ? p.pinnedCertSha256[0] : p.pinnedCertSha256) || ''
  )
    .replace(/:/g, '')
    .toLowerCase();
  const resolvePath = (value, fallback) => {
    const v = expandHome(value || fallback);
    if (!v) return '';
    return path.isAbsolute(v) ? v : path.resolve(configDir, v);
  };
  // 数据根目录：用户唯一需要关心的目录（收到的文件/日志/缓存都在它下面）。
  // 程序与配置不在这里：Windows 配置在 %LOCALAPPDATA%\AnyDoor\agent\config.json。
  // 未显式给 dataDir 时保持旧行为（相对配置文件上一级），不破坏已有部署。
  const dataRoot = expandHome(p.dataDir) || path.join(configDir, '..');
  const inboxDir = resolvePath(p.inboxDir, path.join(dataRoot, 'inbox', name));
  const allowedRoots = (Array.isArray(p.allowedRoots) && p.allowedRoots.length ? p.allowedRoots : [inboxDir]).map((r) =>
    resolvePath(r, '')
  );
  const logsDir = resolvePath(p.logsDir, path.join(dataRoot, 'logs', name));
  const cacheDir = resolvePath(p.cacheDir, path.join(dataRoot, 'cache', name));
  // 设备小程序目录（PRD 12-12-device-apps）：缺省与 inbox 同级，方便设备主人直接放；
  // 不允许越界到系统目录：只接受 dataRoot 之下的路径或绝对路径（由设备主人自己决定）。
  const appsDir = resolvePath(p.appsDir, path.join(dataRoot, 'apps'));

  return {
    name,
    label: String(p.label || name),
    baseUrl,
    wssUrl,
    certSha256,
    deviceId: String(p.deviceId || ''),
    deviceToken: String(p.deviceToken || ''),
    // API Token 可选：有则可用于离线缓存增量同步（CLI 会自己缓存，Agent 不强制）
    apiToken: String(p.apiToken || ''),
    platform: String(p.platform || detectPlatform()).toLowerCase(),
    lanGroup: String(p.lanGroup || '').trim(),
    powerMode: ['always-on', 'battery-friendly', 'wol-sleep'].includes(p.powerMode) ? p.powerMode : 'battery-friendly',
    presence: ['available', 'receive-only', 'paused'].includes(p.presence) ? p.presence : 'receive-only',
    inboxDir,
    allowedRoots,
    logsDir,
    cacheDir,
    appsDir,
    dataDir: dataRoot,
    offlineCache: p.offlineCache !== false,
    connectPolicy: ['always', 'pauseWhenWorkOnline'].includes(p.connectPolicy)
      ? p.connectPolicy
      : p.runtime?.connectPolicy === 'pauseWhenWorkOnline'
        ? 'pauseWhenWorkOnline'
        : 'always',
    identityPort: Number(p.identityPort || p.runtime?.identityPort || 0),
    maxConcurrentTransfers: Number(p.maxConcurrentTransfers || p.runtime?.maxConcurrentTransfers || 3),
    execEnabled: p.execEnabled !== false,
    heartbeatFallbackSec: Number(p.heartbeatFallbackSec || p.runtime?.heartbeatFallbackSec || 60),
  };
}

export function loadAgentConfig(configPath, { profile = null, identityFile = defaultIdentityFile() } = {}) {
  const full = path.resolve(expandHome(configPath));
  if (!fs.existsSync(full)) {
    throw new Error(`Agent 配置文件不存在: ${full}`);
  }
  const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
  const configDir = path.dirname(full);
  const isMulti = raw.profiles && typeof raw.profiles === 'object';
  const profileMap = isMulti ? raw.profiles : { default: raw };
  const allProfiles = {};
  for (const [name, p] of Object.entries(profileMap)) {
    allProfiles[name] = normalizeProfile(name, p, configDir);
  }
  const requested = profile || raw.defaultProfile || Object.keys(allProfiles)[0];
  const activeProfiles = {};
  for (const [name, p] of Object.entries(allProfiles)) {
    if (profile && name !== profile) continue;
    activeProfiles[name] = p;
  }
  if (!Object.keys(activeProfiles).length) {
    throw new Error(`配置里没有 Profile: ${requested}`);
  }
  for (const [name, p] of Object.entries(activeProfiles)) {
    // 仪器身份稳定：机器级 identity.json 的凭据优先于安装包里的写入值。
    // 重装/重新加入时 config.json 会带一个全新 deviceId，直接用它等于把同一台仪器
    // 变成新机器（聊天、传输、拉黑、头像全断）。identity.json 存在时一律以它为准。
    p.configDeviceId = p.deviceId;
    p.configDeviceToken = p.deviceToken;
    p.identityFile = identityFile;
    const remembered = getRememberedIdentity(name, p.baseUrl, identityFile);
    if (remembered) {
      p.deviceId = remembered.deviceId;
      p.deviceToken = remembered.deviceToken;
      p.identitySource = 'identity.json';
    }
    if (!p.deviceId || !p.deviceToken) throw new Error(`Profile「${name}」缺少 deviceId / deviceToken`);
    if (!p.wssUrl) throw new Error(`Profile「${name}」缺少 baseUrl / serverWssUrl`);
  }
  return {
    configPath: full,
    configDir,
    defaultProfile: requested,
    profiles: activeProfiles,
    allProfiles,
    isMulti,
    identityFile,
  };
}
