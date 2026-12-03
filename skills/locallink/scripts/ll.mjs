#!/usr/bin/env node
/**
 * LocalLink CLI（零第三方依赖，Node >= 18）
 *
 * 设计要点：
 * 1. 只用 Node 内置模块，随 Skill 一起分发，装到任何内网电脑都能直接跑；
 * 2. 不使用 NODE_TLS_REJECT_UNAUTHORIZED=0：改为**证书指纹固定校验**
 *    （先做一次不含 Token 的 preflight 握手比对 certSha256，之后每个连接再做一次 socket 级复核）；
 * 3. 所有命令支持 --json，方便本地 Agent 解析；
 * 4. 设备参数支持 deviceId 或 label（模糊唯一匹配）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const VERSION = '1.0.0';
const DEFAULT_CONFIG = path.join(os.homedir(), '.locallink', 'config.json');

// ---------------------------------------------------------------- 参数解析

function parseArgv(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--overwrite') flags.conflict = 'overwrite';
    else if (a === '--rename') flags.conflict = 'rename';
    else if (a === '--reject') flags.conflict = 'reject';
    else if (a === '--config' || a === '-c') flags.config = argv[++i];
    else if (a === '--shell') flags.shell = argv[++i];
    else if (a === '--timeout') flags.timeout = Number(argv[++i]);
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

// ---------------------------------------------------------------- 配置

function loadClientConfig(explicitPath) {
  const cfgPath = explicitPath || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG;
  if (!fs.existsSync(cfgPath)) {
    throw new CliError(
      [
        `未找到 LocalLink 配置文件: ${cfgPath}`,
        '请在浏览器打开 LocalLink 网页，右侧「AI Skill 安装引导」生成 Token 并执行一键安装命令。',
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
  if (!cfg.baseUrl) throw new CliError('配置缺少 baseUrl', 'E_NOCONFIG');
  if (!cfg.token) throw new CliError('配置缺少 token', 'E_NOCONFIG');
  if (!cfg.certSha256) throw new CliError('配置缺少 certSha256（无法做证书固定校验）', 'E_NOCONFIG');
  return { cfg, cfgPath };
}

// ---------------------------------------------------------------- HTTP + 证书固定

const pinState = { verified: false };

function fingerprint(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function rawToPem(raw) {
  const b64 = raw.toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

function makeRequestOptions(cfg, method, pathname, headers, token) {
  const url = new URL(pathname, cfg.baseUrl);
  const h = {
    'User-Agent': `locallink-cli/${VERSION}`,
    ...headers,
  };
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

function verifySocket(socket, cfg) {
  const cert = socket.getPeerCertificate(true);
  if (!cert || !cert.raw) {
    throw new CliError('无法读取服务端证书（TLS 协商失败）', 'E_TLS');
  }
  const actual = fingerprint(cert.raw);
  if (actual !== String(cfg.certSha256).toLowerCase()) {
    throw new CliError(
      `服务端证书指纹不匹配！\n  期望: ${cfg.certSha256}\n  实际: ${actual}\n可能存在中间人，或服务端证书已更换。`,
      'E_TLS_PIN'
    );
  }
  pinState.verified = true;
  return cert;
}

function request(cfg, method, pathname, { headers = {}, body = null, token = cfg.token, raw = false } = {}) {
  const { options } = makeRequestOptions(cfg, method, pathname, headers, token);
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
    req.on('socket', (socket) => {
      const check = () => {
        try {
          verifySocket(socket, cfg);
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

async function preflightPin(cfg) {
  if (pinState.verified) return;
  // 这一步不带 Token：若指纹不符则在整个会话开始前就中止，避免把凭证发给假冒服务器
  const res = await request(cfg, 'GET', '/api/health', { token: null });
  if (res.status !== 200) throw new CliError(`健康检查失败: HTTP ${res.status}`, 'E_HEALTH');
}

async function api(cfg, method, pathname, { headers, body } = {}) {
  await preflightPin(cfg);
  const res = await request(cfg, method, pathname, { headers, body });
  if (!res.json) {
    throw new CliError(`响应不是 JSON（HTTP ${res.status}）: ${res.body.toString('utf8').slice(0, 200)}`, 'E_PROTOCOL');
  }
  if (!res.json.ok) {
    throw new CliError(res.json.msg || `HTTP ${res.status}`, res.json.code || 'E_API');
  }
  return res.json;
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

async function fetchTransfer(cfg, transferId, wantStatuses) {
  const res = await api(cfg, 'GET', '/api/transfers');
  const t = (res.transfers || []).find((x) => x.transferId === transferId);
  if (t && (wantStatuses.includes(t.status) || t.status === 'failed' || t.status === 'canceled')) return t;
  return null;
}

function startSseWatch(cfg, transferId, wantStatuses, onHit) {
  let stopped = false;
  let req = null;
  const stop = () => {
    stopped = true;
    try {
      req?.destroy();
    } catch {}
  };
  try {
    const { options } = makeRequestOptions(cfg, 'GET', '/api/events', { Accept: 'text/event-stream' }, cfg.token);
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
        try { verifySocket(socket, cfg); } catch { /* 由轮询兜底 */ }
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

