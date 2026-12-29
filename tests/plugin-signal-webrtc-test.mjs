/**
 * Phase 4 集成测试：通用 plugin.signal 双向信令（negotiate / offer / answer / ice）+
 * remote-desktop-webrtc 市场安装 + 常驻高速桌面采集引擎（验证多帧热态低延迟）+ 干净退出。
 *
 * 用法：node tests/plugin-signal-webrtc-test.mjs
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
const tmpDir = path.join(projectRoot, 'tmp', `plugin-signal-${process.pid}`);

let pass = 0;
let fail = 0;
async function step(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    fail++;
    console.log(`[FAIL] ${name}\n       ${err.message}`);
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
const certDir = path.join(tmpDir, 'certs');
const logsDir = path.join(tmpDir, 'logs');
const stagingDir = path.join(tmpDir, 'staging');
const agentRoot = path.join(tmpDir, 'agent');
const appsDir = path.join(agentRoot, 'apps');
fs.mkdirSync(certDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(stagingDir, { recursive: true });
fs.mkdirSync(appsDir, { recursive: true });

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
      devices: [
        { deviceId, label: 'webrtc-host', platform: process.platform === 'win32' ? 'windows' : 'linux', tokenSha256: sha256Hex(deviceToken) },
      ],
      apiTokens: [
        { name: 'admin-cli', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
      ],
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
console.log(`[plugin-signal-test] 服务端: ${baseUrl}`);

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
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const agentCfgPath = path.join(agentRoot, 'config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      defaultProfile: 'test',
      profiles: {
        test: {
          label: 'webrtc-host',
          baseUrl,
          certSha256: certFingerprint,
          deviceId,
          deviceToken,
          platform: process.platform === 'win32' ? 'windows' : 'linux',
          presence: 'available',
          inboxDir: path.join(agentRoot, 'inbox'),
          allowedRoots: [path.join(agentRoot, 'inbox')],
          logsDir: path.join(agentRoot, 'logs'),
          cacheDir: path.join(agentRoot, 'cache'),
          appsDir,
          identityPort: 0,
        },
      },
    },
    null,
    2
  )
);

const agentLogs = [];
const agentProc = spawn(process.execPath, [path.join(projectRoot, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
  env: { ...process.env, LOCALLINK_IDENTITY_PORTS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
agentProc.stdout.on('data', (d) => agentLogs.push(d.toString('utf8')));
agentProc.stderr.on('data', (d) => agentLogs.push(d.toString('utf8')));

async function waitOnline() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await apiReq('GET', `/api/devices/${deviceId}/apps`, null, adminToken);
    if (r.status === 200 && r.json?.data?.online) return;
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error(`等待 agent 上线超时:\n${agentLogs.join('')}`);
}

function connectSessionWs(wsPath) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${wsPath}`, { rejectUnauthorized: false });
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      const idx = waiters.findIndex((w) => w.pred(m));
      if (idx >= 0) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(m);
      } else {
        inbox.push(m);
      }
    });
    const waitMsg = (pred, timeoutMs = 15000) => {
      const idx = inbox.findIndex(pred);
      if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`等待 WS 消息超时 (${timeoutMs}ms)`)), timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    ws.once('open', () => resolve({ ws, waitMsg }));
    ws.once('error', reject);
  });
}

try {
  await waitOnline();

  await step('W1 市场含全部 5 个官方插件并可一键安装 remote-desktop-webrtc', async () => {
    const cat = await apiReq('GET', `/api/apps/catalog?deviceId=${deviceId}`, null, selfCookie);
    assert.equal(cat.status, 200);
    const ids = cat.json.data.items.map((i) => i.id);
    for (const need of ['quick-screenshot', 'system-pulse', 'remote-terminal', 'screen-control-lite', 'remote-desktop-webrtc']) {
      assert.ok(ids.includes(need), `市场缺少 ${need}，实际: ${ids}`);
    }
    const inst = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'remote-desktop-webrtc' }, selfCookie);
    assert.equal(inst.status, 200, inst.raw);
  });

  await step('W2 plugin.signal 双向转发 negotiate / offer / ice 完整透传', async () => {
    const opened = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-desktop-webrtc/sessions`, {}, adminToken);
    assert.equal(opened.status, 201, opened.raw);
    assert.equal(opened.json.data.meta.webrtcSignalingReady, true);

    const { ws, waitMsg } = await connectSessionWs(opened.json.data.wsPath);
    await waitMsg((m) => m.type === 'session.ready');

    // 1) negotiate
    ws.send(JSON.stringify({ type: 'signal', payload: { kind: 'negotiate', caps: ['webrtc', 'persistent-stream'] } }));
    const caps = await waitMsg((m) => m.type === 'signal' && m.payload?.kind === 'capabilities');
    assert.equal(caps.payload.webrtcSignalingReady, true);
    assert.ok(Array.isArray(caps.payload.lanIps));

    // 2) SDP offer -> answer
    ws.send(JSON.stringify({ type: 'signal', payload: { kind: 'offer', type: 'offer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' } }));
    const ans = await waitMsg((m) => m.type === 'signal' && m.payload?.kind === 'answer');
    assert.equal(ans.payload.echoOfferType, 'offer');
    assert.equal(ans.payload.fallback, 'persistent-stream');

    // 3) ICE candidate -> ack
    ws.send(JSON.stringify({ type: 'signal', payload: { kind: 'ice', candidate: 'candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host' } }));
    const iceAck = await waitMsg((m) => m.type === 'signal' && m.payload?.kind === 'ice.ack');
    assert.equal(iceAck.payload.candidateReceived, true);

    // 4) 常驻高速桌面采集引擎：连抓 3 帧验证热态显著加速 + JPEG 魔数
    ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'capture', quality: 60, maxWidth: 960 } }));
    const f1 = await waitMsg((m) => m.type === 'stream.data' && m.payload?.kind === 'frame', 20000);
    ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'capture', quality: 60, maxWidth: 960 } }));
    const f2 = await waitMsg((m) => m.type === 'stream.data' && m.payload?.kind === 'frame', 10000);
    ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'capture', quality: 60, maxWidth: 960 } }));
    const f3 = await waitMsg((m) => m.type === 'stream.data' && m.payload?.kind === 'frame', 10000);

    for (const f of [f1, f2, f3]) {
      const buf = Buffer.from(f.payload.dataBase64, 'base64');
      assert.equal(buf[0], 0xff);
      assert.equal(buf[1], 0xd8);
      assert.equal(buf[2], 0xff);
      assert.ok(buf.length > 2000);
    }
    console.log(`       (常驻采集引擎实测耗时: 帧1=${f1.payload.elapsedMs}ms, 热态帧2=${f2.payload.elapsedMs}ms, 热态帧3=${f3.payload.elapsedMs}ms)`);
    assert.ok(f3.payload.elapsedMs < 2000, `热态帧耗时应 <2000ms，实际 ${f3.payload.elapsedMs}ms`);

    ws.close(1000);
    await new Promise((r) => setTimeout(r, 250));
  });
} finally {
  try { agentProc.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  srv.shutdown();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
