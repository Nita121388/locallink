/**
 * Phase 3 集成测试：独立进程 PluginHost、通用双向流 plugin.stream、沙箱 UI 托管与 CSP、
 * remote-terminal 实时交互、screen-control-lite 实时抓帧、以及 Worker 崩溃隔离（不拖垮 Core Agent）。
 *
 * 用法：node tests/plugin-stream-ui-test.mjs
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
const tmpDir = path.join(projectRoot, 'tmp', `plugin-stream-${process.pid}`);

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
const readOnlyToken = crypto.randomBytes(32).toString('hex');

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
        { deviceId, label: 'stream-host', platform: process.platform === 'win32' ? 'windows' : 'linux', tokenSha256: sha256Hex(deviceToken) },
      ],
      apiTokens: [
        { name: 'admin-cli', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
        { name: 'ro-cli', tokenSha256: sha256Hex(readOnlyToken), scopes: ['read'] },
      ],
    },
    null,
    2
  )
);

// 手动放一个专门用来验证「进程崩溃隔离」的 worker 插件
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

const srv = createServerApp(serverCfgPath);
await new Promise((resolve) => srv.httpsServer.listen(0, '127.0.0.1', resolve));
const { port } = srv.httpsServer.address();
const baseUrl = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = baseUrl;
const selfCookie = `${srv.auth.cookieName}=${srv.auth.createDeviceSession(deviceId).token}`;
console.log(`[plugin-stream-test] 服务端: ${baseUrl}`);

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

const agentCfgPath = path.join(agentRoot, 'config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      defaultProfile: 'test',
      profiles: {
        test: {
          label: 'stream-host',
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

  await step('S1 沙箱 UI 静态资源托管含严格 CSP 且拦截路径穿越', async () => {
    const okRes = await apiReq('GET', '/api/apps/catalog/remote-terminal/ui/index.html', null, adminToken);
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers['content-security-policy'] || '', /connect-src 'none'/);
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
    assert.match(okRes.raw, /远程交互终端/);

    const trav = await apiReq('GET', '/api/apps/catalog/remote-terminal/ui/../manifest.json', null, adminToken);
    assert.notEqual(trav.status, 200, '路径穿越绝不允许返回 200');
  });

  await step('S2 从市场安装 remote-terminal 并通过 plugin.stream 完成实时命令交互', async () => {
    const inst = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'remote-terminal' }, selfCookie);
    assert.equal(inst.status, 200, inst.raw);

    const opened = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-terminal/sessions`, {}, adminToken);
    assert.equal(opened.status, 201, opened.raw);
    const { sessionId, wsPath } = opened.data ? opened.data : opened.json.data;
    assert.ok(sessionId && wsPath);

    const { ws, waitMsg } = await connectSessionWs(wsPath);
    await waitMsg((m) => m.type === 'session.ready');

    // 一次性 wsToken 二次复用必须被 401 拒绝
    let replayRejected = false;
    await new Promise((res) => {
      const ws2 = new WebSocket(`wss://127.0.0.1:${port}${wsPath}`, { rejectUnauthorized: false });
      ws2.on('unexpected-response', (_req, response) => {
        replayRejected = response.statusCode === 401;
        res();
      });
      ws2.on('error', () => res());
      setTimeout(res, 1500);
    });
    assert.equal(replayRejected, true, '一次性 wsToken 不可重复使用');

    ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'input', text: 'echo PHASE3_TERM_OK\n' } }));
    const out = await waitMsg((m) => m.type === 'stream.data' && String(m.payload?.text || '').includes('PHASE3_TERM_OK'), 12000);
    assert.match(out.payload.text, /PHASE3_TERM_OK/);

    ws.close(1000);
    await new Promise((r) => setTimeout(r, 250));
  });

  await step('S3 从市场安装 screen-control-lite 并通过 443 流拉取真实桌面 JPEG 帧', async () => {
    const inst = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'screen-control-lite' }, selfCookie);
    assert.equal(inst.status, 200, inst.raw);

    const opened = await apiReq('POST', `/api/devices/${deviceId}/apps/screen-control-lite/sessions`, {}, adminToken);
    assert.equal(opened.status, 201, opened.raw);
    const { wsPath } = opened.json.data;

    const { ws, waitMsg } = await connectSessionWs(wsPath);
    await waitMsg((m) => m.type === 'session.ready');

    ws.send(JSON.stringify({ type: 'stream.data', payload: { kind: 'capture', quality: 55, maxWidth: 960 } }));
    const frameMsg = await waitMsg((m) => m.type === 'stream.data' && m.payload?.kind === 'frame', 20000);
    assert.equal(frameMsg.payload.mime, 'image/jpeg');
    assert.ok(frameMsg.payload.width > 0 && frameMsg.payload.height > 0);
    const jpgBuf = Buffer.from(frameMsg.payload.dataBase64, 'base64');
    assert.ok(jpgBuf.length > 2000, `JPEG 体积应 > 2KB，实际 ${jpgBuf.length}`);
    // JPEG 魔数 FF D8 FF
    assert.equal(jpgBuf[0], 0xff);
    assert.equal(jpgBuf[1], 0xd8);
    assert.equal(jpgBuf[2], 0xff);
    console.log(`       (实测流式看屏帧: ${frameMsg.payload.width}x${frameMsg.payload.height}, ${jpgBuf.length} bytes, ${frameMsg.payload.elapsedMs}ms)`);

    ws.close(1000);
    await new Promise((r) => setTimeout(r, 250));
  });

  await step('S4 Worker 进程崩溃隔离：插件崩溃仅上报 E_WORKER_CRASH，Core Agent 100% 在线存活', async () => {
    const opened = await apiReq('POST', `/api/devices/${deviceId}/apps/crash-worker/sessions`, {}, adminToken);
    assert.equal(opened.status, 201, opened.raw);
    const { ws, waitMsg } = await connectSessionWs(opened.json.data.wsPath);
    await waitMsg((m) => m.type === 'session.ready');

    ws.send(JSON.stringify({ type: 'stream.data', payload: { crash: true } }));
    const closed = await waitMsg((m) => m.type === 'close', 8000);
    assert.equal(closed.code, 'E_WORKER_CRASH');

    // 验证 Core Agent 依然完全在线且能响应 apps.refresh
    const alive = await apiReq('GET', `/api/devices/${deviceId}/apps?refresh=1`, null, adminToken);
    assert.equal(alive.status, 200);
    assert.equal(alive.json.data.online, true);
    assert.equal(alive.json.data.refreshed, true);
  });

  await step('S5 权限闸门：只读 Token 403，停用插件后不可创建会话', async () => {
    const ro = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-terminal/sessions`, {}, readOnlyToken);
    assert.equal(ro.status, 403);

    await apiReq('POST', `/api/devices/${deviceId}/apps/remote-terminal/state`, { enabled: false }, adminToken);
    const dis = await apiReq('POST', `/api/devices/${deviceId}/apps/remote-terminal/sessions`, {}, adminToken);
    assert.equal(dis.status, 403);
    assert.equal(dis.json?.code, 'E_DENY');
  });
} finally {
  try { agentProc.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  srv.shutdown();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
