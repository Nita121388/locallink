#!/usr/bin/env node
/**
 * AnyDoor（任意门）CLI（零第三方依赖，Node >= 18）；旧入口名 ll.mjs 作为兼容 shim 保留（转发到本文件）
 *
 * 设计要点：
 * 1. 只用 Node 内置模块，随 Skill 一起分发，装到任何电脑都能直接跑；
 * 2. 不使用 NODE_TLS_REJECT_UNAUTHORIZED=0：改为**证书指纹固定校验**
 *    （先做一次不含 Token 的 preflight 握手比对 certSha256，之后每个连接再做一次 socket 级复核）；
 * 3. 所有命令支持 --json，方便本地 Agent 解析；
 * 4. 设备参数支持 deviceId 或 label（模糊唯一匹配）；
 * 5. 多环境（设计 09 §5.2）：profiles 配置、devices 聚合、按设备名跨环境自动路由、
 *    sleep-wakeable 自动唤醒等待、history --offline 读本机只读缓存。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const VERSION = '2.3.0';

// 新名优先、旧名回落（四层兼容 L1）：读操作先 ~/.anydoor 再 ~/.locallink；
// 都不存在时默认落到新路径，让 E_NOCONFIG 文案指向新位置。
const AD = (n) => path.join(os.homedir(), '.anydoor', n);
const LL = (n) => path.join(os.homedir(), '.locallink', n);
const DEFAULT_CONFIG = fs.existsSync(AD('config.json')) ? AD('config.json')
  : fs.existsSync(LL('config.json')) ? LL('config.json')
  : AD('config.json');

// ---------------------------------------------------------------- 参数解析

function parseArgv(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--offline') flags.offline = true;
    else if (a === '--overwrite') flags.conflict = 'overwrite';
    else if (a === '--rename') flags.conflict = 'rename';
    else if (a === '--reject') flags.conflict = 'reject';
    else if (a === '--config' || a === '-c') flags.config = argv[++i];
    else if (a === '--profile') flags.profile = argv[++i];
    else if (a === '--shell') flags.shell = argv[++i];
    else if (a === '--timeout') flags.timeout = Number(argv[++i]);
    else if (a === '--wait') {
      // 兼容两种用法：`--wait 15000`（唤醒等待毫秒）与 `--wait`（grant 命令等审批结果）
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        flags.wait = Number(next);
        i++;
      } else {
        flags.wait = true;
      }
    }
    else if (a === '--no-wait') flags.noWait = true;
    else if (a === '--scopes') flags.scopes = argv[++i];
    else if (a === '--days') flags.days = Number(argv[++i]);
    else if (a === '--reason') flags.reason = argv[++i];
    else if (a === '--note') flags.note = argv[++i];
    else if (a === '--secret') flags.secret = argv[++i];
    else if (a === '--device-token') flags.deviceToken = argv[++i];
    else if (a === '--title') flags.title = argv[++i];
    else if (a === '--category') flags.category = argv[++i];
    else if (a === '--status') flags.status = argv[++i];
    else if (a === '--download') flags.download = argv[++i];
    else if (a === '--file' || a === '-f') {
      flags.files = flags.files || [];
      flags.files.push(argv[++i]);
    }
    else if (a === '--msg' || a === '--msg-id') flags.msg = argv[++i];
    else if (a === '--delete') flags.deleteMsg = argv[++i];
    else if (a === '--delete-local') flags.deleteLocal = true;
    else if (a === '--clear') flags.clear = true;
    else if (a === '--guest-files') flags.guestFiles = true;
    else if (a === '--inbox-files') flags.inboxFiles = true;
    else if (a === '--random') flags.random = true;
    else if (a === '--emoji') flags.emoji = argv[++i];
    else if (a === '--mode') flags.mode = argv[++i];
    else if (a === '--ttl') flags.ttl = Number(argv[++i]);
    else if (a === '--scope') flags.scope = argv[++i];
    else if (a === '--name') flags.name = argv[++i];
    else if (a === '--kind') flags.kind = argv[++i];
    else if (a === '--idle') flags.idle = true;
    else if (a === '--no-compact') flags.noCompact = true;
    else if (a === '--refresh') flags.refresh = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--master') flags.master = true;
    else if (a === '--agentless') flags.agentless = true;
    else if (a === '--ip-claim') flags.ipClaim = true;
    else if (a === '--ssh') flags.ssh = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--server') flags.server = argv[++i];
    else if (a === '--fingerprint' || a === '--cert-sha256') flags.fingerprint = argv[++i];
    else if (a === '--passphrase') flags.passphrase = argv[++i];
    else if (a === '--logout') flags.logout = true;
    else if (a === '--yes' || a === '-y') flags.yes = true;
    else if (a === '--workdir' || a === '--cwd') flags.workDir = argv[++i];
    else if (a === '--pattern' || a === '-p') flags.pattern = argv[++i];
    else if (a === '--limit') flags.limit = Number(argv[++i]);
    else if (a === '--device' || a === '-d') flags.device = argv[++i];
    else if (a === '--port') flags.port = Number(argv[++i]);
    else if (a === '--no-keep-old') flags.noKeepOld = true;
    else if (a === '--label') flags.label = argv[++i];
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--version' || a === '-v') flags.version = true;
    else if (a.startsWith('--')) throw new CliError(`未知参数: ${a}`, 'E_USAGE');
    else positionals.push(a);
  }
  return { flags, positionals };
}

class CliError extends Error {
  constructor(message, code = 'E_CLI') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- 配置（单配置向后兼容 + profiles 多环境）

function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function normalizeProfile(name, raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const baseUrl = String(p.baseUrl || '').replace(/\/+$/, '');
  return {
    name,
    label: String(p.label || name),
    baseUrl,
    certSha256: String(p.certSha256 || '').replace(/:/g, '').toLowerCase(),
    token: String(p.token || ''),
    // 路 B（无 Agent 的机器）：用设备令牌换会话，见 `login --device --device-token`
    deviceId: String(p.deviceId || ''),
    deviceToken: String(p.deviceToken || ''),
    defaultDevice: String(p.defaultDevice || ''),
    offlineCache: p.offlineCache !== false,
    connectPolicy: String(p.connectPolicy || 'always'),
    cacheDir: expandHome(p.cacheDir || path.join(os.homedir(), '.anydoor', 'cache', name)),
    inboxDir: expandHome(p.inboxDir || path.join(os.homedir(), '.anydoor', 'inbox', name)),
    // 主人会话 Cookie（login --master 写入；仅本机 0600 文件，不写进任何日志）
    session: p.session && typeof p.session === 'object' ? p.session : null,
  };
}

function loadClientConfig(explicitPath) {
  const cfgPath = explicitPath || process.env.ANYDOOR_CONFIG || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG;
  if (!fs.existsSync(cfgPath)) {
    throw new CliError(
      [
        `未找到 AnyDoor 配置文件: ${cfgPath}`,
        '请在浏览器打开 AnyDoor 网页 → 右侧「🤖 AI / CLI 工具」→ 申请凭证并执行一键安装，',
        '或在本机先跑 ad.mjs token request --reason "..." --wait（需要这台机器已有设备身份）。',
        '（旧版 ~/.locallink/config.json 仍可直接读取，无需手动迁移）',
      ].join('\n'),
      'E_NOCONFIG'
    );
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    throw new CliError(`配置文件不是合法 JSON: ${cfgPath} (${err.message})`, 'E_NOCONFIG');
  }

  const isMulti = cfg.profiles && typeof cfg.profiles === 'object';
  const profiles = [];
  if (isMulti) {
    for (const [name, p] of Object.entries(cfg.profiles)) profiles.push(normalizeProfile(name, p));
  } else {
    // 向后兼容单配置（旧 Skill 安装器写入的扁平结构）
    if (!cfg.baseUrl) throw new CliError('配置缺少 baseUrl', 'E_NOCONFIG');
    // token 可选：留空则自动用本机 Agent 自证换会话（见 ensureLocalSession）
    if (!cfg.certSha256) throw new CliError('配置缺少 certSha256（无法做证书固定校验）', 'E_NOCONFIG');
    profiles.push(normalizeProfile('default', { ...cfg, label: cfg.label || '默认环境' }));
  }
  for (const p of profiles) {
    if (!p.baseUrl) throw new CliError(`Profile「${p.name}」缺少 baseUrl`, 'E_NOCONFIG');
    if (!p.certSha256) throw new CliError(`Profile「${p.name}」缺少 certSha256（无法做证书固定校验）`, 'E_NOCONFIG');
  }
  const defaultProfile =
    (cfg.defaultProfile && profiles.some((p) => p.name === cfg.defaultProfile) && cfg.defaultProfile) ||
    profiles[0].name;
  return { cfg, cfgPath, profiles, defaultProfile, isMulti };
}

// ---------------------------------------------------------------- HTTP + 证书固定

const pinState = new Map(); // profileName -> verified

function fingerprint(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeRequestOptions(profile, method, pathname, headers, token) {
  const url = new URL(pathname, profile.baseUrl);
  const h = { 'User-Agent': `anydoor-cli/${VERSION}`, ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  return {
    url,
    options: {
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method,
      headers: h,
      agent: false,
      // 不做 CA 链校验，改由指纹固定校验替代（见 verifySocket）
      rejectUnauthorized: false,
    },
  };
}

function verifySocket(profile, socket) {
  const cert = socket.getPeerCertificate(true);
  if (!cert || !cert.raw) throw new CliError('无法读取服务端证书（TLS 协商失败）', 'E_TLS');
  const actual = fingerprint(cert.raw);
  if (actual !== String(profile.certSha256).toLowerCase()) {
    throw new CliError(
      `服务端证书指纹不匹配（环境: ${profile.label}）！\n  期望: ${profile.certSha256}\n  实际: ${actual}\n可能存在中间人，或服务端证书已更换。`,
      'E_TLS_PIN'
    );
  }
  pinState.set(profile.name, true);
  return cert;
}

function request(profile, method, pathname, { headers = {}, body = null, token = undefined, raw = false, timeoutMs = 60000, cookie: cookieOverride = undefined } = {}) {
  const cookie = cookieOverride === undefined ? localSessions.get(profile.name) : cookieOverride;
  // 若已通过 login --ssh / --master / --ip-claim 显式持有会话（profile.session），
  // 优先用 Cookie，避免同时发送低权限 Bearer Token 导致服务端优先按 Token 鉴权
  const hasExplicitSession = Boolean(cookie && (cookieOverride !== undefined || profile.session?.cookie === cookie));
  const useToken = token === undefined ? (hasExplicitSession ? null : profile.token) : token;
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  const { options } = makeRequestOptions(profile, method, pathname, h, useToken || null);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const buf = Buffer.concat(chunks);
        let json = null;
        if (!raw) {
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            json = null;
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.setTimeout(timeoutMs, () => fail(new CliError(`连接超时（${profile.label}）`, 'E_TIMEOUT')));
    req.on('socket', (socket) => {
      const check = () => {
        try {
          verifySocket(profile, socket);
        } catch (err) {
          fail(err);
        }
      };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    if (body) req.write(body);
    req.end();
  });
}

async function preflightPin(profile) {
  if (pinState.get(profile.name)) return;
  // 这一步不带 Token：若指纹不符则在整个会话开始前就中止，避免把凭证发给假冒服务器
  const res = await request(profile, 'GET', '/api/health', { token: null });
  if (res.status !== 200) throw new CliError(`健康检查失败: HTTP ${res.status}`, 'E_HEALTH');
}

async function api(profile, method, pathname, { headers, body, timeoutMs, _retried = false } = {}) {
  await preflightPin(profile);
  if (!profile.token && !localSessions.has(profile.name)) {
    await ensureLocalSession(profile);
    // 路 B：没有 Agent 的机器用配置里的设备令牌换会话
    if (!localSessions.has(profile.name)) {
      const viaToken = await deviceTokenSession(profile).catch(() => null);
      if (viaToken) localSessions.set(profile.name, viaToken.cookie);
    }
  }
  const res = await request(profile, method, pathname, { headers, body, timeoutMs });
  if (!res.json) {
    throw new CliError(`响应不是 JSON（HTTP ${res.status}）: ${res.body.toString('utf8').slice(0, 200)}`, 'E_PROTOCOL');
  }
  if (!res.json.ok) {
    // 凭证到期/被吊销：自动降级为设备身份重试一次，并告诉用户怎么恢复
    if (!_retried && profile.token && ['E_EXPIRED', 'E_REVOKED'].includes(res.json.code)) {
      process.stderr.write(
        `\u26a0\ufe0f  本机 CLI 凭证已${res.json.code === 'E_EXPIRED' ? '到期' : '被吊销'}，本次改用设备身份继续；\n` +
          `   要恢复完整能力：ad.mjs token request --reason "..." --wait\n`
      );
      profile.token = '';
      return api(profile, method, pathname, { headers, body, timeoutMs, _retried: true });
    }
    const err = new CliError(res.json.msg || `HTTP ${res.status}`, res.json.code || 'E_API');
    // E_NO_GRANT 带 hint：让上层 agent 能直接拼出可执行的申请命令（自愈，但不自动执行）
    err.hint = res.json.hint || null;
    // 主人/管理员会话过期：说清楚怎么恢复，别让人以为权限没了
    if (res.json.code === 'E_AUTH' && profile.session) {
      process.stderr.write('⚠️  本机保存的管理员/主人会话已失效，重跑 ad.mjs login --ssh / --master 重新登录，或 login --logout 切回普通凭证\n');
    }
    throw err;
  }
  return res.json;
}

// ---------------------------------------------------------------- 本机只读离线缓存

function cachePathFor(profile, file) {
  return path.join(profile.cacheDir, file);
}

function writeCacheLine(profile, record) {
  if (!profile.offlineCache) return;
  try {
    fs.mkdirSync(profile.cacheDir, { recursive: true });
    fs.appendFileSync(
      cachePathFor(profile, 'messages.jsonl'),
      JSON.stringify({ v: 1, profile: profile.name, profileLabel: profile.label, ts: Date.now(), ...record }) + '\n',
      'utf8'
    );
  } catch {
    // 缓存写失败不影响主流程
  }
}

function writeDeviceSnapshot(profile, devices) {
  if (!profile.offlineCache) return;
  try {
    fs.mkdirSync(profile.cacheDir, { recursive: true });
    fs.writeFileSync(
      cachePathFor(profile, 'devices.json'),
      JSON.stringify({ v: 1, profile: profile.name, profileLabel: profile.label, updatedAt: Date.now(), devices }, null, 2),
      'utf8'
    );
  } catch {
    // ignore
  }
}

function readCacheMessages(profile, { deviceSpec = '', limit = 100 } = {}) {
  const file = cachePathFor(profile, 'messages.jsonl');
  if (!fs.existsSync(file)) return [];
  const out = [];
  const needle = String(deviceSpec || '').toLowerCase();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (needle) {
      const hay = `${rec.deviceId || ''} ${rec.deviceLabel || ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    out.push(rec);
  }
  return out.slice(-limit);
}

function readCacheDevices(profile) {
  try {
    const data = JSON.parse(fs.readFileSync(cachePathFor(profile, 'devices.json'), 'utf8'));
    return Array.isArray(data.devices) ? data.devices : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 本机免 Token（Agent 自证换会话）

/**
 * AI/CLI 工具免 Token：
 * 同机装了 Agent 时，读 127.0.0.1:<8137-8146>/identity 拿 {deviceId, webLoginKey}，
 * 再调 /api/auth/device-login 换浏览器会话 Cookie——和网页「本机连服即登录」同一机制。
 * 这样在已接入的电脑上，AI 工具零配置即可跨机操作，不必先生成 API Token。
 */
const IDENTITY_PORTS = (() => {
  // 测试可用 ANYDOOR_IDENTITY_PORTS（旧名 LOCALLINK_IDENTITY_PORTS）=18137,18138 指定探测端口（避开真实 Agent 干扰）
  const env = String(process.env.ANYDOOR_IDENTITY_PORTS || process.env.LOCALLINK_IDENTITY_PORTS || '').trim();
  const list = env ? env.split(/[\s,]+/).map((p) => Number(p)).filter(Boolean) : [];
  return list.length ? list : [8137, 8138, 8139, 8140, 8141, 8142, 8143, 8144, 8145, 8146];
})();
const localSessions = new Map(); // profileName -> session cookie
const deviceSessions = new Map(); // profileName -> 设备身份会话 cookie（grant 专用，忽略 Token）

async function probeLocalIdentity() {
  const found = [];
  await Promise.all(
    IDENTITY_PORTS.map(async (port) => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 500);
        const res = await fetch(`http://127.0.0.1:${port}/identity`, { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.deviceId && data.webLoginKey) found.push({ port, ...data });
      } catch {
        // 该端口没有 Agent
      }
    })
  );
  return found;
}

/** 用本机 identity 换 Cookie（同一 Profile 只换一次，进程内缓存） */
async function ensureLocalSession(profile) {
  if (profile.token) return profile.token; // 有 Token 优先用 Token
  if (localSessions.has(profile.name)) return null; // 已有 Cookie
  const identities = await probeLocalIdentity();
  if (!identities.length) return null;
  for (const id of identities) {
    try {
      const res = await request(profile, 'POST', '/api/auth/device-login', {
        token: null,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: id.deviceId, key: id.webLoginKey }),
      });
      if (res.status === 429) {
        // 同 IP 连续验证失败会被限流：直接把话说清楚，别让用户猜
        throw new CliError(
          '本机 Agent 自证被限流（同 IP 尝试次数过多，约 3 分钟后自动解除）。\n' +
          '可稍后重试，或在网页右侧「AI / CLI 工具」里申请凭证。',
          'E_LIMIT'
        );
      }
      const setCookie = (res.headers['set-cookie'] || [])[0] || '';
      const cookie = setCookie.split(';')[0];
      if (res.status === 200 && cookie) {
        localSessions.set(profile.name, cookie);
        profile.localDeviceLabel = res.json?.label || id.hostname || '';
        return null;
      }
    } catch {
      // 换下一个（可能是别的服务端的 Agent）
    }
  }
  return null;
}

// ---------------------------------------------------------------- SSE / 等待传输

/**
 * 等待某个 transferId 进入终态。
 *
 * 三重保险（历史坑：SSE 订阅晚于事件时会永久挂住）：
 * 1) 先立即查一次 /api/transfers（事件可能已经过去）；
 * 2) 并行监听 /api/events 的 transfer.update，命中即可返回；
 * 3) 每 600ms 轮询兜底，SSE 卡住也不会挂死。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = ['completed', 'failed', 'ready', 'canceled'];

async function fetchTransfer(profile, transferId, wantStatuses) {
  const res = await api(profile, 'GET', '/api/transfers');
  const t = (res.transfers || []).find((x) => x.transferId === transferId);
  if (t && (wantStatuses.includes(t.status) || t.status === 'failed' || t.status === 'canceled')) return t;
  return null;
}

function startSseWatch(profile, transferId, wantStatuses, onHit) {
  let stopped = false;
  let req = null;
  const stop = () => {
    stopped = true;
    try {
      req?.destroy();
    } catch {}
  };
  try {
    const { options } = makeRequestOptions(profile, 'GET', '/api/events', { Accept: 'text/event-stream' }, profile.token);
    req = https.request(options, (res) => {
      if (res.statusCode !== 200) return;
      let buf = '';
      res.on('data', (chunk) => {
        if (stopped) return;
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = block.split('\n');
          const event = (lines.find((l) => l.startsWith('event: ')) || '').slice(7).trim();
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (event !== 'transfer.update' || !dataLine) continue;
          let payload;
          try {
            payload = JSON.parse(dataLine.slice(6));
          } catch {
            continue;
          }
          if (payload?.transferId !== transferId) continue;
          if (wantStatuses.includes(payload.status) || payload.status === 'failed' || payload.status === 'canceled') {
            onHit(payload);
          }
        }
      });
      res.on('error', () => {});
    });
    req.on('socket', (socket) => {
      const check = () => {
        try { verifySocket(profile, socket); } catch { /* 由轮询兜底 */ }
      };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', () => {});
    req.end();
  } catch {
    // SSE 不可用时静默降级为轮询
  }
  return { stop };
}

async function waitTransfer(profile, transferId, timeoutMs = 120000, wantStatuses = TERMINAL) {
  const deadline = Date.now() + timeoutMs;
  const immediate = await fetchTransfer(profile, transferId, wantStatuses);
  if (immediate) return immediate;

  let hit = null;
  const watcher = startSseWatch(profile, transferId, wantStatuses, (payload) => {
    hit = payload;
  });
  try {
    while (Date.now() < deadline) {
      if (hit) return hit;
      await sleep(600);
      if (hit) return hit;
      const t = await fetchTransfer(profile, transferId, wantStatuses);
      if (t) return t;
    }
    throw new CliError(`等待传输 ${transferId} 超时（${Math.round(timeoutMs / 1000)}s）`, 'E_TIMEOUT');
  } finally {
    watcher.stop();
  }
}

// ---------------------------------------------------------------- 多环境探测与路由

/** 单个环境拉设备列表（失败返回 { ok:false, error }，绝不抛给聚合层） */
async function listDevicesOf(profile) {
  try {
    const res = await api(profile, 'GET', '/api/devices');
    const devices = (res.devices || []).map((d) => ({
      ...d,
      profile: profile.name,
      profileLabel: profile.label,
    }));
    writeDeviceSnapshot(profile, devices);
    return { ok: true, profile, devices };
  } catch (err) {
    return { ok: false, profile, devices: [], error: err.message, code: err.code || 'E_OFFLINE' };
  }
}