async function waitTransfer(cfg, transferId, timeoutMs = 120000, wantStatuses = TERMINAL) {
  const deadline = Date.now() + timeoutMs;
  const immediate = await fetchTransfer(cfg, transferId, wantStatuses);
  if (immediate) return immediate;

  let hit = null;
  const watcher = startSseWatch(cfg, transferId, wantStatuses, (payload) => {
    hit = payload;
  });
  try {
    while (Date.now() < deadline) {
      if (hit) return hit;
      await sleep(600);
      if (hit) return hit;
      const t = await fetchTransfer(cfg, transferId, wantStatuses);
      if (t) return t;
    }
    throw new CliError(`等待传输 ${transferId} 超时（${Math.round(timeoutMs / 1000)}s）`, 'E_TIMEOUT');
  } finally {
    watcher.stop();
  }
}

// ---------------------------------------------------------------- 设备解析

async function listDevices(cfg) {
  const res = await api(cfg, 'GET', '/api/devices');
  return res.devices || [];
}

async function resolveDevice(cfg, spec) {
  const target = String(spec || cfg.defaultDevice || '').trim();
  const devices = await listDevices(cfg);
  if (!target) {
    if (devices.length === 1) return devices[0];
    throw new CliError(
      '未指定设备，且配置无 defaultDevice。可用设备：\n' +
        devices.map((d) => `  - ${d.label || d.deviceId} (${d.online ? 'online' : 'offline'})`).join('\n'),
      'E_USAGE'
    );
  }
  const exact = devices.find((d) => d.deviceId === target);
  if (exact) return exact;
  const byLabel = devices.filter((d) => (d.label || '') === target || (d.hostname || '') === target);
  if (byLabel.length === 1) return byLabel[0];
  const fuzzy = devices.filter(
    (d) => (d.label || '').toLowerCase().includes(target.toLowerCase()) || (d.hostname || '').toLowerCase().includes(target.toLowerCase())
  );
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) {
    throw new CliError(
      `设备名 "${target}" 匹配到多台，请用 deviceId 或更精确的 label：\n` +
        fuzzy.map((d) => `  - ${d.label} (${d.deviceId})`).join('\n'),
      'E_AMBIGUOUS'
    );
  }
  throw new CliError(`未找到设备: ${target}`, 'E_NODEVICE');
}

function readScriptArg(value) {
  if (typeof value === 'string' && value.startsWith('@')) {
    const p = value.slice(1);
    if (!fs.existsSync(p)) throw new CliError(`脚本文件不存在: ${p}`, 'E_NOFILE');
    return fs.readFileSync(p, 'utf8');
  }
  return value;
}

// ---------------------------------------------------------------- 命令实现

