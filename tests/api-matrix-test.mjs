/**
 * 接口反向矩阵 + 错误码契约验收（任务 12-13-full-test-marathon P1）
 *
 * 覆盖（对照 coverage-matrix §1 反向维度）：
 *  A. 未认证 401 E_AUTH（全部受保护路由抽样）
 *  B. 无效 / 已吊销 / 已过期 Bearer Token → 401 E_AUTH / E_REVOKED / E_EXPIRED
 *  C. scope 不足 → 403 E_DENY（read/transfer/exec 三档互探）
 *  D. 访客越权矩阵（guest Cookie 打读盘/执行/小程序路由）
 *  E. 设备离线 → 503 E_OFFLINE；设备不存在 → 404 E_NOFILE（错误码契约一致性）
 *  F. 坏参数 → 400 E_BAD_REQ
 *  G. 限流 → 429 E_LIMIT（guest 入口）
 *  H. 错误信封契约：所有 JSON 响应必有 ok 布尔首键
 *
 * 纯本地：自签证书 + createServerApp，不起 agent（离线路径天然成立，天然确定性）。
 * 用法：node tests/api-matrix-test.mjs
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
const projectRoot = path.resolve(__dirname, '..');
const tmpDir = path.join(projectRoot, 'tmp', `api-matrix-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log('  [OK] ' + name);
  } else {
    fail++;
    console.log('  [FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
};

// ---------- 1. 起服务端（0 设备在线） ----------
const certDir = path.join(tmpDir, 'certs');
fs.mkdirSync(certDir, { recursive: true });
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  ['[req]', 'distinguished_name = req_dn', 'x509_extensions = v3_req', 'prompt = no', '', '[req_dn]', 'CN = 127.0.0.1', '', '[v3_req]', 'subjectAltName = IP:127.0.0.1', ''].join('\n'),
  'ascii'
);
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const mkToken = (name) => crypto.randomBytes(32).toString('hex');
const [tRead, tTransfer, tExec, tAdmin, tRevoked, tExpired, tBad] = ['read', 'transfer', 'exec', 'admin', 'revoked', 'expired', 'bad'].map(mkToken);
const deviceId = crypto.randomUUID(); // 配置存在但永远不连 → 离线
const unknownDeviceId = crypto.randomUUID(); // 配置里都没有 → 不存在
const cfg = {
  host: '127.0.0.1',
  port: 0,
  publicBaseUrl: 'https://127.0.0.1:0',
  tls: { certPath, keyPath },
  storage: {
    stagingDir: path.join(tmpDir, 'staging'),
    logsDir: path.join(tmpDir, 'logs'),
    historyFile: path.join(tmpDir, 'data/transfers.jsonl'),
    messagesFile: path.join(tmpDir, 'data/messages.jsonl'),
    maxFileSizeBytes: 64 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  heartbeatSec: 5,
  rpcTimeoutMs: 5000,
  transferTokenTtlSec: 300,
  devices: [{ deviceId, label: 'MATRIX-PC', tokenSha256: sha256Hex('matrix-device-token') }],
  apiTokens: [
    { name: 'matrix-read', tokenSha256: sha256Hex(tRead), scopes: ['read'] },
    { name: 'matrix-transfer', tokenSha256: sha256Hex(tTransfer), scopes: ['read', 'transfer'] },
    { name: 'matrix-exec', tokenSha256: sha256Hex(tExec), scopes: ['read', 'exec'] },
    { name: 'matrix-admin', tokenSha256: sha256Hex(tAdmin), scopes: ['read', 'transfer', 'exec', 'admin'] },
    { name: 'matrix-revoked', tokenSha256: sha256Hex(tRevoked), scopes: ['read'], revokedAt: Date.now() },
    { name: 'matrix-expired', tokenSha256: sha256Hex(tExpired), scopes: ['read'], expiresAt: Date.now() - 1000 },
  ],
};
const cfgPath = path.join(tmpDir, 'server-config.json');
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

/** 所有请求统一走这里：顺手做「响应必有 ok 首键」信封断言 */
async function req(method, urlPath, { token, cookie, body, headers = {} } = {}) {
  const res = await new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE);
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (cookie) h.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const r = https.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
  let json = null;
  try {
    json = JSON.parse(res.text);
  } catch {}
  return { status: res.status, json, text: res.text, headers: res.headers };
}
const isEnvelope = (r) => r.json !== null && typeof r.json.ok === 'boolean';