async function probeProfiles(ctx, { onlyProfiles = null } = {}) {
  const profiles = onlyProfiles || ctx.profiles;
  const results = await Promise.all(profiles.map((p) => listDevicesOf(p)));
  return results;
}

async function resolveDeviceAny(ctx, spec) {
  const target = String(spec || '').trim();
  const scopedProfiles = ctx.flags.profile
    ? ctx.profiles.filter((p) => p.name === ctx.flags.profile)
    : ctx.profiles;
  if (ctx.flags.profile && scopedProfiles.length === 0) {
    throw new CliError(`未找到 Profile: ${ctx.flags.profile}（可用: ${ctx.profiles.map((p) => p.name).join(', ')}）`, 'E_USAGE');
  }
  const results = await probeProfiles(ctx, { onlyProfiles: scopedProfiles });
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) {
    throw new CliError(
      `所有环境都连不上：\n` + results.map((r) => `  - ${r.profile.label} (${r.profile.baseUrl}): ${r.error}`).join('\n'),
      'E_OFFLINE'
    );
  }
  // 未指定设备：唯一在线设备就用它；否则用默认环境的 defaultDevice
  if (!target) {
    const all = reachable.flatMap((r) => r.devices);
    const online = all.filter((d) => d.online);
    if (online.length === 1) {
      const hit = online[0];
      return { profile: reachable.find((r) => r.profile.name === hit.profile).profile, device: hit };
    }
    const preferred = reachable.find((r) => r.profile.name === ctx.defaultProfile) || reachable[0];
    const fallbackSpec = preferred.profile.defaultDevice;
    if (fallbackSpec) return resolveDeviceAny(ctx, fallbackSpec);
    throw new CliError(
      '未指定设备，且配置无 defaultDevice。可用设备：\n' +
        all.map((d) => `  - [${d.profile}] ${d.label || d.deviceId} (${d.online ? 'online' : d.status || 'offline'})`).join('\n'),
      'E_USAGE'
    );
  }

  const matches = [];
  for (const r of reachable) {
    const devices = r.devices;
    const exact = devices.find((d) => d.deviceId === target);
    if (exact) {
      matches.push({ profile: r.profile, device: exact });
      continue;
    }
    const byLabel = devices.filter((d) => (d.label || '') === target || (d.hostname || '') === target);
    if (byLabel.length === 1) {
      matches.push({ profile: r.profile, device: byLabel[0] });
      continue;
    }
    const fuzzy = devices.filter(
      (d) =>
        (d.label || '').toLowerCase().includes(target.toLowerCase()) ||
        (d.hostname || '').toLowerCase().includes(target.toLowerCase())
    );
    if (fuzzy.length === 1) matches.push({ profile: r.profile, device: fuzzy[0] });
    else if (fuzzy.length > 1) {
      throw new CliError(
        `设备名 "${target}" 在环境「${r.profile.label}」匹配到多台，请用 deviceId 或更精确的 label：\n` +
          fuzzy.map((d) => `  - ${d.label} (${d.deviceId})`).join('\n'),
        'E_AMBIGUOUS'
      );
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    // 2026-12-10 审计修复：提示里的 --profile 示例以前写死为「work|personal」，
    // 在其他部署上误导用户；改为列出实际环境名。
    throw new CliError(
      `设备名 "${target}" 在多个环境重名，请显式传 --profile ${matches
        .map((m) => m.profile.name)
        .join('|')}：\n` +
        matches.map((m) => `  - [${m.profile.name}] ${m.device.label} (${m.device.deviceId})`).join('\n'),
      'E_AMBIGUOUS'
    );
  }
  throw new CliError(
    `未找到设备: ${target}（已探测环境: ${reachable.map((r) => r.profile.label).join('、')}）`,
    'E_NODEVICE'
  );
}

/** 遇到「💤 休眠可唤醒」设备：自动唤醒并等待上线后接续执行（设计 09 §9.2.2） */
async function ensureAwake(ctx, profile, device, { quiet = false } = {}) {
  if (device && device.online) return device;
  if (!device || device.status !== 'sleep-wakeable') return device;
  const waitMs = Number(ctx.flags.wait ?? 15000);
  if (!quiet) process.stderr.write(`💤 ${device.label} 正在休眠，已发送唤醒包并按 ${Math.round(waitMs / 1000)}s 等待上线…\n`);
  const res = await api(profile, 'POST', `/api/devices/${device.deviceId}/wake?waitMs=${waitMs}`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    timeoutMs: waitMs + 10000,
  });
  if (!res.online && !res.alreadyOnline) {
    throw new CliError(
      `已发送唤醒包，但 ${Math.round(waitMs / 1000)}s 内设备未上线（可能需要同局域网有常开节点）`,
      'E_OFFLINE'
    );
  }
  const refreshed = await listDevicesOf(profile);
  return refreshed.devices.find((d) => d.deviceId === device.deviceId) || { ...device, online: true };
}


// ---------------------------------------------------------------- 设备身份（grant 申请的前提，设计 §15.2）

// grants 断点续等存档：新名优先、旧名回落（安装脚本迁移后会落到新路径）
const GRANT_STORE = process.env.ANYDOOR_GRANTS_FILE || process.env.LOCALLINK_GRANTS_FILE
  || (fs.existsSync(AD('grants.json')) ? AD('grants.json')
    : fs.existsSync(LL('grants.json')) ? LL('grants.json')
    : AD('grants.json'));

function readGrantStore() {
  try {
    return JSON.parse(fs.readFileSync(GRANT_STORE, 'utf8')) || { requests: {} };
  } catch {
    return { requests: {} };
  }
}

function writeGrantStore(store) {
  try {
    fs.mkdirSync(path.dirname(GRANT_STORE), { recursive: true });
    fs.writeFileSync(GRANT_STORE, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 存不下不影响当前进程（只是下次不能断点续等）
  }
}

function savePendingRequest(profile, targetDeviceId, targetLabel, scopes, days, data, requestId) {
  const store = readGrantStore();
  store.requests[requestId] = {
    profile: profile.name,
    baseUrl: profile.baseUrl,
    targetDeviceId,
    targetLabel,
    scopes,
    days,
    pollSecret: data.pollSecret,
    createdAt: Date.now(),
  };
  writeGrantStore(store);
}

function dropPendingRequest(requestId) {
  const store = readGrantStore();
  if (store.requests[requestId]) {
    delete store.requests[requestId];
    writeGrantStore(store);
  }
}

// ---------------------------------------------------------------- 新设备敲门（申请加入设备网络）
//
// 与服务端 POST /api/pair/request + GET /api/pair/status/:id 对齐（网页「新设备敲门」同一套）。
// 为什么 CLI 需要它：新机器往往只有浏览器、没有配置文件；而服务器 / CI 机器没有图形界面。
// 有了它，一台 Linux 服务器可以自己敲门、等主人批、拿到设备身份，全程不开浏览器。

function savePairKnock(entry) {
  const store = readGrantStore();
  store.pairRequests = store.pairRequests || {};
  store.pairRequests[entry.requestId] = entry;
  writeGrantStore(store);
}

/** 取一条敲门记录：显式 requestId > 最新未到期的 */
function takePairKnock(requestId) {
  const store = readGrantStore();
  const all = Object.values(store.pairRequests || {});
  if (requestId) return store.pairRequests?.[requestId] || null;
  const live = all.filter((e) => !e.expiresAt || e.expiresAt > Date.now()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return live[0] || all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null;
}

function dropPairKnock(requestId) {
  const store = readGrantStore();
  if (store.pairRequests?.[requestId]) {
    delete store.pairRequests[requestId];
    writeGrantStore(store);
  }
}

/** 临时 profile：--server 指定的服务端（可能还没有配置文件 / 证书指纹） */
function ephemeralPairProfile(baseUrl, certSha256 = '') {
  const url = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(url)) {
    throw new CliError('--server 需要写成 https://IP:端口（例：--server https://192.168.1.100:8100）', 'E_USAGE');
  }
  return normalizeProfile('knock', { label: '敲门目标', baseUrl: url, certSha256: String(certSha256 || '').replace(/:/g, ''), offlineCache: false });
}

/** 首次连接读服务端证书指纹（TOFU，打印出来让人核对后再固定） */
async function fetchCertFingerprint(profile) {
  return new Promise((resolve, reject) => {
    let done = false;
    const settle = (fp) => {
      if (done || !fp) return;
      done = true;
      resolve(fp);
    };
    const { options } = makeRequestOptions(profile, 'GET', '/api/health', {}, null);
    const req = https.request(options, (res) => {
      res.resume();
      res.on('end', () => {
        if (!done) {
          done = true;
          reject(new CliError('连接成功但读不到证书（无法固定指纹）', 'E_TLS'));
        }
      });
    });
    req.on('socket', (socket) => {
      const read = () => {
        try {
          const cert = socket.getPeerCertificate(true);
          if (cert?.raw) settle(fingerprint(cert.raw));
        } catch {
          /* ignore */
        }
      };
      if (socket.encrypted && !socket.connecting) read();
      else socket.once('secureConnect', read);
    });
    req.on('error', reject);
    req.end();
  });
}

/** 获批后把设备身份写进配置：同 baseUrl 的 profile 直接补 deviceId/deviceToken，否则新建一个 */
function saveJoinedIdentity(cfgPath, { baseUrl, certSha256, deviceId, deviceToken, label }) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  const fp = String(certSha256 || '').replace(/:/g, '').toLowerCase();
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    raw = null;
  }
  let name = '';
  if (raw && raw.profiles && typeof raw.profiles === 'object') {
    const hit = Object.entries(raw.profiles).find(([, p]) => String(p?.baseUrl || '').replace(/\/+$/, '') === cleanBase);
    if (hit) {
      name = hit[0];
      raw.profiles[name] = { ...raw.profiles[name], deviceId, deviceToken };
      if (!raw.profiles[name].certSha256 && fp) raw.profiles[name].certSha256 = fp;
    } else {
      name = cleanBase.replace(/^https:\/\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'joined';
      let unique = name;
      for (let i = 2; raw.profiles[unique]; i++) unique = `${name}-${i}`;
      name = unique;
      raw.profiles[name] = { label: label || name, baseUrl: cleanBase, certSha256: fp, deviceId, deviceToken };
    }
    raw.defaultProfile = raw.defaultProfile || name;
  } else if (raw && raw.baseUrl) {
    // 旧版单配置结构：就地补令牌
    if (String(raw.baseUrl).replace(/\/+$/, '') === cleanBase) {
      Object.assign(raw, { deviceId, deviceToken });
      name = 'default';
    } else {
      raw = { defaultProfile: 'joined', profiles: { joined: { label: label || 'joined', baseUrl: cleanBase, certSha256: fp, deviceId, deviceToken } } };
      name = 'joined';
    }
  } else {
    raw = { defaultProfile: 'joined', profiles: { joined: { label: label || 'joined', baseUrl: cleanBase, certSha256: fp, deviceId, deviceToken } } };
    name = 'joined';
  }
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return name;
}

/** 用 profile 里配置的 deviceId/deviceToken 换设备会话（无 Agent 机器的唯一途径） */
async function deviceTokenSession(profile) {
  if (!profile.deviceId || !profile.deviceToken) return null;
  const res = await request(profile, 'POST', '/api/auth/device-token-login', {
    token: null,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: profile.deviceId, deviceToken: profile.deviceToken }),
  });
  const setCookie = (res.headers['set-cookie'] || [])[0] || '';
  const cookie = setCookie.split(';')[0];
  if (res.status === 200 && cookie) {
    deviceSessions.set(profile.name, cookie);
    return { cookie, deviceId: res.json?.deviceId, label: res.json?.label || '' };
  }
  return null;
}

/**
 * 拿「设备身份」会话。grant 命令必须走这里：
 * 授权对象是设备，而 Bearer Token 没有 deviceId，用 Token 申请无法归属到任何设备。
 */
async function ensureDeviceSession(profile) {
  const cached = deviceSessions.get(profile.name);
  if (cached) return { cookie: cached };

  // 路 B：配置里直接带设备令牌（CI / 外部项目服务，没有 Agent）
  const viaToken = await deviceTokenSession(profile);
  if (viaToken) return viaToken;

  // 路 A：本机 Agent 自证（忽略 --profile.token，强制设备登录）
  const identities = await probeLocalIdentity();
  for (const id of identities) {
    try {
      const res = await request(profile, 'POST', '/api/auth/device-login', {
        token: null,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: id.deviceId, key: id.webLoginKey }),
      });
      const setCookie = (res.headers['set-cookie'] || [])[0] || '';
      const cookie = setCookie.split(';')[0];
      if (res.status === 200 && cookie) {
        deviceSessions.set(profile.name, cookie);
        return { cookie, deviceId: res.json?.deviceId, label: res.json?.label || '' };
      }
    } catch {
      // 换下一个（可能是别的服务端的 Agent）
    }
  }
  return null;
}

const NO_DEVICE_HELP = [
  '申请授权需要以「本机设备身份」发起，但这台机器没有运行 Agent，配置里也没有设备令牌。',
  '解决方式（任选一）：',
  '  1) 装本机组件：在浏览器打开服务端网页，把生成的一键安装包发给这台电脑',
  '  2) 让管理员签发一个无代理设备身份（CI/服务器专用）：',
  '       管理员：ad.mjs device provision --label my-ci --agentless',
  '       然后你：ad.mjs login --device <deviceId> --device-token <token>',
].join('\n');

async function requireDeviceSession(profile) {
  const sess = await ensureDeviceSession(profile);
  if (!sess) throw new CliError(NO_DEVICE_HELP, 'E_NO_DEVICE');
  return sess;
}

/** 设备身份 API（强制 token: null，避免服务端优先用 Bearer 把主体变成 Token） */
async function apiAsDevice(profile, method, pathname, { sess, body, headers = {}, timeoutMs = 60000 } = {}) {
  await preflightPin(profile);
  const session = sess || (await requireDeviceSession(profile));
  const res = await request(profile, method, pathname, {
    token: null,
    cookie: session.cookie,
    headers,
    body,
    timeoutMs,
  });
  if (!res.json) {
    throw new CliError(`响应不是 JSON（HTTP ${res.status}）: ${res.body.toString('utf8').slice(0, 200)}`, 'E_PROTOCOL');
  }
  if (!res.json.ok) {
    const err = new CliError(res.json.msg || `HTTP ${res.status}`, res.json.code || 'E_API');
    err.hint = res.json.hint || null;
    throw err;
  }
  return res.json;
}

// ---------------------------------------------------------------- 命令实现

const HELP = `AnyDoor CLI v${VERSION}
（旧入口 ad.mjs 与本命令等价，历史笔记无需改写）

用法:
  node ad.mjs <command> [参数] [--json]

命令:
  doctor                                 自检：配置/证书指纹/Token 权限/全部环境健康
  info                                  服务端信息：模式/版本/证书指纹/配对开关
  本机组件（组件本机 127.0.0.1）:
  local info                            本机组件档案：版本 / 安装位置 / 数据目录 / 配置文件
  local get-dir                         只看当前数据目录
  local set-dir <新路径>                改数据目录（热更新；之后的文件落这里）[--device|--port 选实例]
  networks                              列出本机已加入的设备网（读 127.0.0.1:8137-8146 自证信息）
  devices                                聚合列出所有环境的设备（含 online / status / profile）
  send-text <dev> <文本|@文件> [--title "标题"]  发送文本到设备收件箱
  get-text <dev>                         读取收件箱最新文本
  ls <dev> [路径] [-p *.log]             列举白名单目录
  roots <dev>                           列出可浏览起点（收件箱/主目录/桌面/盘符）
  push <dev> <本地文件> [目标路径] [--overwrite|--rename]   上传（SSE 等待落盘）
  pull <dev> <远端路径> [本地目录]       下载并校验 sha256
  pull <dev> --msg <msgId> [本地目录]    取回消息附件（服务端暂存的手机上传/离线文件）
  exec <dev> <脚本|@文件> [--shell bash|zsh|ps|cmd] [--timeout ms]
  history <dev> [--offline]              查看历史消息（--offline 只读本机缓存，绝不上传）
  history <dev> --delete <msgId> [--delete-local]   删单条消息（默认保留被控机文件）
  history <dev> --clear [--guest-files] [--inbox-files] --yes   清空记录（管理员）

设备运维:
  wake <dev> [--wait ms]                 发送唤醒包并等待上线（默认等 15s）
  label <dev> <新名字>                   设备改名
  label <dev> --random                   随机换一个名字
  label history <dev> [--limit 20]       改名历史（旧名 → 新名，新在前；--json 输出结构化）
  avatar <dev> [--emoji 🐱]              换 Emoji 头像（不带 --emoji 则随机）
  transfers [list]                       传输记录（含进度与失败原因）
  transfers cancel <transferId>          取消进行中的传输
  storage                                服务端存储总占用（管理员）
  storage cleanup [--idle] [--no-compact] --yes   释放空闲暂存 / 压缩消息库
  storage <dev>                          单台设备的服务端+本机占用
  storage clean <dev> --scope guests|inbox --yes  清被控机本地目录（管理员）
  guests <dev> [list]                    来访者名录 + 拉黑状态
  guests <dev> files                     访客隔离区待收文件
  guests <dev> accept|reject <guestId> <文件名>   接受/拒绝访客文件
  guests <dev> block|unblock <guestId>    拉黑/解除拉黑访客
  device rm <dev> --yes                  移除设备记录（连带清授权）
  device presence <dev> <paused|receive-only|available> [--ttl 分钟]   接单状态
  device lifecycle <pause|resume|uninstall> <dev> [--yes]   本机组件生命周期
  device participants <dev>              会话参与者名录
  device merge <源设备> <目标设备> [--force] --yes   重装后合并身份（消息/记录并入新身份）

设备授权（操作别人的设备要先申请，人批准后 N 天有效）:
  grant request <dev...> --reason "..."  申请（可一次多台）[--scopes read,transfer,exec] [--days 3] [--wait]
  grant wait [requestId]                 等待审批结果（默认最多 600 秒）
  grant list                             我的授权 + 待审批
  grant revoke <grantId>                 主动放弃授权
  grant pending / approve / deny         管理员：待审批 / 批准 --days N / 拒绝 --note "理由"
  whoami                                 当前身份 + 授权概况
  login --device <id> --device-token <t> 为没有 Agent 的机器绑定设备身份
  login --master --passphrase "主口令"   个人模式：以主人身份登录（审批/签发/全局台账类命令需要）
  login --ip-claim [--device <dev>]     本机 IP 认领：装了本机组件的机器直接认领管理员会话
  login --ssh                           人在服务器上：打印核销命令，终端执行后自动领管理员会话
  login --logout                         登出并删除本机保存的主人会话 Cookie
  device provision --agentless --device <名字>   管理员：签发无代理设备身份（只给身份，不装程序）
  device install [--label 名字]          管理员：生成带 Agent 的安装包链接（15 分钟有效）
  device rotate <deviceId>               管理员：轮换设备令牌（旧令牌与旧会话立即失效）

AI / CLI 凭证（任何设备都能申请；主人批了就能用）:
  token request --reason "..."           申请凭证 [--scopes read,transfer,exec] [--days 30] [--wait]
                                         获批后自动写入本机配置，直接就能用；不再需要找管理员要 Token
  token wait [requestId]                 等待审批结果（默认最多 600 秒）
  token list                             我这台设备名下的凭证 + 待审批申请
  token revoke <name>                    吊销自己设备名下的凭证
  token list --all                       主人：全局凭证台账（含别人设备名下）
  token issue [--name <名字>] [--scopes ...] [--device <dev>]   主人：直接签发（不经审批）
  token pending / approve / deny         主人：待审批 / 批准 --days N / 拒绝 --note "理由"

新设备入网审批（个人模式）:
  pair request --server https://IP:端口 --label "名字" [--wait]   新机器：敲门申请加入（无需配置文件）
  pair status [requestId] [--wait]      查看敲门结果；获批自动写入设备身份，立即可用
  pair [pending]                         待审批的新设备敲门
  pair qr [--label 手机]                 生成 5 分钟一次性手机扫码凭证
  pair approve <requestId> [--kind mobile|desktop]    批准加入
  pair deny <requestId> --note "理由"    拒绝申请

多环境参数:
  --profile <name>  指定环境（work / personal）；未指定时按设备名自动路由
  --wait <ms>       休眠设备唤醒后等待上线时长（默认 15000）
  --ttl <分钟>      presence 限时（0=常驻）
  --yes             危险动作（清理/卸载/移除/清空）需显式确认
  --config <path>   指定配置文件（默认 ~/.anydoor/config.json，旧 ~/.locallink/config.json 自动回落读取）
  --json            机器可读输出
`;