const HELP = `LocalLink CLI v${VERSION}

用法:
  node ll.mjs <command> [参数] [--json]

命令:
  doctor                                 自检：配置/证书指纹/Token 权限/服务端健康
  devices                                列出设备（含 online / capabilities）
  send-text <dev> <文本|@文件>            发送文本到设备收件箱
  get-text <dev>                         读取收件箱最新文本
  ls <dev> [路径] [-p *.log]              列举白名单目录
  push <dev> <本地文件> [目标路径] [--overwrite|--rename]   上传（SSE 等待落盘）
  pull <dev> <远端路径> [本地目录]        下载并校验 sha256
  exec <dev> <脚本|@文件> [--shell cmd|powershell] [--timeout ms] [--workdir 目录]

全局参数:
  --config <path>   指定配置文件（默认 ~/.locallink/config.json）
  --json            机器可读输出
  --device <name>   当命令未给 <dev> 时使用（或读配置 defaultDevice）
`;

async function cmdDoctor(ctx) {
  const { cfg, cfgPath, flags } = ctx;
  const report = { cli: VERSION, configPath: cfgPath, baseUrl: cfg.baseUrl, node: process.version, checks: [] };
  const push = (name, ok, detail) => report.checks.push({ name, ok, detail });

  push('配置文件', true, cfgPath);
  push('node >= 18', Number(process.versions.node.split('.')[0]) >= 18, process.version);
  const wantFp = String(cfg.certSha256).toLowerCase();
  report.expectedCertSha256 = wantFp;

  try {
    await preflightPin(cfg);
    push('证书指纹固定校验', true, '通过');
  } catch (err) {
    push('证书指纹固定校验', false, err.message);
    report.ok = false;
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log('❌ 证书指纹校验失败：' + err.message);
    }
    return 1;
  }

  try {
    const me = await request(cfg, 'GET', '/api/auth/me');
    if (me.status === 200 && me.json?.authenticated) {
      report.actor = me.json.actor;
      report.scopes = me.json.scopes;
      report.clientIp = me.json.clientIp;
      push('Token 鉴权', true, `${me.json.actor} scopes=${(me.json.scopes || []).join(',')}`);
    } else {
      push('Token 鉴权', false, `HTTP ${me.status} ${me.json?.msg || ''}`);
      report.ok = false;
    }
  } catch (err) {
    push('Token 鉴权', false, err.message);
    report.ok = false;
  }

  try {
    const devices = await listDevices(cfg);
    report.devices = devices.map((d) => ({
      label: d.label,
      deviceId: d.deviceId,
      online: !!d.online,
      capabilities: d.capabilities || [],
    }));
    push('设备列表', true, `${devices.filter((d) => d.online).length}/${devices.length} 在线`);
  } catch (err) {
    push('设备列表', false, err.message);
    report.ok = false;
  }

  report.ok = report.checks.every((c) => c.ok);
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`LocalLink CLI v${VERSION}  (node ${process.version})`);
    console.log(`配置: ${cfgPath}`);
    console.log(`服务端: ${cfg.baseUrl}`);
    for (const c of report.checks) console.log(`  ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`);
    if (report.devices?.length) {
      console.log('设备:');
      for (const d of report.devices) {
        console.log(`  - ${d.label} ${d.online ? '[online]' : '[offline]'} caps=${d.capabilities.join(',')}`);
      }
    }
  }
  return report.ok ? 0 : 1;
}

async function cmdDevices(ctx) {
  const devices = await listDevices(ctx.cfg);
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, devices }, null, 2));
    return 0;
  }
  if (!devices.length) {
    console.log('（没有任何设备，请先在网页上「新增设备」并完成安装）');
    return 0;
  }
  for (const d of devices) {
    console.log(
      `${d.online ? '●' : '○'} ${d.label || d.deviceId}\n    id=${d.deviceId} caps=${(d.capabilities || []).join(',') || '-'} ` +
        `ip=${d.remoteIp || '-'} agent=${d.agentVer || '-'}`
    );
  }
  return 0;
}