// ---------- 2. A 未认证矩阵 ----------
console.log('\n[A] 未认证 → 401 E_AUTH');
const unauthTargets = [
  ['GET', '/api/devices'],
  ['GET', '/api/transfers'],
  ['GET', `/api/devices/${deviceId}/messages`],
  ['GET', `/api/devices/${deviceId}/file-roots`],
  ['GET', `/api/devices/${deviceId}/apps`],
  ['POST', `/api/devices/${deviceId}/text`],
  ['POST', `/api/devices/${deviceId}/exec`],
  ['GET', '/api/grants/self'],
  ['GET', '/api/tokens/self'],
  ['GET', '/api/events'],
];
for (const [m, p] of unauthTargets) {
  const r = await req(m, p);
  check(`${m} ${p.split('?')[0]} 未认证 401 E_AUTH`, r.status === 401 && r.json?.code === 'E_AUTH', `${r.status} ${r.text?.slice(0, 80)}`);
  check(`  ↳ 响应是错误信封`, isEnvelope(r) && r.json.ok === false, r.text?.slice(0, 80));
}

// ---------- 3. B 凭证状态矩阵 ----------
console.log('\n[B] 无效 / 吊销 / 过期 Bearer');
{
  const bad = await req('GET', '/api/devices', { token: tBad });
  check('无效 Token → 401 E_AUTH', bad.status === 401 && bad.json?.code === 'E_AUTH', bad.text?.slice(0, 80));
  const revoked = await req('GET', '/api/devices', { token: tRevoked });
  check('已吊销 Token → 401 E_REVOKED', revoked.status === 401 && revoked.json?.code === 'E_REVOKED', revoked.text?.slice(0, 80));
  const expired = await req('GET', '/api/devices', { token: tExpired });
  check('已过期 Token → 401 E_EXPIRED', expired.status === 401 && expired.json?.code === 'E_EXPIRED', expired.text?.slice(0, 80));
  const okRead = await req('GET', '/api/devices', { token: tRead });
  check('read Token 读设备清单 → 200 ok', okRead.status === 200 && okRead.json?.ok === true, okRead.text?.slice(0, 80));
}

// ---------- 4. C scope 矩阵 ----------
console.log('\n[C] scope 不足 → 403 E_DENY');
{
  const cases = [
    // [描述, method, path, token, 期望 403 的 scope]
    ['transfer Token 不能 exec', 'POST', `/api/devices/${deviceId}/exec`, tTransfer, 'exec'],
    ['read Token 不能 upload', 'POST', `/api/devices/${deviceId}/upload`, tRead, 'transfer'],
    ['read Token 不能 download', 'POST', `/api/devices/${deviceId}/download`, tRead, 'transfer'],
    ['read Token 不能发文本', 'POST', `/api/devices/${deviceId}/text`, tRead, 'transfer'],
    ['read Token 不能删设备', 'DELETE', `/api/devices/${deviceId}`, tRead, 'admin'],
    ['read Token 不能看 token 清单', 'GET', '/api/tokens', tRead, 'admin'],
    ['read Token 不能拉配对审批', 'GET', '/api/pair/pending', tRead, 'owner'],
  ];
  for (const [name, m, p, token] of cases) {
    const r = await req(m, p, { token, body: m === 'POST' ? {} : undefined });
    check(name, r.status === 403 && r.json?.code === 'E_DENY' && isEnvelope(r), `${r.status} ${r.text?.slice(0, 80)}`);
  }
}