async function cmdDoctor(ctx) {
  const report = {
    cli: VERSION,
    configPath: ctx.cfgPath,
    node: process.version,
    defaultProfile: ctx.defaultProfile,
    profiles: [],
    checks: [],
  };
  const push = (name, ok, detail) => report.checks.push({ name, ok, detail });
  push('配置文件', true, ctx.cfgPath);
  push('node >= 18', Number(process.versions.node.split('.')[0]) >= 18, process.version);

  for (const profile of ctx.profiles) {
    const entry = { profile: profile.name, label: profile.label, baseUrl: profile.baseUrl, checks: [] };
    try {
      await preflightPin(profile);
      entry.checks.push({ name: '证书指纹固定校验', ok: true });
    } catch (err) {
      entry.checks.push({ name: '证书指纹固定校验', ok: false, detail: err.message });
    }
    try {
      const me = await request(profile, 'GET', '/api/auth/me');
      if (me.status === 200 && me.json?.authenticated) {
        entry.actor = me.json.actor;
        entry.scopes = me.json.scopes;
        entry.checks.push({ name: 'Token 鉴权', ok: true, detail: `${me.json.actor} scopes=${(me.json.scopes || []).join(',')}` });
      } else {
        entry.checks.push({ name: 'Token 鉴权', ok: false, detail: `HTTP ${me.status} ${me.json?.msg || ''}` });
      }
    } catch (err) {
      entry.checks.push({ name: 'Token 鉴权', ok: false, detail: err.message });
    }
    try {
      const res = await api(profile, 'GET', '/api/devices');
      const devices = res.devices || [];
      entry.devices = devices.map((d) => ({ label: d.label, deviceId: d.deviceId, online: !!d.online, status: d.status }));
      entry.checks.push({
        name: '设备列表',
        ok: true,
        detail: `${devices.filter((d) => d.online).length}/${devices.length} 在线`,
      });
      writeDeviceSnapshot(profile, devices.map((d) => ({ ...d, profile: profile.name, profileLabel: profile.label })));
    } catch (err) {
      entry.checks.push({ name: '设备列表', ok: false, detail: err.message });
    }
    // 设备授权概况（设计 §15）：强制模式 + 我的有效授权 + 待审批
    try {
      const sess = await ensureDeviceSession(profile);
      if (!sess) {
        entry.checks.push({ name: '设备身份', ok: false, detail: '无（申请授权前需先登录设备身份）' });
        entry.grants = { enforce: 'unknown', outgoing: 0, incoming: 0, pending: 0 };
      } else {
        const res = await apiAsDevice(profile, 'GET', '/api/grants/self', { sess });
        const g = res.data || {};
        const outgoing = (g.outgoing || []).filter((x) => x.active).length;
        const incoming = (g.incoming || []).filter((x) => x.active).length;
        const pending = (g.pendingMine || []).length;
        entry.checks.push({
          name: '设备身份',
          ok: true,
          detail: `${sess.label || sess.deviceId} · 授权强制模式=${g.enforce} · 我能操作=${outgoing} 能操作我=${incoming} 待审批=${pending}`,
        });
        entry.grants = { enforce: g.enforce, outgoing, incoming, pending };
      }
    } catch (err) {
      entry.checks.push({ name: '设备身份', ok: false, detail: err.message });
    }
    entry.ok = entry.checks.every((c) => c.ok);
    report.profiles.push(entry);
  }
  report.ok = report.profiles.some((p) => p.ok);

  if (ctx.flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`AnyDoor CLI v${VERSION}  (node ${process.version})`);
    console.log(`配置: ${ctx.cfgPath}`);
    for (const p of report.profiles) {
      console.log(`\n环境「${p.label}」(${p.profile}) ${p.baseUrl}  ${p.ok ? '✅' : '❌'}`);
      for (const c of p.checks) console.log(`  ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail || ''}`);
      for (const d of p.devices || []) console.log(`   - ${d.label} [${d.status || (d.online ? 'online' : 'offline')}]`);
    }
  }
  return report.ok ? 0 : 1;
}

async function cmdDevices(ctx) {
  const results = await probeProfiles(ctx);
  const devices = results.flatMap((r) => r.devices);
  if (ctx.flags.json) {
    console.log(
      JSON.stringify(
        {
          // ok 与退出码同源：任一环境可达即 true（2026-12-10 审计修复，避免 JSON 说成功、退出码说失败）
          ok: results.some((r) => r.ok),
          defaultProfile: ctx.defaultProfile,
          profiles: results.map((r) => ({
            profile: r.profile.name,
            label: r.profile.label,
            baseUrl: r.profile.baseUrl,
            ok: r.ok,
            online: !r.ok ? false : undefined,
            error: r.error || undefined,
            deviceCount: r.devices.length,
          })),
          devices,
        },
        null,
        2
      )
    );
    return 0;
  }
  if (!devices.length) {
    console.log('（没有任何设备，或所有环境都不可达）');
    for (const r of results.filter((x) => !x.ok)) console.log(`  ⚠️ ${r.profile.label} (${r.profile.baseUrl}): ${r.error}`);
    // 2026-12-10 审计修复：所有环境都不可达/鉴权失败时必须非零退出。
    // 以前返回 0，脚本里 `ll devices && …` 会把「全部环境失败」当成成功，
    // 证书指纹不匹配（中间人告警）也会被静默吞掉。
    return results.some((r) => r.ok) ? 0 : 1;
  }
  for (const r of results) {
    console.log(`\n【${r.profile.label}】${r.ok ? '' : `不可达：${r.error}`}`);
    for (const d of r.devices) {
      const status = d.status || (d.online ? 'online' : 'offline');
      const icon = status === 'online' ? '●' : status === 'sleep-wakeable' ? '💤' : '○';
      console.log(
        `  ${icon} ${d.label || d.deviceId}  [${status}] caps=${(d.capabilities || []).join(',') || '-'} ` +
          `platform=${d.platform || '-'} ip=${d.remoteIp || '-'}`
      );
    }
  }
  return 0;
}

async function cmdSendText(ctx) {
  const [devSpec, ...rest] = ctx.positionals;
  const text = readScriptArg(rest.join(' '));
  if (!text) throw new CliError('用法: send-text <dev> <文本|@文件> [--title "标题"]', 'E_USAGE');
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const title = String(ctx.flags.title || '').trim();
  const res = await api(hit.profile, 'POST', `/api/devices/${device.deviceId}/text`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, target: 'inbox', ...(title ? { title } : {}) }),
  });
  writeCacheLine(hit.profile, {
    kind: 'text',
    direction: 'outbound',
    deviceId: device.deviceId,
    deviceLabel: device.label,
    title: title || undefined,
    text: String(text).slice(0, 8000),
    bytes: res.data?.bytes ?? Buffer.byteLength(text),
  });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, title: title || undefined, data: res.data }, null, 2));
  } else {
    console.log(
      `✅ 已发送到 [${hit.profile.label}] ${device.label}（${res.data?.bytes ?? Buffer.byteLength(text)} bytes，落盘 ${res.data?.savedPath || '-'}）`
    );
  }
  return 0;
}

async function cmdGetText(ctx) {
  const [devSpec] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const res = await api(hit.profile, 'GET', `/api/devices/${device.deviceId}/text?target=inbox`);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, ...res.data }, null, 2));
  } else console.log(res.data?.text || '（收件箱为空）');
  return 0;
}

async function cmdLs(ctx) {
  const [devSpec, dir] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const qs = new URLSearchParams();
  if (dir) qs.set('path', dir);
  if (ctx.flags.pattern) qs.set('pattern', ctx.flags.pattern);
  if (ctx.flags.limit) qs.set('limit', String(ctx.flags.limit));
  const res = await api(hit.profile, 'GET', `/api/devices/${device.deviceId}/files?${qs.toString()}`);
  if (ctx.flags.json) {
    console.log(
      JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, path: res.data?.resolvedPath || '', ...res.data }, null, 2)
    );
  } else {
    console.log(`${device.label}: ${res.data?.resolvedPath || '(默认收件箱)'}  (${res.data?.entries?.length || 0} 项)`);
    for (const e of res.data?.entries || []) {
      const size = e.isDir ? '<DIR>' : String(e.size);
      console.log(`  ${e.isDir ? '📁' : '📄'} ${e.name}  ${size}  ${new Date(e.mtime || Date.now()).toLocaleString('zh-CN', { hour12: false })}`);
    }
    if (res.data?.truncated) console.log(`  ...（已截断，用 --limit 调整）`);
  }
  return 0;
}

async function cmdRoots(ctx) {
  const [devSpec] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const res = await api(hit.profile, 'GET', `/api/devices/${device.deviceId}/file-roots`);
  const roots = Array.isArray(res.data?.roots) ? res.data.roots : [];
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, roots }, null, 2));
    return 0;
  }
  if (!roots.length) {
    console.log('（该设备没有可浏览起点）');
    return 0;
  }
  console.log(`${device.label}: 可浏览起点`);
  for (const r of roots) {
    const p = r.path || '(收件箱)';
    console.log(`  📁 ${r.name}  ${p}`);
  }
  return 0;
}

async function cmdPush(ctx) {
  const [devSpec, localFile, destPathArg] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  if (!localFile || !fs.existsSync(localFile)) throw new CliError(`本地文件不存在: ${localFile}`, 'E_NOFILE');
  const stat = fs.statSync(localFile);
  const filename = path.basename(localFile);
  const dest = destPathArg || filename;
  const conflict = ctx.flags.conflict || 'rename';
  const sha = await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(localFile)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });

  await preflightPin(hit.profile);
  const { options } = makeRequestOptions(
    hit.profile,
    'POST',
    `/api/devices/${device.deviceId}/upload`,
    {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(filename),
      'X-Dest-Path': encodeURIComponent(dest),
      'X-Conflict': conflict,
    },
    hit.profile.token
  );
  const start = await new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {}
        if (!json?.ok) return reject(new CliError(json?.msg || `上传失败 HTTP ${res.statusCode}`, json?.code || 'E_UPLOAD'));
        resolve(json);
      });
    });
    req.on('socket', (socket) => {
      const check = () => {
        try {
          verifySocket(hit.profile, socket);
        } catch (e) {
          req.destroy(e);
        }
      };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', reject);
    fs.createReadStream(localFile).pipe(req);
    void stat;
  });

  // mobile 是服务端暂存，直接完成；桌面端等待 Agent 落盘
  if (start.mobileStaged) {
    writeCacheLine(hit.profile, { kind: 'file', direction: 'outbound', deviceId: device.deviceId, deviceLabel: device.label, filename, size: stat.size, sha256: sha });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, transfer: start.transfer }, null, 2));
    else console.log(`✅ [${hit.profile.label}] ${device.label} 已收到 ${filename}（服务端暂存，手机打开即可下载）`);
    return 0;
  }

  const transferId = start.transfer.transferId;
  if (!ctx.flags.json) process.stderr.write(`上传中 ${filename} (${stat.size} bytes) ... `);
  const done = await waitTransfer(hit.profile, transferId, ctx.flags.timeout || 180000);
  if (done.status !== 'completed') {
    throw new CliError(`上传失败: ${done.errorCode || done.status} ${done.errorMsg || ''}`, done.errorCode || 'E_UPLOAD');
  }
  if (done.sha256 && sha && done.sha256 !== sha) {
    throw new CliError(`落盘 sha256 不一致\n  本地: ${sha}\n  远端: ${done.sha256}`, 'E_HASH');
  }
  writeCacheLine(hit.profile, { kind: 'file', direction: 'outbound', deviceId: device.deviceId, deviceLabel: device.label, filename, size: stat.size, sha256: done.sha256 || sha, finalPath: done.finalPath });
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, transfer: done }, null, 2));
  else console.log(`✅ [${hit.profile.label}] ${done.finalPath} (${done.size} bytes, sha256=${(done.sha256 || sha).slice(0, 16)}…)`);
  return 0;
}

async function cmdPull(ctx) {
  if (ctx.flags.msg) return pullMessageAttachment(ctx);
  const [devSpec, remotePath, outDir] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  if (!remotePath) throw new CliError('用法: pull <dev> <远端路径> [本地目录]', 'E_USAGE');
  const start = await api(hit.profile, 'POST', `/api/devices/${device.deviceId}/download`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ srcPath: remotePath }),
  });
  const transferId = start.transfer.transferId;
  if (!ctx.flags.json) process.stderr.write(`等待设备回传 ${start.transfer.filename} ... `);
  const ready = await waitTransfer(hit.profile, transferId, ctx.flags.timeout || 300000);
  if (ready.status !== 'ready') {
    throw new CliError(`下载失败: ${ready.errorCode || ready.status} ${ready.errorMsg || ''}`, ready.errorCode || 'E_DOWNLOAD');
  }
  const fileRes = await request(hit.profile, 'GET', `/api/transfers/${transferId}/file`, { raw: true });
  if (fileRes.status !== 200) throw new CliError(`取回文件失败 HTTP ${fileRes.status}`, 'E_DOWNLOAD');
  const dir = outDir || hit.profile.inboxDir;
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, ready.filename);
  fs.writeFileSync(outPath, fileRes.body);
  const actual = fingerprint(fileRes.body);
  const expected = fileRes.headers['x-file-sha256'] || ready.sha256;
  if (expected && actual !== expected) {
    throw new CliError(`下载 sha256 校验失败\n  期望: ${expected}\n  实际: ${actual}`, 'E_HASH');
  }
  writeCacheLine(hit.profile, { kind: 'file', direction: 'inbound', deviceId: device.deviceId, deviceLabel: device.label, filename: ready.filename, size: fileRes.body.length, sha256: actual, finalPath: outPath });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, path: outPath, size: fileRes.body.length, sha256: actual }, null, 2));
  } else {
    console.log(`✅ [${hit.profile.label}] ${outPath} (${fileRes.body.length} bytes, sha256=${actual.slice(0, 16)}…)`);
  }
  return 0;
}

async function cmdExec(ctx) {
  const [devSpec, ...rest] = ctx.positionals;
  const script = readScriptArg(rest.join(' '));
  if (!script) throw new CliError('用法: exec <dev> <脚本|@文件> [--shell bash|zsh|ps|cmd]', 'E_USAGE');
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const caps = device.capabilities || [];
  if (device.deviceKind === 'mobile' || (caps.length && !caps.includes('exec'))) {
    throw new CliError(`${device.label} 是手机或未上报 exec 能力，不能执行命令`, 'E_DENY');
  }
  const defaultShell = device.platform === 'windows' ? 'powershell' : 'bash';
  const payload = {
    shell: ctx.flags.shell || defaultShell,
    script,
    timeoutMs: ctx.flags.timeout || 30000,
    workDir: ctx.flags.workDir || '',
  };
  const res = await api(hit.profile, 'POST', `/api/devices/${device.deviceId}/exec`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: (payload.timeoutMs || 30000) + 30000,
  });
  writeCacheLine(hit.profile, {
    kind: 'exec',
    direction: 'outbound',
    deviceId: device.deviceId,
    deviceLabel: device.label,
    shell: res.data?.shell || payload.shell,
    script: String(script).slice(0, 8000),
    exitCode: res.data?.exitCode,
    durationMs: res.data?.durationMs,
    stdout: String(res.data?.stdout || '').slice(0, 8000),
    stderr: String(res.data?.stderr || '').slice(0, 8000),
  });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, ...res.data }, null, 2));
  } else {
    const d = res.data || {};
    console.log(`[${hit.profile.label}] ${device.label} shell=${d.shell} exit=${d.exitCode} ${d.durationMs}ms${d.timedOut ? ' (超时强杀)' : ''}`);
    if (d.stdout) console.log(d.stdout.replace(/\r\n/g, '\n').trimEnd());
    if (d.stderr) console.log('--- stderr ---\n' + d.stderr.replace(/\r\n/g, '\n').trimEnd());
  }
  return 0;
}

/** history：在线查服务端消息并顺带写本机缓存；--offline 只读本机缓存（绝不上传其他环境） */
async function cmdHistory(ctx) {
  const [devSpec] = ctx.positionals;
  const offline = !!ctx.flags.offline;
  const limit = Math.min(Math.max(Number(ctx.flags.limit) || 50, 1), 500);

  // 写操作（删单条 / 清空）：离线缓存只读，不做任何写
  if (ctx.flags.clear || ctx.flags.deleteMsg) {
    if (offline) throw new CliError('--offline 只读，不能删除记录', 'E_USAGE');
    const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
    const code = await historyWrite(ctx, hit);
    if (code !== null) return code;
  }

  if (offline) {
    const profiles = ctx.flags.profile
      ? ctx.profiles.filter((p) => p.name === ctx.flags.profile)
      : ctx.profiles;
    const rows = [];
    for (const p of profiles) {
      for (const rec of readCacheMessages(p, { deviceSpec: devSpec || ctx.flags.device, limit })) {
        rows.push({ ...rec, profile: p.name, profileLabel: p.label });
      }
    }
    rows.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    if (ctx.flags.json) {
      console.log(JSON.stringify({ ok: true, offline: true, messages: rows.slice(-limit) }, null, 2));
      return 0;
    }
    if (!rows.length) {
      console.log('（本机离线缓存里没有匹配记录；在公司连上过服务端后才会产生缓存）');
      return 0;
    }
    console.log(`📴 离线只读（仅本机缓存，未访问任何网络，共 ${rows.length} 条）`);
    for (const rec of rows.slice(-limit)) {
      const time = new Date(rec.ts || Date.now()).toLocaleString('zh-CN', { hour12: false });
      const who = rec.direction === 'outbound' ? '我 →' : '← 对方';
      if (rec.kind === 'exec') {
        console.log(`[${time}] (${rec.profileLabel}) ${who} ${rec.deviceLabel} $ ${String(rec.script || '').replace(/\s+/g, ' ').slice(0, 70)} → exit=${rec.exitCode}`);
      } else if (rec.kind === 'file') {
        console.log(`[${time}] (${rec.profileLabel}) ${who} ${rec.deviceLabel} 📎 ${rec.filename} (${rec.size || 0}B)`);
      } else {
        console.log(`[${time}] (${rec.profileLabel}) ${who} ${rec.deviceLabel}: ${String(rec.text || '').replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    return 0;
  }

  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const res = await api(hit.profile, 'GET', `/api/devices/${hit.device.deviceId}/messages?limit=${limit}`);
  const messages = res.messages || [];
  for (const m of messages) {
    writeCacheLine(hit.profile, {
      kind: m.kind,
      direction: m.direction,
      deviceId: hit.device.deviceId,
      deviceLabel: hit.device.label,
      text: m.data?.text,
      filename: m.data?.filename,
      size: m.data?.size,
      sha256: m.data?.sha256,
      shell: m.data?.shell,
      script: m.data?.script,
      exitCode: m.data?.exitCode,
      stdout: m.data?.stdout,
      stderr: m.data?.stderr,
      msgId: m.msgId,
      ts: m.ts,
    });
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, messages }, null, 2));
    return 0;
  }
  if (!messages.length) {
    console.log('（暂无历史消息）');
    return 0;
  }
  console.log(`【${hit.profile.label}】${hit.device.label} 历史（${messages.length} 条，已写入本机只读缓存）`);
  for (const m of messages) {
    const time = new Date(m.ts || Date.now()).toLocaleString('zh-CN', { hour12: false });
    const who = m.direction === 'outbound' ? '我 →' : '← 对方';
    if (m.kind === 'text') console.log(`[${time}] ${who}: ${String(m.data?.text || '').slice(0, 100)}`);
    else if (m.kind === 'file') console.log(`[${time}] ${who} 📎 ${m.data?.filename} (${m.data?.size || 0}B)`);
    else if (m.kind === 'exec') console.log(`[${time}] ${who} $ ${String(m.data?.script || '').slice(0, 70)} → exit=${m.data?.exitCode}`);
  }
  return 0;
}

function readScriptArg(value) {
  if (typeof value === 'string' && value.startsWith('@')) {
    const p = value.slice(1);
    if (!fs.existsSync(p)) throw new CliError(`脚本文件不存在: ${p}`, 'E_NOFILE');
    return fs.readFileSync(p, 'utf8');
  }
  return value;
}


// ---------------------------------------------------------------- 设备运维 / 消息管理 / 审批（补齐 Web 端操作，2026-12-09）
//
// 目标：网页上人点得到的东西，CLI 也要有对应命令，且保持同一套权限模型（服务端说了算）。
// 刻意不做：开启「允许远程」以外的 presence 语义、连带删被控机文件的 admin 特权、审批类人机分工。

function fmtBytes(n) {
  const v = Number(n) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let x = v;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${i === 0 ? x : x.toFixed(1)} ${units[i]}`;
}

function fmtTime(ts) {
  if (!ts) return '-';
  return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false });
}

/** 危险动作统一闸门：没有 --yes 只解释，不执行 */
function requireYes(ctx, what) {
  if (ctx.flags.yes) return;
  throw new CliError(
    `${what}不可逆。确认要执行就加 --yes 重跑：\n  node ad.mjs ${process.argv.slice(2).filter((a) => a !== '--yes').join(' ')} --yes`,
    'E_USAGE'
  );
}

/** 唤醒（WoL / 常开节点中继）：以前只有「遇到休眠设备自动唤醒」，现在可以直接敲 */
async function cmdWake(ctx) {
  const [devSpec] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const waitMs = Math.min(Math.max(Number(ctx.flags.wait ?? 15000) || 0, 0), 120000);
  if (!ctx.flags.json) process.stderr.write(`⚡ 已向 ${hit.device.label} 发送唤醒包，最多等 ${Math.round(waitMs / 1000)}s 上线…\n`);
  const res = await api(hit.profile, 'POST', `/api/devices/${hit.device.deviceId}/wake?waitMs=${waitMs}`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    timeoutMs: waitMs + 15000,
  });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
    return res.online === false ? 4 : 0;
  }
  if (res.alreadyOnline) console.log(`✅ ${hit.device.label} 本来就在线`);
  else if (res.online) console.log(`✅ ${hit.device.label} 已唤醒并上线（via: ${(res.via || []).join(',') || '-'}）`);
  else if (waitMs === 0) console.log(`✅ 唤醒包已发出（via: ${(res.via || []).join(',') || '-'}），未等待上线`);
  else console.log(`⏳ 唤醒包已发出，但 ${Math.round(waitMs / 1000)}s 内未上线（可能需要同局域网有常开节点）`);
  return res.online === false && !res.alreadyOnline ? 4 : 0;
}