async function cmdSendText(ctx) {
  const [devSpec, ...rest] = ctx.positionals;
  const text = readScriptArg(rest.join(' '));
  if (!text) throw new CliError('用法: send-text <dev> <文本|@文件>', 'E_USAGE');
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
  const res = await api(ctx.cfg, 'POST', `/api/devices/${dev.deviceId}/text`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, target: 'inbox' }),
  });
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, device: dev.label, data: res.data }, null, 2));
  else console.log(`✅ 已发送到 ${dev.label}（${res.data?.bytes ?? Buffer.byteLength(text)} bytes，落盘 ${res.data?.savedPath || '-'}）`);
  return 0;
}

async function cmdGetText(ctx) {
  const [devSpec] = ctx.positionals;
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
  const res = await api(ctx.cfg, 'GET', `/api/devices/${dev.deviceId}/text?target=inbox`);
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, device: dev.label, ...res.data }, null, 2));
  else console.log(res.data?.text || '（收件箱为空）');
  return 0;
}

async function cmdLs(ctx) {
  const [devSpec, dir] = ctx.positionals;
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
  const qs = new URLSearchParams();
  if (dir) qs.set('path', dir);
  if (ctx.flags.pattern) qs.set('pattern', ctx.flags.pattern);
  if (ctx.flags.limit) qs.set('limit', String(ctx.flags.limit));
  const res = await api(ctx.cfg, 'GET', `/api/devices/${dev.deviceId}/files?${qs.toString()}`);
  if (ctx.flags.json)
    console.log(JSON.stringify({ ok: true, device: dev.label, path: res.data?.resolvedPath || '', ...res.data }, null, 2));
  else {
    console.log(`${dev.label}: ${res.data?.resolvedPath || '(默认收件箱)'}  (${res.data?.entries?.length || 0} 项)`);
    for (const e of res.data?.entries || []) {
      const size = e.isDir ? '<DIR>' : String(e.size);
      console.log(`  ${e.isDir ? '📁' : '📄'} ${e.name}  ${size}  ${new Date(e.mtime || e.modifiedAt || Date.now()).toLocaleString('zh-CN', { hour12: false })}`);
    }
    if (res.data?.truncated) console.log(`  ...（已截断，用 --limit 调整）`);
  }
  return 0;
}

async function cmdPush(ctx) {
  const [devSpec, localFile, destPathArg] = ctx.positionals;
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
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

  await preflightPin(ctx.cfg);
  const { options } = makeRequestOptions(
    ctx.cfg,
    'POST',
    `/api/devices/${dev.deviceId}/upload`,
    {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(filename),
      'X-Dest-Path': encodeURIComponent(dest),
      'X-Conflict': conflict,
    },
    ctx.cfg.token
  );
  const start = await new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (!json?.ok) return reject(new CliError(json?.msg || `上传失败 HTTP ${res.statusCode}`, json?.code || 'E_UPLOAD'));
        resolve(json);
      });
    });
    req.on('socket', (socket) => {
      const check = () => { try { verifySocket(socket, ctx.cfg); } catch (e) { req.destroy(e); } };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', reject);
    fs.createReadStream(localFile).pipe(req);
    void stat;
  });

  const transferId = start.transfer.transferId;
  if (!ctx.flags.json) process.stderr.write(`上传中 ${filename} (${stat.size} bytes) ... `);
  const done = await waitTransfer(ctx.cfg, transferId, ctx.flags.timeout || 180000);
  if (done.status !== 'completed') {
    throw new CliError(`上传失败: ${done.errorCode || done.status} ${done.errorMsg || ''}`, done.errorCode || 'E_UPLOAD');
  }
  if (done.sha256 && sha && done.sha256 !== sha) {
    throw new CliError(`落盘 sha256 不一致\n  本地: ${sha}\n  远端: ${done.sha256}`, 'E_HASH');
  }
  if (ctx.flags.json) console.log(JSON.stringify({ ok: true, device: dev.label, transfer: done }, null, 2));
  else console.log(`✅ ${done.finalPath} (${done.size} bytes, sha256=${(done.sha256 || sha).slice(0, 16)}…)`);
  return 0;
}

