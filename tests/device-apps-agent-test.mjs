/**
 * 真实 agent-node 端到端测试（PRD 12-12-device-apps）
 *
 * 与 device-apps-test.mjs 的区别：那个用模拟 WebSocket 验证服务端契约；
 * 这个拉起**真实的 agent-node 进程**，验证：
 *   E1 agent 上线后自动上报清单（无需人工触发）
 *   E2 无参数小程序真实执行，stdout 正确
 *   E3 参数注入环境变量（含中文）
 *   E4 参数含 shell 元字符时原样送达、不被执行（注入防护）
 *   E5 必填缺失在设备侧也被拦（服务端与设备双重校验）
 *   E6 删除目录后重新扫描，清单变化
 *   E7 无 manifest 的目录不出现
 *
 * 用法：node tests/device-apps-agent-test.mjs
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
const tmpDir = path.join(projectRoot, 'tmp', `device-apps-agent-${process.pid}`);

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

// ---------------------------------------------------------------- 环境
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
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });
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
        appsFile: path.join(tmpDir, 'apps.json'),
        maxFileSizeBytes: 10 * 1024 * 1024,
        stagingRetentionHours: 24,
      },
      heartbeatSec: 30,
      rpcTimeoutMs: 15000,
      apiTokens: [{ name: 'test-admin', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
      devices: [{ deviceId, label: 'AGENT-NODE-HOST', tokenSha256: sha256Hex(deviceToken) }],
    },
    null,
    2
  )
);

const srv = createServerApp(serverCfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;
console.log(`[agent-test] 服务端: ${srv.config.publicBaseUrl}`);

function req(method, urlPath, body = null) {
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
          Authorization: `Bearer ${adminToken}`,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 15000, interval = 250, label = '条件' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(interval);
  }
  throw new Error(`等待超时: ${label}`);
}

// ---------------------------------------------------------------- demo 小程序
function writeApp(id, manifest, scriptName, scriptBody) {
  const dir = path.join(appsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, scriptName), scriptBody, 'utf8');
  return dir;
}

const isWin = process.platform === 'win32';
const scriptExt = isWin ? 'run.ps1' : 'run.sh';

writeApp(
  'hello',
  { name: '打招呼', description: '无参数示例', icon: '👋', timeoutSec: 30 },
  scriptExt,
  isWin ? 'Write-Output "hello from agent-node"' : 'echo "hello from agent-node"'
);

writeApp(
  'greet',
  {
    name: '带参数',
    description: '验证参数注入',
    icon: '📨',
    timeoutSec: 30,
    params: [
      { id: 'who', label: '对谁说', type: 'string', required: true },
      { id: 'count', label: '次数', type: 'choice', options: ['1', '2'], default: '1' },
    ],
  },
  scriptExt,
  isWin
    ? 'Write-Output ("who=" + $env:LL_APP_WHO); Write-Output ("count=" + $env:LL_APP_COUNT)'
    : 'echo "who=$LL_APP_WHO"; echo "count=$LL_APP_COUNT"'
);

// 无 manifest 的目录：不应出现在清单里
fs.mkdirSync(path.join(appsDir, 'not-an-app'), { recursive: true });
fs.writeFileSync(path.join(appsDir, 'not-an-app', 'readme.txt'), 'x');

const agentCfgPath = path.join(agentRoot, 'config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      baseUrl: `https://127.0.0.1:${port}`,
      certSha256: certFingerprint,
      deviceId,
      deviceToken,
      label: 'agent-node-e2e',
      platform: isWin ? 'windows' : 'linux',
      // 关键：必须 available，否则执行闸门挡住
      presence: 'available',
      dataDir: agentRoot,
      appsDir,
      execEnabled: true,
      powerMode: 'always-on',
      heartbeatFallbackSec: 15,
    },
    null,
    2
  )
);

// ---------------------------------------------------------------- 拉起 agent-node
const agentProc = spawn(process.execPath, [path.join(projectRoot, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(agentRoot, 'identity.json') },
});
const agentLogs = [];
agentProc.stdout.on('data', (d) => agentLogs.push(d.toString('utf8')));
agentProc.stderr.on('data', (d) => agentLogs.push(d.toString('utf8')));

let agentExited = false;
let agentProcRef = null;
agentProc.on('exit', () => { agentExited = true; });

try {
  // ---------------------------------------------------------------- E1
  console.log('\n=== E. 真实 agent-node ===');

  await step('E1 agent 上线并自动上报清单', async () => {
    await waitFor(async () => {
      const r = await req('GET', `/api/devices/${deviceId}/apps`);
      return r.json?.data?.apps?.length > 0;
    }, { label: '清单上报' });
    const r = await req('GET', `/api/devices/${deviceId}/apps`);
    const ids = r.json.data.apps.map((a) => a.id).sort();
    assert.deepEqual(ids, ['greet', 'hello'], `实际: ${ids.join(',')}`);
  });

  await step('E2 无参数小程序真实执行', async () => {
    const r = await req('POST', `/api/devices/${deviceId}/apps/hello/run`, { params: {} });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.exitCode, 0, `stdout=${r.json.data.stdout} stderr=${r.json.data.stderr}`);
    assert.match(r.json.data.stdout, /hello from agent-node/);
    assert.ok(r.json.data.durationMs >= 0);
  });

  await step('E3 参数注入环境变量（含中文）', async () => {
    const r = await req('POST', `/api/devices/${deviceId}/apps/greet/run`, { params: { who: '世界', count: '2' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.exitCode, 0, `stderr=${r.json.data.stderr}`);
    assert.match(r.json.data.stdout, /who=世界/, `stdout=${JSON.stringify(r.json.data.stdout)}`);
    assert.match(r.json.data.stdout, /count=2/);
  });

  await step('E4 shell 元字符原样送达且不被执行', async () => {
    const evil = 'x & echo INJECTED & $(whoami) | cat';
    const r = await req('POST', `/api/devices/${deviceId}/apps/greet/run`, { params: { who: evil } });
    assert.equal(r.status, 200, r.text);
    const out = r.json.data.stdout || '';
    assert.ok(out.includes(evil), `脚本应收到的原文未出现。stdout=${JSON.stringify(out)}`);
    assert.equal(/INJECTED\s*$/m.test(out.split('who=')[1]?.split('\n')[0] || ''), false, '元字符被当成命令执行了');
  });

  await step('E5 必填缺失被设备侧拦截', async () => {
    const r = await req('POST', `/api/devices/${deviceId}/apps/greet/run`, { params: {} });
    // 服务端不校验业务参数（它不认识 manifest 细节），由设备侧返回 E_BAD_REQ
    assert.notEqual(r.status, 200, '缺必填参数不应成功');
    assert.equal(r.json?.code, 'E_BAD_REQ', `实际 code=${r.json?.code}`);
  });

  await step('E6 删除目录后清单随之变化', async () => {
    fs.rmSync(path.join(appsDir, 'hello'), { recursive: true, force: true });
    // 触发重新上报：断线重连（模拟设备主人重启 agent）
    agentProc.kill();
    await new Promise((r) => setTimeout(r, 800));
    const proc2 = spawn(process.execPath, [path.join(projectRoot, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(agentRoot, 'identity.json') },
    });
    agentProcRef = proc2;
    await waitFor(async () => {
      const rr = await req('GET', `/api/devices/${deviceId}/apps`);
      const ids = (rr.json?.data?.apps || []).map((a) => a.id);
      return ids.length === 1 && ids[0] === 'greet';
    }, { label: '清单缩减为 greet' });
    const r = await req('GET', `/api/devices/${deviceId}/apps`);
    assert.deepEqual(r.json.data.apps.map((a) => a.id), ['greet']);
  });

  await step('E7 无 manifest 的目录不出现', async () => {
    const r = await req('GET', `/api/devices/${deviceId}/apps`);
    assert.equal(r.json.data.apps.some((a) => a.id === 'not-an-app'), false);
  });
} finally {
  try { agentProc.kill(); } catch { /* ignore */ }
  try { if (agentProcRef) agentProcRef.kill(); } catch { /* ignore */ }
  await sleep(300);
  await new Promise((r) => srv.httpsServer.close(r));
  if (fail > 0) {
    console.log('\n--- agent 日志（末尾 40 行） ---');
    console.log(agentLogs.join('').split('\n').slice(-40).join('\n'));
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('');
console.log(`Result: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