/** 设备改名（随机 / 自定义）：服务端允许「本机设备自己」或管理员 */
async function cmdLabel(ctx) {
  // label history <dev>：查改名历史（只读），与改名共用同一个入口。
  // 只吃「明确的查询形态」：不带 --random、位置参数 ≤ 2 个，避免设备名恰好叫 history 时被劫持
  if (ctx.positionals[0] === 'history' && !ctx.flags.random && ctx.positionals.length <= 2) {
    return cmdLabelHistory(ctx);
  }
  const [devSpec, ...rest] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const label = rest.join(' ').trim();
  if (!label && !ctx.flags.random) {
    throw new CliError('用法: label <dev> <新名字> | label <dev> --random | label history <dev>', 'E_USAGE');
  }
  const res = await api(hit.profile, 'POST', `/api/devices/${hit.device.deviceId}/label`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ctx.flags.random ? { action: 'random' } : { label }),
  });
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, deviceId: res.deviceId, label: res.label }, null, 2));
  else console.log(`✅ ${hit.device.label || hit.device.deviceId} → 「${res.label}」`);
  return 0;
}

/** 改名历史格式：YYYY-MM-DD HH:mm（本地时间，只到分钟——人名是给人看的） */
function fmtLabelHistoryTs(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts ?? '-');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 改名历史查询：2026-12-11 10:04  「旧」→「新」  (actor)；无历史退出码 0 */
async function cmdLabelHistory(ctx) {
  const [, devSpec] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const limit = Math.min(Math.max(Number(ctx.flags.limit) || 20, 1), 500);
  const res = await api(hit.profile, 'GET', `/api/devices/${hit.device.deviceId}/label-history?limit=${limit}`);
  const history = Array.isArray(res.history) ? res.history : [];
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, deviceId: hit.device.deviceId, history }, null, 2));
    return 0;
  }
  if (!history.length) {
    console.log('（这台设备还没有改过名）');
    return 0;
  }
  for (const h of history) {
    const from = h.from ? `「${h.from}」` : '「（无名）」';
    console.log(`${fmtLabelHistoryTs(h.ts)}  ${from}→「${h.to}」${h.actor ? `  (${h.actor})` : ''}`);
  }
  return 0;
}

/** 设备 Emoji 头像（随机 / 指定） */
async function cmdAvatar(ctx) {
  const [devSpec, emojiArg] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const emoji = String(ctx.flags.emoji || emojiArg || '').trim();
  const body = emoji && !ctx.flags.random ? { emoji } : { action: 'random' };
  const res = await api(hit.profile, 'POST', `/api/devices/${hit.device.deviceId}/avatar`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, deviceId: res.deviceId, avatar: res.avatar }, null, 2));
  else console.log(`✅ ${hit.device.label} 头像：${res.avatar?.emoji || '-'}`);
  return 0;
}

/** 传输记录 / 取消传输（以前 push/pull 只能等到终态，取消不了） */
async function cmdTransfers(ctx) {
  const sub = ctx.positionals[0] || 'list';
  if (sub === 'cancel') {
    const transferId = ctx.positionals[1];
    if (!transferId) throw new CliError('用法: transfers cancel <transferId>（id 见 transfers list）', 'E_USAGE');
    const results = await probeProfiles(ctx);
    const reachable = results.filter((r) => r.ok);
    if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'POST', `/api/transfers/${encodeURIComponent(transferId)}/cancel`, {
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: r.profile.name, transfer: res.transfer }, null, 2));
        else console.log(`✅ 已取消 ${res.transfer?.filename || transferId}（${res.transfer?.status || 'canceled'}）`);
        return 0;
      } catch (err) {
        if (err.code === 'E_NOFILE') continue;
        throw err;
      }
    }
    throw new CliError(`没找到这条传输：${transferId}`, 'E_NOFILE');
  }
  if (sub !== 'list') throw new CliError('用法: transfers [list] | transfers cancel <transferId>', 'E_USAGE');

  const results = await probeProfiles(ctx);
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  const rows = [];
  for (const r of reachable) {
    const res = await api(r.profile, 'GET', '/api/transfers');
    for (const t of res.transfers || []) rows.push({ ...t, profile: r.profile.name, profileLabel: r.profile.label });
  }
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, transfers: rows }, null, 2));
    return 0;
  }
  if (!rows.length) {
    console.log('（暂无传输记录）');
    return 0;
  }
  const live = rows.filter((t) => ['staging', 'transferring'].includes(t.status));
  for (const t of rows) {
    const dir = t.direction === 'upload' ? '→ 设备' : '← 设备';
    const pct = t.bytesTotal ? Math.floor((Math.min(t.bytesDone || 0, t.bytesTotal) / t.bytesTotal) * 100) : 0;
    const extra = t.errorCode ? ` ${t.errorCode}:${t.errorMsg || ''}` : '';
    console.log(
      `[${fmtTime(t.createdAt)}] (${t.profileLabel}) ${dir} ${t.filename || '-'} ${fmtBytes(t.size)} ` +
        `${t.status}${t.status === 'transferring' ? ` ${pct}%` : ''}${extra}\n    id=${t.transferId} path=${t.finalPath || t.destPath || t.srcPath || '-'}`
    );
  }
  if (live.length) console.log(`\n${live.length} 条进行中：取消用 transfers cancel <transferId>`);
  return 0;
}

/** 存储占用与清理（服务端 / 单台设备） */
async function cmdStorage(ctx) {
  const sub = ctx.positionals[0];

  // storage clean <dev> --scope guests|inbox：清被控机本地目录（服务端 admin 才允许）
  if (sub === 'clean') {
    const scope = String(ctx.flags.scope || '').trim();
    if (!['guests', 'inbox'].includes(scope)) throw new CliError('用法: storage clean <dev> --scope guests|inbox --yes', 'E_USAGE');
    const hit = await resolveDeviceAny(ctx, ctx.positionals[1] || ctx.flags.device);
    requireYes(ctx, `清理 ${hit.device.label} 本机 ${scope} 目录`);
    const res = await api(hit.profile, 'POST', `/api/devices/${hit.device.deviceId}/storage/clean`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, scope, result: res.result }, null, 2));
    else
      console.log(
        `✅ 已清理 ${hit.device.label} 的 ${scope}：删除 ${res.result?.deletedFiles || 0} 个文件，释放 ${fmtBytes(res.result?.freedBytes)}` +
          (res.result?.skippedFiles ? `（跳过 ${res.result.skippedFiles} 个活跃临时文件）` : '')
      );
    return 0;
  }

  // storage cleanup：服务端释放空闲暂存 / 压缩消息库（admin）
  if (sub === 'cleanup') {
    requireYes(ctx, '服务端存储清理');
    const results = await probeProfiles(ctx);
    const reachable = results.filter((r) => r.ok);
    if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
    for (const r of reachable) {
      const res = await api(r.profile, 'POST', '/api/storage/cleanup', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ purgeIdleStaging: true, compactMessages: !ctx.flags.idle && !ctx.flags.noCompact }),
      });
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
      else {
        console.log(`✅ [${r.profile.label}] 释放 ${fmtBytes(res.freedBytes)}`);
        console.log(`   暂存：删 ${res.staging?.deletedFiles || 0} 个文件，释放 ${fmtBytes(res.staging?.freedBytes)}`);
        console.log(`   消息库：压缩 ${fmtBytes(res.messages?.savedBytes)}`);
      }
      return 0;
    }
  }

  // storage / storage server：服务端总占用（admin）
  if (!sub || sub === 'server' || sub === 'stats') {
    const results = await probeProfiles(ctx);
    const reachable = results.filter((r) => r.ok);
    if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
    for (const r of reachable) {
      const res = await api(r.profile, 'GET', `/api/storage/stats${ctx.flags.refresh ? '?refresh=1' : ''}`);
      if (ctx.flags.json) {
        console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
        return 0;
      }
      console.log(`\n【${r.profile.label}】服务端存储`);
      console.log(`  交互数据合计：${fmtBytes(res.totalInteractiveBytes)}`);
      console.log(
        `  暂存：${fmtBytes(res.staging?.totalBytes)}（${res.staging?.fileCount || 0} 个文件）· 可回收 ${fmtBytes(res.staging?.reclaimableBytes)}`
      );
      console.log(
        `  消息附件：${fmtBytes(res.messages?.fileBytes)} · 消息 ${res.messages?.totalCount || 0} 条 · 可回收 ${fmtBytes(res.messages?.reclaimableBytes)}`
      );
      console.log(`  传输历史索引：${fmtBytes(res.transfersHistory?.bytes)}`);
      if (res.disk) console.log(`  磁盘：可用 ${fmtBytes(res.disk.freeBytes)} / 共 ${fmtBytes(res.disk.totalBytes)}`);
      return 0;
    }
  }

  // storage <dev>：单台设备占用（服务端暂存 + 被控机本机目录）
  const hit = await resolveDeviceAny(ctx, sub || ctx.flags.device);
  const res = await api(hit.profile, 'GET', `/api/devices/${hit.device.deviceId}/storage`);
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
  else {
    console.log(`\n【${hit.profile.label}】${hit.device.label} 存储占用`);
    console.log(`  服务端消息：${res.server?.messageCount || 0} 条（文本 ${res.server?.messageTextCount || 0} / 文件 ${res.server?.messageFileCount || 0} / 命令 ${res.server?.messageExecCount || 0}）· 约 ${fmtBytes(res.server?.messageBytes)}`);
    console.log(`  服务端暂存：${fmtBytes(res.server?.stagingBytes)} · 可回收 ${fmtBytes(res.server?.stagingReclaimableBytes)}`);
    if (res.agent?.available) {
      console.log(`  本机收件箱：${fmtBytes(res.agent.inbox?.bytes)}（${res.agent.inbox?.files || 0} 个文件）`);
      console.log(`  本机访客隔离：${fmtBytes(res.agent.guests?.bytes)}（${res.agent.guests?.files || 0} 个文件）`);
      console.log(`  本机日志：${fmtBytes(res.agent.logs?.bytes)}（${res.agent.logs?.files || 0} 个文件）`);
      console.log(`  本机合计：${fmtBytes(res.agent.totalBytes)} · 磁盘可用 ${fmtBytes(res.agent.driveFreeBytes)}`);
    } else {
      console.log(`  本机目录：设备离线或旧版 Agent（${res.agent?.reason || 'offline'}），只显示服务端部分`);
    }
  }
  return 0;
}

/** 访客名录 / 拉黑 / 隔离区文件接受拒绝 */
async function cmdGuests(ctx) {
  const [devSpec, sub = 'list', a1, a2] = ctx.positionals;
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const deviceId = hit.device.deviceId;
  const base = `/api/devices/${deviceId}/guests`;

  if (sub === 'list') {
    const res = await api(hit.profile, 'GET', base);
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
    else {
      console.log(`【${hit.profile.label}】${hit.device.label} 来访者（${res.guests?.length || 0}）`);
      for (const g of res.guests || []) {
        console.log(`  ${g.avatar?.emoji || '🙂'} ${g.name || g.id} ${g.blocked ? '🚫 已拉黑' : ''}  id=${g.id}  最近 ${fmtTime(g.lastActiveAt)}`);
      }
      if (!res.guests?.length) console.log('  （还没有访客来过）');
    }
    return 0;
  }

  if (sub === 'files') {
    const top = await api(hit.profile, 'GET', `/api/devices/${deviceId}/files?path=guests`);
    const dirs = (top.data?.entries || []).filter((e) => e.isDir);
    const rows = [];
    for (const d of dirs) {
      const sub2 = await api(hit.profile, 'GET', `/api/devices/${deviceId}/files?path=${encodeURIComponent(`guests\\${d.name}`)}`).catch(() => null);
      for (const f of sub2?.data?.entries || []) if (!f.isDir) rows.push({ guestId: d.name, ...f });
    }
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, files: rows }, null, 2));
    else if (!rows.length) console.log('（隔离区里没有待收文件）');
    else {
      console.log(`【${hit.profile.label}】${hit.device.label} 访客隔离区（${rows.length} 个待收文件）`);
      for (const r of rows) console.log(`  📦 ${r.name}  ${fmtBytes(r.size)}  访客 ${r.guestId}  ${fmtTime(r.mtime || r.modifiedAt)}`);
      console.log('  接受：guests <dev> accept <guestId> <文件名>  · 拒绝：guests <dev> reject <guestId> <文件名>');
    }
    return 0;
  }

  if (sub === 'accept' || sub === 'reject') {
    if (!a1 || !a2) throw new CliError(`用法: guests <dev> ${sub} <guestId> <文件名>（文件名见 guests <dev> files）`, 'E_USAGE');
    const res = await api(hit.profile, 'POST', `${base}/accept`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: a1, filename: a2, action: sub }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, action: sub, data: res }, null, 2));
    else console.log(sub === 'accept' ? `✅ 已接受 ${a2}（移入收件箱）` : `✅ 已拒绝并删除 ${a2}`);
    return 0;
  }

  if (sub === 'block' || sub === 'unblock') {
    if (!a1) throw new CliError(`用法: guests <dev> ${sub} <guestId>（guestId 见 guests <dev>）`, 'E_USAGE');
    const res = await api(hit.profile, 'POST', `${base}/block`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: a1, blocked: sub === 'block' }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, blocked: res.blocked }, null, 2));
    else console.log(`✅ ${sub === 'block' ? '已拉黑' : '已解除拉黑'} ${a1}（当前拉黑 ${res.blocked?.length || 0} 人）`);
    return 0;
  }

  throw new CliError(
    '用法: guests <dev> [list | files | accept <guestId> <文件名> | reject <guestId> <文件名> | block <guestId> | unblock <guestId>]',
    'E_USAGE'
  );
}

/** 新设备敲门审批（个人模式的 6 位码 / 手机扫码入网） */
/** pair request：新机器敲门申请加入（网页「新设备敲门」的 CLI 版，服务器/CI 不开浏览器也能入网） */
async function cmdPairRequest(ctx) {
  const label = String(ctx.flags.label || ctx.positionals[1] || `CLI-${os.hostname()}`).trim().slice(0, 40);
  const kind = ctx.flags.kind === 'mobile' ? 'mobile' : 'desktop';

  // 目标服务端：--server（新机器，可能还没有配置文件）或已有 profile
  let profile = null;
  if (ctx.flags.server) {
    profile = ephemeralPairProfile(ctx.flags.server, ctx.flags.fingerprint);
    if (!profile.certSha256) {
      // 首次连接：TOFU 读证书指纹并固定（打印出来供人与服务器侧显示核对）
      profile.certSha256 = await fetchCertFingerprint(profile);
      if (!ctx.flags.json)
        console.log(`ℹ️  首次连接，已固定服务端证书指纹：\n   ${profile.certSha256}\n   （请与服务器网页上显示的指纹核对，不一致则可能存在中间人）`);
    }
  } else {
    if (!ctx.profiles.length)
      throw new CliError('这台机器还没有配置文件；新机器敲门用：\n  ad.mjs pair request --server https://192.168.1.100:8100 --label "我的服务器" --wait', 'E_NOCONFIG');
    profile = pickProfile(ctx);
  }

  const res = await api(profile, 'POST', '/api/pair/request', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceName: label, platform: process.platform, deviceKind: kind }),
  });
  const entry = {
    requestId: res.requestId,
    code6: res.code6,
    pollSecret: res.pollSecret,
    baseUrl: profile.baseUrl,
    certSha256: profile.certSha256,
    label,
    createdAt: Date.now(),
    expiresAt: res.expiresAt,
  };
  savePairKnock(entry);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, ...entry, configNote: '敲门已记录，用 pair status --wait 等待审批' }, null, 2));
  } else {
    console.log(`✅ 已敲门：${label} → ${profile.baseUrl}`);
    // 不再打印 6 位校验码：审批人不需要它（凭证只有本机拿着 pollSecret 才能领），
    // 门禁页也不再要求人对暗号。真正要核对的是「主人那边看到的设备名/IP 是不是这台」。
    console.log(`   ${Math.round((res.expiresAt - Date.now()) / 1000)} 秒内有效；请主人在已加入的设备上点「同意加入」`);
    console.log(`   然后：ad.mjs pair status --wait`);
  }
  if (ctx.flags.wait) {
    const sub = { ...ctx, flags: { ...ctx.flags, wait: true } };
    return await waitPairStatus(sub, profile, entry);
  }
  return 0;
}

/** pair status：轮询敲门结果；获批自动把设备身份写进本机配置 */
async function cmdPairStatus(ctx, requestId) {
  const entry = takePairKnock(requestId);
  if (!entry)
    throw new CliError(
      '没有敲门记录。先用：\n  ad.mjs pair request --server https://IP:端口 --label "名字" --wait',
      'E_NOFILE'
    );
  const profile =
    ctx.profiles.find((p) => p.baseUrl === entry.baseUrl) || ephemeralPairProfile(entry.baseUrl, entry.certSha256);
  if (!profile.certSha256 && ctx.flags.fingerprint) profile.certSha256 = String(ctx.flags.fingerprint).replace(/:/g, '');
  if (!profile.certSha256) profile.certSha256 = await fetchCertFingerprint(profile);
  return waitPairStatus(ctx, profile, entry);
}

/** 敲门结果的等待/轮询核心：--wait 时等到终态（或过期），否则查一次就返回 */
async function waitPairStatus(ctx, profile, entry) {
  const waitMs = Number(ctx.flags.timeout) > 0 ? Number(ctx.flags.timeout) : 600000;
  const deadline = Math.min(Date.now() + waitMs, entry.expiresAt || Date.now() + waitMs);
  let announced = false;
  while (true) {
    const res = await request(profile, 'GET', `/api/pair/status/${encodeURIComponent(entry.requestId)}?pollSecret=${encodeURIComponent(entry.pollSecret)}`);
    const j = res.json || {};
    if (res.status === 200 && j.ok) {
      if (j.status === 'pending') {
        if (ctx.flags.wait && Date.now() < deadline) {
          if (!ctx.flags.json && !announced) {
            process.stderr.write('⏳ 等待主人审批…（Ctrl+C 退出，稍后可用 pair status 再查）\n');
            announced = true;
          }
          await sleep(2000);
          continue;
        }
        if (ctx.flags.json) console.log(JSON.stringify({ ok: true, status: 'pending', requestId: entry.requestId, expiresAt: j.expiresAt }, null, 2));
        else console.log('⏳ 还没批；稍后用 ad.mjs pair status --wait 继续等');
        return 4;
      }
      if (j.status === 'rejected') {
        dropPairKnock(entry.requestId);
        if (ctx.flags.json) console.log(JSON.stringify({ ok: false, status: 'rejected' }, null, 2));
        else console.log('❌ 被拒绝了（主人没有说明理由，可以网页问问）');
        return 3;
      }
      if (j.status === 'approved') {
        dropPairKnock(entry.requestId);
        // 获批：拿到 deviceId + deviceToken（一次性），直接写进配置 → 这台机器从此有身份
        const cfgPath = ctx.cfgPath || DEFAULT_CONFIG;
        const profileName = saveJoinedIdentity(cfgPath, {
          baseUrl: entry.baseUrl,
          certSha256: profile.certSha256,
          deviceId: j.deviceId,
          deviceToken: j.deviceToken,
          label: entry.label,
        });
        if (ctx.flags.json) {
          console.log(
            JSON.stringify(
              { ok: true, status: 'approved', profile: profileName, deviceId: j.deviceId, deviceKind: j.deviceKind, configPath: cfgPath, install: j.install || undefined },
              null,
              2
            )
          );
        } else {
          console.log(`✅ 已加入！新身份：${entry.label}（${j.deviceId}）`);
          console.log(`   已写入 ${cfgPath}（profile「${profileName}」）——现在 devices / send-text 等命令直接可用。`);
          if (j.install?.shUrl) {
            const base = entry.baseUrl;
            console.log(`   想装本机 Agent（可选）：${base}${j.install.shUrl}`);
            console.log(`   或 Windows 安装页：${base}${j.install.installPageUrl}`);
          }
        }
        return 0;
      }
    }
    // 终态错误（过期 / 已被消费 / 不存在）
    dropPairKnock(entry.requestId);
    const msg = j.msg || `HTTP ${res.status}`;
    throw new CliError(`${msg}\n敲门记录已清理；请重新发起：ad.mjs pair request ...`, j.code || 'E_EXPIRED');
  }
}

