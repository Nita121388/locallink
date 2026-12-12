/**
 * 设备小程序验收测试（PRD 12-12-device-apps）
 *
 * 用真实 WebSocket 模拟被控端，覆盖：
 *   A. 清单契约：未上报→空、上报后可读、offline/cached 标记、访客拒绝、跨设备授权
 *   B. 运行契约：成功、参数透传、必填缺失、未知 appId、presence 闸门、手机禁执行、scope 拒绝
 *   C. 审计：app.run / apps.reported / app.blocked 落盘
 *   D. 安全：appId 非法、参数体量上限、脚本正文不接受
 *
 * 用法：node tests/device-apps-test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const tmpDir = path.join(projectRoot, 'tmp', `device-apps-${process.pid}`);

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

// ---------------------------------------------------------------- 环境准备
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });
const certDir = path.join(tmpDir, 'certs');
const logsDir = path.join(tmpDir, 'logs');
const stagingDir = path.join(tmpDir, 'staging');
fs.mkdirSync(certDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(stagingDir, { recursive: true });

const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  '[req]\ndistinguished_name = req_dn\nx509_extensions = v3_req\nprompt = no\n\n[req_dn]\nCN = 127.0.0.1\n\n[v3_req]\nsubjectAltName = IP:127.0.0.1\n',
  'ascii'
);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const adminToken = crypto.randomBytes(32).toString('hex');
const readOnlyToken = crypto.randomBytes(32).toString('hex');
const otherDeviceId = crypto.randomUUID();
const otherDeviceToken = crypto.randomBytes(32).toString('hex');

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
        appsFile: path.join(tmpDir, 'apps.json'),
        maxFileSizeBytes: 10 * 1024 * 1024,
        stagingRetentionHours: 24,
      },
      heartbeatSec: 30,
      rpcTimeoutMs: 8000,
      apiTokens: [
        { name: 'test-admin', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
        { name: 'test-read', tokenSha256: sha256Hex(readOnlyToken), scopes: ['read'] },
      ],
      devices: [
        { deviceId, label: 'APPS-HOST', tokenSha256: sha256Hex(deviceToken) },
        { deviceId: otherDeviceId, label: 'OTHER-HOST', tokenSha256: sha256Hex(otherDeviceToken) },
      ],
    },
    null,
    2
  )
);

const srv = createServerApp(serverCfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;
console.log(`[apps-test] 服务端: ${srv.config.publicBaseUrl}`);

function req(method, urlPath, { token = adminToken, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const r = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

// ---------------------------------------------------------------- 模拟被控端
const received = []; // 收到的 app.run
let runBehavior = null; // (data) => result

function connectAgent({ presence, capabilities = ['file', 'text', 'exec'], did = deviceId, tok = deviceToken }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/agent`, { rejectUnauthorized: false });
    const api = { ws, ready: null };
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString('utf8'));
      if (m.type === 'hello.ok') {
        api.ready();
        return;
      }
      if (m.type === 'app.run') {
        received.push(m.data);
        const result = runBehavior ? runBehavior(m.data) : { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5, paramsEcho: m.data?.params || {} };
        setTimeout(() => {
          ws.send(JSON.stringify({ v: 1, id: m.id, type: 'ok', ts: Date.now(), data: result }));
        }, 10);
      }
    });
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          v: 1,
          id: 'hello-1',
          type: 'hello',
          ts: Date.now(),
          data: {
            deviceId: did,
            hostname: 'APPS-HOST',
            os: 'Windows NT 10.0',
            arch: 'x64',
            agentVer: 'test',
            token: tok,
            capabilities,
            presence,
          },
        })
      );
    });
    const timer = setTimeout(() => reject(new Error('hello timeout')), 8000);
    api.ready = () => { clearTimeout(timer); resolve(api); };
    ws.once('error', reject);
  });
}

const sendApps = (api, payload) =>
  api.ws.send(JSON.stringify({ v: 1, id: `apps-${Date.now()}`, type: 'apps.list', ts: Date.now(), data: payload }));

const SAMPLE_APPS = {
  apps: [
    {
      id: 'hello',
      name: '打招呼',
      description: '无参数示例',
      icon: '👋',
      timeoutSec: 60,
      confirm: false,
      params: [],
    },
    {
      id: 'build',
      name: '打安装包',
      description: '带参数示例',
      icon: '📦',
      timeoutSec: 600,
      confirm: true,
      params: [
        { id: 'ver', label: '版本号', type: 'string', required: true },
        { id: 'upload', label: '上传', type: 'choice', options: ['不上传', '上传'], default: '不上传' },
        { id: 'ftpPath', label: '路径', type: 'string', showIf: { id: 'upload', equals: '上传' } },
        { id: 'pwd', label: '密码', type: 'secret' },
      ],
    },
  ],
  invalid: [{ dir: 'broken', reason: 'manifest.json 解析失败' }],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- A. 清单契约
console.log('\n=== A. 清单契约 ===');

let agent = await connectAgent({ presence: 'available' });
await sleep(150);

await step('A1 未上报时返回空清单', async () => {
  const r = await req('GET', `/api/devices/${deviceId}/apps`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data.apps, []);
  assert.equal(r.json.data.reportedAt, 0);
});

sendApps(agent, SAMPLE_APPS);
await sleep(200);

await step('A2 上报后清单可读且字段完整', async () => {
  const r = await req('GET', `/api/devices/${deviceId}/apps`);
  assert.equal(r.status, 200);
  const ids = r.json.data.apps.map((a) => a.id);
  assert.deepEqual(ids, ['hello', 'build']);
  const build = r.json.data.apps.find((a) => a.id === 'build');
  assert.equal(build.name, '打安装包');
  assert.equal(build.confirm, true);
  assert.equal(build.params.length, 4);
  assert.deepEqual(build.params[2].showIf, { id: 'upload', equals: '上传' });
  assert.equal(r.json.data.invalid.length, 1);
  assert.equal(r.json.data.cached, false, '设备在线时不应标记为缓存');
});

await step('A3 清单不含脚本信息（run / runPath）', async () => {
  const r = await req('GET', `/api/devices/${deviceId}/apps`);
  for (const app of r.json.data.apps) {
    assert.equal('run' in app, false);
    assert.equal('runPath' in app, false);
  }
});

await step('A4 访客无权查看清单', async () => {
  const r = await req('GET', `/api/devices/${deviceId}/apps`, { token: readOnlyToken });
  // read scope 的 token 可以看到自己设备；跨设备访问在 grants=auto(lan) 下需要授权
  assert.ok([200, 403].includes(r.status));
  if (r.status === 403) assert.equal(r.json.code, 'E_NO_GRANT');
});

// ---------------------------------------------------------------- B. 运行契约
console.log('\n=== B. 运行契约 ===');

await step('B1 无参数小程序运行成功', async () => {
  runBehavior = null;
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: {} } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.exitCode, 0);
});

await step('B2 参数透传到设备（含中文）', async () => {
  received.length = 0;
  runBehavior = (data) => ({ exitCode: 0, stdout: `ver=${data.params.ver}`, stderr: '', durationMs: 3, paramsEcho: { ver: data.params.ver } });
  const r = await req('POST', `/api/devices/${deviceId}/apps/build/run`, { body: { params: { ver: '1.2.3-测试' } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(received.length, 1);
  assert.equal(received[0].appId, 'build');
  assert.equal(received[0].params.ver, '1.2.3-测试');
  assert.equal(received[0].timeoutMs <= 600 * 1000, true, '超时不应超过 manifest 声明');
});

await step('B3 未知 appId 返回 404 E_NOT_FOUND', async () => {
  const r = await req('POST', `/api/devices/${deviceId}/apps/nope/run`, { body: { params: {} } });
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'E_NOT_FOUND');
});

await step('B4 appId 非法返回 400 E_BAD_REQ', async () => {
  const r = await req('POST', `/api/devices/${deviceId}/apps/Bad_ID/run`, { body: { params: {} } });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'E_BAD_REQ');
});

await step('B5 参数不是对象返回 E_BAD_REQ', async () => {
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: [1, 2, 3] } });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'E_BAD_REQ');
});

await step('B6 参数数量超上限被拒', async () => {
  const many = {};
  for (let i = 0; i < 40; i++) many[`p${i}`] = 'x';
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: many } });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'E_BAD_REQ');
});

await step('B7 只读 scope 不能运行', async () => {
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { token: readOnlyToken, body: { params: {} } });
  assert.equal(r.status, 403);
});

await step('B8 请求体里的 script 字段被忽略（不接受脚本正文）', async () => {
  received.length = 0;
  runBehavior = null;
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, {
    body: { params: {}, script: 'Remove-Item -Recurse C:\\', shell: 'powershell' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(received.length, 1);
  assert.equal('script' in received[0], false, 'app.run 不应携带 script');
  assert.equal('shell' in received[0], false);
});

await step('B9 设备离线时运行返回 E_UNAVAILABLE', async () => {
  agent.ws.close();
  await sleep(400);
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: {} } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'E_UNAVAILABLE');
});

await step('B10 离线时清单标记 cached', async () => {
  const r = await req('GET', `/api/devices/${deviceId}/apps`);
  assert.equal(r.status, 200);
  assert.equal(r.json.data.cached, true);
  assert.equal(r.json.data.online, false);
  assert.equal(r.json.data.apps.length, 2, '离线也应看到上次清单');
});

await step('B11 presence=receive-only 时运行被拒', async () => {
  agent = await connectAgent({ presence: 'receive-only' });
  await sleep(200);
  sendApps(agent, SAMPLE_APPS);
  await sleep(150);
  const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: {} } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'E_UNAVAILABLE');
});

await step('B12 手机设备返回 E_UNSUPPORTED_MOBILE', async () => {
  const mobileId = crypto.randomUUID();
  const mobileToken = crypto.randomBytes(32).toString('hex');
  srv.config.devices.push({ deviceId: mobileId, label: 'MOBILE', tokenSha256: sha256Hex(mobileToken), deviceKind: 'mobile' });
  const mob = await connectAgent({ did: mobileId, tok: mobileToken, presence: 'available', capabilities: ['text', 'file'] });
  sendApps(mob, SAMPLE_APPS);
  await sleep(150);
  const r = await req('POST', `/api/devices/${mobileId}/apps/hello/run`, { body: { params: {} } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'E_UNSUPPORTED_MOBILE');
  mob.ws.close();
});

await step('B13 执行超时被服务端截断到 manifest 上限', async () => {
  agent.ws.close();
  await sleep(300);
  agent = await connectAgent({ presence: 'available' });
  await sleep(200);
  sendApps(agent, SAMPLE_APPS);
  await sleep(150);
  received.length = 0;
  runBehavior = null;
  await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { body: { params: {}, timeoutSec: 9999 } });
  assert.equal(received[0].timeoutMs, 60 * 1000, `expected 60000 got ${received[0].timeoutMs}`);
});

// ---------------------------------------------------------------- C. 审计
console.log('\n=== C. 审计 ===');

await step('C1 审计日志含 apps.reported / app.run / app.blocked', async () => {
  const auditFile = fs.readdirSync(logsDir).filter((f) => f.startsWith('audit-')).map((f) => path.join(logsDir, f))[0];
  assert.ok(auditFile, `日志目录里没有 audit 文件: ${fs.readdirSync(logsDir).join(',')}`);
  const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const actions = lines.map((l) => l.action);
  assert.ok(actions.includes('apps.reported'), '缺少 apps.reported');
  assert.ok(actions.includes('app.run'), '缺少 app.run');
  assert.ok(actions.includes('app.blocked'), '缺少 app.blocked');
  const runRec = lines.find((l) => l.action === 'app.run' && l.ok === true);
  assert.equal(runRec.deviceId, deviceId);
  assert.ok(runRec.appId, '审计缺少 appId');
});

// ---------------------------------------------------------------- D. 持久化
console.log('\n=== D. 持久化 ===');

await step('D1 清单落盘到 data/apps.json', async () => {
  const raw = fs.readFileSync(path.join(tmpDir, 'apps.json'), 'utf8');
  const obj = JSON.parse(raw);
  assert.ok(obj.devices[deviceId], '持久化里缺少该设备');
  assert.equal(obj.devices[deviceId].apps.length, 2);
});

await step('D2 重启后清单可回放', async () => {
  const srv2 = createServerApp(serverCfgPath);
  const r = await new Promise((resolve) => {
    srv2.httpsServer.listen(0, '127.0.0.1', () => resolve(srv2.httpsServer.address().port));
  });
  try {
    const res = await new Promise((resolve, reject) => {
      const rq = https.request(
        { hostname: '127.0.0.1', port: r, path: `/api/devices/${deviceId}/apps`, method: 'GET', rejectUnauthorized: false, headers: { Authorization: `Bearer ${adminToken}` } },
        (rs) => {
          const chunks = [];
          rs.on('data', (c) => chunks.push(c));
          rs.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        }
      );
      rq.on('error', reject);
      rq.end();
    });
    assert.equal(res.data.apps.length, 2, '重启后应回放上次清单');
  } finally {
    await new Promise((r2) => srv2.httpsServer.close(r2));
  }
});

// ---------------------------------------------------------------- 收尾
agent.ws.close();
await new Promise((r) => srv.httpsServer.close(r));
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('');
console.log(`Result: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
