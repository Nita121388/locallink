import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

/**
 * 多网单进程（2026-12-09）：一个 AnyDoorAgent 进程同时加入两个设备网。
 *
 * 验什么：
 *   1. 一份配置里的 profiles 被解析成两条独立连接（两个服务端各自看到自己的设备在线）；
 *   2. 只有一个进程、一个 identity 端口，/identity 用 profiles 数组自报两个网；
 *   3. 每个 profile 的 deviceId / baseUrl / webLoginKey 都在自己那一条里，不串。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const agentExe = path.join(projectRoot, 'agent', 'bin', 'AnyDoorAgent.exe');

// 2026-12-10 审计修复：repo 里存在 Windows exe 时，macOS/Linux 上 existsSync 为 true，
// 但 spawn 会 EACCES 直接崩。判据应是「平台不是 Windows」而不是「文件不存在」。
if (process.platform !== 'win32' || !fs.existsSync(agentExe)) {
  if (process.platform === 'win32') {
    assert.fail(`缺少编译产物: ${agentExe}（先运行 powershell -File .\\agent\\build.ps1）`);
  }
  console.log(`[skip] 需要 Windows 编译产物 AnyDoorAgent.exe，当前平台 ${process.platform} 跳过。`);
  process.exit(0);
}

const root = path.join(projectRoot, 'tmp', `multi-profile-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
const certDir = path.join(root, 'certs');
const inboxDir = path.join(root, 'inbox');
const logsDir = path.join(root, 'logs');
const stagingDir = path.join(root, 'staging');
for (const d of [certDir, inboxDir, logsDir, stagingDir]) fs.mkdirSync(d, { recursive: true });

// ---- 自签证书（两个服务共用一张，指纹一样，模拟同一台机器 pin 两个网）
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  `[req]
distinguished_name = req_dn
x509_extensions = v3_req
prompt = no

[req_dn]
CN = 127.0.0.1

[v3_req]
subjectAltName = IP:127.0.0.1
`,
  'ascii'
);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });
const certFingerprint = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

// ---- 两个"设备网"
function makeNet(name, label) {
  const deviceId = crypto.randomUUID();
  const deviceToken = crypto.randomBytes(32).toString('hex');
  const apiToken = crypto.randomBytes(32).toString('hex');
  const cfgPath = path.join(root, `${name}-server.json`);
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        host: '127.0.0.1',
        port: 0,
        publicBaseUrl: 'https://127.0.0.1:0',
        tls: { certPath, keyPath },
        storage: {
          stagingDir: path.join(stagingDir, name),
          logsDir: path.join(logsDir, name),
          historyFile: path.join(root, `${name}-transfers.jsonl`),
          maxFileSizeBytes: 50 * 1024 * 1024,
          stagingRetentionHours: 24,
        },
        heartbeatSec: 5,
        rpcTimeoutMs: 10000,
        apiTokens: [{ name: `${name}-cli`, tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
        devices: [{ deviceId, label, tokenSha256: sha256Hex(deviceToken) }],
      },
      null,
      2
    )
  );
  return { name, label, deviceId, deviceToken, apiToken, cfgPath };
}

const netA = makeNet('work', 'WORK-PC');
const netB = makeNet('personal', 'PERSONAL-PC');

const srvA = createServerApp(netA.cfgPath);
const srvB = createServerApp(netB.cfgPath);
await new Promise((r) => srvA.httpsServer.listen(0, '127.0.0.1', r));
await new Promise((r) => srvB.httpsServer.listen(0, '127.0.0.1', r));
const portA = srvA.httpsServer.address().port;
const portB = srvB.httpsServer.address().port;
srvA.config.publicBaseUrl = `https://127.0.0.1:${portA}`;
srvB.config.publicBaseUrl = `https://127.0.0.1:${portB}`;
console.log(`[multi] 两个设备网已启动: work=:${portA} personal=:${portB}`);

// ---- 一份配置声明两个网（顶层字段是默认值，profile 内覆盖）
// 这里故意**不写** inboxDir/logsDir：验证多网时默认按 profile 隔离数据目录。
const agentCfgPath = path.join(root, 'agent-config.json');
const identityFile = path.join(root, 'identity.json');
const dataDir = path.join(root, 'data');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      defaultProfile: 'work',
      pinnedCertSha256: [certFingerprint],
      dataDir,
      maxConcurrentTransfers: 3,
      execEnabled: false,
      identityFile,
      profiles: {
        work: { serverWssUrl: `wss://127.0.0.1:${portA}/agent`, deviceId: netA.deviceId, deviceToken: netA.deviceToken },
        personal: { serverWssUrl: `wss://127.0.0.1:${portB}/agent`, deviceId: netB.deviceId, deviceToken: netB.deviceToken },
      },
    },
    null,
    2
  )
);

const agent = spawn(agentExe, ['--console', '--config', agentCfgPath, '--mutex', `MultiProfile-${process.pid}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, LOCALLINK_IDENTITY_FILE: identityFile },
});
let agentOut = '';
agent.stdout.on('data', (d) => (agentOut += d.toString()));
agent.stderr.on('data', (d) => (agentOut += d.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  [OK] ${label}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${label}${detail ? ' -- ' + detail : ''}`);
  }
};

const httpJson = (url) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body || '{}') });
        } catch (e) {
          reject(new Error(`不是 JSON: ${body.slice(0, 120)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(1200, () => req.destroy(new Error('timeout')));
  });

const apiGet = (port, token, p) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port, path: p, method: 'GET', headers: { Authorization: `Bearer ${token}` }, rejectUnauthorized: false },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(body || '{}') });
          } catch {
            resolve({ status: res.statusCode, json: {} });
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });

/** 扫 8137-8146，找到我们这个测试 agent 的 identity（按 deviceId 认领，避免误认本机真装的那个） */
async function findOurIdentity() {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    for (let p = 8137; p <= 8146; p++) {
      try {
        const r = await httpJson(`http://127.0.0.1:${p}/identity`);
        const ids = [r.json.deviceId, ...(r.json.profiles || []).map((x) => x.deviceId)];
        if (ids.includes(netA.deviceId) || ids.includes(netB.deviceId)) return { port: p, json: r.json };
      } catch {
        /* 该端口没有服务 */
      }
    }
    await sleep(300);
  }
  return null;
}