async function cmdPair(ctx) {
  const [sub = 'pending', requestId] = ctx.positionals;
  if (sub === 'request') return cmdPairRequest(ctx);
  if (sub === 'status') return cmdPairStatus(ctx, requestId);
  const results = await probeProfiles(ctx);
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');

  if (sub === 'pending') {
    const all = [];
    for (const r of reachable) {
      const res = await api(r.profile, 'GET', '/api/pair/pending').catch((err) => {
        if (err.code === 'E_DENY' || err.code === 'E_AUTH') return null; // 不是主人：跳过
        throw err;
      });
      for (const q of res?.requests || []) all.push({ ...q, profile: r.profile.name, profileLabel: r.profile.label });
    }
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, requests: all }, null, 2));
    else if (!all.length) console.log('（没有待审批的新设备申请）');
    else {
      for (const q of all) {
        console.log(
          `[${q.profileLabel}] ${q.label || q.deviceName || q.requestId}  ${q.kind || q.deviceKind || '-'}  来源 ${q.ip || '未知'}  到期 ${fmtTime(q.expiresAt)}\n  requestId=${q.requestId}`
        );
      }
      console.log('\n批准：pair approve <requestId>  · 拒绝：pair deny <requestId> --note "理由"');
    }
    return 0;
  }

  if (sub === 'qr') {
    const label = String(ctx.flags.label || ctx.positionals[1] || '手机').trim();
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'POST', '/api/pair/qr-create', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label }),
        });
        if (ctx.flags.json) {
          console.log(JSON.stringify({ ok: true, profile: r.profile.name, url: res.url, expiresAt: res.expiresAt }, null, 2));
          return 0;
        }
        console.log(`✅ 一次性扫码凭证已生成（${fmtTime(res.expiresAt)} 前有效，环境 ${r.profile.label}）`);
        console.log(`   ${res.url}`);
        console.log('   手机相机扫码即连；也可以直接把这个链接发到手机浏览器打开。');
        return 0;
      } catch (err) {
        if (err.code === 'E_NOFILE' || err.code === 'E_DENY' || err.code === 'E_AUTH') continue;
        throw err;
      }
    }
    throw new CliError('当前环境未开启个人配对（qr 只在 personal 模式可用）', 'E_NOFILE');
  }

  if (sub === 'approve' || sub === 'deny') {
    if (!requestId) throw new CliError(`用法: pair ${sub} <requestId>${sub === 'deny' ? ' --note "理由"' : ''}`, 'E_USAGE');
    if (sub === 'deny' && !String(ctx.flags.note || '').trim()) throw new CliError('拒绝必须带 --note "理由"', 'E_USAGE');
    // 服务端只认 approve / reject（历史 bug：这里曾直传 deny，于是 pair deny 永远被拒）
    const action = sub === 'approve' ? 'approve' : 'reject';
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'POST', `/api/pair/${encodeURIComponent(requestId)}/decide`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, deviceKind: ctx.flags.kind || undefined, note: ctx.flags.note || undefined }),
        });
        if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
        else console.log(sub === 'approve' ? `✅ 已批准 ${res.deviceId || requestId} 加入` : '✅ 已拒绝这次申请');
        return 0;
      } catch (err) {
        if (err.code === 'E_NOFILE' || err.code === 'E_DENY' || err.code === 'E_AUTH') continue;
        throw err;
      }
    }
    throw new CliError(`没找到这条申请：${requestId}`, 'E_NOFILE');
  }

  throw new CliError(
    '用法:\n' +
      '  pair request --server https://IP:端口 --label "名字" [--wait]   新机器：敲门申请加入\n' +
      '  pair status [requestId] [--wait]                              查看敲门结果（获批自动写入身份）\n' +
      '  pair [pending]                                               主人：待审批列表\n' +
      '  pair qr [--label 手机]                                       主人：手机扫码入网\n' +
      '  pair approve <requestId> [--kind mobile|desktop] | deny <requestId> --note "理由"',
    'E_USAGE'
  );
}

/** pull --msg：取回别人发来的消息附件（服务端暂存，例如手机上传的文件） */
async function pullMessageAttachment(ctx) {
  const [devSpec, outDirArg] = ctx.positionals;
  const msgId = String(ctx.flags.msg || '');
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = hit.device;
  const list = await api(hit.profile, 'GET', `/api/devices/${device.deviceId}/messages?limit=200`);
  const rec = (list.messages || []).find((m) => m.msgId === msgId);
  const fileRes = await request(hit.profile, 'GET', `/api/devices/${device.deviceId}/messages/${encodeURIComponent(msgId)}/file`, { raw: true });
  if (fileRes.status !== 200 || !fileRes.body) {
    let msg = `取回附件失败 HTTP ${fileRes.status}`;
    try {
      msg = JSON.parse(fileRes.body.toString('utf8')).msg || msg;
    } catch {}
    throw new CliError(
      `${msg}\n服务端只保存「发往本机的暂存文件」（手机上传 / 离线暂存）。被控机上的文件请用：ls <dev> 后 pull <dev> <远端路径>`,
      'E_NOFILE'
    );
  }
  const disposition = String(fileRes.headers['content-disposition'] || '');
  const star = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  const filename = star ? decodeURIComponent(star[1]) : plain ? plain[1] : rec?.data?.filename || `${msgId}.bin`;
  const dir = outDirArg || hit.profile.inboxDir;
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, path.basename(filename));
  fs.writeFileSync(outPath, fileRes.body);
  const actual = fingerprint(fileRes.body);
  const expected = fileRes.headers['x-file-sha256'] || rec?.data?.sha256;
  if (expected && actual !== expected) {
    throw new CliError(`下载 sha256 校验失败\n  期望: ${expected}\n  实际: ${actual}`, 'E_HASH');
  }
  writeCacheLine(hit.profile, {
    kind: 'file',
    direction: 'inbound',
    deviceId: device.deviceId,
    deviceLabel: device.label,
    filename: path.basename(outPath),
    size: fileRes.body.length,
    sha256: actual,
    finalPath: outPath,
    msgId,
  });
  if (ctx.flags.json)
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, msgId, path: outPath, size: fileRes.body.length, sha256: actual }, null, 2));
  else console.log(`✅ [${hit.profile.label}] ${outPath} (${fileRes.body.length} bytes, sha256=${actual.slice(0, 16)}…)`);
  return 0;
}

/** history 的写操作：删单条 / 清空（原来只能看） */
async function historyWrite(ctx, hit) {
  const deviceId = hit.device.deviceId;
  if (ctx.flags.deleteMsg) {
    const msgId = String(ctx.flags.deleteMsg);
    if (ctx.flags.deleteLocal) requireYes(ctx, `连带删除 ${hit.device.label} 本机上的这个文件`);
    const res = await api(
      hit.profile,
      'DELETE',
      `/api/devices/${deviceId}/messages/${encodeURIComponent(msgId)}?deleteLocal=${ctx.flags.deleteLocal ? '1' : '0'}`,
      { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }
    );
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, msgId, ...res }, null, 2));
    else console.log(`✅ 已删除消息 ${msgId}${ctx.flags.deleteLocal ? '（含被控机本地文件）' : '（保留被控机本地文件）'}`);
    return 0;
  }

  if (ctx.flags.clear) {
    requireYes(ctx, `清空 ${hit.device.label} 的聊天记录`);
    const res = await api(hit.profile, 'DELETE', `/api/devices/${deviceId}/messages`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deleteStaging: true,
        deleteGuestFiles: !!ctx.flags.guestFiles,
        deleteInboxFiles: !!ctx.flags.inboxFiles,
      }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
    else {
      console.log(`✅ 已清空 ${hit.device.label}：删消息 ${res.deletedMessages || 0} 条，释放暂存 ${fmtBytes(res.freedStagingBytes)}，压缩消息库 ${fmtBytes(res.compactedSavedBytes)}`);
      if (res.localCleaned?.deletedFiles) console.log(`   本机目录：删 ${res.localCleaned.deletedFiles} 个文件，释放 ${fmtBytes(res.localCleaned.freedBytes)}`);
      for (const w of res.warnings || []) console.log(`   ⚠️ ${w}`);
    }
    return 0;
  }
  return null;
}

// ---------------------------------------------------------------- grant（设备授权，设计 §15）

const GRANT_SCOPES = ['read', 'transfer', 'exec'];

function parseScopes(raw, fallback = ['read']) {
  if (!raw) return fallback;
  const list = String(raw)
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const bad = list.filter((x) => !GRANT_SCOPES.includes(x));
  if (bad.length) {
    throw new CliError(`未知动作: ${bad.join(', ')}（只能是 ${GRANT_SCOPES.join(' / ')}）`, 'E_USAGE');
  }
  return list.length ? Array.from(new Set(list)) : fallback;
}

function fmtRemaining(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '已过期';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `剩余 ${d} 天 ${h} 小时`;
  if (h) return `剩余 ${h} 小时 ${m} 分`;
  return `剩余 ${Math.max(1, m)} 分`;
}

/** grant request：agent 负责申请，人负责审批 */
async function cmdGrantRequest(ctx) {
  const specs = ctx.positionals.slice(1);
  if (!specs.length) throw new CliError('用法: ad.mjs grant request <设备...> --reason "为什么要用" [--scopes read,exec] [--days 3] [--wait|--no-wait]', 'E_USAGE');
  const reason = String(ctx.flags.reason || '').trim();
  if (!reason) throw new CliError('申请必须带 --reason（审批人需要知道你要做什么）', 'E_USAGE');
  const scopes = parseScopes(ctx.flags.scopes, ['read']);
  const days = Number(ctx.flags.days || 0) || null;

  // 一次申请多台：允许跨设备名解析，但必须落在同一个环境（一条申请只对一个服务端）
  const resolved = [];
  try {
    for (const spec of specs) resolved.push(await resolveDeviceAny(ctx, spec));
  } catch (err) {
    // 连设备列表都拉不下来时，最可能的原因不是网络，而是这台机器没有任何身份
    const canAuth = ctx.profiles.some((p) => p.token || (p.deviceId && p.deviceToken));
    if (!canAuth) throw new CliError(NO_DEVICE_HELP, 'E_NO_DEVICE');
    throw err;
  }
  const profileNames = Array.from(new Set(resolved.map((r) => r.profile.name)));
  if (profileNames.length > 1) {
    throw new CliError(`一次申请只能针对同一个环境，当前跨了：${profileNames.join(', ')}（分环境各申请一次）`, 'E_USAGE');
  }
  const profile = resolved[0].profile;
  const targets = resolved.map((r) => r.device.deviceId);
  const labels = resolved.map((r) => r.device.label || r.device.deviceId);

  const session = await requireDeviceSession(profile);
  const res = await apiAsDevice(profile, 'POST', '/api/grants/request', {
    sess: session,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targets, scopes, days: days || undefined, reason }),
  });
  const data = res.data || {};
  const requests = data.requests || [];
  for (const r of requests) {
    savePendingRequest(profile, r.targetDeviceId, labels[targets.indexOf(r.targetDeviceId)] || r.targetDeviceId, scopes, days || 0, data, r.requestId);
  }

  const pendingIds = requests.map((r) => r.requestId);
  const wantWait = ctx.flags.wait === true && !ctx.flags.noWait;
  const timeoutMs = Number(ctx.flags.timeout) > 0 ? Number(ctx.flags.timeout) : 600000;

  if (ctx.flags.json && !wantWait) {
    // D-01：待批不是失败——JSON 模式 exit 0，用 status:'pending' 区分，别把脚本的 && 链打断
    console.log(
      JSON.stringify(
        {
          ok: true,
          status: 'pending',
          code6: data.code6,
          requestIds: pendingIds,
          targets: requests.map((r) => ({ requestId: r.requestId, targetDeviceId: r.targetDeviceId })),
          scopes,
          days: days || undefined,
          expiresAt: data.expiresAt,
        },
        null,
        2
      )
    );
    return 0;
  }

  if (!ctx.flags.json) {
    console.log(`已申请：${labels.join('、')}  ${scopes.join('+')}选项${days ? `，${days} 天有效` : ''}`);
    console.log(`校验码 ${data.code6} —— 请让管理员在任意已登录的网页上批准（手机也行）。`);
    console.log('（管理员核对校验码一致后才批准，防止批错机器）');
  }

  if (!wantWait) {
    if (!ctx.flags.json) console.log(`\n继续等待结果：ad.mjs grant wait ${pendingIds[0] || ''}`);
    return 2;
  }
  return waitForRequests(ctx, profile, pendingIds, { timeoutMs, quiet: ctx.flags.json });
}

/** 轮询审批结果（不用 SSE：CLI 是短进程，断线重连会把状态机搞复杂） */
async function waitForRequests(ctx, profile, requestIds, { timeoutMs = 600000, quiet = false } = {}) {
  const store = readGrantStore();
  const entries = requestIds
    .map((id) => ({ id, meta: store.requests[id] }))
    .filter((e) => e.meta && e.meta.pollSecret);
  if (!entries.length) {
    throw new CliError('找不到这些申请的 pollSecret（可能在另一台机器申请的）；请让管理员直接批准，或重新申请', 'E_NOTFOUND');
  }
  const deadline = Date.now() + timeoutMs;
  if (!quiet) console.log(`等待审批中…（最多 ${Math.round(timeoutMs / 1000)} 秒，Ctrl+C 取消）`);
  const results = new Map();
  while (Date.now() < deadline) {
    let allDone = true;
    for (const e of entries) {
      if (results.has(e.id)) continue;
      const res = await request(profile, 'GET', `/api/grants/status/${e.id}?secret=${encodeURIComponent(e.meta.pollSecret)}`, {
        token: null,
        cookie: null,
      }).catch(() => null);
      const st = res?.json?.data;
      if (!st) {
        allDone = false;
        continue;
      }
      if (st.status === 'approved') {
        results.set(e.id, st);
        dropPendingRequest(e.id);
      } else if (st.status === 'rejected') {
        results.set(e.id, st);
        dropPendingRequest(e.id);
      } else if (st.status === 'withdrawn') {
        results.set(e.id, st);
        dropPendingRequest(e.id);
      } else {
        allDone = false;
      }
    }
    if (allDone) break;
    await sleep(2000);
  }

  const approved = [...results.values()].filter((r) => r.status === 'approved');
  const rejected = [...results.values()].filter((r) => r.status === 'rejected');

  if (ctx.flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: approved.length > 0 && rejected.length === 0,
          status: rejected.length ? 'rejected' : approved.length === entries.length ? 'approved' : 'pending',
          approved: approved.map((r) => ({ grantId: r.grantId, expiresAt: r.expiresAt, scopes: r.scopes })),
          rejected: rejected.map((r) => ({ note: r.note })),
          waiting: entries.length - results.size,
        },
        null,
        2
      )
    );
  } else {
    for (const r of approved) console.log(`✅ 已获批：${r.scopes?.join('+') || ''} ${fmtRemaining((r.expiresAt - Date.now()) / 1000)}`);
    for (const r of rejected) console.log(`❌ 被拒绝：${r.note || '（无理由）'}`);
    if (entries.length > results.size) {
      console.log(`⏳ 仍有 ${entries.length - results.size} 条待审批；稍后用 grant wait 继续等`);
    }
    if (approved.length) console.log('现在可以重跑刚才失败的命令了。');
  }

  if (rejected.length && !approved.length) return 3;
  if (approved.length === entries.length) return 0;
  return 4;
}

async function cmdGrantWait(ctx) {
  const first = ctx.positionals[1];
  const store = readGrantStore();
  const ids = first ? [first] : Object.keys(store.requests || {});
  if (!ids.length) throw new CliError('没有待审批的申请（可用 grant request 发起，或 grant list 查看）', 'E_NOTFOUND');
  const meta = store.requests[ids[0]];
  const profile = ctx.profiles.find((p) => p.name === meta?.profile) || ctx.profiles.find((p) => p.baseUrl === meta?.baseUrl) || null;
  if (!profile) throw new CliError(`这条申请属于另一个环境（${meta?.baseUrl || '未知'}），请用 --config 指定对应配置`, 'E_USAGE');
  const timeoutMs = Number(ctx.flags.timeout) > 0 ? Number(ctx.flags.timeout) : 600000;
  return waitForRequests(ctx, profile, ids, { timeoutMs, quiet: !!ctx.flags.json });
}

async function cmdGrantList(ctx) {
  const results = await probeProfiles(ctx);
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  const out = [];
  for (const r of reachable) {
    const profile = r.profile;
    let self = null;
    try {
      const sess = await ensureDeviceSession(profile);
      if (sess) {
        const res = await apiAsDevice(profile, 'GET', '/api/grants/self', { sess });
        self = res.data;
      }
    } catch {
      // 没有设备身份就看不了自己的授权，不影响列出 Token 视角
    }
    out.push({ profile: profile.name, label: profile.label, baseUrl: profile.baseUrl, self });
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profiles: out }, null, 2));
    return 0;
  }
  for (const p of out) {
    console.log(`\n【${p.label}】${p.baseUrl}  强制模式=${p.self?.enforce || 'off'}`);
    if (!p.self) {
      console.log('  （本机没有设备身份，看不到授权；可 ad.mjs login --device 绑定）');
      continue;
    }
    for (const g of p.self.outgoing || []) {
      console.log(`  → 我能操作 ${g.targetLabel}：${g.scopes.join('+')}  ${g.active ? fmtRemaining(g.remainingSec) : g.status}`);
    }
    for (const g of p.self.incoming || []) {
      console.log(`  ← ${g.granteeLabel} 能操作我：${g.scopes.join('+')}  ${g.active ? fmtRemaining(g.remainingSec) : g.status}`);
    }
    for (const q of p.self.pendingMine || []) {
      console.log(`  ⏳ 待审批 ${q.targetLabel}：${q.scopes.join('+')}（grant wait ${q.requestId}）`);
    }
    if (!(p.self.outgoing || []).length && !(p.self.incoming || []).length && !(p.self.pendingMine || []).length) {
      console.log('  （没有任何授权）');
    }
  }
  return 0;
}

async function cmdGrantRevoke(ctx) {
  const grantId = ctx.positionals[1];
  if (!grantId) throw new CliError('用法: ad.mjs grant revoke <grantId>', 'E_USAGE');
  const results = await probeProfiles(ctx);
  for (const r of results.filter((x) => x.ok)) {
    // 优先用设备身份（授权方 / 目标机主人）；没有设备身份就用 Token（管理员）
    const sess = await ensureDeviceSession(r.profile).catch(() => null);
    try {
      const res = sess
        ? await apiAsDevice(r.profile, 'DELETE', `/api/grants/${encodeURIComponent(grantId)}`, { sess })
        : await api(r.profile, 'DELETE', `/api/grants/${encodeURIComponent(grantId)}`);
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, ...res.data }, null, 2));
      else console.log(`✅ 已吊销 ${grantId}（环境：${r.profile.label}）`);
      return 0;
    } catch (err) {
      if (err.code === 'E_NOFILE') continue;
      throw err;
    }
  }
  throw new CliError(`没找到这条授权：${grantId}`, 'E_NOFILE');
}

async function cmdGrantPending(ctx) {
  const results = await probeProfiles(ctx);
  const rows = [];
  for (const r of results.filter((x) => x.ok)) {
    try {
      const res = await api(r.profile, 'GET', '/api/grants');
      rows.push({ profile: r.profile.name, label: r.profile.label, requests: res.data?.requests || [] });
    } catch {
      // 非管理员看不到，忽略
    }
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profiles: rows }, null, 2));
    return 0;
  }
  const all = rows.flatMap((r) => r.requests.map((q) => ({ ...q, env: r.label })));
  if (!all.length) {
    console.log('没有待审批的授权申请');
    return 0;
  }
  for (const q of all) {
    console.log(`[${q.env}] ${q.granteeLabel} → ${q.targetLabel}  动作=${q.scopes.join('+')}  天数=${q.days}`);
    console.log(`    校验码 ${q.code6}  理由：${q.reason}`);
    console.log(`    批准：ad.mjs grant approve ${q.requestId} --days ${q.days}    拒绝：ad.mjs grant deny ${q.requestId} --note "..."`);
  }
  return 0;
}

async function cmdGrantDecide(ctx, action) {
  const requestId = ctx.positionals[1];
  if (!requestId) throw new CliError(`用法: ad.mjs grant ${action} <requestId>${action === 'approve' ? ' [--days 3]' : ' --note "理由"'}`, 'E_USAGE');
  const results = await probeProfiles(ctx);
  for (const r of results.filter((x) => x.ok)) {
    try {
      const body = { action };
      if (action === 'approve') {
        if (ctx.flags.days) body.days = Number(ctx.flags.days);
        if (ctx.flags.scopes) body.scopes = parseScopes(ctx.flags.scopes);
      } else {
        body.note = String(ctx.flags.note || '').trim();
        if (!body.note) throw new CliError('拒绝必须带 --note "理由"', 'E_USAGE');
      }
      const res = await api(r.profile, 'POST', `/api/grants/${encodeURIComponent(requestId)}/decide`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, ...res.data }, null, 2));
      else console.log(action === 'approve' ? `✅ 已批准（grantId=${res.data?.grantId || ''}）` : '✅ 已拒绝');
      return 0;
    } catch (err) {
      if (err.code === 'E_NOFILE') continue;
      throw err;
    }
  }
  throw new CliError(`没找到这条申请：${requestId}`, 'E_NOFILE');
}

async function cmdGrant(ctx) {
  const sub = ctx.positionals[0];
  ctx.positionals = ['grant', ...ctx.positionals.slice(1)];
  switch (sub) {
    case 'request': return cmdGrantRequest(ctx);
    case 'wait': return cmdGrantWait(ctx);
    case 'list': return cmdGrantList(ctx);
    case 'revoke': return cmdGrantRevoke(ctx);
    case 'pending': return cmdGrantPending(ctx);
    case 'approve': return cmdGrantDecide(ctx, 'approve');
    case 'deny': return cmdGrantDecide(ctx, 'deny');
    default:
      throw new CliError(
        '用法: ad.mjs grant <request|wait|list|revoke|pending|approve|deny> ...\n' +
          '  request <设备...> --reason "为什么要用" [--scopes read,exec] [--days 3] [--wait]\n' +
          '  wait [requestId] [--timeout 600000]\n' +
          '  list | revoke <grantId> | pending | approve <requestId> --days 3 | deny <requestId> --note "..."',
        'E_USAGE'
      );
  }
}

// ---------------------------------------------------------------- token（AI/CLI 凭证，2026-12-09）
//
// 目标：agent 使用便捷 —— 任何一台设备都能申请，主人批一次，当即生效。
// 所以 `token request` 获批后会直接把凭证明文写进本机 profile（token 字段），
// 不需要人再复制粘贴安装命令；同时给出可选的 Skill 一键安装命令。

function saveTokenRequest(profile, requestId, data) {
  const store = readGrantStore();
  store.tokenRequests = store.tokenRequests || {};
  store.tokenRequests[requestId] = {
    profile: profile.name,
    baseUrl: profile.baseUrl,
    pollSecret: data.pollSecret,
    scopes: data.scopes,
    days: data.days,
    createdAt: Date.now(),
  };
  writeGrantStore(store);
}

function dropTokenRequest(requestId) {
  const store = readGrantStore();
  if (store.tokenRequests && store.tokenRequests[requestId]) {
    delete store.tokenRequests[requestId];
    writeGrantStore(store);
  }
}