async function cmdPull(ctx) {
  const [devSpec, remotePath, outDir] = ctx.positionals;
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
  if (!remotePath) throw new CliError('用法: pull <dev> <远端路径> [本地目录]', 'E_USAGE');
  const start = await api(ctx.cfg, 'POST', `/api/devices/${dev.deviceId}/download`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ srcPath: remotePath }),
  });
  const transferId = start.transfer.transferId;
  if (!ctx.flags.json) process.stderr.write(`等待设备回传 ${start.transfer.filename} ... `);
  const ready = await waitTransfer(ctx.cfg, transferId, ctx.flags.timeout || 300000);
  if (ready.status !== 'ready') {
    throw new CliError(`下载失败: ${ready.errorCode || ready.status} ${ready.errorMsg || ''}`, ready.errorCode || 'E_DOWNLOAD');
  }
  const fileRes = await request(ctx.cfg, 'GET', `/api/transfers/${transferId}/file`, { raw: true });
  if (fileRes.status !== 200) throw new CliError(`取回文件失败 HTTP ${fileRes.status}`, 'E_DOWNLOAD');
  const dir = outDir || process.cwd();
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, ready.filename);
  fs.writeFileSync(outPath, fileRes.body);
  const actual = fingerprint(fileRes.body);
  const expected = fileRes.headers['x-file-sha256'] || ready.sha256;
  if (expected && actual !== expected) {
    throw new CliError(`下载 sha256 校验失败\n  期望: ${expected}\n  实际: ${actual}`, 'E_HASH');
  }
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, device: dev.label, path: outPath, size: fileRes.body.length, sha256: actual }, null, 2));
  } else {
    console.log(`✅ ${outPath} (${fileRes.body.length} bytes, sha256=${actual.slice(0, 16)}…)`);
  }
  return 0;
}

async function cmdExec(ctx) {
  const [devSpec, ...rest] = ctx.positionals;
  const script = readScriptArg(rest.join(' '));
  if (!script) throw new CliError('用法: exec <dev> <脚本|@文件> [--shell cmd|powershell]', 'E_USAGE');
  const dev = await resolveDevice(ctx.cfg, devSpec || ctx.flags.device);
  const caps = dev.capabilities || [];
  if (!caps.includes('exec')) {
    throw new CliError(
      `设备 ${dev.label} 未开启执行器（execEnabled=false）。请在该设备安装时勾选「允许远程执行」后重装。`,
      'E_DENY'
    );
  }
  const payload = {
    shell: ctx.flags.shell || 'cmd',
    script,
    timeoutMs: ctx.flags.timeout || 30000,
    workDir: ctx.flags.workDir || '',
  };
  const res = await api(ctx.cfg, 'POST', `/api/devices/${dev.deviceId}/exec`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (ctx.flags.json) {
    console.log(JSON.stringify({ ok: true, device: dev.label, ...res.data }, null, 2));
  } else {
    const d = res.data || {};
    console.log(`[${dev.label}] shell=${d.shell} exit=${d.exitCode} ${d.durationMs}ms${d.timedOut ? ' (超时强杀)' : ''}`);
    if (d.stdout) console.log(d.stdout.replace(/\r\n/g, '\n').trimEnd());
    if (d.stderr) console.log('--- stderr ---\n' + d.stderr.replace(/\r\n/g, '\n').trimEnd());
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
  const { cfg, cfgPath } = loadClientConfig(flags.config);
  const ctx = { cfg, cfgPath, flags, positionals };

  switch (command) {
    case 'doctor': return cmdDoctor(ctx);
    case 'devices': return cmdDevices(ctx);
    case 'send-text': return cmdSendText(ctx);
    case 'get-text': return cmdGetText(ctx);
    case 'ls': return cmdLs(ctx);
    case 'push': return cmdPush(ctx);
    case 'pull': return cmdPull(ctx);
    case 'exec': return cmdExec(ctx);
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
