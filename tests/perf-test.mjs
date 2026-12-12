/**
 * 性能阈值验收（任务 12-13-full-test-marathon P4）
 *
 * 覆盖（coverage-matrix §4）：
 *  1. file.roots 冷启 < 200ms（agent-node 在线，真实 RPC 往返）
 *  2. 大目录扫描期间心跳不断（6000 文件 file.list），并发 text RPC 延迟 < 300ms
 *     （事件循环滞后的事件级代理：text.set 与 file.list 同走 agent 事件循环）
 *  3. 并发传输 5 路：全部落地 + sha256 一致 + agent 进程存活
 *  4. SSE 广播风暴：连发 100 条消息事件，单连接全部收到、连接不被拖垮
 *  （10k 消息分组 <200ms 由 grouping-test G8 覆盖：实测 13.9ms）
 *
 * 纯本地：自签证书 + createServerApp + agent-node 子进程。
 * 用法：node tests/perf-test.mjs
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const tmpDir = path.join(projectRoot, 'tmp', `perf-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  [OK] ${name}${detail ? `（${detail}）` : ''}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${name}${detail ? ' -- ' + detail : ''}`);
  }
};

// ---------- 服务端 ----------
const certPath = path.join(tmpDir, 'server.crt');
const keyPath = path.join(tmpDir, 'server.key');
fs.writeFileSync(path.join(tmpDir, 'openssl.cnf'), '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', path.join(tmpDir, 'openssl.cnf')], { stdio: 'pipe' });
const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();

const apiToken = crypto.randomBytes(32).toString('hex');
const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const inbox = path.join(tmpDir, 'inbox');
const bigDir = path.join(tmpDir, 'bigdir');
fs.mkdirSync(inbox, { recursive: true });
fs.mkdirSync(bigDir, { recursive: true });
const cfgPath = path.join(tmpDir, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(tmpDir, 'staging'),
      logsDir: path.join(tmpDir, 'logs'),
      historyFile: path.join(tmpDir, 'transfers.jsonl'),
      messagesFile: path.join(tmpDir, 'messages.jsonl'),
      maxFileSizeBytes: 64 * 1024 * 1024,
      stagingRetentionHours: 24,
    },
    heartbeatSec: 2,
    rpcTimeoutMs: 20000,
    devices: [{ deviceId, label: 'PERF-PC', tokenSha256: sha256Hex(deviceToken) }],
    apiTokens: [{ name: 'perf-admin', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
  }, null, 2)
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;
const bearer = { Authorization: `Bearer ${apiToken}` };

const req = (method, urlPath, { headers = {}, body = null, raw = null } = {}) =>
  new Promise((resolve, reject) => {
    const r = https.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers, agent: false, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; } })() }));
    });
    r.on('error', reject);
    if (raw) r.write(raw);
    else if (body) r.write(JSON.stringify(body));
    r.end();
  });

// ---------- 造 6000 个文件 ----------
console.log('[setup] 生成 6000 个测试文件…');
for (let i = 0; i < 6000; i++) fs.writeFileSync(path.join(bigDir, `f-${String(i).padStart(5, '0')}.txt`), `content-${i}`);

// ---------- agent-node 上线 ----------
// 依赖解析与 personal-e2e 相同：优先复用 server/node_modules
{
  const wsPkg = path.join(projectRoot, 'agent-node', 'node_modules', 'ws', 'package.json');
  if (!fs.existsSync(wsPkg) && fs.existsSync(path.join(projectRoot, 'server', 'node_modules', 'ws', 'package.json'))) {
    try {
      fs.symlinkSync(path.join(projectRoot, 'server', 'node_modules'), path.join(projectRoot, 'agent-node', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {}
  }
  assert.ok(fs.existsSync(wsPkg), 'agent-node 依赖 ws 不存在（npm install）');
}
const agentCfgPath = path.join(tmpDir, 'agent-config.json');
fs.writeFileSync(agentCfgPath, JSON.stringify({
  label: 'PERF-AGENT',
  baseUrl: `https://127.0.0.1:${port}`,
  certSha256: certFp,
  deviceId, deviceToken,
  inboxDir: inbox,
  allowedRoots: [inbox, bigDir],
  logsDir: path.join(tmpDir, 'agent-logs'),
  cacheDir: path.join(tmpDir, 'agent-cache'),
  heartbeatSec: 2,
  // P3 要验证 5 路并发全成功；默认 cap=3 是另一码事（见 agent.js E_LIMIT），不在此测
  maxConcurrentTransfers: 5,
}, null, 2));
const agentProc = spawn(process.execPath, [path.join(projectRoot, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
  stdio: ['ignore', 'ignore', 'ignore'],
  env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(tmpDir, 'identity.json') },
});
const agentAlive = () => agentProc.exitCode === null;

let online = false;
for (let i = 0; i < 80 && !online; i++) {
  const res = await req('GET', '/api/devices', { headers: bearer });
  online = (res.json?.devices || []).some((d) => d.deviceId === deviceId && d.online);
  if (!online) await sleep(250);
}
check('agent-node 上线', online);
const isOnline = async () => {
  const res = await req('GET', '/api/devices', { headers: bearer });
  return (res.json?.devices || []).some((d) => d.deviceId === deviceId && d.online);
};

try {
  // ---------- 1. file.roots 冷启 ----------
  console.log('\n[P1] file.roots 冷启 < 200ms');
  {
    const t0 = Date.now();
    const r = await req('GET', `/api/devices/${deviceId}/file-roots`, { headers: bearer });
    const dt = Date.now() - t0;
    check('file.roots 首次调用 < 200ms', r.status === 200 && r.json?.ok && dt < 200, `${dt}ms`);
    // 二次调用（缓存路径）也应远低于阈值
    const t1 = Date.now();
    await req('GET', `/api/devices/${deviceId}/file-roots`, { headers: bearer });
    check('file.roots 二次调用 < 100ms', Date.now() - t1 < 100, `${Date.now() - t1}ms`);
  }

  // ---------- 2. 大目录扫描心跳 ----------
  console.log('\n[P2] 6000 文件扫描期间心跳与并发 RPC');
  {
    const scanP = req('GET', `/api/devices/${deviceId}/files?path=${encodeURIComponent(bigDir)}&limit=2000`, { headers: bearer });
    const scanStart = Date.now();
    await sleep(30); // 让扫描先跑起来
    const t0 = Date.now();
    const textRes = await req('POST', `/api/devices/${deviceId}/text`, { headers: { ...bearer, 'Content-Type': 'application/json' }, body: { text: '并发探针消息' } });
    const textDt = Date.now() - t0;
    check('扫描期间并发 text RPC 成功', textRes.status === 200, `${textRes.status}`);
    check('扫描期间并发 text RPC 延迟 < 300ms（事件循环未被扫描卡死）', textDt < 300, `${textDt}ms`);
    const scan = await scanP;
    check('6000 文件目录扫描（limit 2000）成功', scan.status === 200 && Array.isArray(scan.json?.data?.entries), `${scan.status} ${Date.now() - scanStart}ms`);
    check('limit 截断生效（返回 2000 条）', scan.json?.data?.entries?.length === 2000, String(scan.json?.data?.entries?.length));
    check('扫描后 agent 仍在线（心跳未断）', await isOnline());
    console.log(`  （扫描总耗时 ${Date.now() - scanStart}ms）`);
  }

  // ---------- 3. 并发传输 5 路 ----------
  console.log('\n[P3] 5 路并发上传');
  {
    const payloads = [];
    for (let i = 0; i < 5; i++) {
      const buf = crypto.randomBytes(64 * 1024);
      payloads.push({ name: `perf-${i}.bin`, buf, sha: sha256Hex(buf) });
    }
    const uploads = payloads.map((p) =>
      req('POST', `/api/devices/${deviceId}/upload`, {
        headers: { ...bearer, 'X-Filename': encodeURIComponent(p.name), 'X-Dest-Path': encodeURIComponent(p.name), 'Content-Type': 'application/octet-stream' },
        raw: p.buf,
      })
    );
    const results = await Promise.all(uploads);
    check('5 路 202 全部受理', results.every((r) => r.status === 202), results.map((r) => `${r.status}${r.json?.code ? ':' + r.json.code : ''}`).join(','));
    const t0 = Date.now();
    let allLanded = false;
    while (Date.now() - t0 < 20000) {
      allLanded = payloads.every((p) => {
        const f = path.join(inbox, p.name);
        if (!fs.existsSync(f)) return false;
        return fs.statSync(f).size === p.buf.length;
      });
      if (allLanded) break;
      await sleep(250);
    }
    check('5 个文件 20s 内全部落地且大小一致', allLanded);
    const shaOk = allLanded && payloads.every((p) => sha256Hex(fs.readFileSync(path.join(inbox, p.name))) === p.sha);
    check('sha256 全部一致（内容无损）', shaOk);
    check('传输后 agent 进程仍存活（无崩溃泄漏）', agentAlive() && (await isOnline()));
  }

  // ---------- 4. SSE 广播风暴 ----------
  console.log('\n[P4] 100 条消息事件风暴');
  {
    const events = [];
    let sseError = false;
    const sse = https.request({ hostname: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { ...bearer, Accept: 'text/event-stream' }, agent: false, rejectUnauthorized: false }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        for (const m of String(chunk).matchAll(/event: (\S+)\n/g)) events.push(m[1]);
      });
    });
    sse.on('error', () => { sseError = true; });
    sse.end();
    await sleep(600);
    const before = events.length;
    const t0 = Date.now();
    for (let i = 0; i < 100; i++) {
      const r = await req('POST', `/api/devices/${deviceId}/text`, { headers: { ...bearer, 'Content-Type': 'application/json' }, body: { text: `风暴-${i}` } });
      assert.equal(r.status, 200, '发文本应成功');
    }
    const sendDt = Date.now() - t0;
    let gotAll = false;
    const t1 = Date.now();
    while (Date.now() - t1 < 8000) {
      if (events.length - before >= 100) { gotAll = true; break; }
      await sleep(150);
    }
    check('100 条消息事件 8s 内全部送达单 SSE 连接', gotAll, `收到 ${events.length - before}/100`);
    check('SSE 连接未被风暴拖垮（无错误）', !sseError && events.length >= before + 100);
    console.log(`  （发送 100 条耗时 ${sendDt}ms，事件计数 ${events.length}）`);
    sse.destroy();
  }
} finally {
  try { agentProc.kill(); } catch {}
  srv.httpsServer.close();
  // 大目录清理交给 rmSync 整体删除
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log(`\n性能验收结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