/** 把签发的凭证写进本机配置：这就是「获批即可用」的实现 */
function applyToken(cfgPath, profile, plaintext) {
  // 先把内存里的 profile 同步上，本次进程内后续命令立刻生效
  profile.token = plaintext;
  try {
    updateClientConfig(cfgPath, profile.name, { token: plaintext });
    return true;
  } catch {
    return false;
  }
}

async function cmdTokenRequest(ctx) {
  const reason = String(ctx.flags.reason || '').trim();
  if (!reason) throw new CliError('申请必须带 --reason（主人要据此判断）', 'E_USAGE');
  const scopes = parseScopes(ctx.flags.scopes, ['read', 'transfer', 'exec']);
  const days = Number(ctx.flags.days || 0) || undefined;

  const results = await probeProfiles(ctx);
  for (const r of results.filter((x) => x.ok)) {
    const profile = r.profile;
    const session = await ensureDeviceSession(profile).catch(() => null);
    if (!session) {
      // 没有设备身份：先告知真正的出路，不要让人去猜
      throw new CliError(
        [
          '这台机器还没有设备身份，无法申请 AI/CLI 凭证。',
          '解决方式（任选一）：',
          '  1) 装本机组件：在浏览器打开服务端网页，把生成的一键安装包发给这台电脑',
          '  2) 在门禁页点「申请加入」，主人同意后这台机器就有身份了',
        ].join('\n'),
        'E_NO_DEVICE'
      );
    }
    const res = await apiAsDevice(profile, 'POST', '/api/tokens/requests', {
      sess: session,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopes, days, reason }),
    });
    saveTokenRequest(profile, res.requestId, res);

    const wantWait = ctx.flags.wait === true && !ctx.flags.noWait;
    if (!ctx.flags.json) {
      console.log(`已申请 AI/CLI 凭证：${scopes.join('+')}${days ? `  ${days} 天` : ''}`);
      console.log(`校验码 ${res.code6} —— 等主人批准（手机网页上也能批）。`);
    }
    if (!wantWait) {
      if (ctx.flags.json) {
        // D-01：待批不是失败——JSON 模式 exit 0，用 status:'pending' 区分
        console.log(JSON.stringify({ ok: true, status: 'pending', requestId: res.requestId, code6: res.code6, scopes, days }, null, 2));
        return 0;
      }
      console.log(`继续等结果：ad.mjs token wait ${res.requestId}`);
      return 2;
    }
    const timeoutMs = Number(ctx.flags.timeout) > 0 ? Number(ctx.flags.timeout) : 600000;
    return waitForToken(ctx, profile, [res.requestId], { timeoutMs, quiet: !!ctx.flags.json, cfgPath: ctx.cfgPath });
  }
  throw new CliError('所有环境都连不上', 'E_OFFLINE');
}

async function waitForToken(ctx, profile, requestIds, { timeoutMs = 600000, quiet = false, cfgPath = '' } = {}) {
  const store = readGrantStore();
  const reqs = store.tokenRequests || {};
  const entries = requestIds.map((id) => ({ id, meta: reqs[id] })).filter((e) => e.meta && e.meta.pollSecret);
  if (!entries.length) {
    throw new CliError('找不到这些申请的 pollSecret（可能是在另一台机器申请的）；请让主人直接批准，或重新申请', 'E_NOTFOUND');
  }
  const deadline = Date.now() + timeoutMs;
  if (!quiet) console.log(`等待审批中…（最多 ${Math.round(timeoutMs / 1000)} 秒，Ctrl+C 取消）`);

  let approvedData = null;
  let rejected = null;
  while (Date.now() < deadline) {
    let allDone = true;
    for (const e of entries) {
      const res = await request(
        profile,
        'GET',
        `/api/tokens/requests/${encodeURIComponent(e.id)}/status?secret=${encodeURIComponent(e.meta.pollSecret)}`,
        { token: null, cookie: null }
      ).catch(() => null);
      const st = res?.json;
      if (!st || !st.ok) {
        allDone = false;
        continue;
      }
      if (st.status === 'approved') {
        approvedData = st;
        dropTokenRequest(e.id);
      } else if (st.status === 'rejected') {
        rejected = st;
        dropTokenRequest(e.id);
      } else if (st.status === 'withdrawn') {
        rejected = { note: '申请已过期（主人未处理）' };
        dropTokenRequest(e.id);
      } else {
        allDone = false;
      }
    }
    if (allDone) break;
    await sleep(2000);
  }

  if (rejected) {
    if (ctx.flags.json) console.log(JSON.stringify({ ok: false, status: 'rejected', note: rejected.note || '' }, null, 2));
    else console.log(`❌ 被拒绝：${rejected.note || '（无理由）'}`);
    return 3;
  }

  if (!approvedData) {
    if (ctx.flags.json) console.log(JSON.stringify({ ok: false, status: 'pending' }, null, 2));
    else console.log('⏳ 还没批下来；稍后用 ad.mjs token wait 继续等');
    return 4;
  }

  // 已获批：把凭证写进本机配置，立刻可用
  const plaintext = approvedData.tokenPlaintext || '';
  const wrote = plaintext ? applyToken(cfgPath || ctx.cfgPath, profile, plaintext) : false;
  const install = approvedData.install || null;

  if (ctx.flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          status: 'approved',
          token: approvedData.token || null,
          // 明文只在本次交付（服务端不存）
          tokenPlaintext: plaintext || undefined,
          configUpdated: wrote,
          install: install || undefined,
        },
        null,
        2
      )
    );
    return 0;
  }
  console.log(`✅ 凭证已获批：${approvedData.token?.name || ''}（${(approvedData.token?.scopes || []).join('+')}）`);
  if (wrote) console.log(`   已写入本机配置，现在就能直接用了。`);
  else if (plaintext) console.log(`   写配置失败，手动填：~/.anydoor/config.json 里 profile 的 token = ${plaintext}`);
  if (install?.shOneLiner) {
    console.log('');
    console.log('想让 Claude/Codex 直接调用（可选，装 Skill）:');
    console.log(`  ${process.platform === 'win32' ? install.psOneLiner : install.shOneLiner}`);
  }
  return 0;
}

async function cmdTokenWait(ctx) {
  const first = ctx.positionals[1];
  const store = readGrantStore();
  const reqs = store.tokenRequests || {};
  const ids = first ? [first] : Object.keys(reqs);
  if (!ids.length) throw new CliError('没有待审批的凭证申请（可用 token request 发起）', 'E_NOTFOUND');
  const meta = reqs[ids[0]];
  const profile = ctx.profiles.find((p) => p.name === meta?.profile) || ctx.profiles.find((p) => p.baseUrl === meta?.baseUrl) || null;
  if (!profile) throw new CliError(`这条申请属于另一个环境（${meta?.baseUrl || '未知'}），请用 --config 指定对应配置`, 'E_USAGE');
  const timeoutMs = Number(ctx.flags.timeout) > 0 ? Number(ctx.flags.timeout) : 600000;
  return waitForToken(ctx, profile, ids, { timeoutMs, quiet: !!ctx.flags.json, cfgPath: ctx.cfgPath });
}

async function cmdTokenList(ctx) {
  // --all：主人看全局台账（含别人设备名下的凭证），与服务端 GET /api/tokens 对齐
  if (ctx.flags.all) {
    const results = await probeProfiles(ctx);
    const reachable = results.filter((r) => r.ok);
    if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
    for (const r of reachable) {
      let res = null;
      try {
        res = await api(r.profile, 'GET', '/api/tokens');
      } catch (err) {
        if (err.code === 'E_DENY' || err.code === 'E_AUTH') continue;
        throw err;
      }
      if (ctx.flags.json) {
        console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
        return 0;
      }
      console.log(`\n【${r.profile.label}】凭证台账（${res.tokens?.length || 0}）`);
      for (const t of res.tokens || []) {
        const st = t.status === 'active' ? '有效' : t.status === 'expired' ? '已到期' : '已吊销';
        const exp = t.expiresAt ? new Date(t.expiresAt).toLocaleDateString('zh-CN') : '长期';
        const bind = t.boundDeviceId ? ` 绑定 ${t.boundDeviceId}` : '';
        console.log(`  🔑 ${t.name}  ${(t.scopes || []).join('+')}  ${st}  到期 ${exp}${bind}`);
      }
      for (const q of res.requests || []) {
        console.log(`  ⏳ 待审批：${q.deviceLabel || q.deviceId || ''} ${(q.scopes || []).join('+')} · ${q.days} 天 · 校验码 ${q.code6}`);
      }
      return 0;
    }
    throw new CliError('没有主人权限的环境，看不了全局台账', 'E_DENY');
  }

  const results = await probeProfiles(ctx);
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  const out = [];
  for (const r of reachable) {
    const profile = r.profile;
    let self = null;
    try {
      const sess = await ensureDeviceSession(profile);
      if (sess) self = await apiAsDevice(profile, 'GET', '/api/tokens/self', { sess });
    } catch {
      /* 没有设备身份：忽略 */
    }
    out.push({ profile: profile.name, label: profile.label, baseUrl: profile.baseUrl, self });
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profiles: out }, null, 2));
    return 0;
  }
  for (const p of out) {
    console.log(`\n【${p.label}】${p.baseUrl}`);
    if (!p.self) {
      console.log('  （没有设备身份，看不到凭证；先装本机组件或在门禁页申请加入）');
      continue;
    }
    const tokens = p.self.tokens || [];
    const reqs = p.self.requests || [];
    for (const t of tokens) {
      const st = t.status === 'active' ? '有效' : t.status === 'expired' ? '已到期' : '已吊销';
      const exp = t.expiresAt ? new Date(t.expiresAt).toLocaleDateString('zh-CN') : '长期';
      console.log(`  🔑 ${t.name}  ${(t.scopes || []).join('+')}  ${st}  到期 ${exp}`);
    }
    for (const q of reqs) {
      console.log(`  ⏳ 待审批：${(q.scopes || []).join('+')} · ${q.days} 天 · 校验码 ${q.code6}（token wait ${q.requestId}）`);
    }
    if (!tokens.length && !reqs.length) console.log('  （没有凭证，也没有待审批申请）');
  }
  return 0;
}

async function cmdTokenRevoke(ctx) {
  const name = ctx.positionals[1];
  if (!name) throw new CliError('用法: ad.mjs token revoke <name>（名字见 token list）', 'E_USAGE');
  const results = await probeProfiles(ctx);
  for (const r of results.filter((x) => x.ok)) {
    const sess = await ensureDeviceSession(r.profile).catch(() => null);
    try {
      const res = sess
        ? await apiAsDevice(r.profile, 'DELETE', `/api/tokens/${encodeURIComponent(name)}`, { sess })
        : await api(r.profile, 'DELETE', `/api/tokens/${encodeURIComponent(name)}`);
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      else console.log(`✅ 已吊销凭证 ${name}（环境：${r.profile.label}）`);
      return 0;
    } catch (err) {
      if (err.code === 'E_NOFILE') continue;
      throw err;
    }
  }
  throw new CliError(`没找到这张凭证：${name}`, 'E_NOFILE');
}

async function cmdTokenPending(ctx) {
  const results = await probeProfiles(ctx);
  const rows = [];
  for (const r of results.filter((x) => x.ok)) {
    try {
      const res = await api(r.profile, 'GET', '/api/tokens/requests/pending');
      rows.push({ profile: r.profile.name, label: r.profile.label, requests: res.requests || [] });
    } catch {
      // 非主人看不到，忽略
    }
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profiles: rows }, null, 2));
    return 0;
  }
  const all = rows.flatMap((r) => r.requests.map((q) => ({ ...q, env: r.label })));
  if (!all.length) {
    console.log('没有待审批的凭证申请');
    return 0;
  }
  for (const q of all) {
    console.log(`[${q.env}] ${q.deviceLabel} 申请 AI/CLI：${(q.scopes || []).join('+')} · ${q.days} 天`);
    console.log(`    校验码 ${q.code6}  理由：${q.reason}`);
    console.log(`    批准：ad.mjs token approve ${q.requestId} --days ${q.days}    拒绝：ad.mjs token deny ${q.requestId} --note "..."`);
  }
  return 0;
}

async function cmdTokenDecide(ctx, action) {
  const requestId = ctx.positionals[1];
  if (!requestId) throw new CliError(`用法: ad.mjs token ${action} <requestId>${action === 'approve' ? ' [--days N]' : ' --note "理由"'}`, 'E_USAGE');
  const results = await probeProfiles(ctx);
  for (const r of results.filter((x) => x.ok)) {
    try {
      const body = { action };
      if (action === 'approve') {
        if (ctx.flags.days) body.days = Number(ctx.flags.days);
        if (ctx.flags.scopes) body.scopes = parseScopes(ctx.flags.scopes);
      } else {
        body.note = String(ctx.flags.note || '').trim();
        if (!body.note) throw new CliError('拒绝必须带 --note "理由"', 'E_USAGE');
      }
      const res = await api(r.profile, 'POST', `/api/tokens/requests/${encodeURIComponent(requestId)}/decide`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      else if (action === 'approve') {
        console.log(`✅ 已批准「${res.deviceLabel || res.deviceId || ''}」的凭证（${res.token?.name || ''}，${(res.token?.scopes || []).join('+')}）`);
        console.log('   对方重跑 token wait（或刷新网页）即可拿到安装命令。');
      } else console.log('✅ 已拒绝');
      return 0;
    } catch (err) {
      if (err.code === 'E_NOFILE') continue;
      throw err;
    }
  }
  throw new CliError(`没找到这条申请：${requestId}`, 'E_NOFILE');
}

async function cmdToken(ctx) {
  const sub = ctx.positionals[0];
  ctx.positionals = ['token', ...ctx.positionals.slice(1)];
  switch (sub) {
    case 'request': return cmdTokenRequest(ctx);
    case 'wait': return cmdTokenWait(ctx);
    case 'list': return cmdTokenList(ctx);
    case 'revoke': return cmdTokenRevoke(ctx);
    case 'pending': return cmdTokenPending(ctx);
    case 'approve': return cmdTokenDecide(ctx, 'approve');
    case 'deny': return cmdTokenDecide(ctx, 'deny');
    case 'issue': return cmdTokenIssue(ctx);
    default:
      throw new CliError(
        '用法: ad.mjs token <request|wait|list|revoke|pending|approve|deny|issue> ...\n' +
          '  request --reason "为什么要用" [--scopes read,transfer,exec] [--days 30] [--wait]\n' +
          '  wait [requestId] | list [--all] | revoke <name>\n' +
          '  pending | approve <requestId> --days 30 | deny <requestId> --note "..."\n' +
          '  issue [--name <名字>] [--scopes ...] [--device <dev>]    主人：直接签发（不经审批）',
        'E_USAGE'
      );
  }
}

/** 主人直接签发凭证（不经审批流，用于 CI/服务账号）；与服务端 POST /api/tokens 对齐 */
async function cmdTokenIssue(ctx) {
  const scopes = parseScopes(ctx.flags.scopes, ['read', 'transfer', 'exec']);
  const name = String(ctx.flags.name || '').trim() || `cli-${crypto.randomBytes(3).toString('hex')}`;
  let boundDeviceId = '';
  if (ctx.flags.device || ctx.positionals[1]) {
    const hit = await resolveDeviceAny(ctx, ctx.flags.device || ctx.positionals[1]);
    boundDeviceId = hit.device.deviceId;
  }
  const results = await probeProfiles(ctx);
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  for (const r of reachable) {
    try {
      const res = await api(r.profile, 'POST', '/api/tokens', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, scopes, boundDeviceId }),
      });
      if (ctx.flags.json) {
        console.log(JSON.stringify({ ok: true, profile: r.profile.name, token: res.token, tokenPlaintext: res.tokenPlaintext, installPageUrl: res.installPageUrl }, null, 2));
      } else {
        console.log(`✅ 已签发凭证「${res.token?.name}」（${(res.token?.scopes || []).join('+')}）环境：${r.profile.label}`);
        console.log(`   令牌（只显示这一次，服务端只存哈希）：${res.tokenPlaintext}`);
        if (boundDeviceId) console.log(`   已绑定设备：${boundDeviceId}`);
        console.log(`   安装页（15 分钟有效）：${r.profile.baseUrl}${res.installPageUrl}`);
      }
      return 0;
    } catch (err) {
      if (err.code === 'E_DENY' || err.code === 'E_AUTH') continue;
      throw err;
    }
  }
  throw new CliError('没有主人权限的环境，签发被拒（审批类/签发类操作只留在人手里）', 'E_DENY');
}

// ---------------------------------------------------------------- 身份：login / whoami / device

function updateClientConfig(cfgPath, profileName, patch) {
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (raw.profiles && typeof raw.profiles === 'object') {
    const name = profileName || raw.defaultProfile || Object.keys(raw.profiles)[0];
    raw.profiles[name] = { ...(raw.profiles[name] || {}), ...patch };
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2), { encoding: 'utf8', mode: 0o600 });
    return name;
  }
  Object.assign(raw, patch);
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2), { encoding: 'utf8', mode: 0o600 });
  return 'default';
}

async function cmdLogin(ctx) {
  if (ctx.flags.master) return masterLogin(ctx);
  if (ctx.flags.ipClaim) return ipClaimLogin(ctx);
  if (ctx.flags.ssh) return sshLogin(ctx);
  if (ctx.flags.logout) return masterLogout(ctx);
  const deviceId = String(ctx.flags.device || '').trim();
  const deviceToken = String(ctx.flags.deviceToken || '').trim();
  if (!deviceId || !deviceToken) {
    throw new CliError('用法: ad.mjs login --device <deviceId> --device-token <token> [--profile <name>]', 'E_USAGE');
  }
  const profile = ctx.flags.profile
    ? ctx.profiles.find((p) => p.name === ctx.flags.profile)
    : ctx.profiles.find((p) => p.name === ctx.defaultProfile) || ctx.profiles[0];
  if (!profile) throw new CliError(`未找到 Profile: ${ctx.flags.profile || ctx.defaultProfile}`, 'E_USAGE');

  // 写入前先验一次，避免把错的令牌写进配置
  const probe = { ...profile, deviceId, deviceToken };
  const ok = await deviceTokenSession(probe);
  if (!ok) throw new CliError('设备令牌校验失败（deviceId 或 token 不对）', 'E_AUTH');
  const savedName = updateClientConfig(ctx.cfgPath, profile.name, { deviceId, deviceToken });
  deviceSessions.set(profile.name, ok.cookie);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: savedName, deviceId, label: ok.label, configPath: ctx.cfgPath }, null, 2));
  } else {
    console.log(`✅ 已绑定设备身份「${ok.label || deviceId}」到环境 ${savedName}`);
    console.log(`   配置：${ctx.cfgPath}（权限为本地文件 0600，已写入设备令牌）`);
  }
  return 0;
}

/** 主口令登录（个人模式）：把人（主人）会话 Cookie 存进本机配置，之后的 ownerGuard 类命令能用
 *  —— 审批/签发/全局台账这些「只留给人」的操作，人在这台机器上登录一次就能在 CLI 里办。
 *  口令只在本进程内存里用一次，绝不落盘；落盘的是有效期 365 天的会话 Cookie。 */
async function masterLogin(ctx) {
  const passphrase = String(ctx.flags.passphrase || ctx.flags.secret || process.env.ANYDOOR_MASTER || process.env.LOCALLINK_MASTER || '').trim();
  if (!passphrase) {
    throw new CliError(
      '用法: login --master --passphrase "个人主口令" [--profile <name>]\n' +
        '  口令只在本进程内存里用一次，不落盘；落盘的是主人会话 Cookie（365 天，配置文件 0600）。\n' +
        '  也可用环境变量 ANYDOOR_MASTER（旧名 LOCALLINK_MASTER）传口令，避免出现在 shell 历史里。',
      'E_USAGE'
    );
  }
  const profile = pickProfile(ctx);
  const res = await request(profile, 'POST', '/api/auth/master-login', {
    token: null,
    cookie: null,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase }),
  });
  const cookie = ((res.headers['set-cookie'] || [])[0] || '').split(';')[0];
  if (res.status !== 200 || !cookie) {
    throw new CliError(res.json?.msg || `主口令登录失败 HTTP ${res.status}`, res.json?.code || 'E_AUTH');
  }
  const savedName = updateClientConfig(ctx.cfgPath, profile.name, {
    session: { cookie, actor: res.json?.actor || 'owner', savedAt: Date.now(), maxAgeSec: res.json?.maxAgeSec || 0 },
  });
  localSessions.set(profile.name, cookie);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: savedName, actor: res.json?.actor, isMaster: !!res.json?.isMaster, scopes: res.json?.scopes || [], configPath: ctx.cfgPath }, null, 2));
  } else {
    console.log(`✅ 已以主人身份登录环境 ${savedName}（${res.json?.actor || 'owner'}，scopes=${(res.json?.scopes || []).join(',')}）`);
    console.log(`   会话已写入 ${ctx.cfgPath}（0600）。审批/签发/全局台账类命令现在可用；用完可 login --logout。`);
  }
  return 0;
}

async function masterLogout(ctx) {
  const profile = pickProfile(ctx);
  const cookie = profile.session?.cookie;
  if (!cookie) throw new CliError('这个环境没有保存主人会话（本来就不是以主人身份登录）', 'E_USAGE');
  await request(profile, 'POST', '/api/auth/logout', {
    token: null,
    cookie,
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => null);
  try {
    const raw = JSON.parse(fs.readFileSync(ctx.cfgPath, 'utf8'));
    if (raw.profiles?.[profile.name]) delete raw.profiles[profile.name].session;
    fs.writeFileSync(ctx.cfgPath, JSON.stringify(raw, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 配置文件写不动也不影响服务端会话已登出
  }
  localSessions.delete(profile.name);
  deviceSessions.delete(profile.name);
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: profile.name, loggedOut: true }, null, 2));
  else console.log(`✅ 已登出主人会话（环境 ${profile.label}），配置里的会话 Cookie 已删除`);
  return 0;
}

