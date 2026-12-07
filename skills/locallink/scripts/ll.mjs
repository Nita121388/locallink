#!/usr/bin/env node
/**
 * LocalLink CLI（零第三方依赖，Node >= 18）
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

const VERSION = '2.0.0';
const DEFAULT_CONFIG = path.join(os.homedir(), '.locallink', 'config.json');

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
    else if (a === '--wait') flags.wait = Number(argv[++i]);
    else if (a === '--workdir' || a === '--cwd') flags.workDir = argv[++i];
    else if (a === '--pattern' || a === '-p') flags.pattern = argv[++i];
    else if (a === '--limit') flags.limit = Number(argv[++i]);
    else if (a === '--device' || a === '-d') flags.device = argv[++i];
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
    defaultDevice: String(p.defaultDevice || ''),
    offlineCache: p.offlineCache !== false,
    connectPolicy: String(p.connectPolicy || 'always'),
    cacheDir: expandHome(p.cacheDir || path.join(os.homedir(), '.locallink', 'cache', name)),
    inboxDir: expandHome(p.inboxDir || path.join(os.homedir(), 'locallink', 'inbox', name)),
  };
}

function loadClientConfig(explicitPath) {
  const cfgPath = explicitPath || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG;
  if (!fs.existsSync(cfgPath)) {
    throw new CliError(
      [
        `未找到 LocalLink 配置文件: ${cfgPath}`,
        '请在浏览器打开 LocalLink 网页，右侧「AI 工具」里生成 Token 并执行一键安装（会自动写入多环境配置）。',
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
  const h = { 'User-Agent': `locallink-cli/${VERSION}`, ...headers };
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

function request(profile, method, pathname, { headers = {}, body = null, token = undefined, raw = false, timeoutMs = 60000 } = {}) {
  const useToken = token === undefined ? profile.token : token;
  const cookie = localSessions.get(profile.name);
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

async function api(profile, method, pathname, { headers, body, timeoutMs } = {}) {
  await preflightPin(profile);
  if (!profile.token && !localSessions.has(profile.name)) await ensureLocalSession(profile);
  const res = await request(profile, method, pathname, { headers, body, timeoutMs });
  if (!res.json) {
    throw new CliError(`响应不是 JSON（HTTP ${res.status}）: ${res.body.toString('utf8').slice(0, 200)}`, 'E_PROTOCOL');
  }
  if (!res.json.ok) {
    throw new CliError(res.json.msg || `HTTP ${res.status}`, res.json.code || 'E_API');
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
const IDENTITY_PORTS = [8137, 8138, 8139, 8140, 8141, 8142, 8143, 8144, 8145, 8146];
const localSessions = new Map(); // profileName -> session cookie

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
          '可稍后重试，或改用浏览器生成的 API Token（右侧「AI 工具」→ 生成）。',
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
    throw new CliError(
      `设备名 "${target}" 在多个环境重名，请显式传 --profile work|personal：\n` +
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

// ---------------------------------------------------------------- 命令实现

const HELP = `LocalLink CLI v${VERSION}

用法:
  node ll.mjs <command> [参数] [--json]

命令:
  doctor                                 自检：配置/证书指纹/Token 权限/全部环境健康
  devices                                聚合列出所有环境的设备（含 online / status / profile）
  send-text <dev> <文本|@文件>            发送文本到设备收件箱
  get-text <dev>                         读取收件箱最新文本
  ls <dev> [路径] [-p *.log]             列举白名单目录
  push <dev> <本地文件> [目标路径] [--overwrite|--rename]   上传（SSE 等待落盘）
  pull <dev> <远端路径> [本地目录]       下载并校验 sha256
  exec <dev> <脚本|@文件> [--shell bash|zsh|ps|cmd] [--timeout ms]
  history <dev> [--offline]              查看历史消息（--offline 只读本机缓存，绝不上传）

多环境参数:
  --profile <name>  指定环境（work / personal）；未指定时按设备名自动路由
  --wait <ms>       休眠设备唤醒后等待上线时长（默认 15000）
  --config <path>   指定配置文件（默认 ~/.locallink/config.json）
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
    entry.ok = entry.checks.every((c) => c.ok);
    report.profiles.push(entry);
  }
  report.ok = report.profiles.some((p) => p.ok);

  if (ctx.flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`LocalLink CLI v${VERSION}  (node ${process.version})`);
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
          ok: true,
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
    return 0;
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
  if (!text) throw new CliError('用法: send-text <dev> <文本|@文件>', 'E_USAGE');
  const hit = await resolveDeviceAny(ctx, devSpec || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const res = await api(hit.profile, 'POST', `/api/devices/${device.deviceId}/text`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, target: 'inbox' }),
  });
  writeCacheLine(hit.profile, {
    kind: 'text',
    direction: 'outbound',
    deviceId: device.deviceId,
    deviceLabel: device.label,
    text: String(text).slice(0, 8000),
    bytes: res.data?.bytes ?? Buffer.byteLength(text),
  });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, profile: hit.profile.name, device: device.label, data: res.data }, null, 2));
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
  const { cfgPath, profiles, defaultProfile } = loadClientConfig(flags.config);
  const ctx = { cfgPath, profiles, defaultProfile, flags, positionals };

  switch (command) {
    case 'doctor': return cmdDoctor(ctx);
    case 'devices': return cmdDevices(ctx);
    case 'send-text': return cmdSendText(ctx);
    case 'get-text': return cmdGetText(ctx);
    case 'ls': return cmdLs(ctx);
    case 'push': return cmdPush(ctx);
    case 'pull': return cmdPull(ctx);
    case 'exec': return cmdExec(ctx);
    case 'history': return cmdHistory(ctx);
    default:
      throw new CliError(`未知命令: ${command}\n\n${HELP}`, 'E_USAGE');
  }
}

main()
  .then((code) => process.exit(code || 0))
  .catch((err) => {
    const isJson = process.argv.includes('--json');
    if (isJson) {
      console.log(JSON.stringify({ ok: false, code: err.code || 'E_CLI', msg: err.message }, null, 2));
    } else {
      console.error(`❌ ${err.message}`);
    }
    process.exit(err.code === 'E_DENY' ? 3 : 1);
  });
