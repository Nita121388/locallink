/**
 * D-01..D-12 决策落地冒烟（2026-12-10）
 * 覆盖：D-02 presence 非法枚举 400 / D-04 理由限长 200 / D-07 锁定文案 /
 *       D-11 删除设备级联清消息 / D-12 上传路径前置拒绝
 * 用法：node tmp/decisions-smoke.mjs（需 openssl）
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'tmp', 'decisions-smoke');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  [OK] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? ' -- ' + detail : '')); }
};

// ---------- 服务端（lan 模式 + 两台离线设备） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const devA = crypto.randomUUID();
const tokA = crypto.randomBytes(32).toString('hex');
const devB = crypto.randomUUID();
const tokB = crypto.randomBytes(32).toString('hex');

const mkConfig = (extra = {}) =>
  JSON.stringify(
    {
      host: '127.0.0.1',
      port: 0,
      publicBaseUrl: 'https://127.0.0.1:0',
      tls: { certPath, keyPath },
      storage: {
        stagingDir: path.join(root, 'staging'),
        logsDir: path.join(root, 'logs'),
        historyFile: path.join(root, 'transfers.jsonl'),
        messagesFile: path.join(root, 'messages.jsonl'),
      },
      devices: [
        { deviceId: devA, label: 'DEV-A', tokenSha256: sha256Hex(tokA) },
        { deviceId: devB, label: 'DEV-B', tokenSha256: sha256Hex(tokB) },
      ],
      ...extra,
    },
    null,
    2
  );

const cfgLan = path.join(root, 'server-lan.json');
fs.writeFileSync(cfgLan, mkConfig());
const srv = createServerApp(cfgLan);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;

const agent = new https.Agent({ rejectUnauthorized: false });
const adminCookie = `ll_session=${srv.auth.createAdminSession({}).token}`;
const devACookie = `ll_session=${srv.auth.createDeviceSession(devA, { remember: true, admin: true }).token}`;

const req = (method, pathname, { headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const r = https.request(
      { method, hostname: '127.0.0.1', port, path: pathname, agent, headers: { Cookie: adminCookie, ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    r.on('error', reject);
    if (payload) { r.setHeader('Content-Type', 'application/json'); r.write(payload); }
    r.end();
  });

// ---------- D-02：presence 非法枚举 ----------
console.log('\n[D-02] presence 非法 mode → 400 E_BAD_REQ');
{
  const bad = await req('POST', `/api/devices/${devA}/presence`, { headers: { Cookie: devACookie }, body: { mode: 'always' } });
  check('非法 mode 得 400', bad.status === 400, `status=${bad.status} ${bad.text.slice(0, 120)}`);
  check('code=E_BAD_REQ', bad.json?.code === 'E_BAD_REQ', bad.json?.code);
  const good = await req('POST', `/api/devices/${devA}/presence`, { headers: { Cookie: devACookie }, body: { mode: 'paused' } });
  check('合法 mode 不再走静默降级（离线设备 503，而非 200+降级）', good.status !== 200 || good.json?.presence === 'paused', `status=${good.status}`);
}

// ---------- D-04：申请理由限长 ----------
console.log('\n[D-04] grant/token 理由 >200 → 400，不再静默截断');
{
  const g = await req('POST', '/api/grants/request', { headers: { Cookie: devACookie }, body: { targets: [devB], scopes: ['read'], days: 1, reason: 'x'.repeat(201) } });
  check('grant 201 字理由得 400', g.status === 400, `status=${g.status} ${g.text.slice(0, 120)}`);
  check('grant code=E_BAD_REQ', g.json?.code === 'E_BAD_REQ', g.json?.code);
  const t = await req('POST', '/api/tokens/requests', { headers: { Cookie: devACookie }, body: { scopes: ['read'], days: 1, reason: 'y'.repeat(5000) } });
  check('token 5000 字理由得 400', t.status === 400, `status=${t.status} ${t.text.slice(0, 120)}`);
  check('token code=E_BAD_REQ', t.json?.code === 'E_BAD_REQ', t.json?.code);
}

// ---------- D-11：删除设备级联清消息 ----------
console.log('\n[D-11] 删除设备 → 消息/暂存一并清掉');
{
  // 先给 devB 塞两条消息（服务端 messageStore 直写）
  srv.messageStore?.add?.({ deviceId: devB, kind: 'text', direction: 'outbound', actor: 'test', visibility: 'public', status: 'done', data: { text: 'hello' }, msgId: 'smoke-1' });
  srv.messageStore?.add?.({ deviceId: devB, kind: 'text', direction: 'outbound', actor: 'test', visibility: 'public', status: 'done', data: { text: 'world' }, msgId: 'smoke-2' });
  const before = await req('GET', `/api/devices/${devB}/messages`);
  const beforeCount = (before.json?.messages || before.json?.data?.messages || []).length;
  check('删除前 messages 可读到 2 条', beforeCount === 2, `count=${beforeCount} ${before.text.slice(0, 160)}`);
  const del = await req('DELETE', `/api/devices/${devB}`);
  check('删除设备 200', del.status === 200, `status=${del.status}`);
  check('响应带 purgedMessages=2', del.json?.purgedMessages === 2, JSON.stringify(del.json));
  const after = await req('GET', `/api/devices/${devB}/messages`);
  check('删除后 messages 不可达（404）', after.status === 404, `status=${after.status}`);
  const raw = fs.readFileSync(path.join(root, 'messages.jsonl'), 'utf8');
  check('消息文件里没有残留 devB 记录', !raw.includes(devB), raw.slice(0, 120));
}

// ---------- D-12：上传 destPath / filename 前置拒绝 ----------
console.log('\n[D-12] 上传路径前置拒绝');
{
  const up = (headers, body = 'x') =>
    new Promise((resolve, reject) => {
      const r = https.request(
        { method: 'POST', hostname: '127.0.0.1', port, path: `/api/devices/${devA}/upload`, agent, headers: { Cookie: devACookie, ...headers } },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode, json, text });
          });
        }
      );
      r.on('error', reject);
      r.end(body);
    });
  const bad1 = await up({ 'X-Filename': encodeURIComponent('..\\..\\escape.bin') });
  check('文件名含 ..\\.. → 400', bad1.status === 400, `status=${bad1.status} ${bad1.text.slice(0, 120)}`);
  check('code=E_BAD_REQ', bad1.json?.code === 'E_BAD_REQ', bad1.json?.code);
  const bad2 = await up({ 'X-Filename': 'a.bin', 'X-Dest-Path': encodeURIComponent('/etc/passwd') });
  check('destPath 绝对路径 → 400', bad2.status === 400, `status=${bad2.status} ${bad2.text.slice(0, 120)}`);
  const bad3 = await up({ 'X-Filename': 'a.bin', 'X-Dest-Path': encodeURIComponent('C:\\Windows\\evil.bin') });
  check('destPath 盘符 → 400', bad3.status === 400, `status=${bad3.status}`);
  const bad4 = await up({ 'X-Filename': 'a.bin', 'X-Dest-Path': encodeURIComponent('sub/../../evil.bin') });
  check('destPath 混合 ../ → 400', bad4.status === 400, `status=${bad4.status}`);
  // 子目录是合法用法：不应 400（设备离线 → 503）
  const good = await up({ 'X-Filename': 'a.bin', 'X-Dest-Path': encodeURIComponent('sub/dir/a.bin') });
  check('合法子目录路径放行（走到离线检查）', good.status === 503, `status=${good.status} ${good.text.slice(0, 120)}`);
}

// ---------- D-07：master-login 锁定期文案（personal 模式） ----------
console.log('\n[D-07] master-login 锁定期返回 429 并说明已锁定');
{
  const cfgP = path.join(root, 'server-personal.json');
  fs.writeFileSync(cfgP, mkConfig({ serverMode: 'personal' }));
  const srvP = createServerApp(cfgP);
  await new Promise((r) => srvP.httpsServer.listen(0, '127.0.0.1', r));
  const portP = srvP.httpsServer.address().port;
  srvP.auth.setMasterPassphrase('correct-horse-battery');
  const p = (body) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const r = https.request(
        { method: 'POST', hostname: '127.0.0.1', port: portP, path: '/api/auth/master-login', agent, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode, json, text });
          });
        }
      );
      r.on('error', reject);
      r.write(payload);
      r.end();
    });
  for (let i = 0; i < 5; i++) await p({ passphrase: `wrong-${i}` });
  const locked = await p({ passphrase: 'correct-horse-battery' });
  check('锁定期内正确口令也 429（不再伪装成口令错）', locked.status === 429, `status=${locked.status}`);
  check('文案说明已锁定', /锁定/.test(locked.json?.msg || ''), locked.json?.msg);
  check('带 retryAfterSec', Number(locked.json?.retryAfterSec) > 0, JSON.stringify(locked.json));
  srvP.httpsServer.close();
}

srv.httpsServer.close();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