/** 本机 IP 认领（lan/personal 通用）：和网页「本机连服即自动管理员」同一机制。
 *  服务端只认「此刻在线且与请求同 IP」的设备，离线设备/跨机器均不可认领。 */
async function ipClaimLogin(ctx) {
  const profile = pickProfile(ctx);
  let data;
  try {
    const res = await api(profile, 'GET', '/api/auth/ip-claim');
    data = res.data || {};
  } catch (err) {
    if (err.code === 'E_DENY') throw new CliError('本机 IP 认领未开启（个人模式默认开启，局域网模式需服务端 auth.ipClaim.enabled: true）', 'E_DENY');
    throw err;
  }
  if (!data.enabled)
    throw new CliError('本机 IP 认领未开启（个人模式默认开启，局域网模式需服务端 auth.ipClaim.enabled: true）', 'E_DENY');
  const candidates = data.candidates || [];
  if (!candidates.length)
    throw new CliError(
      '这台电脑没有「此刻在线、且与本 CLI 同 IP」的本机组件候选；\n先装本机组件（device install 生成安装包），或改用 login --master / login --ssh',
      'E_NOFILE'
    );
  let chosen = null;
  if (ctx.flags.device) chosen = candidates.find((c) => c.deviceId === ctx.flags.device || c.label === ctx.flags.device);
  else if (candidates.length === 1) chosen = candidates[0];
  if (!chosen) {
    throw new CliError(
      `本机 IP 下有 ${candidates.length} 台候选，请加 --device 明确指定：\n` +
        candidates.map((c) => `  - ${c.label || c.deviceId} (${c.deviceId})`).join('\n'),
      'E_AMBIGUOUS'
    );
  }
  const r = await request(profile, 'POST', '/api/auth/ip-claim', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: chosen.deviceId }),
  });
  const setCookie = (r.headers['set-cookie'] || [])[0] || '';
  const cookie = setCookie.split(';')[0];
  if (r.status !== 200 || !cookie) {
    throw new CliError(r.json?.msg || `认领失败 HTTP ${r.status}`, r.json?.code || 'E_AUTH');
  }
  const savedName = updateClientConfig(ctx.cfgPath, profile.name, {
    session: { cookie, actor: r.json?.actor || 'device', savedAt: Date.now(), maxAgeSec: r.json?.maxAgeSec || 0, via: 'ip-claim' },
  });
  localSessions.set(profile.name, cookie);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: savedName, actor: r.json?.actor, deviceId: r.json?.deviceId, label: r.json?.label, loginMode: r.json?.loginMode }, null, 2));
  } else {
    console.log(`✅ 已认领本机设备「${r.json?.label || chosen.label}」（环境 ${savedName}，会话已写入配置）`);
    console.log(`   本机组件＝管理员：审批/签发类命令现在可用；用完可 login --logout。`);
  }
  return 0;
}

/** SSH 终端核销认领管理员：适合「人 SSH 在服务器上」的场景，无需主口令。
 *  流程与服务端 2026-12-09 设计一致：CLI 拿挑战码 → 人在服务器终端跑核销命令 → CLI 轮询领 Cookie。 */
async function sshLogin(ctx) {
  const profile = pickProfile(ctx);
  const ch = await request(profile, 'POST', '/api/auth/ssh-challenge', {
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (ch.status !== 200 || !ch.json?.ok) {
    throw new CliError(ch.json?.msg || `SSH 认领不可用 HTTP ${ch.status}`, ch.json?.code || 'E_AUTH');
  }
  const { challengeId, code, expiresAt, command } = ch.json;
  if (!ctx.flags.json) {
    console.log('请在服务器终端（SSH 进去后）执行下面这条命令核销：');
    console.log(`  ${command}`);
    console.log(`（校验码 ${code}，${Math.round((expiresAt - Date.now()) / 1000)} 秒内有效）`);
  } else {
    process.stderr.write(`请在服务器终端执行：${command}\n（校验码 ${code}）\n`);
  }
  while (Date.now() < expiresAt) {
    const r = await request(profile, 'POST', '/api/auth/ssh-claim', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId }),
    });
    const j = r.json || {};
    if (r.status === 200 && j.ok && j.status === 'approved') {
      const setCookie = (r.headers['set-cookie'] || [])[0] || '';
      const cookie = setCookie.split(';')[0];
      if (!cookie) throw new CliError('核销成功但没拿到会话 Cookie', 'E_PROTOCOL');
      const savedName = updateClientConfig(ctx.cfgPath, profile.name, {
        session: { cookie, actor: j.actor || 'admin', savedAt: Date.now(), maxAgeSec: j.maxAgeSec || 0, via: 'ssh' },
      });
      localSessions.set(profile.name, cookie);
      if (ctx.flags.json) {
        console.log(JSON.stringify({ ok: true, profile: savedName, actor: j.actor, scopes: j.scopes || [], maxAgeSec: j.maxAgeSec }, null, 2));
      } else {
        console.log(`✅ 已认领管理员身份（${j.actor}，会话已写入环境 ${savedName}）`);
        console.log(`   审批/签发/全局台账类命令现在可用；用完可 login --logout。`);
      }
      return 0;
    }
    if (r.status !== 200) {
      throw new CliError(j.msg || `HTTP ${r.status}`, j.code || 'E_AUTH');
    }
    await sleep(1500);
  }
  throw new CliError('校验码已过期（120 秒内没在服务器终端核销）；重新跑一次 login --ssh', 'E_EXPIRED');
}

/** 命令作用于哪个环境：--profile > defaultProfile > 第一个 */
function pickProfile(ctx) {
  const profile = ctx.flags.profile
    ? ctx.profiles.find((p) => p.name === ctx.flags.profile)
    : ctx.profiles.find((p) => p.name === ctx.defaultProfile) || ctx.profiles[0];
  if (!profile) throw new CliError(`未找到 Profile: ${ctx.flags.profile || ctx.defaultProfile}`, 'E_USAGE');
  return profile;
}

async function cmdWhoami(ctx) {  const results = await probeProfiles(ctx);
  const rows = [];
  for (const r of results.filter((x) => x.ok)) {
    const me = (await request(r.profile, 'GET', '/api/auth/me').catch(() => null))?.json || {};
    const dev = await ensureDeviceSession(r.profile).catch(() => null);
    rows.push({
      profile: r.profile.name,
      label: r.profile.label,
      baseUrl: r.profile.baseUrl,
      actor: me.actor || null,
      loginMode: me.loginMode || null,
      deviceId: dev?.deviceId || me.deviceId || null,
      deviceLabel: dev?.label || me.deviceLabel || '',
      scopes: me.scopes || [],
      grants: me.grants || null,
    });
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profiles: rows }, null, 2));
    return 0;
  }
  for (const r of rows) {
    console.log(`【${r.label}】${r.baseUrl}`);
    console.log(`  请求身份：${r.actor || '未认证'}（${r.loginMode || '-'}）  scopes=${(r.scopes || []).join(',') || '-'}`);
    console.log(`  设备身份：${r.deviceId ? `${r.deviceLabel || r.deviceId} (${r.deviceId})` : '无（申请授权前需绑定）'}`);
    const g = r.grants || {};
    console.log(`  授权：强制模式=${g.enforce || 'off'}  我能操作=${g.outgoingCount || 0}  能操作我=${g.incomingCount || 0}  待审批=${g.pendingCount || 0}`);
  }
  return 0;
}

async function cmdDevice(ctx) {
  // 与 cmdGrant 同一套子命令解包：positionals[0] 是子命令，之后整体前移，
  // 这样下面的 positionals[1] 就永远是「第一个参数」。历史 bug：以前读 positionals[1]，
  // 于是 `device provision/rotate` 永远落到用法分支、根本跑不起来。
  const sub = ctx.positionals[0];
  ctx.positionals = ['device', ...ctx.positionals.slice(1)];
  if (sub === 'provision') {
    if (!ctx.flags.agentless) {
      throw new CliError(
        'CLI 只负责签发「无代理身份」：加 --agentless。装真 Agent 请走网页一键安装包。',
        'E_USAGE'
      );
    }
    const results = await probeProfiles(ctx);
    for (const r of results.filter((x) => x.ok)) {
      const res = await api(r.profile, 'POST', '/api/devices/provision', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: ctx.flags.device || ctx.flags.label || ctx.positionals[1] || '', agentless: true }),
      });
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
      else {
        console.log(`✅ 已签发无代理设备身份：${res.label}（${res.deviceId}）`);
        console.log(`   在目标机器上执行：`);
        console.log(`   ad.mjs login --device ${res.deviceId} --device-token ${res.deviceToken}`);
        console.log(`   ⚠️ 令牌只显示这一次，请立刻保存。`);
      }
      return 0;
    }
    throw new CliError('所有环境都连不上', 'E_OFFLINE');
  }
  if (sub === 'rotate') {
    const deviceId = ctx.positionals[1];
    if (!deviceId) throw new CliError('用法: ad.mjs device rotate <deviceId>', 'E_USAGE');
    const results = await probeProfiles(ctx);
    for (const r of results.filter((x) => x.ok)) {
      const res = await api(r.profile, 'POST', `/api/devices/${encodeURIComponent(deviceId)}/rotate-token`, {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (ctx.flags.json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      else {
        console.log(`✅ 已轮换令牌：${res.label || deviceId}`);
        console.log(`   新令牌（只显示这一次）：${res.deviceToken}`);
        console.log(`   旧令牌与旧会话已立即失效。`);
      }
      return 0;
    }
    throw new CliError('所有环境都连不上', 'E_OFFLINE');
  }
  // 生成「带 Agent 的安装包」链接（网页「➕ 添加设备」同一个接口），装真 Agent 用这个；
  // 只签发身份不装程序请用 device provision --agentless。
  if (sub === 'install') {
    const label = String(ctx.flags.label || ctx.flags.device || ctx.positionals[1] || '').trim();
    const results = await probeProfiles(ctx);
    const reachable = results.filter((r) => r.ok);
    if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
    for (const r of reachable) {
      const res = await api(r.profile, 'POST', '/api/devices/provision', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      });
      if (ctx.flags.json) {
        console.log(JSON.stringify({ ok: true, profile: r.profile.name, ...res }, null, 2));
        return 0;
      }
      console.log(`✅ 已生成安装包：${res.label}（${res.deviceId}）环境：${r.profile.label}`);
      console.log(`   15 分钟内有效，把下面任一条发给目标电脑执行：`);
      console.log(`   ${res.psOneLiner}`);
      console.log(`   安装页：${res.installPageUrl}`);
      console.log(`   单文件安装器：${res.installPageUrl.replace(/\/install\/[^/]+$/, '')}${res.cmdDownloadUrl}`);
      console.log(`   离线 zip：${res.installPageUrl.replace(/\/install\/[^/]+$/, '')}${res.zipDownloadUrl}`);
      return 0;
    }
  }

  if (sub === 'rm') {
    const hit = await resolveDeviceAny(ctx, ctx.positionals[1] || ctx.flags.device);
    requireYes(ctx, `移除设备记录 ${hit.device.label}`);
    const res = await api(hit.profile, 'DELETE', `/api/devices/${encodeURIComponent(hit.device.deviceId)}`, {
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
    else console.log(`✅ 已移除设备记录：${hit.device.label}（连带清理授权 ${res.purgedGrants || 0} 条）`);
    return 0;
  }

  // 接单状态：paused（只出不进）/ receive-only（可收发）/ available（允许远程命令）
  if (sub === 'presence') {
    const hit = await resolveDeviceAny(ctx, ctx.positionals[1] || ctx.flags.device);
    const mode = String(ctx.positionals[2] || ctx.flags.mode || '').trim();
    if (!['paused', 'receive-only', 'available'].includes(mode)) {
      throw new CliError('用法: device presence <dev> <paused|receive-only|available> [--ttl 分钟]', 'E_USAGE');
    }
    const res = await api(hit.profile, 'POST', `/api/devices/${encodeURIComponent(hit.device.deviceId)}/presence`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, ttlMinutes: Number.isFinite(ctx.flags.ttl) ? ctx.flags.ttl : 0 }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, presence: res.presence, expiresAt: res.expiresAt }, null, 2));
    else {
      const name = { paused: '📤 仅发送', 'receive-only': '🛡️ 可收发', available: '⚡ 允许远程' }[res.presence] || res.presence;
      console.log(`✅ ${hit.device.label} 接单状态：${name}${res.expiresAt ? `（${fmtTime(res.expiresAt)} 自动回退）` : '（常驻）'}`);
      if (res.presence === 'available') console.log('   提醒：「允许远程」只能在这台机器上自己开，管理员只能替它关。');
    }
    return 0;
  }

  // 本机组件生命周期：pause / resume / uninstall（服务端要求「只能在它自己机器上」）
  if (sub === 'lifecycle' || sub === 'uninstall') {
    const action = sub === 'uninstall' ? 'uninstall' : String(ctx.positionals[1] || '').trim();
    const devSpec = sub === 'uninstall' ? ctx.positionals[1] : ctx.positionals[2];
    if (!['pause', 'resume', 'uninstall'].includes(action)) {
      throw new CliError('用法: device lifecycle <pause|resume|uninstall> <dev> [--yes]', 'E_USAGE');
    }
    const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
    if (action === 'uninstall') requireYes(ctx, `卸载 ${hit.device.label} 的本机组件`);
    const res = await api(hit.profile, 'POST', `/api/devices/${encodeURIComponent(hit.device.deviceId)}/lifecycle`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, keepLogs: true }),
    });
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, ...res }, null, 2));
    else if (action === 'uninstall') console.log(`✅ 已发起卸载：3 秒后停止服务并删除目录（保留设备身份，装回来不用重新审批）`);
    else console.log(`✅ ${hit.device.label} 已${action === 'pause' ? '暂停（只出不进）' : '恢复（可收发）'}`);
    return 0;
  }

  if (sub === 'participants') {
    const hit = await resolveDeviceAny(ctx, ctx.positionals[1] || ctx.flags.device);
    const res = await api(hit.profile, 'GET', `/api/devices/${encodeURIComponent(hit.device.deviceId)}/participants`);
    if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: hit.device.label, participants: res.participants }, null, 2));
    else {
      console.log(`【${hit.profile.label}】${hit.device.label} 会话参与者（${res.participants?.length || 0}）`);
      for (const p of res.participants || []) {
        console.log(`  ${p.avatar?.emoji || '🙂'} ${p.label || p.name || p.id}  ${p.kind || ''}  消息 ${p.count || 0}  最近 ${fmtTime(p.lastActiveAt)}`);
      }
    }
    return 0;
  }

  // 同一台机器重装后变成两个身份时，把旧身份的消息/传输/拉黑记录并进新身份
  if (sub === 'merge') {
    const fromSpec = ctx.positionals[1];
    const toSpec = ctx.positionals[2];
    if (!fromSpec || !toSpec) throw new CliError('用法: device merge <源设备> <目标设备> [--force] [--yes]', 'E_USAGE');
    const from = await resolveDeviceAny(ctx, fromSpec);
    const to = await resolveDeviceAny(ctx, toSpec);
    if (from.profile.name !== to.profile.name)
      throw new CliError('两个设备不在同一个环境，不能合并（可用 --profile 指定）', 'E_USAGE');
    if (from.device.deviceId === to.device.deviceId) throw new CliError('源与目标是同一台设备', 'E_USAGE');
    requireYes(ctx, `把「${from.device.label}」的身份与记录合并进「${to.device.label}」`);
    try {
      const res = await api(from.profile, 'POST', `/api/devices/${encodeURIComponent(from.device.deviceId)}/merge-into/${encodeURIComponent(to.device.deviceId)}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: !!ctx.flags.force }),
      });
      if (ctx.flags.json)
        console.log(JSON.stringify({ ok: true, profile: from.profile.name, from: from.device.label, to: to.device.label, ...res }, null, 2));
      else {
        console.log(`✅ 已合并：${from.device.label} → ${to.device.label}`);
        console.log(`   迁移消息 ${res.movedMessages || 0} 条，传输记录 ${res.movedTransfers || 0} 条，源身份已删除。`);
      }
      return 0;
    } catch (err) {
      if (err.code === 'E_BUSY')
        throw new CliError(`${err.message}\n确认它真的报废/重装过了，就加 --force 再跑。`, 'E_BUSY');
      throw err;
    }
  }

  throw new CliError(
    '用法: ad.mjs device <provision --agentless --device <名字> | rotate <deviceId> | rm <dev> [--yes]\n' +
      '                      presence <dev> <paused|receive-only|available> [--ttl 分钟]\n' +
      '                      lifecycle <pause|resume|uninstall> <dev> [--yes] | participants <dev>\n' +
      '                      merge <源设备> <目标设备> [--force] [--yes]   同一台机器重装后合并身份>',
    'E_USAGE'
  );
}

/** 服务端信息：模式 / 版本 / 证书指纹 / 配对开关（GET /api/server/info，公开接口） */
async function cmdInfo(ctx) {
  const profiles = ctx.flags.profile ? ctx.profiles.filter((p) => p.name === ctx.flags.profile) : ctx.profiles;
  if (!profiles.length) throw new CliError('这台机器还没有配置文件；新机器先用 pair request --server ... 敲门入网', 'E_NOCONFIG');
  const rows = [];
  for (const profile of profiles) {
    try {
      const res = await request(profile, 'GET', '/api/server/info');
      const j = res.json || {};
      if (!j.ok) throw new CliError(j.msg || `HTTP ${res.status}`, j.code || 'E_API');
      rows.push({ profile: profile.name, label: profile.label, baseUrl: profile.baseUrl, ...j });
    } catch (err) {
      rows.push({ profile: profile.name, label: profile.label, baseUrl: profile.baseUrl, ok: false, error: err.message });
    }
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: rows.some((r) => r.ok !== false), profiles: rows }, null, 2));
  } else {
    for (const r of rows) {
      if (r.ok === false) {
        console.log(`【${r.label}】${r.baseUrl}  ❌ ${r.error}`);
        continue;
      }
      const mode = r.personal ? 'personal（个人模式）' : 'lan（局域网模式）';
      const v = r.versionInfo?.version || r.versionInfo?.git || '-';
      console.log(`【${r.label}】${r.baseUrl}`);
      console.log(`  模式：${mode}  版本：${v}  心跳：${r.heartbeatSec || '-'}s`);
      console.log(`  证书指纹：${r.certSha256 || '-'}（${r.certFingerprintShort || '-'}）`);
      console.log(`  配对：${r.pairing?.enabled ? `开启（敲门 ${r.pairing.requestTtlSec}s / 扫码 ${r.pairing.qrTtlSec}s）` : '关闭'}  主口令：${r.masterConfigured ? '已设置' : '未设置'}  访客：${r.guestEnabled ? '开' : '关'}`);
    }
  }
  return rows.some((r) => r.ok !== false) ? 0 : 1;
}

// ---------------------------------------------------------------- 本机组件（local）

/** 调本机 Agent 的 /local/* 接口（仅 127.0.0.1，带 X-Web-Login-Key 自证） */
async function localAgentRequest(identity, pathname, { method = 'GET', body = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`http://127.0.0.1:${identity.port}${pathname}`, {
      method,
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { 'X-Web-Login-Key': identity.webLoginKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new CliError(data.msg || `本机组件接口失败 (HTTP ${res.status})`, 'E_LOCAL_AGENT');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 选定要操作的本机 Agent；多实例时用 --device / --port 指定（与网页探测同一套 127.0.0.1 端口） */
async function pickLocalAgent(ctx) {
  const identities = await probeLocalIdentity();
  if (!identities.length) {
    throw new CliError(
      '本机没有正在运行的本机组件（AnyDoorAgent / agent-node）。先在网页安装，或用 device install 生成安装包。',
      'E_NO_AGENT'
    );
  }
  const byDevice = ctx.flags.device ? identities.find((i) => i.deviceId === ctx.flags.device) : null;
  const byPort = ctx.flags.port ? identities.find((i) => i.port === Number(ctx.flags.port)) : null;
  const pick = byDevice || byPort;
  if (pick) return pick;
  if (identities.length === 1) return identities[0];
  const lines = identities
    .map(
      (i) =>
        `  --device ${i.deviceId}  ${i.profile ? `[${i.profile}] ` : ''}${i.label || i.hostname || ''} (${i.platform || '?'} · 端口 ${i.port})`
    )
    .join('\n');
  throw new CliError(`本机有 ${identities.length} 个组件实例，请用 --device 或 --port 指定一个：\n${lines}`, 'E_USAGE');
}

/** C# 组件改 dataDir（inbox 固定 <dataDir>\inbox）；agent-node 直接改 inboxDir（收件目录即数据目录） */
function isNodeAgentIdentity(cfg, identity) {
  return !!cfg?.profile || String(cfg?.platform || identity?.platform || 'windows').toLowerCase() !== 'windows';
}

async function cmdLocal(ctx) {
  const sub = ctx.positionals[0] || 'info';
  ctx.positionals = ['local', ...ctx.positionals.slice(1)];
  const identity = await pickLocalAgent(ctx);
  const cfg = await localAgentRequest(identity, '/local/config');
  const isNode = isNodeAgentIdentity(cfg, identity);
  const agentName = isNode ? 'agent-node' : 'AnyDoorAgent';
  const ver = identity.agentVer || '?';
  const dataDir = isNode
    ? cfg.inboxDir || ''
    : cfg.dataDir || String(cfg.inboxDir || '').replace(/[\\/]inbox[\\/]?$/i, '');

  if (sub === 'info' || sub === 'get-dir') {
    const view = {
      ok: true,
      agent: agentName,
      version: ver,
      platform: cfg.platform || identity.platform || '',
      profile: cfg.profile || identity.profile || '',
      deviceId: identity.deviceId,
      label: identity.label || identity.hostname || '',
      dataDir,
      inboxDir: cfg.inboxDir || '',
      installDir: cfg.installDir || '',
      configPath: cfg.configPath || '',
      logsDir: cfg.logsDir || '',
      identityPort: identity.port,
    };
    if (ctx.flags.json) {
      console.log(JSON.stringify(sub === 'info' ? view : { ok: true, dataDir, inboxDir: view.inboxDir }, null, 2));
      return 0;
    }
    if (sub === 'get-dir') {
      console.log(dataDir);
      return 0;
    }
    console.log(`${agentName} v${ver}${view.profile ? `（profile: ${view.profile}）` : ''} · ${view.platform || '?'} · 端口 ${identity.port}`);
    if (view.installDir) console.log(`安装位置   ${view.installDir}`);
    console.log(`数据目录   ${dataDir || '（未知）'}`);
    if (view.inboxDir && view.inboxDir !== dataDir) console.log(`收件目录   ${view.inboxDir}`);
    if (view.logsDir) console.log(`日志目录   ${view.logsDir}`);
    if (view.configPath) console.log(`配置文件   ${view.configPath}`);
    console.log(`修改数据目录：ad.mjs local set-dir <新路径>`);
    return 0;
  }

  if (sub === 'set-dir') {
    const target = ctx.positionals[1];
    if (!target) throw new CliError('用法: ad.mjs local set-dir <新数据目录> [--device <id>] [--port <p>] [--no-keep-old]', 'E_USAGE');
    // C#：改 dataDir（inbox = <dataDir>\inbox，自动剥用户粘进来的 \inbox）；agent-node：直接改收件目录
    const body = isNode
      ? { inboxDir: target }
      : { dataDir: target, keepOldInbox: ctx.flags.noKeepOld ? false : true };
    const res = await localAgentRequest(identity, '/local/config', { method: 'POST', body });
    const nextData = isNode ? res.inboxDir : res.dataDir || String(res.inboxDir || '').replace(/[\\/]inbox[\\/]?$/i, '');
    if (ctx.flags.json) {
      console.log(JSON.stringify({ ok: true, agent: agentName, dataDir: nextData, inboxDir: res.inboxDir, persisted: res.persisted }, null, 2));
      return 0;
    }
    console.log(`✅ 数据目录已更新（${agentName}）：`);
    console.log(`   数据目录  ${nextData}`);
    if (res.inboxDir) console.log(`   收件目录  ${res.inboxDir}`);
    return 0;
  }

  throw new CliError(`未知子命令: ${sub}（可用：info / get-dir / set-dir）`, 'E_USAGE');
}

// ---------------------------------------------------------------- 设备网（networks）

/**
 * 一条命令直出「本机加入过哪些设备网」：聚合各本机组件实例 /identity 自报的 profiles 数组。
 * 纯 127.0.0.1 只读，离线可用，不调服务端接口（不触发限流）。
 * 网页「设备网」下拉框认的是同一份证据（identity.js / AgentHost.cs 的 profiles）。
 */
async function cmdNetworks(ctx) {
  const identities = await probeLocalIdentity();
  if (!identities.length) {
    throw new CliError(
      '本机没有正在运行的本机组件（AnyDoorAgent / agent-node）。先在网页安装，或用 device install 生成安装包。',
      'E_NO_AGENT'
    );
  }
  const byBaseUrl = new Map(); // 去重键：baseUrl（去尾斜杠） → 一个网；同网多实例只留第一条
  for (const id of identities) {
    // 新版 Agent 自报 profiles 数组；旧版（或单网 agent-node）退化为顶层单条
    const items =
      Array.isArray(id.profiles) && id.profiles.length
        ? id.profiles
        : [{ profile: id.profile, baseUrl: id.baseUrl, deviceId: id.deviceId }];
    for (const p of items) {
      if (!p || !p.baseUrl) continue;
      const key = String(p.baseUrl).replace(/\/+$/, '');
      if (byBaseUrl.has(key)) continue;
      byBaseUrl.set(key, {
        profile: p.profile || id.profile || '',
        baseUrl: String(p.baseUrl).replace(/\/+$/, ''),
        deviceId: p.deviceId || id.deviceId || '',
        label: p.label || id.label || id.hostname || '',
        identityPort: id.port,
        agentVer: id.agentVer || undefined,
      });
    }
  }
  const networks = [...byBaseUrl.values()];
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, networks }, null, 2));
    return 0;
  }
  const profileW = Math.max(...networks.map((n) => n.profile.length), 8);
  const urlW = Math.max(...networks.map((n) => n.baseUrl.length));
  const pad = (s, w) => String(s || '').padEnd(w);
  console.log(`本机加入 ${networks.length} 个设备网：`);
  for (const n of networks) {
    const tail = [n.label, `(端口 ${n.identityPort})`].filter(Boolean).join('  ');
    console.log(`  ● ${pad(n.profile, profileW)}  ${pad(n.baseUrl, urlW)}  ${tail}`.replace(/\s+$/, ''));
  }
  return 0;
}