async function waitOnline(port, apiToken, deviceId) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const r = await apiGet(port, apiToken, '/api/devices');
      const hit = (r.json.devices || []).find((d) => d.deviceId === deviceId);
      if (hit && hit.online) return hit;
    } catch {
      /* 服务还没起来 */
    }
    await sleep(300);
  }
  return null;
}

try {
  // ---- 1. /identity 自报两个网
  const found = await findOurIdentity();
  check('agent 起了一个 identity 端口并自报本机身份', !!found, agentOut.slice(-500));
  if (found) {
    const { port, json } = found;
    const profiles = Array.isArray(json.profiles) ? json.profiles : [];
    check('identity 用 profiles 数组自报两个设备网', profiles.length === 2, JSON.stringify(profiles));
    const workEntry = profiles.find((p) => p.profile === 'work');
    const personalEntry = profiles.find((p) => p.profile === 'personal');
    check('默认 profile（work）排在第一条', profiles[0]?.profile === 'work', JSON.stringify(profiles.map((p) => p.profile)));
    check(
      '两个 profile 各自带自己的 deviceId / baseUrl / webLoginKey',
      !!workEntry &&
        !!personalEntry &&
        workEntry.deviceId === netA.deviceId &&
        personalEntry.deviceId === netB.deviceId &&
        workEntry.baseUrl === `https://127.0.0.1:${portA}` &&
        personalEntry.baseUrl === `https://127.0.0.1:${portB}` &&
        !!workEntry.webLoginKey &&
        !!personalEntry.webLoginKey &&
        workEntry.webLoginKey !== personalEntry.webLoginKey,
      JSON.stringify({ workEntry, personalEntry })
    );
    check('顶层字段向后兼容（仍有 deviceId / webLoginKey / identityPort）', json.deviceId === netA.deviceId && !!json.webLoginKey && json.identityPort === port, JSON.stringify({ deviceId: json.deviceId, identityPort: json.identityPort }));
  }

  // ---- 2. 两个网各自看到自己的设备在线（一个进程两条连接）
  const onlineA = await waitOnline(portA, netA.apiToken, netA.deviceId);
  const onlineB = await waitOnline(portB, netB.apiToken, netB.deviceId);
  check('work 网看到 work 设备在线', !!onlineA, JSON.stringify(onlineA || {}));
  check('personal 网看到 personal 设备在线', !!onlineB, JSON.stringify(onlineB || {}));
  check(
    '两条连接分别报出自己的 deviceId（没有串台）',
    onlineA?.deviceId === netA.deviceId && onlineB?.deviceId === netB.deviceId,
    JSON.stringify({ a: onlineA?.deviceId, b: onlineB?.deviceId })
  );

  // ---- 3. 只有一个进程
  let procCount = 0;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process AnyDoorAgent -ErrorAction SilentlyContinue | Where-Object { $_.Id -eq ${agent.pid} }).Count`], { encoding: 'utf8' });
    procCount = Number(out.trim());
  } catch {
    procCount = 0;
  }
  check('两个网共用一个进程', procCount === 1, `count=${procCount}`);

  // ---- 4. 心跳一段时间后仍两条都在线（不是开机闪一下）
  await sleep(12000);
  const againA = await apiGet(portA, netA.apiToken, '/api/devices');
  const againB = await apiGet(portB, netB.apiToken, '/api/devices');
  const devA2 = (againA.json.devices || []).find((d) => d.deviceId === netA.deviceId);
  const devB2 = (againB.json.devices || []).find((d) => d.deviceId === netB.deviceId);
  check('12 秒后两个网仍然同时在线', !!devA2?.online && !!devB2?.online, JSON.stringify({ a: !!devA2?.online, b: !!devB2?.online }));

  // ---- 5. 每个设备网的数据目录默认隔离（dataDir/<profile>/inbox|logs）
  const dirs = {
    workInbox: path.join(dataDir, 'work', 'inbox'),
    personalInbox: path.join(dataDir, 'personal', 'inbox'),
    workLogs: path.join(dataDir, 'work', 'logs'),
    personalLogs: path.join(dataDir, 'personal', 'logs'),
  };
  check(
    '两个网各建自己的 inbox/logs（默认隔离，不共用）',
    fs.existsSync(dirs.workInbox) && fs.existsSync(dirs.personalInbox) && fs.existsSync(dirs.workLogs) && fs.existsSync(dirs.personalLogs),
    JSON.stringify(Object.fromEntries(Object.entries(dirs).map(([k, v]) => [k, fs.existsSync(v)])))
  );
  const logFiles = (d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.log')) : []);
  check('两个网各写自己的日志文件', logFiles(dirs.workLogs).length >= 1 && logFiles(dirs.personalLogs).length >= 1, JSON.stringify({ work: logFiles(dirs.workLogs), personal: logFiles(dirs.personalLogs) }));

  // ---- 6. 身份记共用一本、按 profile 分键（换网/重装不会变成新机器）
  const book = JSON.parse(fs.readFileSync(identityFile, 'utf8'));
  check(
    '身份记一本 book、两个 profile 键，各存自己的 deviceId',
    !!book.profiles && !!book.profiles.work && !!book.profiles.personal && book.profiles.work.deviceId !== book.profiles.personal.deviceId,
    JSON.stringify(Object.keys(book.profiles || {}))
  );

  check('全程零 FATAL', !/FATAL/.test(agentOut), agentOut.slice(-600));
} catch (err) {
  fail++;
  console.log('[FAIL] 测试异常: ' + (err && err.message ? err.message : err));
  if (agentOut) console.log('  agent 输出:\n' + agentOut.slice(-1500));
} finally {
  try {
    agent.kill();
  } catch {}
  try {
    srvA.shutdown();
  } catch {}
  try {
    srvB.shutdown();
  } catch {}
  await sleep(600);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
  console.log(`\n${fail === 0 ? '🎉' : '❌'} 多网单进程：${pass} 项通过 / ${fail} 项失败`);
  process.exit(fail === 0 ? 0 : 1);
}
