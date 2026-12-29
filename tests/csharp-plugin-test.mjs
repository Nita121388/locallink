/**
 * Phase 5 C# 被控端双端一致端到端测试：
 * 启动真实编译产物 agent/bin/AnyDoorAgent.exe（v0.2.0.0）+ 真实服务端，验证：
 * 1. 上线自动上报 apps.list（reportedAt > 0）与 apps.refresh 实时重扫；
 * 2. 设备主权：admin CLI 直接装返回 403 E_DENY；本机 cookie 一键安装 4 个官方插件并校验 SHA-256 与 plugins.json；
 * 3. 脚本小程序运行：system-pulse 输出系统状态；quick-screenshot 真实截屏并经 PUT /transfer 上传 PNG 产物进聊天流；
 * 4. 独立进程 Worker 宿主：remote-terminal 双向流执行命令；remote-desktop-webrtc 信令协商 + 真机抓帧；
 * 5. Worker 崩溃隔离：crash-worker exit(42) 后返回 E_WORKER_CRASH，C# Core Agent 仍 100% 在线；
 * 6. 停用 / 启用 / 卸载完整生命周期。
 *
 * 用法：node tests/csharp-plugin-test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const agentExe = path.join(projectRoot, 'agent', 'bin', 'AnyDoorAgent.exe');

if (process.platform !== 'win32') {
  console.log(`[skip] C# AnyDoorAgent.exe 测试仅在 Windows 运行，当前平台 ${process.platform} 跳过。`);
  process.exit(0);
}
if (!fs.existsSync(agentExe)) {
  assert.fail(`缺少编译产物: ${agentExe}（请先运行 powershell -File agent/build.ps1）`);
}

let pass = 0;
let fail = 0;
async function step(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    fail++;
    console.log(`[FAIL] ${name}\n       ${err.stack || err.message}`);
  }
}

const tmpDir = path.join(projectRoot, 'tmp', `csharp-plugin-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
const certDir = path.join(tmpDir, 'certs');
const logsDir = path.join(tmpDir, 'logs');
const stagingDir = path.join(tmpDir, 'staging');
const inboxDir = path.join(tmpDir, 'inbox');
const appsDir = path.join(tmpDir, 'apps');
fs.mkdirSync(certDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(stagingDir, { recursive: true });
fs.mkdirSync(inboxDir, { recursive: true });
fs.mkdirSync(appsDir, { recursive: true });

// 预置一个崩溃隔离测试 worker
const crashDir = path.join(appsDir, 'crash-worker');
fs.mkdirSync(crashDir, { recursive: true });
fs.writeFileSync(
  path.join(crashDir, 'manifest.json'),
  JSON.stringify({ id: 'crash-worker', name: '崩溃隔离测试', kind: 'interactive', runtime: 'worker', run: 'worker.mjs' }),
  'utf8'
);
fs.writeFileSync(
  path.join(crashDir, 'worker.mjs'),
  `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'init') process.stdout.write(JSON.stringify({ type: 'ready', meta: { ok: true } }) + '\\n');
  if (m.type === 'stream.data' && m.payload?.crash) process.exit(42);
});
`,
  'utf8'
);

const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  '[req]\ndistinguished_name = req_dn\nx509_extensions = v3_req\nprompt = no\n\n[req_dn]\nCN = 127.0.0.1\n\n[v3_req]\nsubjectAltName = IP:127.0.0.1\n',
  'ascii'
);
execFileSync(
  'openssl',
  ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath],
  { stdio: 'pipe' }
);
const fpRaw = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' });
const certFingerprint = fpRaw.replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();

const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const adminToken = crypto.randomBytes(32).toString('hex');

const serverCfgPath = path.join(tmpDir, 'server-config.json');
fs.writeFileSync(
  serverCfgPath,
  JSON.stringify(
    {
      host: '127.0.0.1',
      port: 0,
      publicBaseUrl: 'https://127.0.0.1:0',
      tls: { certPath, keyPath },
      storage: {
        stagingDir,
        logsDir,
        historyFile: path.join(tmpDir, 'transfers.jsonl'),
        messagesFile: path.join(tmpDir, 'messages.jsonl'),
        appsFile: path.join(tmpDir, 'apps.json'),
        pluginRequestsFile: path.join(tmpDir, 'plugin-requests.jsonl'),
      },
      devices: [{ deviceId, label: 'CSHARP-WIN', platform: 'windows', tokenSha256: sha256Hex(deviceToken) }],
      apiTokens: [{ name: 'admin-cli', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    },
    null,
    2
  )
);

const srv = createServerApp(serverCfgPath);
await new Promise((resolve) => srv.httpsServer.listen(0, '127.0.0.1', resolve));
const { port } = srv.httpsServer.address();
const baseUrl = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = baseUrl;
const selfCookie = `${srv.auth.cookieName}=${srv.auth.createDeviceSession(deviceId).token}`;
console.log(`[csharp-plugin-test] 服务端: ${baseUrl}`);

function apiReq(method, urlPath, body, authVal = selfCookie) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const isCookie = String(authVal || '').includes('=');
    const req = https.request(
      `${baseUrl}${urlPath}`,
      {
        method,
        rejectUnauthorized: false,
        headers: {
          ...(isCookie ? { Cookie: authVal } : { Authorization: `Bearer ${authVal}` }),
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const agentCfgPath = path.join(tmpDir, 'agent-config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      serverWssUrl: `wss://127.0.0.1:${port}/agent`,
      deviceId,
      deviceToken,
      pinnedCertSha256: [certFingerprint],
      inboxDir,
      logsDir,
      appsDir,
      allowedRoots: [inboxDir],
      maxConcurrentTransfers: 3,
      autoUpdate: false,
      execEnabled: true,
    },
    null,
    2
  )
);

const agentLogs = [];
const agentProc = spawn(
  agentExe,
  ['--console', '--config', agentCfgPath, '--mutex', `AnyDoorCSharpPluginTest-${process.pid}`],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(tmpDir, 'identity.json') },
  }
);
agentProc.stdout.on('data', (d) => agentLogs.push(d.toString('utf8')));
agentProc.stderr.on('data', (d) => agentLogs.push(d.toString('utf8')));

async function waitOnline(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (srv.hub.isOnline(deviceId)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('C# AnyDoorAgent.exe 未能在超时内上线:\n' + agentLogs.join(''));
}

async function waitReportedApps(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await apiReq('GET', `/api/devices/${deviceId}/apps`);
    if (r.status === 200 && r.json?.data?.reportedAt > 0) return r.json.data;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('C# Agent 未自动上报 apps.list');
}

function connectSessionWs(wsPath) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${wsPath}`, { rejectUnauthorized: false });
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (waiters.length) {
        const fn = waiters.shift();
        fn(msg);
      } else {
        queue.push(msg);
      }
    });
    ws.nextMsg = (timeoutMs = 15000) =>
      new Promise((res, rej) => {
        if (queue.length) return res(queue.shift());
        const t = setTimeout(() => rej(new Error(`WS 等待消息超时 (${timeoutMs}ms)`)), timeoutMs);
        waiters.push((m) => { clearTimeout(t); res(m); });
      });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

try {
  await waitOnline();

  // 切到 available 以允许运行小程序与交互式插件
  const pres = await apiReq('POST', `/api/devices/${deviceId}/presence`, { mode: 'available', ttlMinutes: 0 });
  assert.equal(pres.status, 200, '切换 available 失败: ' + pres.raw);

  await step('1. C# Agent 上线自动上报 apps.list 且支持 apps.refresh 实时重扫', async () => {
    const reported = await waitReportedApps();
    assert.ok(reported.reportedAt > 0, 'reportedAt 应大于 0');
    assert.ok(reported.apps.some((a) => a.id === 'crash-worker'), '应扫描到预置的 crash-worker');

    const refreshed = await apiReq('GET', `/api/devices/${deviceId}/apps?refresh=1`);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json?.data?.refreshed, true, 'C# Agent 必须支持 apps.refresh 实时重扫');
  });

  await step('2. 设备主权校验 + 本机安装 4 个官方插件（SHA-256 校验与 plugins.json 落盘）', async () => {
    // 管理员 CLI 也不能替设备静默安装
    const blocked = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'system-pulse' }, adminToken);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json?.code, 'E_DENY');

    for (const pid of ['system-pulse', 'quick-screenshot', 'remote-terminal', 'remote-desktop-webrtc']) {
      const r = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: pid });
      assert.equal(r.status, 200, `安装 ${pid} 失败: ${r.raw}`);
      assert.equal(r.json?.ok, true);
      assert.equal(r.json?.data?.plugin?.id, pid);
      assert.ok(fs.existsSync(path.join(appsDir, pid, 'manifest.json')), `${pid} 目录应已原子解包`);
    }

    const stateJson = JSON.parse(fs.readFileSync(path.join(appsDir, 'plugins.json'), 'utf8'));
    assert.equal(stateJson.plugins['quick-screenshot']?.managed, true);
    assert.equal(stateJson.plugins['remote-desktop-webrtc']?.enabled, true);
  });

  await step('3. 运行 system-pulse 与 quick-screenshot（真实 PNG 产物上传并写入聊天流）', async () => {
    const pulse = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/run`, { params: {} });
    assert.equal(pulse.status, 200, pulse.raw);
    assert.equal(pulse.json?.data?.exitCode, 0, pulse.raw);
    assert.ok(pulse.json?.data?.stdout?.includes('内存'), '应无乱码输出中文系统状态: ' + pulse.json?.data?.stdout);

    const shot = await apiReq('POST', `/api/devices/${deviceId}/apps/quick-screenshot/run`, { params: {} });
    assert.equal(shot.status, 200, shot.raw);
    assert.equal(shot.json?.data?.exitCode, 0, shot.raw);
    const art = shot.json?.data?.artifact;
    assert.ok(art && art.transferId && art.size > 1000, '应上传真实截屏 PNG 产物: ' + shot.raw);
    assert.ok(/\.png$/i.test(art.filename), '截屏产物应为 PNG: ' + art.filename);

    // 校验聊天流已写入产物气泡
    const msgs = await apiReq('GET', `/api/devices/${deviceId}/messages`);
    assert.equal(msgs.status, 200);
    const msgList = msgs.json?.messages || msgs.json?.data?.messages || [];
    const hasArtBubble = msgList.some(
      (m) => m.kind === 'file' && (m.transferId === art.transferId || m.data?.transferId === art.transferId)
    );
    assert.ok(hasArtBubble, '聊天流应出现截屏文件消息: ' + msgs.raw);
  });

  await step('4. C# Worker 宿主：remote-terminal 实时命令双向流', async () => {
    const open = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-terminal/sessions`, { params: {} });
    assert.equal(open.status, 201, open.raw);
    const ws = await connectSessionWs(open.json.data.wsPath);
    try {
      const ready = await ws.nextMsg(8000);
      assert.equal(ready.type, 'session.ready');
      ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'input', text: 'Write-Output "CSHARP_WORKER_OK"\r\n' } }));
      let got = '';
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline && !got.includes('CSHARP_WORKER_OK')) {
        const m = await ws.nextMsg(Math.max(1000, deadline - Date.now()));
        if (m.type === 'stream.data' && m.payload?.text) got += String(m.payload.text);
      }
      assert.ok(got.includes('CSHARP_WORKER_OK'), '未收到终端回显，实际输出: ' + got);
    } finally {
      ws.close();
    }
  });

  await step('5. C# Worker 宿主：remote-desktop-webrtc 信令协商 + 真机屏幕抓帧', async () => {
    const open = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-desktop-webrtc/sessions`, { params: {} });
    assert.equal(open.status, 201, open.raw);
    const ws = await connectSessionWs(open.json.data.wsPath);
    try {
      const ready = await ws.nextMsg(8000);
      assert.equal(ready.type, 'session.ready');

      ws.send(JSON.stringify({ type: 'signal', payload: { kind: 'negotiate', supportsWebRtc: true, preferredFps: 10 } }));
      let negAck = null;
      const d1 = Date.now() + 10000;
      while (Date.now() < d1 && !negAck) {
        const m = await ws.nextMsg(Math.max(1000, d1 - Date.now()));
        if (m.type === 'signal' && m.payload?.kind === 'capabilities') negAck = m.payload;
      }
      assert.ok(negAck && negAck.webrtcSignalingReady === true, '应收到 capabilities 协商回执');

      ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'capture', quality: 55, maxWidth: 960 } }));
      let frame = null;
      const d2 = Date.now() + 15000;
      while (Date.now() < d2 && !frame) {
        const m = await ws.nextMsg(Math.max(1000, d2 - Date.now()));
        if (m.type === 'stream.data' && m.payload?.kind === 'frame') frame = m.payload;
      }
      assert.ok(frame && frame.dataBase64 && frame.dataBase64.length > 500, '应收到有效 JPEG 画面帧');
    } finally {
      ws.close();
    }
  });

  await step('6. Worker 崩溃隔离：crash-worker 异常退出上报 E_WORKER_CRASH 且 Core Agent 保持在线', async () => {
    const open = await apiReq('POST', `/api/devices/${deviceId}/apps/crash-worker/sessions`, { params: {} });
    assert.equal(open.status, 201, open.raw);
    const ws = await connectSessionWs(open.json.data.wsPath);
    try {
      await ws.nextMsg(5000); // session.ready
      ws.send(JSON.stringify({ type: 'stream.data', payload: { crash: true } }));
      let closed = null;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !closed) {
        const m = await ws.nextMsg(Math.max(1000, deadline - Date.now()));
        if (m.type === 'close') closed = m;
      }
      assert.ok(closed, '应收到 close 事件');
      assert.equal(closed.code, 'E_WORKER_CRASH');
    } finally {
      ws.close();
    }

    // Core Agent 必须依然在线且可正常响应 RPC
    assert.equal(srv.hub.isOnline(deviceId), true);
    const alive = await apiReq('GET', `/api/devices/${deviceId}/apps?refresh=1`);
    assert.equal(alive.status, 200);
    assert.equal(alive.json?.data?.refreshed, true);
  });

  await step('7. 插件停用 / 启用 / 卸载完整闭环', async () => {
    const dis = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/state`, { enabled: false });
    assert.equal(dis.status, 200, dis.raw);
    const blockedRun = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/run`, { params: {} });
    assert.equal(blockedRun.status, 403);

    const ena = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/state`, { enabled: true });
    assert.equal(ena.status, 200, ena.raw);

    const rm = await apiReq('DELETE', `/api/devices/${deviceId}/apps/system-pulse`);
    assert.equal(rm.status, 200, rm.raw);
    assert.equal(fs.existsSync(path.join(appsDir, 'system-pulse')), false, '卸载后插件目录应被清理');
  });
} finally {
  try { srv.close(); } catch {}
  await new Promise((r) => setTimeout(r, 400));
  try { agentProc.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}

console.log(`\n[csharp-plugin-test] 完成：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('--- C# Agent Logs ---\n' + agentLogs.join(''));
  process.exit(1);
}
process.exit(0);