async function cmdDiags(ctx) {
  const targetId = ctx.positionals[0] || '';
  const scopedProfiles = ctx.flags.profile
    ? ctx.profiles.filter((p) => p.name === ctx.flags.profile)
    : ctx.profiles;
  if (ctx.flags.profile && scopedProfiles.length === 0) {
    throw new CliError(`未找到 Profile: ${ctx.flags.profile}（可用: ${ctx.profiles.map((p) => p.name).join(', ')}）`, 'E_USAGE');
  }
  const results = await probeProfiles(ctx, { onlyProfiles: scopedProfiles });
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  const isNotSupportedOrMissing = (err) =>
    err && (err.code === 'E_NOFILE' || err.status === 404 || /HTTP 404/.test(String(err.message || '')));

  if (targetId && targetId !== 'list') {
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'GET', `/api/install-diags/${encodeURIComponent(targetId)}`);
        const d = res.diag;
        if (ctx.flags.json) {
          console.log(JSON.stringify({ ok: true, profile: r.profile.name, diag: d }, null, 2));
        } else {
          const ts = d.ts ? new Date(d.ts).toLocaleString() : '';
          console.log(`[${r.profile.label || r.profile.name}] ${d.id}  ${ts}`);
          console.log(`  主机: ${d.hostname || '-'}  来源: ${d.source || '-'}  阶段: ${d.stage || '-'}  IP: ${d.remoteIp || '-'}`);
          console.log(`  原因: ${d.reason || '-'}`);
          console.log('');
          console.log(d.report || '(空)');
        }
        return 0;
      } catch (err) {
        if (isNotSupportedOrMissing(err)) continue;
        throw err;
      }
    }
    throw new CliError(`未找到诊断报告: ${targetId}`, 'E_NOFILE');
  }

  const limit = Number(ctx.flags.limit) || 20;
  const rows = [];
  for (const r of reachable) {
    try {
      const res = await api(r.profile, 'GET', `/api/install-diags?limit=${encodeURIComponent(String(limit))}`);
      for (const item of res.items || []) {
        rows.push({ ...item, profile: r.profile.name, profileLabel: r.profile.label });
      }
    } catch (err) {
      if (isNotSupportedOrMissing(err)) continue;
      throw err;
    }
  }
  rows.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const out = rows.slice(0, limit);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, items: out }, null, 2));
    return 0;
  }
  if (!out.length) {
    console.log('暂无上传的安装/连接诊断报告。');
    return 0;
  }
  console.log(`共 ${out.length} 条安装/连接诊断报告（查看全文：ad.mjs diags <id> 或 ad.mjs diags latest）：`);
  for (const item of out) {
    const ts = item.ts ? new Date(item.ts).toLocaleString() : '';
    const who = [item.hostname || item.label, item.remoteIp].filter(Boolean).join('@');
    console.log(`  • ${item.id}  [${item.profileLabel || item.profile}]  ${ts}  ${who || '-'}  (${item.source}/${item.stage})  ${item.reason}`);
  }
  return 0;
}

const FEEDBACK_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.zip': 'application/zip',
};

function guessFeedbackMime(filePath) {
  return FEEDBACK_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

async function cmdFeedback(ctx) {
  const rawSub = ctx.positionals[0] || 'list';
  const sub = rawSub === 'submit' ? 'add' : rawSub;
  const scopedProfiles = ctx.flags.profile
    ? ctx.profiles.filter((p) => p.name === ctx.flags.profile)
    : ctx.profiles;
  if (ctx.flags.profile && scopedProfiles.length === 0) {
    throw new CliError(`未找到 Profile: ${ctx.flags.profile}（可用: ${ctx.profiles.map((p) => p.name).join(', ')}）`, 'E_USAGE');
  }

  const pickTargetProfile = async () => {
    const def = ctx.flags.profile
      ? scopedProfiles[0]
      : ctx.profiles.find((p) => p.name === ctx.defaultProfile) || ctx.profiles[0];
    if (!def) throw new CliError('没有可用环境配置', 'E_NOCONFIG');
    return def;
  };

  if (sub === 'add') {
    const contentArg = ctx.positionals.slice(1).join(' ').trim();
    const title = String(ctx.flags.title || '').trim();
    const category = String(ctx.flags.category || 'suggestion').trim();
    const attachPaths = (ctx.flags.files || []).filter(Boolean);

    // 校验前置：先把全部本地附件检查完，避免建了空建议再失败
    const resolvedFiles = [];
    for (const rawPath of attachPaths) {
      const full = path.resolve(expandHome(rawPath));
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        throw new CliError(`附件不存在或不是文件: ${rawPath}`, 'E_USAGE');
      }
      const stat = fs.statSync(full);
      if (stat.size === 0) throw new CliError(`附件为空文件: ${rawPath}`, 'E_USAGE');
      if (stat.size > 20 * 1024 * 1024) throw new CliError(`附件超过 20 MB 上限: ${rawPath}`, 'E_USAGE');
      resolvedFiles.push({ full, name: path.basename(full), size: stat.size, mime: guessFeedbackMime(full) });
    }
    if (!title && !contentArg && resolvedFiles.length === 0) {
      throw new CliError('用法: feedback add "<建议内容>" [--title "..."] [--category suggestion|bug|question|other] [--file <路径>]', 'E_USAGE');
    }

    const profile = await pickTargetProfile();
    const created = await api(profile, 'POST', '/api/feedbacks', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category,
        title,
        content: contentArg,
        source: 'cli',
        expectAttachments: resolvedFiles.length > 0,
      }),
    });
    let fb = created.feedback;
    for (const f of resolvedFiles) {
      const buf = fs.readFileSync(f.full);
      const up = await api(profile, 'POST', `/api/feedbacks/${encodeURIComponent(fb.id)}/attachments`, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Content-Type': f.mime,
          'X-Filename': encodeURIComponent(f.name),
          'Content-Length': String(buf.length),
        },
        body: buf,
        timeoutMs: 120000,
      });
      fb = up.feedback || fb;
    }

    if (ctx.flags.json) {
      console.log(JSON.stringify({ ok: true, profile: profile.name, feedback: fb }, null, 2));
      return 0;
    }
    console.log(`✅ 建议已提交到 [${profile.label || profile.name}]：${fb.id}`);
    console.log(`   分类: ${fb.category}  标题: ${fb.title}`);
    if (fb.attachments?.length) {
      console.log(`   附件: ${fb.attachments.map((a) => `${a.filename} (${a.size}B)`).join(', ')}`);
    }
    return 0;
  }

  const results = await probeProfiles(ctx, { onlyProfiles: scopedProfiles });
  const reachable = results.filter((r) => r.ok);
  if (!reachable.length) throw new CliError('所有环境都连不上', 'E_OFFLINE');
  const isSkip = (err) => err && (err.code === 'E_NOFILE' || err.status === 404 || /HTTP 404/.test(String(err.message || '')));

  if (sub === 'show') {
    const id = ctx.positionals[1];
    if (!id) throw new CliError('用法: feedback show <fbId|latest> [--download <目录>]', 'E_USAGE');
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'GET', `/api/feedbacks/${encodeURIComponent(id)}`);
        const fb = res.feedback;
        const downloaded = [];
        if (ctx.flags.download && fb.attachments?.length) {
          const outDir = path.resolve(expandHome(ctx.flags.download));
          fs.mkdirSync(outDir, { recursive: true });
          for (const att of fb.attachments) {
            const dl = await request(
              r.profile,
              'GET',
              `/api/feedbacks/${encodeURIComponent(fb.id)}/attachments/${encodeURIComponent(att.id)}`,
              { raw: true, timeoutMs: 120000 }
            );
            if (dl.status !== 200) throw new CliError(`下载附件 ${att.filename} 失败（HTTP ${dl.status}）`, 'E_API');
            const dest = path.join(outDir, att.filename);
            fs.writeFileSync(dest, dl.body);
            downloaded.push({ id: att.id, filename: att.filename, path: dest, bytes: dl.body.length });
          }
        }
        if (ctx.flags.json) {
          console.log(JSON.stringify({ ok: true, profile: r.profile.name, feedback: fb, downloaded }, null, 2));
        } else {
          console.log(`[${r.profile.label || r.profile.name}] ${fb.id}  (${fb.category} · ${fb.status} · ${fb.source})`);
          console.log(`  提交者: ${fb.actorLabel || fb.actor || '-'}  时间: ${fb.ts ? new Date(fb.ts).toLocaleString() : '-'}`);
          console.log(`  标题  : ${fb.title || '-'}`);
          if (fb.content) console.log(`\n${fb.content}`);
          if (fb.replyNote) console.log(`\n回复备注: ${fb.replyNote}`);
          if (fb.attachments?.length) {
            console.log('\n附件:');
            for (const a of fb.attachments) {
              console.log(`  - ${a.id}  ${a.filename}  (${a.size} B, ${a.mimeType})`);
            }
          }
          if (downloaded.length) {
            console.log('\n已下载附件:');
            for (const d of downloaded) console.log(`  ✓ ${d.path} (${d.bytes} B)`);
          }
        }
        return 0;
      } catch (err) {
        if (isSkip(err)) continue;
        throw err;
      }
    }
    throw new CliError(`未找到建议: ${id}`, 'E_NOFILE');
  }

  if (sub === 'resolve' || sub === 'reopen') {
    const id = ctx.positionals[1];
    if (!id) throw new CliError(`用法: feedback ${sub} <fbId> [--note "..."]`, 'E_USAGE');
    const nextStatus = sub === 'resolve' ? 'resolved' : 'open';
    for (const r of reachable) {
      try {
        const res = await api(r.profile, 'PATCH', `/api/feedbacks/${encodeURIComponent(id)}`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus, replyNote: ctx.flags.note }),
        });
        if (ctx.flags.json) {
          console.log(JSON.stringify({ ok: true, profile: r.profile.name, feedback: res.feedback }, null, 2));
        } else {
          console.log(`✅ ${id} 状态已更新为 ${nextStatus}`);
        }
        return 0;
      } catch (err) {
        if (isSkip(err)) continue;
        throw err;
      }
    }
    throw new CliError(`未找到建议: ${id}`, 'E_NOFILE');
  }

  if (sub === 'delete') {
    const id = ctx.positionals[1];
    if (!id) throw new CliError('用法: feedback delete <fbId>', 'E_USAGE');
    for (const r of reachable) {
      try {
        await api(r.profile, 'DELETE', `/api/feedbacks/${encodeURIComponent(id)}`);
        if (ctx.flags.json) console.log(JSON.stringify({ ok: true, profile: r.profile.name, id }, null, 2));
        else console.log(`✅ 已删除建议 ${id}`);
        return 0;
      } catch (err) {
        if (isSkip(err)) continue;
        throw err;
      }
    }
    throw new CliError(`未找到建议: ${id}`, 'E_NOFILE');
  }

  if (sub !== 'list') {
    throw new CliError('用法: feedback [list] | add "<内容>" [--title ...] [--category ...] [--file ...] | show <id|latest> [--download <dir>] | resolve|reopen|delete <id>', 'E_USAGE');
  }

  const limit = Number(ctx.flags.limit) || 20;
  const qs = new URLSearchParams({ limit: String(limit) });
  if (ctx.flags.status) qs.set('status', ctx.flags.status);
  if (ctx.flags.category) qs.set('category', ctx.flags.category);

  const rows = [];
  for (const r of reachable) {
    try {
      const res = await api(r.profile, 'GET', `/api/feedbacks?${qs.toString()}`);
      for (const item of res.items || []) {
        rows.push({ ...item, profile: r.profile.name, profileLabel: r.profile.label });
      }
    } catch (err) {
      if (isSkip(err)) continue;
      throw err;
    }
  }
  rows.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const out = rows.slice(0, limit);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, items: out }, null, 2));
    return 0;
  }
  if (!out.length) {
    console.log('暂无建议记录。');
    return 0;
  }
  console.log(`共 ${out.length} 条建议（查看详情：ad.mjs feedback show <id> [--download <目录>]）：`);
  for (const fb of out) {
    const ts = fb.ts ? new Date(fb.ts).toLocaleString() : '';
    const attCnt = fb.attachments?.length ? ` · 📎${fb.attachments.length}` : '';
    console.log(`  • ${fb.id}  [${fb.profileLabel || fb.profile}]  ${fb.status === 'resolved' ? '✓' : '○'} [${fb.category}]  ${fb.title}${attCnt}  (${fb.actorLabel || '-'} · ${ts})`);
  }
  return 0;
}

// ---------------------------------------------------------------- 入口

async function main() {
  const { flags, positionals } = parseArgv(process.argv.slice(2));
  if (flags.version) {
    console.log(VERSION);
    return 0;
  }
  if (flags.help || positionals.length === 0) {
    console.log(HELP);
    return flags.help ? 0 : 1;
  }
  const command = positionals.shift();
  // pair request/status 允许还没有配置文件（新机器敲门）；其它命令照常校验
  let ctx;
  try {
    const { cfgPath, profiles, defaultProfile } = loadClientConfig(flags.config);
    // 已保存的主人会话（login --master）直接当 Cookie 用，让 ownerGuard 类命令能跑
    for (const p of profiles) if (p.session?.cookie) localSessions.set(p.name, p.session.cookie);
    ctx = { cfgPath, profiles, defaultProfile, flags, positionals };
  } catch (err) {
    // pair request/status（新机器敲门）与 local（纯本机组件操作）都允许没有配置文件
    const pairKnock = command === 'pair' && ['request', 'status'].includes(positionals[0]);
    // local / networks 纯本机组件操作，不需要 ~/.anydoor（或旧 ~/.locallink）config.json
    const localOnly = command === 'local' || command === 'networks';
    if (err.code === 'E_NOCONFIG' && (pairKnock || localOnly)) {
      ctx = { cfgPath: flags.config || process.env.ANYDOOR_CONFIG || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG, profiles: [], defaultProfile: '', flags, positionals };
    } else {
      throw err;
    }
  }

  switch (command) {
    case 'doctor': return cmdDoctor(ctx);
    case 'devices': return cmdDevices(ctx);
    case 'networks': return cmdNetworks(ctx);
    case 'send-text': return cmdSendText(ctx);
    case 'get-text': return cmdGetText(ctx);
    case 'ls': return cmdLs(ctx);
    case 'roots': return cmdRoots(ctx);
    case 'push': return cmdPush(ctx);
    case 'pull': return cmdPull(ctx);
    case 'exec': return cmdExec(ctx);
    case 'history': return cmdHistory(ctx);
    case 'wake': return cmdWake(ctx);
    case 'label': return cmdLabel(ctx);
    case 'avatar': return cmdAvatar(ctx);
    case 'transfers': return cmdTransfers(ctx);
    case 'storage': return cmdStorage(ctx);
    case 'guests': return cmdGuests(ctx);
    case 'pair': return cmdPair(ctx);
    case 'grant': return cmdGrant(ctx);
    case 'token': return cmdToken(ctx);
    case 'login': return cmdLogin(ctx);
    case 'whoami': return cmdWhoami(ctx);
    case 'info': return cmdInfo(ctx);
    case 'device': return cmdDevice(ctx);
    case 'local': return cmdLocal(ctx);
    case 'diags': return cmdDiags(ctx);
    case 'feedback':
    case 'fb': return cmdFeedback(ctx);
    default:
      throw new CliError(`未知命令: ${command}\n\n${HELP}`, 'E_USAGE');
  }
}

main()
  .then((code) => process.exit(code || 0))
  .catch((err) => {
    const isJson = process.argv.includes('--json');
    const hint = err.hint;
    if (isJson) {
      console.log(JSON.stringify({ ok: false, code: err.code || 'E_CLI', msg: err.message, hint: hint || undefined }, null, 2));
    } else {
      console.error(`❌ ${err.message}`);
      // E_NO_GRANT 自愈：给出可直接复制的申请命令，但绝不自动执行（申请会打扰人）
      if (hint && hint.targetDeviceId) {
        const dev = hint.deviceLabel || hint.targetDeviceId;
        const self = process.argv[1] ? `node ${process.argv[1]}` : 'ad.mjs';
        console.error('');
        console.error('可以现在申请（会通知管理员审批）：');
        console.error(`  ${self} grant request "${dev}" --scopes ${hint.need || 'read'} --days 3 --reason "ai-agent 需要${hint.need || 'read'}权限" --wait`);
      }
    }
    process.exit(err.code === 'E_DENY' ? 3 : 1);
  });