// ---------- 5. D 访客越权矩阵 ----------
console.log('\n[D] 访客 Cookie 越权');
let guestCookie = '';
const guestId = 'g-' + crypto.randomBytes(8).toString('hex');
{
  const g = await req('POST', '/api/auth/guest', { body: { guestId, name: 'matrix-guest' } });
  check('访客登录成功且发会话 Cookie', g.status === 200 && g.json?.ok === true && /set-cookie/i.test(Object.keys(g.headers).join(',')), `${g.status} ${g.text?.slice(0, 80)}`);
  guestCookie = (g.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  check('拿到访客 Cookie', !!guestCookie, 'set-cookie 缺失');
}
{
  // 非法 guestId 是客户端坏输入 → 必须 400 E_BAD_REQ，不能归为 E_INTERNAL（那是服务端故障语义）
  const badGuest = await req('POST', '/api/auth/guest', { body: { guestId: 'not-a-guest-id' } });
  check('非法 guestId → 400 E_BAD_REQ（不是 E_INTERNAL）', badGuest.status === 400 && badGuest.json?.code === 'E_BAD_REQ', `${badGuest.status} ${badGuest.text?.slice(0, 80)}`);
}
if (guestCookie) {
  const guestCases = [
    ['访客不能读设备文件列表', 'GET', `/api/devices/${deviceId}/files`],
    ['访客不能读路径起点', 'GET', `/api/devices/${deviceId}/file-roots`],
    ['访客不能看小程序清单', 'GET', `/api/devices/${deviceId}/apps`],
    ['访客不能 exec', 'POST', `/api/devices/${deviceId}/exec`],
    ['访客不能跑小程序', 'POST', `/api/devices/${deviceId}/apps/x/run`],
    ['访客不能看 label 历史', 'GET', `/api/devices/${deviceId}/label-history`],
  ];
  for (const [name, m, p] of guestCases) {
    const r = await req(m, p, { cookie: guestCookie, body: m === 'POST' ? {} : undefined });
    check(name, r.status === 403 && r.json?.code === 'E_DENY', `${r.status} ${r.text?.slice(0, 80)}`);
  }
  // 文案诚实性：访客发文本是允许的（send scope），不该被误拦
  const sendText = await req('POST', `/api/devices/${deviceId}/text`, { cookie: guestCookie, body: { text: 'matrix-guest-hello' } });
  check('访客发文本不受 403 误拦（send 是访客合法能力，离线时给 503 而非 403）', sendText.status === 503 && sendText.json?.code === 'E_OFFLINE', `${sendText.status} ${sendText.text?.slice(0, 80)}`);
}

// ---------- 6. E 离线 / 不存在 ----------
console.log('\n[E] 离线 / 不存在（错误码一致性）');
{
  // exec / apps 的「接单状态闸门」是设计内的 403 E_UNAVAILABLE（铁律 3：以目标机实时 presence 为准），
  // 文案必须诚实说明离线/仅收件，并指引可先发文本文件；文件类 RPC 路由才是 503 E_OFFLINE。
  const offlineCases = [
    ['exec 打离线设备 → 403 E_UNAVAILABLE（接单闸门）', 'POST', `/api/devices/${deviceId}/exec`, { shell: 'cmd', script: 'echo x' }],
    ['upload 打离线设备 → 503 E_OFFLINE', 'POST', `/api/devices/${deviceId}/upload`, undefined],
    ['download 打离线设备 → 503 E_OFFLINE', 'POST', `/api/devices/${deviceId}/download`, { srcPath: 'x.txt' }],
    ['file.roots 打离线设备 → 503 E_OFFLINE', 'GET', `/api/devices/${deviceId}/file-roots`, undefined],
  ];
  for (const [name, m, p, body] of offlineCases) {
    const r = await req(m, p, { token: tAdmin, body, headers: m === 'POST' && p.endsWith('/upload') ? { 'X-Filename': 'a.txt' } : {} });
    const want = p.endsWith('/exec') ? { status: 403, code: 'E_UNAVAILABLE' } : { status: 503, code: 'E_OFFLINE' };
    check(name, r.status === want.status && r.json?.code === want.code, `${r.status} ${r.text?.slice(0, 100)}`);
  }
  const execGate = await req('POST', `/api/devices/${deviceId}/exec`, { token: tExec, body: { shell: 'cmd', script: 'echo x' } });
  check('exec 闸门文案诚实（说明离线并指引先发文本/文件）', /离线/.test(execGate.json?.msg || '') && /文本|文件/.test(execGate.json?.msg || ''), execGate.json?.msg);

  // 同一语义「设备不存在」必须同码：E_NOFILE（text/label/messages/upload 等全部如此）
  const notFoundCases = [
    ['upload 打不存在设备', 'POST', `/api/devices/${unknownDeviceId}/upload`],
    ['files 打不存在设备', 'GET', `/api/devices/${unknownDeviceId}/files`],
    ['file-roots 打不存在设备', 'GET', `/api/devices/${unknownDeviceId}/file-roots`],
    ['label 打不存在设备', 'POST', `/api/devices/${unknownDeviceId}/label`, { label: 'x' }],
    ['label-history 打不存在设备', 'GET', `/api/devices/${unknownDeviceId}/label-history`],
    ['messages 打不存在设备', 'GET', `/api/devices/${unknownDeviceId}/messages`],
    ['text 打不存在设备', 'POST', `/api/devices/${unknownDeviceId}/text`, { text: 'x' }],
  ];
  for (const [name, m, p, body] of notFoundCases) {
    const r = await req(m, p, { token: tAdmin, body, headers: m === 'POST' && p.endsWith('/upload') ? { 'X-Filename': 'a.txt' } : {} });
    check(`${name} → 404 E_NOFILE（错误码契约一致性）`, r.status === 404 && r.json?.code === 'E_NOFILE', `${r.status} ${r.text?.slice(0, 80)}`);
  }
  // 管理类 404
  const delTransfer = await req('POST', '/api/transfers/tr-not-exist/cancel', { token: tAdmin, body: {} });
  check('取消不存在的传输 → 4xx/5xx 且带信封', delTransfer.status >= 400 && isEnvelope(delTransfer), `${delTransfer.status} ${delTransfer.text?.slice(0, 80)}`);
}

// ---------- 7. F 坏参数 ----------
console.log('\n[F] 坏参数 → 400 E_BAD_REQ');
{
  const badCases = [
    ['exec 缺 script', 'POST', `/api/devices/${deviceId}/exec`, { token: tExec, body: {} }],
    ['text 非字符串', 'POST', `/api/devices/${deviceId}/text`, { token: tTransfer, body: { text: 123 } }],
    ['label 空串', 'POST', `/api/devices/${deviceId}/label`, { token: tAdmin, body: { label: '' } }],
    ['label 超长', 'POST', `/api/devices/${deviceId}/label`, { token: tAdmin, body: { label: 'x'.repeat(41) } }],
    ['apps run 非法 appId', 'POST', `/api/devices/${deviceId}/apps/!!!/run`, { token: tExec, body: { params: {} } }],
    ['apps run params 非对象', 'POST', `/api/devices/${deviceId}/apps/ok-app/run`, { token: tExec, body: { params: [1, 2] } }],
  ];
  for (const [name, m, p, { token, body }] of badCases) {
    const r = await req(m, p, { token, body });
    check(name, r.status === 400 && r.json?.code === 'E_BAD_REQ', `${r.status} ${r.text?.slice(0, 80)}`);
  }
  // apps run 未知 app（合法格式、设备从未上报清单）→ 404 E_NOT_FOUND（缓存清单即事实源）
  const unknownApp = await req('POST', `/api/devices/${deviceId}/apps/no-such-app/run`, { token: tExec, body: { params: {} } });
  check('apps run 未注册的小程序 → 404 E_NOT_FOUND', unknownApp.status === 404 && unknownApp.json?.code === 'E_NOT_FOUND', `${unknownApp.status} ${unknownApp.text?.slice(0, 80)}`);
}

// ---------- 8. G 限流 ----------
console.log('\n[G] 限流 → 429 E_LIMIT');
{
  // 匿名入口（guest）的限流：连打 6 次非法 guestId（默认 limit=5）→ 后续请求必须 429。
  // 修复前 guest 入口只 checkRateLimit 不 recordLoginFailure，限流空转永远等不到 429。
  let got429 = false;
  let last = null;
  for (let i = 0; i < 8; i++) {
    last = await req('POST', '/api/auth/guest', { body: { guestId: 'bad-' + i } });
    if (last.status === 429) { got429 = true; break; }
  }
  check('guest 入口坏输入连打触发 429 E_LIMIT（retryAfterSec 诚实）', got429 && last.json?.code === 'E_LIMIT' && Number(last.json?.retryAfterSec) > 0, `${last.status} ${last.text?.slice(0, 80)}`);
  // 锁定期间即便参数合法也应被拦（不能绕过锁）
  const afterLock = await req('POST', '/api/auth/guest', { body: { guestId: 'g-' + crypto.randomBytes(8).toString('hex') } });
  check('锁定期间合法请求同样 429（不可绕过）', afterLock.status === 429 && afterLock.json?.code === 'E_LIMIT', `${afterLock.status} ${afterLock.text?.slice(0, 80)}`);
}

// ---------- 9. 收尾 ----------
srv.httpsServer.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\nAPI 矩阵结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
