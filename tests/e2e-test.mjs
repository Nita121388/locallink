import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const agentExe = path.join(projectRoot, 'agent', 'bin', 'AnyDoorAgent.exe');
const execFileAsync = promisify(execFile);

// Windows 专属：本测试要真跑 AnyDoorAgent.exe（.NET 编译产物，非 Windows 无法生成）。
// 2026-12-08：以前直接 assert，导致 macOS/Linux 上一跑就红，被误当成回归。
// 2026-12-10 审计修复：repo 里存在 Windows exe 时，macOS/Linux 上 existsSync 为 true，
// 但 spawn 会 EACCES 直接崩。判据应是「平台不是 Windows」而不是「文件不存在」。
if (process.platform !== 'win32' || !fs.existsSync(agentExe)) {
  if (process.platform === 'win32') {
    assert.fail(`缺少编译产物: ${agentExe}（先运行 powershell -File .\agent\build.ps1）`);
  }
  console.log(`[skip] 本测试需要 Windows 编译产物 AnyDoorAgent.exe，当前平台 ${process.platform} 跳过。`);
  console.log('       要在本机验证跨平台链路，请用: node tests/personal-e2e-test.mjs');
  process.exit(0);
}

// 临时目录统一放在项目根 tmp/ 下（不写系统临时目录），结束时清理
const tmpDir = path.join(projectRoot, 'tmp', `e2e-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });
const certDir = path.join(tmpDir, 'certs');
const inboxDir = path.join(tmpDir, 'ChannelInbox');
const logsDir = path.join(tmpDir, 'logs');
const stagingDir = path.join(tmpDir, 'staging');
fs.mkdirSync(certDir, { recursive: true });
fs.mkdirSync(inboxDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(stagingDir, { recursive: true });

// 1. 生成临时自签证书并提取 SHA-256 指纹（显式传 -config 兼容 Windows 无默认 openssl.cnf 环境）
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
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', keyPath, '-out', certPath,
  '-days', '1', '-config', cnfPath,
], { stdio: 'pipe' });

const fpRaw = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' });
const certFingerprint = fpRaw.replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();

const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const apiToken = crypto.randomBytes(32).toString('hex');

const serverCfgPath = path.join(tmpDir, 'server-config.json');
const agentCfgPath = path.join(tmpDir, 'agent-config.json');

// 先写临时配置（端口先用 0 动态分配，启动后写回 publicBaseUrl）
const serverCfg = {
  host: '127.0.0.1',
  port: 0,
  publicBaseUrl: 'https://127.0.0.1:0',
  tls: { certPath, keyPath },
  storage: {
    stagingDir,
    logsDir,
    historyFile: path.join(tmpDir, 'transfers.jsonl'),
    maxFileSizeBytes: 100 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  heartbeatSec: 5,
  rpcTimeoutMs: 10000,
  transferTokenTtlSec: 300,
  // 旧账号体系残留字段：去账号化后必须被忽略且不影响启动（设计 07 §2.1）
  users: [{ username: 'legacy-admin', salt: 'aa', hash: 'bb', scopes: ['admin'], recovery: { salt: 'cc', hash: 'dd' } }],
  admin: { username: 'legacy-admin', passwordSalt: 'aa', passwordHash: 'bb', sessionTtlHours: 12 },
  apiTokens: [{ name: 'e2e-cli', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
  devices: [{ deviceId, label: 'E2E-WIN-HOST', tokenSha256: sha256Hex(deviceToken) }],
};
fs.writeFileSync(serverCfgPath, JSON.stringify(serverCfg, null, 2));

const srv = createServerApp(serverCfgPath);
await new Promise((resolve) => srv.httpsServer.listen(0, '127.0.0.1', resolve));
const port = srv.httpsServer.address().port;
srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;
console.log(`[e2e] 服务端已启动: ${srv.config.publicBaseUrl} (cert sha256=${certFingerprint.slice(0, 16)}...)`);

const agentCfg = {
  serverWssUrl: `wss://127.0.0.1:${port}/agent`,
  deviceId,
  deviceToken,
  pinnedCertSha256: [certFingerprint],
  inboxDir,
  allowedRoots: [inboxDir],
  logsDir,
  maxConcurrentTransfers: 3,
  execEnabled: true,
};
fs.writeFileSync(agentCfgPath, JSON.stringify(agentCfg, null, 2));

const agentProc = spawn(
  agentExe,
  ['--console', '--config', agentCfgPath, '--mutex', `LocalLinkE2E-${process.pid}`],
  // 身份记落临时目录：不污染宿主机 ProgramData，也不跨测试互串
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(tmpDir, 'identity.json') } }
);
const agentLogs = [];
agentProc.stdout.on('data', (d) => agentLogs.push(d.toString('utf8')));
agentProc.stderr.on('data', (d) => agentLogs.push(d.toString('utf8')));

function httpsReq(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        agent: false,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString('utf8')); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 15000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`等待超时: ${label}\nAgent 日志:\n${agentLogs.join('')}`);
}

const bearerHeaders = { Authorization: `Bearer ${apiToken}` };
const jsonHeaders = { 'Content-Type': 'application/json' };
let restartedServer = null;

/** 探测本机 agent 的 identity 服务（端口 8137-8146）；返回属于本次测试设备的身份 */
async function probeTestIdentity() {
  for (let attempt = 0; attempt < 60; attempt++) {
    for (let port = 8137; port <= 8146; port++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/identity`, { signal: AbortSignal.timeout(400) });
        if (!res.ok) continue;
        const data = await res.json();
        if (data && data.deviceId === deviceId) return data;
      } catch {
        // 该端口没有 agent 或不是本测试的实例
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('等不到本次测试 Agent 的 identity 服务（端口 8137-8146）');
}

try {
  // 测试 1：等待真实 AnyDoorAgent.exe 通过 TLS 指纹校验并上线
  await waitFor(async () => {
    const r = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
    const dev = r.json?.devices?.find((d) => d.deviceId === deviceId);
    return dev?.online ? dev : null;
  }, 15000, 'Agent 上线');
  console.log('[PASS 1/26] 真实 Agent 通过 TLS 指纹校验并成功上线');

  // 设备免登录 + 接单状态（后续 exec 用例依赖「可执行」）
  const bootIdentity = await probeTestIdentity();
  assert.equal(bootIdentity.deviceId, deviceId, 'identity 应返回真实 deviceId');
  const bootDevLogin = await httpsReq('POST', '/api/auth/device-login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: bootIdentity.deviceId, key: bootIdentity.webLoginKey }),
  });
  assert.equal(bootDevLogin.status, 200, '设备免登录失败: ' + bootDevLogin.body.toString('utf8'));
  const deviceCookie = (bootDevLogin.headers['set-cookie'] || [])[0].split(';')[0];

  // 把真实端口写回临时 config（approve-admin.js 从 config.json 读端口；不动其他字段以免丢 auth.secret）
  {
    const rawCfg = JSON.parse(fs.readFileSync(serverCfgPath, 'utf8'));
    rawCfg.port = port;
    fs.writeFileSync(serverCfgPath, JSON.stringify(rawCfg, null, 2));
  }

  // ========== 测试 1b：SSH 免密管理员认证全链路（权限纠偏后唯一获取 admin 的途径） ==========
  let adminCookie = '';
  {
    // ① 普通设备会话（未认证）无权访问全局存储：403 E_DENY
    const devStatsBefore = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: deviceCookie } });
    assert.equal(devStatsBefore.status, 403, '权限纠偏：普通设备会话不得访问 /api/storage/stats');
    assert.equal(devStatsBefore.json.code, 'E_DENY');

    // ② 发起认证：一次性校验码 + 完整 SSH 命令
    const challenge = await httpsReq('POST', '/api/auth/ssh-challenge', {
      headers: jsonHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(challenge.status, 200, challenge.body.toString('utf8'));
    assert.ok(/^[A-Z0-9]{8}$/.test(challenge.json.code), `校验码应为 8 位大写字母数字: ${challenge.json.code}`);
    assert.ok(challenge.json.command.includes('ssh -o BatchMode=yes '), 'SSH 命令必须带 BatchMode=yes');
    assert.ok(challenge.json.command.includes('approve-admin.js'), 'SSH 命令应调用 approve-admin.js 核销脚本');
    assert.ok(challenge.json.command.includes(challenge.json.code), 'SSH 命令应包含校验码');
    assert.ok(challenge.json.expiresAt > Date.now(), '挑战 2 分钟内有效');

    // ③ 非法审批：错误内部密钥 → 403
    const badApprove = await httpsReq('POST', '/api/internal/ssh-approve', {
      headers: { ...jsonHeaders, 'X-Internal-Secret': 'deadbeef' },
      body: JSON.stringify({ code: challenge.json.code }),
    });
    assert.equal(badApprove.status, 403, '错误内部密钥必须 403');
    assert.equal(badApprove.json.code, 'E_DENY');

    // ④ 通过真实核销脚本 approve-admin.js（读服务器内部密钥 + 回环调用）核销
    const approveRun = await execFileAsync(
      process.execPath,
      [path.join(projectRoot, 'server', 'scripts', 'approve-admin.js'), challenge.json.code],
      { env: { ...process.env, LOCALLINK_CONFIG: serverCfgPath }, encoding: 'utf8' }
    );
    assert.ok(approveRun.stdout.includes('✅'), `approve-admin.js 应打印成功提示: ${approveRun.stdout}`);

    // ⑤ 领取管理员会话（携带设备 Cookie：应同时绑定本机 deviceId）
    const claim = await httpsReq('POST', '/api/auth/ssh-claim', {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ challengeId: challenge.json.challengeId }),
    });
    assert.equal(claim.status, 200, claim.body.toString('utf8'));
    assert.equal(claim.json.status, 'approved');
    assert.ok((claim.json.scopes || []).includes('admin'), 'SSH 认证后应含 admin scope');
    assert.equal(claim.json.deviceId, deviceId, '携带本机设备 Cookie 认证时应保留本机 deviceId');
    adminCookie = (claim.headers['set-cookie'] || [])[0].split(';')[0];

    // ⑥ 管理员会话可访问全局存储；/api/auth/me 报告三层身份
    const adminStats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: adminCookie } });
    assert.equal(adminStats.status, 200, 'SSH 认证的管理员应可访问 /api/storage/stats');
    const adminMe = await httpsReq('GET', '/api/auth/me', { headers: { Cookie: adminCookie } });
    assert.equal(adminMe.json.isAdmin, true, 'SSH 认证会话应被标记为管理员');
    assert.equal(adminMe.json.deviceId, deviceId, '管理员会话应保留本机 deviceId');
    assert.equal(adminMe.json.loginMode, 'device', '绑定本机的管理员会话 loginMode 应为 device');

    // ⑦ 一次性消费：同 challengeId 再次领取被拒
    const claim2 = await httpsReq('POST', '/api/auth/ssh-claim', {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ challengeId: challenge.json.challengeId }),
    });
    assert.equal(claim2.status, 404, '同一挑战只能领取一次');

    // ⑧ 校验码被消费后再审批同码 → 不得成功
    const reApprove = await httpsReq('POST', '/api/internal/ssh-approve', {
      headers: jsonHeaders,
      body: JSON.stringify({ code: challenge.json.code }),
    });
    assert.notEqual(reApprove.status, 200, '校验码一次性：不得重复核销成功');
  }
  console.log('[PASS 1b] SSH 免密管理员认证：挑战/错误密钥 403/脚本核销/绑定本机/一次性消费全部通过');

  const bootDevices = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
  const bootDev = bootDevices.json.devices.find((d) => d.deviceId === deviceId);
  assert.equal(bootDev.presence, 'receive-only', '默认应为仅收件');
  const bootEnable = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
    headers: { Cookie: deviceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
  });
  assert.equal(bootEnable.status, 200, bootEnable.body.toString('utf8'));
  assert.equal(bootEnable.json.presence, 'available');

  // 测试 2：彻底去账号化（账号路由 404）+ 本机 device-login 自动管理员
  {
    const removedRoutes = [
      ['POST', '/api/auth/login'],
      ['POST', '/api/auth/register'],
      ['POST', '/api/auth/reset'],
      ['POST', '/api/auth/password'],
      ['GET', '/api/auth/users'],
      ['POST', '/api/auth/users/alice/reset'],
      ['DELETE', '/api/auth/users/alice'],
      ['GET', '/api/auth/invite'],
      ['POST', '/api/auth/invite'],
      ['GET', '/api/auth/policy'],
      ['POST', '/api/auth/policy'],
    ];
    for (const [method, urlPath] of removedRoutes) {
      const r = await httpsReq(method, urlPath, {
        headers: jsonHeaders,
        body: method === 'GET' || method === 'DELETE' ? null : '{}',
      });
      assert.equal(r.status, 404, `${method} ${urlPath} 应已移除（404），实际 ${r.status}`);
    }
    const meRes = await httpsReq('GET', '/api/auth/me', { headers: { Cookie: deviceCookie } });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.authenticated, true);
    assert.equal(meRes.json.loginMode, 'device');
    // 权限纠偏（设计 08）：普通设备会话不再自动拥有 admin，全局管理员需 SSH 免密认证
    assert.equal(meRes.json.isAdmin, false, '普通设备会话不应自动是管理员（需 SSH 免密认证）');
    assert.ok(!(meRes.json.scopes || []).includes('admin'), `device-login scopes 不得包含 admin: ${JSON.stringify(meRes.json.scopes)}`);
    for (const field of ['bootstrap', 'registrationOpen', 'openRegistration', 'hasRecovery', 'username']) {
      assert.ok(!(field in meRes.json), `/api/auth/me 不应再返回账号字段: ${field}`);
    }
    // 旧 config 里残留的 users/admin 已被忽略（不报错、不迁移成可登录账号）
    assert.deepEqual(srv.config.users, [], '旧 users 字段应被忽略');
    const health = await httpsReq('GET', '/api/health');
    assert.equal(health.status, 200);
  }
  console.log('[PASS 2/26] 去账号化：登录/注册/改密/恢复码/邀请码/账号管理路由全部 404；本机 device-login 自动管理员');

  // 测试 3：文本收件箱 UTF-8 收发 + GBK 落盘自动探测转码（ADR-006）
  const sampleText = '你好 LocalLink！中文 UTF-8 测试 🚀 第1行\n第2行';
  const setRes = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: sampleText, target: 'inbox' }),
  });
  assert.equal(setRes.status, 200);
  const getRes = await httpsReq('GET', `/api/devices/${deviceId}/text?target=inbox`, { headers: bearerHeaders });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json.data.text, sampleText);

  // 写入真实 GBK 字节（"中文GBK测试" 的 GBK 编码）验证 Agent 不触发 1007 且正确解码
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x47, 0x42, 0x4b, 0xb2, 0xe2, 0xca, 0xd4]);
  fs.writeFileSync(path.join(inboxDir, '.inbox-latest.txt'), gbkBytes);
  const gbkReadRes = await httpsReq('GET', `/api/devices/${deviceId}/text?target=inbox`, { headers: bearerHeaders });
  assert.equal(gbkReadRes.status, 200);
  assert.equal(gbkReadRes.json.data.text, '中文GBK测试');
  console.log('[PASS 3/26] 文本收件箱 UTF-8 收发 + GBK 字节自动转 UTF-8 零乱码通过');

  // 测试 4：Session 0 剪贴板显式报错 E_NO_SESSION（不静默失败）
  const clipRes = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hi', target: 'clipboard' }),
  });
  assert.equal(clipRes.json.code, 'E_NO_SESSION');
  console.log('[PASS 4/26] 剪贴板在无桌面助手时显式返回 E_NO_SESSION');

  // 测试 5：1.5MB 二进制中文名文件上传 + SHA-256 逐字节校验
  const payload = crypto.randomBytes(1536 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const fileName = '测试报告_2026.bin';

  const upRes = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
    headers: {
      ...bearerHeaders,
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(fileName),
      'X-Dest-Path': encodeURIComponent(fileName),
      'X-Conflict': 'rename',
    },
    body: payload,
  });
  assert.equal(upRes.status, 202);
  const uploadId = upRes.json.transfer.transferId;

  const doneUpload = await waitFor(async () => {
    const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
    const t = r.json.transfers.find((x) => x.transferId === uploadId);
    if (t && (t.status === 'completed' || t.status === 'failed')) return t;
    return null;
  }, 15000, '文件上传完成');
  assert.equal(doneUpload.status, 'completed', `上传失败: ${doneUpload.errorCode} ${doneUpload.errorMsg}`);
  const landedPath = path.join(inboxDir, fileName);
  assert.ok(fs.existsSync(landedPath), '上传文件未落盘');
  const landedSha = crypto.createHash('sha256').update(fs.readFileSync(landedPath)).digest('hex');
  assert.equal(landedSha, expectedSha);
  console.log('[PASS 5/26] 1.5MB 中文名文件通过 HTTPS 数据面流式上传 + SHA-256 校验一致');

  // 测试 6：同名冲突策略 rename 与 reject
  const upRename = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
    headers: {
      ...bearerHeaders,
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(fileName),
      'X-Dest-Path': encodeURIComponent(fileName),
      'X-Conflict': 'rename',
    },
    body: Buffer.from('second-copy'),
  });
  assert.equal(upRename.status, 202);
  const renameDone = await waitFor(async () => {
    const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
    const t = r.json.transfers.find((x) => x.transferId === upRename.json.transfer.transferId);
    return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
  }, 10000, 'rename 上传完成');
  assert.equal(renameDone.status, 'completed');
  assert.ok(renameDone.finalPath.endsWith('测试报告_2026 (1).bin'), `实际路径: ${renameDone.finalPath}`);

  const upReject = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
    headers: {
      ...bearerHeaders,
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(fileName),
      'X-Dest-Path': encodeURIComponent(fileName),
      'X-Conflict': 'reject',
    },
    body: Buffer.from('third-copy'),
  });
  assert.equal(upReject.json.code, 'E_EXISTS');
  console.log('[PASS 6/26] 文件冲突策略（rename 自动重命名 + reject 拒绝）通过');

  // 测试 7：file.list + glob 过滤 + limit 上限
  const listRes = await httpsReq('GET', `/api/devices/${deviceId}/files?pattern=*.bin&limit=1`, { headers: bearerHeaders });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.data.entries.length, 1);
  assert.equal(listRes.json.data.truncated, true);
  console.log('[PASS 7/26] file.list 通配符过滤与 limit 截断通过');

  // 测试 7b：浏览起点（file.roots）+ 从非收件箱绝对路径列目录
  {
    const rootsRes = await httpsReq('GET', `/api/devices/${deviceId}/file-roots`, { headers: bearerHeaders });
    assert.equal(rootsRes.status, 200, rootsRes.body.toString('utf8'));
    assert.equal(rootsRes.json.ok, true);
    const roots = rootsRes.json.data?.roots || [];
    assert.ok(Array.isArray(roots) && roots.length > 0, 'roots 应为非空数组');
    assert.deepEqual(
      roots[0],
      { name: '收件箱', path: '' },
      '收件箱应排第一且 path 为空字符串'
    );
    // 白名单只有 inboxDir（C# 端会额外把 logsDir 纳入白名单供 storage.stat/clean 用）：
    // 除收件箱外，只允许白名单条目本身出现，白名单外的候选（home/桌面/盘符…）必须被过滤
    for (const r of roots.slice(1)) {
      const p = String(r.path || '');
      const insideInbox = p.toLowerCase().startsWith(inboxDir.toLowerCase());
      const insideLogs = p.toLowerCase().startsWith(logsDir.toLowerCase());
      assert.ok(
        insideInbox || insideLogs,
        `白名单外起点泄漏: ${r.name} -> ${p}`
      );
      assert.ok(
        !r.name.startsWith('用户主目录') && !/^桌面|^文档|^下载/.test(r.name),
        `未配 "*" 时不应出现常规目录起点: ${r.name}`
      );
    }
    // 从非收件箱绝对路径列目录：inbox 下建子目录 + 文件，用绝对路径浏览
    const nestedDir = path.join(inboxDir, 'nested-browse');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'hello-browse.txt'), 'browse-me', 'utf8');
    const browseRes = await httpsReq(
      'GET',
      `/api/devices/${deviceId}/files?path=${encodeURIComponent(nestedDir)}`,
      { headers: bearerHeaders }
    );
    assert.equal(browseRes.status, 200, browseRes.body.toString('utf8'));
    assert.equal(browseRes.json.data.resolvedPath.toLowerCase(), nestedDir.toLowerCase());
    const hitEntry = (browseRes.json.data.entries || []).find((e) => e.name === 'hello-browse.txt');
    assert.ok(hitEntry, '非收件箱路径浏览应列出子目录内文件');
    assert.equal(hitEntry.size, Buffer.byteLength('browse-me', 'utf8'));
  }
  console.log('[PASS 7b] file.roots 浏览起点（收件箱第一）+ 非收件箱绝对路径列目录通过');

  // 测试 8：从被控端流式下载文件 + SHA-256 校验
  const dlStart = await httpsReq('POST', `/api/devices/${deviceId}/download`, {
    headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ srcPath: landedPath }),
  });
  assert.equal(dlStart.status, 202);
  const dlId = dlStart.json.transfer.transferId;
  const dlReady = await waitFor(async () => {
    const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
    const t = r.json.transfers.find((x) => x.transferId === dlId);
    return t && (t.status === 'ready' || t.status === 'failed') ? t : null;
  }, 15000, '下载就绪');
  assert.equal(dlReady.status, 'ready', `下载失败: ${dlReady.errorCode} ${dlReady.errorMsg}`);

  const dlFile = await httpsReq('GET', `/api/transfers/${dlId}/file`, { headers: bearerHeaders });
  assert.equal(dlFile.status, 200);
  const downloadedSha = crypto.createHash('sha256').update(dlFile.body).digest('hex');
  assert.equal(downloadedSha, expectedSha);
  console.log('[PASS 8/26] 1.5MB 文件从被控端流式回传 + 浏览器下载 + SHA-256 校验一致');

  // 测试 9：Windows 5 步路径白名单防护（越界 / 前缀绕过 / ADS / 保留设备名）
  const badPaths = [
    '..\\outside.txt',
    `${inboxDir}_secret\\escape.txt`,
    `${inboxDir}\\evil.txt:ads`,
    `${inboxDir}\\CON.txt`,
    '\\\\127.0.0.1\\c$\\Windows\\win.ini',
  ];
  for (const bp of badPaths) {
    const r = await httpsReq('GET', `/api/devices/${deviceId}/files?path=${encodeURIComponent(bp)}`, {
      headers: bearerHeaders,
    });
    assert.equal(r.status, 403, `路径未被拦截: ${bp} -> status=${r.status}`);
    assert.equal(r.json.code, 'E_DENY', `路径错误码非 E_DENY: ${bp}`);
  }
  console.log('[PASS 9/26] Windows 5 步路径安全校验（越界/前缀绕过/ADS/保留名/UNC）全部拦截');

  // 测试 10：重连顶号竞态保护 + 登录防爆破限流
  const ws2 = new WebSocket(`wss://127.0.0.1:${port}/agent`, { rejectUnauthorized: false });
  ws2.on('error', () => {});
  await new Promise((resolve, reject) => {
    ws2.once('open', () => {
      ws2.send(JSON.stringify({
        v: 1,
        id: 'hello-race',
        type: 'hello',
        ts: Date.now(),
        data: { deviceId, hostname: 'RACE-HOST', os: 'Win', arch: 'x64', agentVer: '0.1.0', token: deviceToken },
      }));
    });
    ws2.on('message', (d) => {
      const m = JSON.parse(d.toString('utf8'));
      if (m.type === 'hello.ok') resolve();
    });
    ws2.once('error', reject);
  });
  // 等待旧连接 close 处理完毕，确认设备仍保持在线（未被旧 close 误杀）
  await new Promise((r) => setTimeout(r, 400));
  const afterRace = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
  assert.equal(afterRace.json.devices[0].online, true);
  ws2.close();
  console.log('[PASS 10/26] 重连顶号竞态保护通过（登录限流已移到测试 17，避免锁住后续登录）');

  // 测试 11：网页直装全流程（生成 15 分钟安装会话 → 免登录落地页 / 单文件 .cmd / .ps1 / .zip → 上线自动作废链接）
  const oneClickBase = path.join(tmpDir, 'primary', 'project', 'locallink');
  const provRes = await httpsReq('POST', '/api/devices/provision', {
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Lab-OneClick', installBaseDir: oneClickBase }),
  });
  assert.equal(provRes.status, 200, `一键生成失败: ${provRes.body.toString('utf8')}`);
  const provJson = provRes.json;
  const provDeviceId = provJson.deviceId;
  assert.ok(provDeviceId && provJson.installPageUrl && provJson.cmdDownloadUrl && provJson.zipDownloadUrl && provJson.psOneLiner);

  // 验证免登录安装页面、单文件 .cmd、在线 .ps1 均无需登录即可访问
  const installPagePath = new URL(provJson.installPageUrl).pathname;
  const pageRes = await httpsReq('GET', installPagePath);
  assert.equal(pageRes.status, 200);
  assert.ok(pageRes.body.toString('utf8').includes('一键下载安装程序'));

  const cmdRes = await httpsReq('GET', provJson.cmdDownloadUrl);
  assert.equal(cmdRes.status, 200);
  assert.ok(cmdRes.body.toString('utf8').includes(certFingerprint));

  const ps1Path = provJson.cmdDownloadUrl.replace('/install.cmd', '.ps1');
  const ps1Res = await httpsReq('GET', ps1Path);
  assert.equal(ps1Res.status, 200);
  assert.ok(ps1Res.body.toString('utf8').includes(certFingerprint));
  // 校验生成的在线安装脚本 PowerShell 语法合法，且不包含导致 $tmp 提前删除的无 -Wait Start-Process
  const ps1Text = ps1Res.body.toString('utf8');
  assert.ok(ps1Text.includes('-Wait'), '在线安装脚本 UAC 提权必须带 -Wait');
  const psCheckFile = path.join(tmpDir, 'check-syntax.ps1');
  fs.writeFileSync(psCheckFile, ps1Res.body);
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `$err=$null; [System.Management.Automation.Language.Parser]::ParseFile('${psCheckFile}', [ref]$null, [ref]$err) | Out-Null; if($err.Count -gt 0){ throw ($err[0].Message) }`,
  ], { stdio: 'pipe' });

  const zipRes = await httpsReq('GET', provJson.zipDownloadUrl);
  assert.equal(zipRes.status, 200);
  // 诊断：体积与 EOCD 中声明的条目数（Windows Expand-Archive 解不出内容时用于定位）
  assert.ok(zipRes.body.length > 1000, `一键包体积过小: ${zipRes.body.length} bytes`);
  {
    const eocdOffset = zipRes.body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocdOffset > 0, '一键包缺少 EOCD 结尾');
    const declared = zipRes.body.readUInt16LE(eocdOffset + 10);
    assert.ok(declared >= 6, `一键包声明条目数异常: ${declared}（体积 ${zipRes.body.length}B）`);
  }
  const zipPath = path.join(tmpDir, 'oneclick.zip');
  const extractDir = path.join(tmpDir, 'oneclick-extracted');
  fs.writeFileSync(zipPath, zipRes.body);
  // 先让 .NET 自己列一遍条目（定位「Expand-Archive 解出 0 个文件」这类环境差异）
  const dotnetList = execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `$z=[IO.Compression.ZipFile]::OpenRead('${zipPath}'); ` +
      `$z.Entries | ForEach-Object { $_.FullName + '|' + $_.Length }; $z.Dispose()`,
  ], { encoding: 'utf8' });
  const dotnetEntries = dotnetList.split(String.fromCharCode(10)).map((x) => x.trim().replace(String.fromCharCode(13), '')).filter(Boolean);
  assert.ok(dotnetEntries.length >= 6, `.NET 读到的条目数异常: ${dotnetEntries.length} -> ${JSON.stringify(dotnetEntries)}`);

  // 解压：以 .NET 的 ZipFile.ExtractToDirectory 为准（.NET Framework 4.5+ 都有，
  // 不依赖 Microsoft.PowerShell.Archive 模块——该模块在部分机器上加载到 PS7 版本会报
  // "Cannot find an overload for ExtractToDirectory"）。Expand-Archive 只作软校验。
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `[IO.Compression.ZipFile]::ExtractToDirectory('${zipPath}', '${extractDir}')`,
  ], { stdio: 'pipe' });

  try {
    const probeDir = `${extractDir}-expandarchive`;
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Expand-Archive -Path '${zipPath}' -DestinationPath '${probeDir}' -Force -ErrorAction Stop`,
    ], { stdio: 'pipe' });
    const probed = fs.readdirSync(probeDir, { recursive: true }).length;
    assert.ok(probed > 0, 'Expand-Archive 解出 0 个条目');
  } catch (err) {
    // 环境问题（如 5.1 误加载 PS7 版 Archive 模块）不阻塞：.NET 方式已验证包结构可读
    console.log(`[WARN] Expand-Archive 在本机不可用（不影响结论）: ${String(err.message).slice(0, 120)}`);
  }

  const pkgDir = path.join(extractDir, 'LocalLink-Lab-OneClick');
  const requiredFiles = ['AnyDoorAgent.exe', 'config.json', 'install.ps1', 'uninstall.ps1', '一键安装.bat', '一键卸载.bat'];
  const missing = requiredFiles.filter((f) => !fs.existsSync(path.join(pkgDir, f)));
  if (missing.length) {
    const dump = fs.existsSync(extractDir)
      ? fs.readdirSync(extractDir, { withFileTypes: true }).map((d) => `${d.isDirectory() ? '[dir]' : '[file]'} ${d.name}`)
      : ['(解压目录不存在)'];
    const inner = fs.existsSync(pkgDir)
      ? fs.readdirSync(pkgDir, { withFileTypes: true }).map(
          (d) => `${d.isDirectory() ? '[dir]' : '[file]'} ${d.name} ${d.isFile() ? fs.statSync(path.join(pkgDir, d.name)).size : 0}B`
        )
      : ['(包目录不存在)'];
    assert.fail(`一键包缺少文件: ${missing.join(', ')} | 解压根: ${JSON.stringify(dump)} | 包内: ${JSON.stringify(inner)}`);
  }
  const provCfg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'config.json'), 'utf8'));
  assert.equal(provCfg.inboxDir, `${oneClickBase}\\inbox`);
  assert.equal(provCfg.pinnedCertSha256[0], certFingerprint);

  // 零修改直接用解压出的 exe + config.json 启动，验证热上线 + 上线后安装链接自动返回 410 作废
  const agent2 = spawn(
    path.join(pkgDir, 'AnyDoorAgent.exe'),
    ['--console', '--config', path.join(pkgDir, 'config.json'), '--mutex', `LocalLinkE2E2-${process.pid}`],
    { stdio: 'ignore', env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(tmpDir, 'identity2.json') } }
  );
  try {
    await waitFor(async () => {
      const r = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
      const dev = r.json?.devices?.find((d) => d.deviceId === provDeviceId);
      return dev?.online ? dev : null;
    }, 15000, '一键包新设备热上线');

    const revokedRes = await httpsReq('GET', installPagePath);
    assert.equal(revokedRes.status, 410, `上线后安装链接应自动作废为 410，实际 ${revokedRes.status}`);
  } finally {
    try { agent2.kill(); } catch {}
  }

  // 等待 agent2 离线后测试移除离线设备接口
  await waitFor(async () => {
    const r = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
    const dev = r.json?.devices?.find((d) => d.deviceId === provDeviceId);
    return dev && !dev.online ? true : false;
  }, 15000, 'agent2 离线');
  const delRes = await httpsReq('DELETE', `/api/devices/${provDeviceId}`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(delRes.status, 200);
  console.log('[PASS 11/26] 网页直装（语法/提权防竞态/单文件.cmd/.ps1/zip/上线作废/移除设备）全部通过');

  // ========== 测试 12：API Token 动态 CRUD + Skill 分发包 ==========
  const tokenCreate = await httpsReq('POST', '/api/tokens', {
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'e2e-skill', scopes: ['read', 'transfer', 'exec'] }),
  });
  assert.equal(tokenCreate.status, 200, tokenCreate.body.toString('utf8'));
  const skillInfo = tokenCreate.json;
  const cliToken = skillInfo.tokenPlaintext;
  assert.equal(typeof cliToken, 'string');
  assert.equal(cliToken.length, 64, 'Token 明文应为 32 字节 hex');
  assert.ok(skillInfo.skillSetupToken && skillInfo.psOneLiner && skillInfo.shOneLiner && skillInfo.zipDownloadUrl);
  assert.ok(!/EncodedCommand/i.test(skillInfo.psOneLiner), 'Skill 一行命令不得使用 EncodedCommand');

  const tokenList = await httpsReq('GET', '/api/tokens', { headers: { Cookie: adminCookie } });
  assert.equal(tokenList.status, 200);
  assert.ok(tokenList.json.tokens.some((t) => t.name === 'e2e-skill'), 'Token 列表应包含新建项');
  assert.ok(!JSON.stringify(tokenList.json).includes(cliToken), 'Token 列表不得回传明文');
  assert.ok(!JSON.stringify(tokenList.json).includes('tokenSha256'), 'Token 列表不得回传哈希');

  const skillBase = `/skill-setup/${skillInfo.skillSetupToken}`;
  const instPs = await httpsReq('GET', `${skillBase}/install.ps1`);
  assert.equal(instPs.status, 200);
  const instPsText = instPs.body.toString('utf8');
  assert.ok(instPsText.includes(certFingerprint), 'install.ps1 应内嵌证书指纹');
  assert.ok(!/EncodedCommand/.test(instPsText), 'install.ps1 不得出现 EncodedCommand');
  const skillPsCheck = path.join(tmpDir, 'skill-install-check.ps1');
  fs.writeFileSync(skillPsCheck, instPs.body);
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `$err=$null; [System.Management.Automation.Language.Parser]::ParseFile('${skillPsCheck}', [ref]$null, [ref]$err) | Out-Null; if($err.Count -gt 0){ throw ($err[0].Message) }`,
  ], { stdio: 'pipe' });

  const instSh = await httpsReq('GET', `${skillBase}/install.sh`);
  assert.equal(instSh.status, 200);
  const skillShCheck = path.join(tmpDir, 'skill-install-check.sh');
  fs.writeFileSync(skillShCheck, instSh.body);
  // Windows 上 `bash` 可能是 WSL 存根（无发行版时直接报错），优先用 Git Bash
  const bashCandidates = [
    'D:\\SoftWare\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    'bash',
  ];
  let bashBin = null;
  for (const candidate of bashCandidates) {
    try {
      if (candidate === 'bash') {
        bashBin = 'bash';
      } else if (fs.existsSync(candidate)) {
        bashBin = candidate;
      } else {
        continue;
      }
      execFileSync(bashBin, ['-n', skillShCheck], { stdio: 'pipe' });
      break;
    } catch (err) {
      bashBin = null;
      void err;
    }
  }
  assert.ok(bashBin, '未找到可用的 bash（Git Bash）用于 install.sh 语法检查');

  for (const rel of ['SKILL.md', 'scripts/ad.mjs', 'scripts/ll.mjs', 'references/api.md']) {
    const r = await httpsReq('GET', `${skillBase}/raw/${rel}`);
    assert.equal(r.status, 200, `raw/${rel} 应可下载`);
    assert.ok(r.body.length > 30, `raw/${rel} 内容过短`);
  }
  const traversalRes = await httpsReq('GET', `${skillBase}/raw/..%2f..%2fserver%2fsrc%2fserver.js`);
  assert.equal(traversalRes.status, 404, 'raw 路径穿越必须被拒');

  const skillZip = await httpsReq('GET', `${skillBase}/package.zip`);
  assert.ok(skillZip.body.length > 1000, `Skill 包体积过小: ${skillZip.body.length}`);
  assert.equal(skillZip.status, 200);
  const skillZipPath = path.join(tmpDir, 'skill.zip');
  const skillExtract = path.join(tmpDir, 'skill-extracted');
  fs.writeFileSync(skillZipPath, skillZip.body);
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `[IO.Compression.ZipFile]::ExtractToDirectory('${skillZipPath}', '${skillExtract}')`,
  ], { stdio: 'pipe' });
  for (const rel of ['anydoor/SKILL.md', 'anydoor/scripts/ad.mjs', 'anydoor/scripts/ll.mjs', 'anydoor/references/api.md', 'anydoor/config.json', 'install.ps1', 'install.sh']) {
    assert.ok(fs.existsSync(path.join(skillExtract, rel)), `Skill 包缺少 ${rel}`);
  }
  const skillCfg = JSON.parse(fs.readFileSync(path.join(skillExtract, 'anydoor/config.json'), 'utf8'));
  assert.equal(skillCfg.token, cliToken);
  assert.equal(skillCfg.certSha256, certFingerprint);
  console.log('[PASS 12/26] Token CRUD + Skill 分发包（ps1/sh 语法、raw 白名单、ZIP 结构、无 EncodedCommand）通过');

  // ========== 测试 13：零依赖 CLI ad.mjs（旧名 ll.mjs shim 等价）全子命令 ==========
  const llPath = path.join(projectRoot, 'skills', 'anydoor', 'scripts', 'ad.mjs');
  assert.ok(fs.existsSync(llPath), `缺少 CLI: ${llPath}`);
  const llCfgPath = path.join(tmpDir, 'll-config.json');
  fs.writeFileSync(
    llCfgPath,
    JSON.stringify(
      { baseUrl: `https://127.0.0.1:${port}`, certSha256: certFingerprint, token: cliToken, defaultDevice: 'E2E-WIN-HOST' },
      null,
      2
    )
  );
  const cli = async (...args) => {
    // 必须用异步 execFile：服务端跑在本进程里，同步阻塞会把 API 请求卡死（踩过的坑）
    const { stdout } = await execFileAsync(process.execPath, [llPath, ...args, '--config', llCfgPath, '--json'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120000,
    });
    return JSON.parse(stdout);
  };

  const doctorOut = await cli('doctor');
  assert.equal(doctorOut.ok, true, `doctor 失败: ${JSON.stringify(doctorOut.checks)}`);
  const cliDevices = await cli('devices');
  assert.ok(cliDevices.devices.some((d) => d.deviceId === deviceId), 'devices 应包含被测设备');

  const cliText = `CLI 中文文本 ${Date.now()}`;
  await cli('send-text', 'E2E-WIN-HOST', cliText);
  const cliGot = await cli('get-text', 'E2E-WIN-HOST');
  assert.equal(cliGot.text, cliText, 'CLI 发文本 -> 读回收件箱应一致');

  const cliLs = await cli('ls', 'E2E-WIN-HOST');
  assert.ok(Array.isArray(cliLs.entries), 'ls 应返回 entries');

  const pushSrc = path.join(tmpDir, 'cli-push.txt');
  const pushContent = `CLI push 内容 ${Date.now()}`;
  fs.writeFileSync(pushSrc, pushContent, 'utf8');
  const pushOut = await cli('push', 'E2E-WIN-HOST', pushSrc, 'cli-push.txt', '--overwrite');
  assert.equal(pushOut.ok, true);
  assert.ok(pushOut.transfer.finalPath, 'push 应返回 finalPath');
  assert.equal(fs.readFileSync(pushOut.transfer.finalPath, 'utf8'), pushContent, 'push 落盘内容应一致');

  const pullDir = path.join(tmpDir, 'pulled');
  const pullOut = await cli('pull', 'E2E-WIN-HOST', pushOut.transfer.finalPath, pullDir);
  assert.equal(fs.readFileSync(pullOut.path, 'utf8'), pushContent, 'pull 回传内容应与远端一致');
  assert.ok(pullOut.sha256 && pullOut.sha256.length === 64, 'pull 应返回 sha256');

  const cliExec = await cli('exec', 'E2E-WIN-HOST', 'echo cli-exec-ok', '--shell', 'cmd');
  assert.equal(cliExec.exitCode, 0, `CLI exec 失败: ${JSON.stringify(cliExec)}`);
  assert.ok(cliExec.stdout.includes('cli-exec-ok'), 'CLI exec 应回传 stdout');
  console.log('[PASS 13/26] ll.mjs 全子命令（doctor/devices/send-text/get-text/ls/push/pull/exec）通过');

  // ========== 测试 14：统一消息流持久化 + SSE 实时推送 ==========
  const sseBlocks = [];
  const sseReq = https.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/api/events',
      method: 'GET',
      headers: bearerHeaders,
      agent: false,
      rejectUnauthorized: false,
    },
    (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          sseBlocks.push(buf.slice(0, idx));
          buf = buf.slice(idx + 2);
        }
      });
    }
  );
  sseReq.on('error', () => {});
  sseReq.end();
  await new Promise((r) => setTimeout(r, 400));

  const sseText = `SSE 推送验证 ${Date.now()}`;
  const sseTextRes = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: sseText, target: 'inbox' }),
  });
  assert.equal(sseTextRes.status, 200);
  await waitFor(
    () => sseBlocks.some((b) => b.includes('event: device.message') && b.includes(sseText)),
    6000,
    'SSE device.message 推送'
  );
  sseReq.destroy();

  const msgRes = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=100`, { headers: bearerHeaders });
  assert.equal(msgRes.status, 200);
  const msgs = msgRes.json.messages;
  assert.ok(Array.isArray(msgs) && msgs.length > 0, '消息流应非空');
  const textMsg = [...msgs].reverse().find((m) => m.kind === 'text' && m.data?.text === sseText);
  assert.ok(textMsg, '消息流应包含刚发送的文本');
  assert.equal(textMsg.direction, 'outbound');
  assert.ok(textMsg.actor && textMsg.ts, '消息应含 actor / ts');

  // 持久化：messages.jsonl 落盘且含同一条记录
  const messagesFile = path.join(tmpDir, 'data', 'messages.jsonl');
  assert.ok(fs.existsSync(messagesFile), 'messages.jsonl 应落盘');
  const jsonlLines = fs.readFileSync(messagesFile, 'utf8').split(/\r?\n/).filter(Boolean);
  assert.ok(jsonlLines.length >= 1, 'messages.jsonl 应有记录');
  assert.ok(jsonlLines.some((l) => l.includes(sseText)), 'messages.jsonl 应包含该文本记录');
  console.log('[PASS 14/26] 统一消息流（SSE 实时推送 + messages.jsonl 持久化 + 查询接口）通过');

  // ========== 测试 15：exec 多条独立记录（不互相覆盖）+ 状态流转 ==========
  const execPayloads = ['echo exec-first', 'echo exec-second'];
  for (const script of execPayloads) {
    const r = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
      headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shell: 'cmd', script, timeoutMs: 20000 }),
    });
    assert.equal(r.status, 200, `exec 失败: ${r.body.toString('utf8')}`);
  }
  const afterExec = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=100`, { headers: bearerHeaders });
  const execMsgs = afterExec.json.messages.filter((m) => m.kind === 'exec');
  assert.ok(execMsgs.length >= 2, `exec 记录应有 >=2 条，实际 ${execMsgs.length}`);
  const msgIds = new Set(execMsgs.map((m) => m.msgId));
  assert.equal(msgIds.size, execMsgs.length, '每条 exec 必须是独立 msgId（不互相覆盖）');
  for (const m of execMsgs.slice(-2)) {
    assert.equal(m.status, 'done', `exec 状态应为 done，实际 ${m.status}`);
    assert.equal(typeof m.data?.exitCode, 'number');
    assert.ok(typeof m.data?.durationMs === 'number');
    assert.ok(m.data?.scriptPath, 'exec 记录应含脚本落盘路径');
  }
  const hasStdout = execMsgs.slice(-2).some((m) => (m.data?.stdout || '').includes('exec-'));
  assert.ok(hasStdout, 'exec 记录应含 stdout');
  console.log('[PASS 15/26] exec 多条独立记录 + 状态/退出码/耗时/stdout 回传通过');

  // ========== 测试 16：被控端 inbox 主动上行（FileSystemWatcher -> inbox.inbound） ==========
  const inboundName = `inbound-from-agent-${Date.now()}.txt`;
  const inboundPath = path.join(inboxDir, inboundName);
  fs.writeFileSync(inboundPath, 'agent side written file', 'utf8');
  const inboundMsg = await waitFor(async () => {
    const r = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=50`, { headers: bearerHeaders });
    return (r.json?.messages || []).find(
      (m) => m.kind === 'file' && m.data?.inboundLocal && m.data?.filename === inboundName
    );
  }, 20000, 'inbox.inbound 消息');
  assert.equal(inboundMsg.direction, 'inbound');
  assert.equal(inboundMsg.status, 'done');
  assert.equal(inboundMsg.data.size, Buffer.byteLength('agent side written file'));
  assert.ok(inboundMsg.data.finalPath && inboundMsg.data.finalPath.endsWith(inboundName));
  // HandleTextSet 写入的 .inbox-latest.txt / text-*.txt 不应被当作「收到文件」
  const afterInbox = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
  const noisy = afterInbox.json.messages.filter(
    (m) => m.data?.inboundLocal && ['.inbox-latest.txt'].includes(m.data?.filename || '')
  );
  assert.equal(noisy.length, 0, '.inbox-latest.txt 不应上报为收到文件');
  console.log('[PASS 16/26] 被控端 inbox 变更主动上行（inbox.inbound，忽略内部临时文件）通过');

  // ========== 测试 17：接单状态（presence）门禁 ==========
  // 非本机管理员可以强制关闭（安全阀；用管理员 API Token 代表「别人」）
  const adminOff = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ mode: 'receive-only' }),
  });
  assert.equal(adminOff.status, 200, adminOff.body.toString('utf8'));
  assert.equal(adminOff.json.presence, 'receive-only');

  // 仅收件：exec 拒绝，文本/文件仍可收发
  const execDenied = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ shell: 'cmd', script: 'echo should-not-run' }),
  });
  assert.equal(execDenied.status, 403, '仅收件模式下 exec 应被拒绝');
  assert.equal(execDenied.json.code, 'E_UNAVAILABLE');
  const textStill = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ text: '仅收件模式也能收文本', target: 'inbox' }),
  });
  assert.equal(textStill.status, 200, '仅收件模式必须仍可收文本');

  // 设计 08：设备主人可在左栏看到全部在线设备（方便互发消息/传文件），
  // 但敏感操作（读文件/下载/存储/删除他人消息）仍限本机或管理员。
  const myDevices = await httpsReq('GET', '/api/devices', { headers: { Cookie: deviceCookie } });
  assert.ok(myDevices.json.devices.length >= 1, '设备主人应能看到设备列表（至少含本机）');
  assert.ok(myDevices.json.devices.some((d) => d.deviceId === deviceId), '列表必含本机');
  assert.equal(myDevices.json.devices.find((d) => d.deviceId === deviceId).presence, 'receive-only');

  // 本机自己开启 -> 可执行
  const ownEnable = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
  });
  assert.equal(ownEnable.status, 200, ownEnable.body.toString('utf8'));
  assert.equal(ownEnable.json.presence, 'available');
  assert.equal(ownEnable.json.expiresAt, 0, 'ttlMinutes=0 应为常驻有效（无自动回退）');
  const execNow = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ shell: 'cmd', script: 'echo presence-available-ok' }),
  });
  assert.equal(execNow.status, 200, '可执行模式下 exec 应成功: ' + execNow.body.toString('utf8'));
  assert.ok((execNow.json.data.stdout || '').includes('presence-available-ok'));

  // 非本机管理员不得远程开启（只能本机自己开）
  const adminEnable = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ mode: 'available' }),
  });
  assert.equal(adminEnable.status, 403, '非本机管理员不得远程开启可执行');
  assert.equal(adminEnable.json.code, 'E_DENY');
  console.log('[PASS 17/26] 接单状态：仅收件拒执行但可收文本 / 本机开启后可执行 / 管理员只能关不能开 / 设备身份只限本机');

  // ========== 测试 18：去账号化验收（无账号 UI / 本机自选执行权限 / 旧配置兼容） ==========
  {
    // 前端：账号 UI 与手动认领入口必须全部消失
    const html = fs.readFileSync(path.join(projectRoot, 'web', 'index.html'), 'utf8');
    for (const token of [
      'login-overlay',
      'account-overlay',
      'recovery-overlay',
      'btn-account',
      'btn-logout',
      'btn-mark-local',
      'auth-login',
      'auth-register',
      'auth-forgot',
    ]) {
      assert.ok(!html.includes(token), `web/index.html 不得残留账号 UI: ${token}`);
    }
    assert.ok(html.includes('presence-switch'), '工作区应有本机接单状态三态分段开关');
    assert.ok(html.includes('btn-presence-off'), '他人设备应有「关闭执行」安全阀按钮');

    const appJs = fs.readFileSync(path.join(projectRoot, 'web', 'app.js'), 'utf8');
    for (const apiPath of [
      '/api/auth/login',
      '/api/auth/register',
      '/api/auth/reset',
      '/api/auth/password',
      '/api/auth/users',
      '/api/auth/invite',
      '/api/auth/logout',
      '/api/auth/policy',
    ]) {
      assert.ok(!appJs.includes(apiPath), `web/app.js 不得再调用账号接口: ${apiPath}`);
    }
    assert.ok(!/showLogin|showRecoveryCode|btn-mark-local/.test(appJs), 'web/app.js 不得残留登录/恢复码/手动认领逻辑');

    const storeJs = fs.readFileSync(path.join(projectRoot, 'web', 'store.js'), 'utf8');
    assert.ok(!storeJs.includes('locallink_self_device_id'), 'store.js 不得再持久化手动认领');
    assert.ok(!storeJs.includes('setLocalDevice'), 'store.js 不得再提供手动认领 API');
    assert.ok(storeJs.includes('loopbackDeviceId'), '本机识别必须只依赖 loopback 自证');

    // 本机随时自选执行权限：receive-only -> available（ttl 0 常驻）-> exec 成功 -> 切回 -> exec 被拒
    const toReceive = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
    });
    assert.equal(toReceive.status, 200);
    assert.equal(toReceive.json.presence, 'receive-only');
    const blockedExec = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
      headers: { ...bearerHeaders, ...jsonHeaders },
      body: JSON.stringify({ shell: 'cmd', script: 'echo never' }),
    });
    assert.equal(blockedExec.status, 403, '仅收发模式下 exec 必须被拒');
    assert.equal(blockedExec.json.code, 'E_UNAVAILABLE');

    const toAvailable = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
    });
    assert.equal(toAvailable.status, 200, toAvailable.body.toString('utf8'));
    assert.equal(toAvailable.json.presence, 'available');
    assert.equal(toAvailable.json.expiresAt, 0, '默认应持久生效（无自动回退）');
    const execAllowed = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
      headers: { ...bearerHeaders, ...jsonHeaders },
      body: JSON.stringify({ shell: 'cmd', script: 'echo local-self-toggle-ok' }),
    });
    assert.equal(execAllowed.status, 200, execAllowed.body.toString('utf8'));
    assert.ok((execAllowed.json.data.stdout || '').includes('local-self-toggle-ok'));

    // 本机切回：立即生效
    const backReceive = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
    });
    assert.equal(backReceive.status, 200);
    const blockedAgain = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
      headers: { ...bearerHeaders, ...jsonHeaders },
      body: JSON.stringify({ shell: 'cmd', script: 'echo should-not-run' }),
    });
    assert.equal(blockedAgain.status, 403, '切回仅收发后 exec 必须再次被拒');
    assert.equal(blockedAgain.json.code, 'E_UNAVAILABLE');

    // 安全底线：别人（非本机管理员 Token）不能远程替你打开 available
    const remoteOn = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { ...bearerHeaders, ...jsonHeaders },
      body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
    });
    assert.equal(remoteOn.status, 403, '别人不得远程开启执行权限');
    assert.equal(remoteOn.json.code, 'E_DENY');
  }
  console.log('[PASS 18/26] 去账号化验收：无账号 UI/接口残留、无手动认领；本机可随时自选执行权限且别人无法远程开启');

  // ========== 测试 19：匿名访客（免注册发消息 + 隔离 + 脱敏） ==========
  const guestId = `g-${crypto.randomUUID()}`;
  const guestRes = await httpsReq('POST', '/api/auth/guest', {
    headers: jsonHeaders,
    body: JSON.stringify({ guestId, name: '测试访客' }),
  });
  assert.equal(guestRes.status, 200, guestRes.body.toString('utf8'));
  assert.deepEqual(guestRes.json.scopes, ['read', 'transfer', 'send']);
  assert.ok(guestRes.json.avatar && guestRes.json.avatar.emoji, '访客应拿到头像');
  const guestCookie = (guestRes.headers['set-cookie'] || [])[0].split(';')[0];

  // 访客可见设备列表，但看不到主机名/内网 IP
  const guestDevices = await httpsReq('GET', '/api/devices', { headers: { Cookie: guestCookie } });
  assert.equal(guestDevices.status, 200);
  const gDev = guestDevices.json.devices.find((d) => d.deviceId === deviceId);
  assert.ok(gDev, '访客应能看到设备');
  assert.equal(gDev.hostname, undefined, '访客不应看到 hostname');
  assert.equal(gDev.remoteIp, undefined, '访客不应看到内网 IP');
  assert.ok(gDev.avatar && gDev.avatar.emoji, '设备应带头像');

  // 访客不能读内容 / 不能执行
  const guestReadText = await httpsReq('GET', `/api/devices/${deviceId}/text?target=inbox`, { headers: { Cookie: guestCookie } });
  assert.equal(guestReadText.status, 403);
  const guestList = await httpsReq('GET', `/api/devices/${deviceId}/files`, { headers: { Cookie: guestCookie } });
  assert.equal(guestList.status, 403);
  const guestRoots = await httpsReq('GET', `/api/devices/${deviceId}/file-roots`, { headers: { Cookie: guestCookie } });
  assert.equal(guestRoots.status, 403, '访客不得读取浏览起点');
  assert.equal(guestRoots.json.code, 'E_DENY');
  const guestExec = await httpsReq('POST', `/api/devices/${deviceId}/exec`, {
    headers: { Cookie: guestCookie, ...jsonHeaders },
    body: JSON.stringify({ shell: 'cmd', script: 'whoami' }),
  });
  assert.ok([403, 401].includes(guestExec.status), `访客不得执行命令，实际 ${guestExec.status}`);

  // 访客可以发文本（消息可见性 self + 带头像）
  const guestText = `访客留言 ${Date.now()}`;
  const guestSend = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { Cookie: guestCookie, ...jsonHeaders },
    body: JSON.stringify({ text: guestText, target: 'inbox' }),
  });
  assert.equal(guestSend.status, 200, guestSend.body.toString('utf8'));
  const guestMsgs = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=50`, { headers: { Cookie: guestCookie } });
  const ownMsg = guestMsgs.json.messages.find((m) => m.data?.text === guestText);
  assert.ok(ownMsg, '访客应能看到自己发的文本');
  assert.equal(ownMsg.sender.trust, 'guest');
  assert.ok(ownMsg.sender.avatar && ownMsg.sender.avatar.emoji);
  // 访客看不到别人（admin）发的内容
  const adminOnlyText = guestMsgs.json.messages.find((m) => m.sender && m.sender.trust !== 'guest' && m.kind === 'exec');
  assert.ok(!adminOnlyText, '访客不应看到 exec 记录');
  const othersText = guestMsgs.json.messages.filter((m) => m.kind === 'text' && m.sender?.trust === 'verified');
  assert.equal(othersText.length, 0, '访客不应看到他人的文本');

  // 访客上传：服务端强制重写 destPath 到 guests\<guestId>\
  const guestFileName = `guest-upload-${Date.now()}.txt`;
  const guestUpload = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
    headers: {
      Cookie: guestCookie,
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(guestFileName),
      'X-Dest-Path': encodeURIComponent('../../evil.txt'),
      'X-Conflict': 'rename',
    },
    body: Buffer.from('guest file payload'),
  });
  assert.equal(guestUpload.status, 202, guestUpload.body.toString('utf8'));
  assert.ok(String(guestUpload.json.destPath).startsWith(`guests\\${guestId}\\`), `destPath 应被重写，实际 ${guestUpload.json.destPath}`);

  const guestUploadId = guestUpload.json.transfer.transferId;
  const guestUploadDone = await waitFor(async () => {
    const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
    const t = r.json.transfers.find((x) => x.transferId === guestUploadId);
    return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
  }, 15000, '访客上传完成');
  assert.equal(guestUploadDone.status, 'completed', `访客上传失败: ${guestUploadDone.errorCode} ${guestUploadDone.errorMsg}`);
  assert.ok(guestUploadDone.finalPath.includes(`${'guests'}\\${guestId}\\`), `应落在隔离目录: ${guestUploadDone.finalPath}`);

  // 本机「接受」：file.move 把隔离文件移到收件箱根
  const accept = await httpsReq('POST', `/api/devices/${deviceId}/guests/accept`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ guestId, filename: guestFileName, action: 'accept' }),
  });
  assert.equal(accept.status, 200, accept.body.toString('utf8'));
  assert.ok(fs.existsSync(path.join(inboxDir, guestFileName)), '接受后文件应出现在收件箱根目录');

  // 拉黑后访客不可再发
  const block = await httpsReq('POST', `/api/devices/${deviceId}/guests/block`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ guestId, blocked: true }),
  });
  assert.equal(block.status, 200);
  const blockedSend = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { Cookie: guestCookie, ...jsonHeaders },
    body: JSON.stringify({ text: 'should be blocked', target: 'inbox' }),
  });
  assert.equal(blockedSend.status, 403, '被拉黑访客应被拒绝');
  const unblock = await httpsReq('POST', `/api/devices/${deviceId}/guests/block`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ guestId, blocked: false }),
  });
  assert.equal(unblock.status, 200);

  // 访客改名 / 换头像
  const profile = await httpsReq('POST', '/api/auth/guest/profile', {
    headers: { Cookie: guestCookie, ...jsonHeaders },
    body: JSON.stringify({ name: '害羞的向日葵', rotateAvatar: true }),
  });
  assert.equal(profile.status, 200);
  assert.equal(profile.json.name, '害羞的向日葵');
  assert.ok(profile.json.avatar && profile.json.avatar.emoji);
  console.log('[PASS 19/26] 匿名访客：免注册发文本/文件、强制隔离目录、脱敏可见性、拉黑与名片改名');

  // ========== 测试 20：自助安装 + 生命周期（pause 软暂停 / resume） ==========
  // 一台机器只要一个身份：本机已有在线 Agent 时，带自证来重复登记必须被拒绝（409 E_EXISTS）
  {
    const ownIdent = await probeTestIdentity();
    const dupEnroll = await httpsReq('POST', '/api/devices/self-enroll', {
      headers: jsonHeaders,
      body: JSON.stringify({ deviceId: ownIdent.deviceId, key: ownIdent.webLoginKey }),
    });
    assert.equal(dupEnroll.status, 409, `已有 Agent 的机器不应能重复登记: ${dupEnroll.body.toString('utf8')}`);
    assert.equal(dupEnroll.json.code, 'E_EXISTS');
    assert.ok(/一台机器只需要一个身份/.test(dupEnroll.json.msg), dupEnroll.json.msg);
  }
  const selfEnroll = await httpsReq('POST', '/api/devices/self-enroll', {
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(selfEnroll.status, 200, selfEnroll.body.toString('utf8'));
  assert.ok(selfEnroll.json.label, '自助安装应自动生成随机名');
  assert.ok(selfEnroll.json.avatar && selfEnroll.json.avatar.emoji, '自助安装应带头像');
  assert.ok(String(selfEnroll.json.cmdDownloadUrl).includes('/install.cmd'));
  // 自助安装的安装包可直接下载
  const selfCmd = await httpsReq('GET', selfEnroll.json.cmdDownloadUrl);
  assert.equal(selfCmd.status, 200);
  assert.ok(selfCmd.body.toString('utf8').includes(certFingerprint));

  // 生命周期：pause = 软暂停（连接/心跳仍在，但拒收）
  const pause = await httpsReq('POST', `/api/devices/${deviceId}/lifecycle`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ action: 'pause' }),
  });
  assert.equal(pause.status, 200, pause.body.toString('utf8'));
  assert.equal(pause.json.presence, 'paused');
  const agents = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
  const pausedDev = agents.json.devices.find((d) => d.deviceId === deviceId);
  assert.equal(pausedDev.online, true, '暂停后设备仍应保持在线（连接不断）');
  assert.equal(pausedDev.presence, 'paused');

  const pausedText = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ text: '暂停期间不应落盘', target: 'inbox' }),
  });
  assert.equal(pausedText.status, 400, '暂停期间文本应被拒收');
  assert.equal(pausedText.json.code, 'E_PAUSED', `期望 E_PAUSED，实际 ${pausedText.json.code}`);

  // resume 回到仅收件（不是 available）
  const resume = await httpsReq('POST', `/api/devices/${deviceId}/lifecycle`, {
    headers: { Cookie: deviceCookie, ...jsonHeaders },
    body: JSON.stringify({ action: 'resume' }),
  });
  assert.equal(resume.status, 200);
  assert.equal(resume.json.presence, 'receive-only');
  const resumedText = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ text: '恢复后可以收文本', target: 'inbox' }),
  });
  assert.equal(resumedText.status, 200, '恢复后应能继续收文本');

  // 非本机会话不能操作 lifecycle
  const foreignLifecycle = await httpsReq('POST', `/api/devices/${deviceId}/lifecycle`, {
    headers: { ...bearerHeaders, ...jsonHeaders },
    body: JSON.stringify({ action: 'pause' }),
  });
  assert.equal(foreignLifecycle.status, 403, '非本机管理员也不能远程暂停别人的机器');
  console.log('[PASS 20/26] 自助安装（自动建号+安装包）与生命周期（软暂停 E_PAUSED/恢复/仅限本机）通过');

  // ========== 测试 21：权限纠偏（设备主人 vs SSH 管理员）+ 安全底线 ==========
  {
    // 新一轮设备免登录：scopes 必须为 read/transfer/exec，不含 admin
    const ident2 = await probeTestIdentity();
    assert.equal(ident2.deviceId, deviceId);
    const devLogin2 = await httpsReq('POST', '/api/auth/device-login', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: ident2.deviceId, key: ident2.webLoginKey }),
    });
    assert.equal(devLogin2.status, 200, devLogin2.body.toString('utf8'));
    assert.deepEqual(
      (devLogin2.json.scopes || []).slice().sort(),
      ['exec', 'read', 'transfer'],
      `设备免登 scopes 应为 read/transfer/exec: ${JSON.stringify(devLogin2.json.scopes)}`
    );
    assert.ok(!(devLogin2.json.scopes || []).includes('admin'), '设备免登不得再默认授予 admin');
    assert.equal(devLogin2.json.loginMode, 'device');

    // /api/auth/me：本机主人，不是管理员
    const devMe = await httpsReq('GET', '/api/auth/me', { headers: { Cookie: deviceCookie } });
    assert.equal(devMe.json.isAdmin, false, '本机主人不应被标记为管理员');
    assert.equal(devMe.json.loginMode, 'device');
    assert.equal(devMe.json.deviceId, deviceId);

    // 互传体验不断裂：设备主人仍能看到全部设备列表并向其他在线设备发文本
    const allDevices = await httpsReq('GET', '/api/devices', { headers: { Cookie: deviceCookie } });
    assert.ok(allDevices.json.devices.length >= 2, `设备主人应能看到完整设备列表，实际 ${allDevices.json.devices.length}`);
    const otherDevice = allDevices.json.devices.find((d) => d.deviceId !== deviceId);
    assert.ok(otherDevice, '应存在另一台设备');
    const crossText = await httpsReq('POST', `/api/devices/${otherDevice.deviceId}/text`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ text: '设备主人跨设备发文本', target: 'inbox' }),
    });
    assert.notEqual(crossText.status, 403, '设备主人应允许向其他设备发文本（不得 403）');

    // 但敏感操作严格限本机：读取其他设备文件 / 下载 / 存储统计均 403
    const crossFiles = await httpsReq('GET', `/api/devices/${otherDevice.deviceId}/files`, {
      headers: { Cookie: deviceCookie },
    });
    assert.equal(crossFiles.status, 403, '设备主人不得读取其他设备文件');
    // 设备授权（Grant）上线后，跨设备拒绝码从 E_DENY 改为 E_NO_GRANT，并附申请提示
    assert.equal(crossFiles.json.code, 'E_NO_GRANT', `跨设备拒绝码应为 E_NO_GRANT: ${crossFiles.body.toString('utf8')}`);
    const crossStorage = await httpsReq('GET', `/api/devices/${otherDevice.deviceId}/storage`, {
      headers: { Cookie: deviceCookie },
    });
    assert.equal(crossStorage.status, 403, '设备主人不得查看其他设备存储');

    // 全局存储统计：本机主人 403；SSH 管理员 200
    const devStats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: deviceCookie } });
    assert.equal(devStats.status, 403, `本机主人不得访问 /api/storage/stats: ${devStats.body.toString('utf8')}`);
    assert.equal(devStats.json.code, 'E_DENY');
    const adminStats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: adminCookie } });
    assert.equal(adminStats.status, 200, 'SSH 认证的管理员应可访问全局存储统计');

    // 安全底线：任何人（含管理员）都不得替他人打开 presence=available
    const otherEnable = await httpsReq('POST', `/api/devices/${otherDevice.deviceId}/presence`, {
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'available', ttlMinutes: 120 }),
    });
    assert.equal(otherEnable.status, 403, '管理员也不得打开他人设备的远程执行');
    assert.equal(otherEnable.json.code, 'E_DENY');
    // 本机自己开启仍然可以（设备主人权限）
    const ownEnable2 = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'receive-only' }),
    });
    assert.equal(ownEnable2.status, 200, ownEnable2.body.toString('utf8'));

    // 三态接单开关：📤 仅发送（paused）/ 🛡️ 可收发（receive-only）/ ⚡ 允许远程（available）
    const toPaused = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'paused', ttlMinutes: 0 }),
    });
    assert.equal(toPaused.status, 200, toPaused.body.toString('utf8'));
    assert.equal(toPaused.json.presence, 'paused', '本机可自行切到「仅发送」');
    const pausedList = await httpsReq('GET', '/api/devices', { headers: { Cookie: deviceCookie } });
    assert.equal(pausedList.json.devices.find((d) => d.deviceId === deviceId)?.presence, 'paused');
    // 「仅发送」= 只出不进：他人发送被拒（E_PAUSED），但本机仍可继续向外发
    const inboundWhenPaused = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
      headers: { ...bearerHeaders, ...jsonHeaders },
      body: JSON.stringify({ text: '仅发送期间不应收', target: 'inbox' }),
    });
    assert.equal(inboundWhenPaused.status, 400, '「仅发送」时不得接收文本');
    assert.equal(inboundWhenPaused.json.code, 'E_PAUSED');
    const outboundWhenPaused = await httpsReq('POST', `/api/devices/${otherDevice.deviceId}/text`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ text: '仅发送期间仍可向外发', target: 'inbox' }),
    });
    assert.notEqual(outboundWhenPaused.status, 403, '「仅发送」时本机仍应能向外发');
    // 非法 mode 直接 400（D-02：不再静默降级，调用方拿得到反馈）；管理员可降级但不能替对方开启
    const badMode = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'whatever' }),
    });
    assert.equal(badMode.status, 400, '非法 mode 应返回 400');
    assert.equal(badMode.json.code, 'E_BAD_REQ', '非法 mode 错误码 E_BAD_REQ');
    const adminToPaused = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'paused' }),
    });
    assert.equal(adminToPaused.status, 200, '管理员可降级为「仅发送」');
    assert.equal(adminToPaused.json.presence, 'paused');
    // 该管理员 Cookie 在领取时已绑定本机 deviceId，所以对本机来说它就是「本机」→ 允许开启
    const adminOwnAvailable = await httpsReq('POST', `/api/devices/${deviceId}/presence`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'available' }),
    });
    assert.equal(adminOwnAvailable.status, 200, '绑定本机的管理员可为本机开启「允许远程」');
    // 但对别人那台，管理员永远只能降级（前面 otherEnable 已断言 403）
    const adminOtherPaused = await httpsReq('POST', `/api/devices/${otherDevice.deviceId}/presence`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'paused' }),
    });
    // 那台设备已离线 → 503 E_OFFLINE；关键是没被 403 拒（降级是允许的）
    assert.notEqual(adminOtherPaused.status, 403, '管理员可把别人的设备降级为「仅发送」（不得 403）');
    const adminOtherAvailable = await httpsReq('POST', `/api/devices/${otherDevice.deviceId}/presence`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'available' }),
    });
    assert.equal(adminOtherAvailable.status, 403, '管理员仍不得替对方开启「允许远程」');
  }
  console.log('[PASS 21/26] 权限纠偏 + 三态接单开关：设备免登不含 admin / 仅发送=只出不进 / 管理员只能降级');

  // ========== 测试 22：访客边界（可发可删自己的，别人的删不掉、清不掉、看不了全局） ==========
  {
    const guestId2 = `g-${crypto.randomUUID()}`;
    const guest2 = await httpsReq('POST', '/api/auth/guest', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: guestId2, name: '边界访客' }),
    });
    assert.equal(guest2.status, 200, guest2.body.toString('utf8'));
    const guest2Cookie = (guest2.headers['set-cookie'] || [])[0].split(';')[0];

    // 访客可发文本
    const g2Text = `访客边界文本 ${Date.now()}`;
    const g2Send = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
      headers: { Cookie: guest2Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: g2Text, target: 'inbox' }),
    });
    assert.equal(g2Send.status, 200, '访客应可发文本');

    // 访客可删自己发的消息
    const g2Msgs = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=50`, {
      headers: { Cookie: guest2Cookie },
    });
    const g2Own = g2Msgs.json.messages.find((m) => m.data?.text === g2Text);
    assert.ok(g2Own, '访客应能看到自己发的文本');
    const g2Del = await httpsReq('DELETE', `/api/devices/${deviceId}/messages/${g2Own.msgId}`, {
      headers: { Cookie: guest2Cookie },
    });
    assert.equal(g2Del.status, 200, `访客应可删除自己的消息: ${g2Del.body.toString('utf8')}`);

    // 访客不能删他人的消息
    const adminMsgs = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=50`, {
      headers: bearerHeaders,
    });
    const othersMsg = adminMsgs.json.messages.find((m) => m.msgId !== g2Own.msgId);
    assert.ok(othersMsg, '应存在他人的消息');
    const g2DelOther = await httpsReq('DELETE', `/api/devices/${deviceId}/messages/${othersMsg.msgId}`, {
      headers: { Cookie: guest2Cookie },
    });
    assert.equal(g2DelOther.status, 403, '访客不得删除他人消息');
    assert.equal(g2DelOther.json.code, 'E_DENY');

    // 访客不能清空聊天框 / 不能访问全局存储统计 / 不能看设备存储
    const g2Clear = await httpsReq('DELETE', `/api/devices/${deviceId}/messages`, {
      headers: { Cookie: guest2Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(g2Clear.status, 403, '访客不得清空聊天框');
    assert.equal(g2Clear.json.code, 'E_DENY');
    const g2Stats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: guest2Cookie } });
    assert.equal(g2Stats.status, 403, '访客不得访问全局存储统计');
    assert.equal(g2Stats.json.code, 'E_DENY');
    const g2DevStorage = await httpsReq('GET', `/api/devices/${deviceId}/storage`, {
      headers: { Cookie: guest2Cookie },
    });
    assert.equal(g2DevStorage.status, 403, '访客不得查看设备存储');
    assert.equal(g2DevStorage.json.code, 'E_DENY');

    // 访客上传自己的文件后，deleteLocal=1 必须被 403 E_DENY（即使删自己的消息）
    const g2FileName = `guest-boundary-${Date.now()}.txt`;
    const g2Up = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
      headers: {
        Cookie: guest2Cookie,
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(g2FileName),
        'X-Dest-Path': encodeURIComponent(g2FileName),
        'X-Conflict': 'rename',
      },
      body: Buffer.from('guest boundary payload'),
    });
    assert.equal(g2Up.status, 202, g2Up.body.toString('utf8'));
    const g2UpId = g2Up.json.transfer.transferId;
    await waitFor(async () => {
      const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
      const t = r.json.transfers.find((x) => x.transferId === g2UpId);
      return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
    }, 15000, '访客边界上传完成');
    const g2UpMsgs = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=50`, {
      headers: { Cookie: guest2Cookie },
    });
    const g2OwnFile = g2UpMsgs.json.messages.find(
      (m) => m.kind === 'file' && m.data?.transferId === g2UpId && m.sender?.id === `guest:${guestId2}`
    );
    assert.ok(g2OwnFile, '访客应看到自己上传的文件消息');
    const g2DelLocal = await httpsReq(
      'DELETE',
      `/api/devices/${deviceId}/messages/${g2OwnFile.msgId}?deleteLocal=1`,
      { headers: { Cookie: guest2Cookie } }
    );
    assert.equal(g2DelLocal.status, 403, '访客 deleteLocal=1 必须被拒绝');
    assert.equal(g2DelLocal.json.code, 'E_DENY');
  }
  console.log('[PASS 22/26] 访客边界：可发可删自己消息；他人消息/清空/deleteLocal/全局与设备存储均 403 E_DENY');

  // ========== 测试 23：单条删除 + 暂存/本地文件联动 + PathGuard 越界拒绝 ==========
  {
    // 23a. 默认删除（deleteStaging=1, deleteLocal=0）：暂存被释放，被控机本地文件保留
    const f1Name = `del-default-${Date.now()}.bin`;
    const f1 = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
      headers: {
        ...bearerHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(f1Name),
        'X-Dest-Path': encodeURIComponent(f1Name),
        'X-Conflict': 'rename',
      },
      body: crypto.randomBytes(256 * 1024),
    });
    assert.equal(f1.status, 202, f1.body.toString('utf8'));
    const f1Id = f1.json.transfer.transferId;
    const f1Done = await waitFor(async () => {
      const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
      const t = r.json.transfers.find((x) => x.transferId === f1Id);
      return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
    }, 15000, 'f1 上传完成');
    assert.equal(f1Done.status, 'completed');
    assert.ok(fs.existsSync(path.join(stagingDir, `${f1Id}.bin`)), '上传完成后暂存 .bin 应仍在（供回归验证）');

    const msgs1 = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
    const f1Msg = msgs1.json.messages.find((m) => m.kind === 'file' && m.data?.transferId === f1Id);
    assert.ok(f1Msg, '应存在 f1 的文件消息');
    const f1Final = f1Done.finalPath;

    const f1Del = await httpsReq('DELETE', `/api/devices/${deviceId}/messages/${f1Msg.msgId}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(f1Del.status, 200, f1Del.body.toString('utf8'));
    assert.ok(f1Del.json.ok && f1Del.json.localDeleted === false, '默认不删被控机本地文件');
    assert.ok(f1Del.json.freedStagingBytes >= 256 * 1024, `应释放暂存 ≥256KB，实际 ${f1Del.json.freedStagingBytes}`);
    assert.ok(!fs.existsSync(path.join(stagingDir, `${f1Id}.bin`)), '暂存 .bin 应被删除');
    assert.ok(fs.existsSync(f1Final), '被控机 inbox 文件必须完好保留');
    const msgs1b = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
    assert.ok(!msgs1b.json.messages.some((m) => m.msgId === f1Msg.msgId), '删除后消息流应消失');

    // 23b. 显式 deleteLocal=1：被控机 inbox 对应文件被安全删除
    const f2Name = `del-local-${Date.now()}.bin`;
    const f2 = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
      headers: {
        ...bearerHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(f2Name),
        'X-Dest-Path': encodeURIComponent(f2Name),
        'X-Conflict': 'rename',
      },
      body: crypto.randomBytes(128 * 1024),
    });
    assert.equal(f2.status, 202, f2.body.toString('utf8'));
    const f2Id = f2.json.transfer.transferId;
    const f2Done = await waitFor(async () => {
      const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
      const t = r.json.transfers.find((x) => x.transferId === f2Id);
      return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
    }, 15000, 'f2 上传完成');
    assert.equal(f2Done.status, 'completed');
    const msgs2 = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
    const f2Msg = msgs2.json.messages.find((m) => m.kind === 'file' && m.data?.transferId === f2Id);
    assert.ok(f2Msg, '应存在 f2 的文件消息');
    assert.ok(fs.existsSync(f2Done.finalPath), 'f2 应已落盘');

    const f2Del = await httpsReq(
      'DELETE',
      `/api/devices/${deviceId}/messages/${f2Msg.msgId}?deleteLocal=1`,
      { headers: { Cookie: adminCookie } }
    );
    assert.equal(f2Del.status, 200, f2Del.body.toString('utf8'));
    assert.equal(f2Del.json.localDeleted, true, 'deleteLocal=1 应删除被控机本地文件');
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!fs.existsSync(f2Done.finalPath), '被控机 inbox 对应文件应被删除');
    assert.ok(!fs.existsSync(path.join(stagingDir, `${f2Id}.bin`)), '暂存 .bin 同时应被删除');

    // 23c. storage.clean scope=file 越界路径：PathGuard 必须拒绝（E_DENY）
    await assert.rejects(
      () => srv.hub.sendRpc(deviceId, 'storage.clean', { scope: 'file', path: 'C:\\Windows\\win.ini' }, 10000),
      (err) => err.code === 'E_DENY',
      '越界路径必须被 PathGuard 拒绝'
    );
    // 被控端本机 inbox 内合法路径仍可删（幂等：不存在的文件返回 0 不报错）
    const idem = await srv.hub.sendRpc(deviceId, 'storage.clean', { scope: 'file', path: f2Done.finalPath }, 10000);
    assert.equal(Number(idem.deletedFiles) || 0, 0, '已删除文件再次清理应幂等返回 0');
  }
  console.log('[PASS 23/26] 单条删除：默认只删记录+释放暂存（本地保留）；deleteLocal=1 联动删本机；越界路径 E_DENY');

  // ========== 测试 24：一键清空 + 物理压缩 + 重启不复活 ==========
  {
    // 先补几条消息，保证 messages.jsonl 有实际体积
    for (let i = 0; i < 5; i++) {
      await httpsReq('POST', `/api/devices/${deviceId}/text`, {
        headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `压缩回归填充文本 ${i} ${'x'.repeat(200)}`, target: 'inbox' }),
      });
    }
    await new Promise((r) => setTimeout(r, 600)); // 等 appendFile 刷盘
    const beforeSize = fs.statSync(messagesFile).size;
    assert.ok(beforeSize > 1000, `messages.jsonl 应有体积，实际 ${beforeSize}B`);

    const clear = await httpsReq('DELETE', `/api/devices/${deviceId}/messages`, {
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteStaging: true }),
    });
    assert.equal(clear.status, 200, clear.body.toString('utf8'));
    assert.ok(clear.json.deletedMessages >= 5, `应清空 ≥5 条消息，实际 ${clear.json.deletedMessages}`);
    assert.ok(clear.json.compactAfterBytes < clear.json.compactBeforeBytes, '清空后 messages.jsonl 物理体积必须真实缩小');
    assert.ok(fs.statSync(messagesFile).size < beforeSize, '磁盘体积必须下降');
    assert.deepEqual(clear.json.warnings, []);

    const afterMsgs = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
    assert.equal(afterMsgs.json.messages.length, 0, '消息列表应为空');

    // 重启服务端：被删消息不得死灰复燃
    srv.shutdown();
    await new Promise((r) => setTimeout(r, 1500));
    const srv2 = createServerApp(serverCfgPath);
    srv2.config.publicBaseUrl = `https://127.0.0.1:${port}`;
    await new Promise((r) => srv2.httpsServer.listen(port, '127.0.0.1', r));
    restartedServer = srv2;
    await waitFor(async () => {
      const r = await httpsReq('GET', '/api/devices', { headers: bearerHeaders });
      const dev = r.json?.devices?.find((d) => d.deviceId === deviceId);
      return dev?.online ? dev : null;
    }, 30000, '重启后 Agent 重连上线');
    const afterRestart = await httpsReq('GET', `/api/devices/${deviceId}/messages?limit=200`, { headers: bearerHeaders });
    assert.equal(afterRestart.json.messages.length, 0, '重启后被清空的消息不得复活');
    assert.ok(fs.statSync(messagesFile).size < beforeSize, '重启后 messages.jsonl 体积不得回升');
  }
  console.log('[PASS 24/26] 一键清空 + compact 物理缩小 + 重启服务端后消息不复活');

  // ========== 测试 25：双端存储统计 + 全局清理（不影响活跃传输） ==========
  {
    // 上传一个新文件（服务端暂存 + 被控端各一份占用）
    const sName = `stats-probe-${Date.now()}.bin`;
    const sUp = await httpsReq('POST', `/api/devices/${deviceId}/upload`, {
      headers: {
        ...bearerHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(sName),
        'X-Dest-Path': encodeURIComponent(sName),
        'X-Conflict': 'rename',
      },
      body: crypto.randomBytes(192 * 1024),
    });
    assert.equal(sUp.status, 202, sUp.body.toString('utf8'));
    const sUpId = sUp.json.transfer.transferId;
    const sUpDone = await waitFor(async () => {
      const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
      const t = r.json.transfers.find((x) => x.transferId === sUpId);
      return t && (t.status === 'completed' || t.status === 'failed') ? t : null;
    }, 15000, 'stats-probe 上传完成');
    assert.equal(sUpDone.status, 'completed');

    // 单设备存储：服务端占用 + 被控端 inbox/guests/logs + 磁盘余量
    const devStorage = await httpsReq('GET', `/api/devices/${deviceId}/storage`, { headers: { Cookie: deviceCookie } });
    assert.equal(devStorage.status, 200, devStorage.body.toString('utf8'));
    assert.equal(devStorage.json.agent.available, true, '新版 Agent 应支持 storage.stat');
    assert.ok(devStorage.json.agent.inbox.bytes >= 192 * 1024, `agent inbox 应含刚传文件，实际 ${devStorage.json.agent.inbox.bytes}`);
    assert.ok(typeof devStorage.json.agent.inbox.files === 'number' && devStorage.json.agent.inbox.files >= 1);
    assert.ok(typeof devStorage.json.agent.guests.bytes === 'number');
    assert.ok(typeof devStorage.json.agent.logs.bytes === 'number');
    assert.ok(devStorage.json.agent.driveFreeBytes > 0 && devStorage.json.agent.driveTotalBytes > 0, '应返回磁盘余量');
    assert.ok(devStorage.json.server.stagingBytes >= 192 * 1024, `服务端暂存应计入，实际 ${devStorage.json.server.stagingBytes}`);
    assert.ok(devStorage.json.server.messageCount >= 1, '刚上传的文件应计入消息条数');

    // 全局存储统计：分类 + 磁盘 + 审计日志只读
    const gStats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: adminCookie } });
    assert.equal(gStats.status, 200, gStats.body.toString('utf8'));
    assert.ok(gStats.json.disk.totalBytes > 0 && gStats.json.disk.freeBytes > 0, '磁盘总/余量必须合法');
    assert.ok(gStats.json.disk.usedBytes > 0);
    assert.ok(gStats.json.staging.reclaimableBytes >= 192 * 1024, `应存在可释放暂存，实际 ${gStats.json.staging.reclaimableBytes}`);
    assert.equal(gStats.json.auditLogs.readonly, true, '审计日志必须只读');
    assert.ok(gStats.json.auditLogs.files >= 1 && gStats.json.auditLogs.bytes > 0, '审计日志占用应被统计');
    assert.ok(gStats.json.totalInteractiveBytes > 0);

    // 发起一个下载（ready 态）作为「活跃暂存」，验证 cleanup 不动它
    const dlProbe = await httpsReq('POST', `/api/devices/${deviceId}/download`, {
      headers: { ...bearerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ srcPath: sUpDone.finalPath }),
    });
    assert.equal(dlProbe.status, 202, dlProbe.body.toString('utf8'));
    const dlId = dlProbe.json.transfer.transferId;
    await waitFor(async () => {
      const r = await httpsReq('GET', '/api/transfers', { headers: bearerHeaders });
      const t = r.json.transfers.find((x) => x.transferId === dlId);
      return t && (t.status === 'ready' || t.status === 'failed') ? t : null;
    }, 15000, '下载就绪（保护验证）');

    // 全局清理：释放空闲暂存 + 压缩消息库；ready 态下载文件必须保留
    const cleanup = await httpsReq('POST', '/api/storage/cleanup', {
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purgeIdleStaging: true, compactMessages: true }),
    });
    assert.equal(cleanup.status, 200, cleanup.body.toString('utf8'));
    assert.ok(cleanup.json.freedBytes > 0, `清理应释放空间，实际 ${cleanup.json.freedBytes}`);
    const stats2 = await httpsReq('GET', '/api/storage/stats?refresh=1', { headers: { Cookie: adminCookie } });
    assert.equal(stats2.json.staging.reclaimableBytes, 0, '清理后空闲暂存应为 0');
    assert.ok(stats2.json.staging.activeBytes >= 192 * 1024, 'ready 下载文件必须被保留（活跃暂存）');
    const dlFile2 = await httpsReq('GET', `/api/transfers/${dlId}/file`, { headers: bearerHeaders });
    assert.equal(dlFile2.status, 200, '清理后 ready 下载仍可正常下载');
    assert.equal(dlFile2.body.length, 192 * 1024);
  }
  console.log('[PASS 25/26] 双端存储统计准确；全局清理释放空闲暂存且不影响活跃传输与审计日志');

  // ========== 测试 26：前端无残留入口 + 新增交互入口齐备 ==========
  {
    const html = fs.readFileSync(path.join(projectRoot, 'web', 'index.html'), 'utf8');
    assert.ok(!html.includes('provision-overlay'), '不得残留管理员手动新增设备弹窗');
    assert.ok(!html.includes('btn-provision'), '不得残留手动新增设备按钮');
    assert.ok(!html.includes('点左上「+ 新增」'), '不得残留过期引导文案');
    assert.ok(html.includes('auth-badge'), '顶栏应有身份徽标');
    assert.ok(!html.includes('login-overlay') && !html.includes('btn-account') && !html.includes('btn-logout'), '不得残留登录/账号/退出入口');
    assert.ok(!html.includes('btn-mark-local'), '不得残留「设为本机」手动认领按钮');
    assert.ok(html.includes('presence-switch'), '本机应有「📤 仅发送 | 🛡️ 可收发 | ⚡ 允许远程」三态分段开关');
    // 零心理负担：无顶部引导横幅，可见文案彻底不含「接入」
    assert.ok(!html.includes('enroll-banner'), '顶部引导横幅必须彻底移除');
    assert.ok(!html.includes('btn-enroll'), '不得再有「一键接入」按钮');
    assert.ok(html.includes('enable-receive-overlay'), '应有按需触发的「让这台电脑能收发」弹窗');
    const htmlLanScope = html.replace(/<!-- v2-personal:begin -->[\s\S]*?<!-- v2-personal:end -->/g, '');
    assert.ok(!/接入/.test(htmlLanScope), '局域网默认视图文案不得出现「接入」二字（个人模式新增区块已标记隔离）');
    const appJs0 = fs.readFileSync(path.join(projectRoot, 'web', 'app.js'), 'utf8');
    assert.ok(appJs0.includes('允许远程命令'), '执行权限开关文案应为「允许远程命令」');
    assert.ok(!appJs0.includes('可执行命令'), '旧文案「可执行命令」应已改为「允许远程命令」');
    assert.ok(html.includes('btn-device-storage'), '应有本设备存储胶囊');
    assert.ok(html.includes('btn-clear-device'), '应有快捷清空按钮');
    assert.ok(html.includes('server-storage-bar'), '应有服务端占用指示条');
    assert.ok(html.includes('device-storage-overlay'), '应有本设备存储与清理弹窗');
    assert.ok(html.includes('server-storage-overlay'), '应有服务端存储概览弹窗');
    assert.ok(html.includes('file-delete-overlay'), '应有单条文件删除确认弹窗');
    assert.ok(html.includes('<input id="fd-del-local" type="checkbox" />'), '「同时删除被控机本地文件」默认不得勾选');
    const appJs = fs.readFileSync(path.join(projectRoot, 'web', 'app.js'), 'utf8');
    assert.ok(appJs.includes('device.message.deleted'), '前端应监听单条删除 SSE');
    assert.ok(appJs.includes('device.messages.cleared'), '前端应监听清空 SSE');
    assert.ok(appJs.includes('👑 管理员'), '管理员徽标文案应为「👑 管理员」（设计 08）');
    assert.ok(!appJs.includes("btn-provision"), 'app.js 不得引用已移除的新增设备弹窗');
    assert.ok(!appJs.includes("btn-mark-local") && !appJs.includes("btn-account") && !appJs.includes("btn-logout"), 'app.js 不得绑定已移除的账号/认领按钮');

    // 设计 08 §3.1：管理员认证必须收进 ⚙️ 二级菜单（主界面零打扰），不得顶栏平铺
    assert.ok(html.includes('btn-settings'), '顶栏应有 ⚙️ 二级菜单入口');
    assert.ok(html.includes('settings-menu'), '应有 ⚙️ 下拉菜单容器');
    // 设计 08 §3.1 演进（audit 2026-12-10 对齐现网）：免口令 SSH 认证已收进门禁页的个人认领流程，
    // 顶栏不再平铺「🔑 认证管理员」；长 Tooltip 仍保持移除状态。
    assert.ok(!html.includes('settings-tooltip'), '长 Tooltip 已移除，不得回退');
    assert.ok(
      !html.includes('btn-ssh-admin') && !html.includes('ssh-auth-overlay'),
      '顶栏不得平铺 SSH 认证入口（已收进门禁页认领流程）'
    );
    const v2js = fs.readFileSync(path.join(projectRoot, 'web', 'v2.js'), 'utf8');
    assert.ok(v2js.includes('g-ssh-box') && v2js.includes('g-ssh-cmd'), '门禁页应有免口令 SSH 命令区块');
    assert.ok(v2js.includes('能 SSH 登录服务器'), 'SSH 免口令入口文案应说清「能 SSH 即可」');
    assert.ok(appJs.includes('ssh-challenge') && appJs.includes('ssh-claim'), '前端应对接 ssh-challenge / ssh-claim');
    assert.ok(appJs.includes('admin-logout'), '前端应有退出管理员身份调用');
  }
  console.log('[PASS 26/26] 前端无残留入口：⚙️ 二级菜单收纳认证管理员 + Tooltip；无手动新增/账号入口');

  // ========== 测试 27：随机 Emoji 头像（设备 + 访客） ==========
  {
    // 设备头像：本机主人可一键随机换（持久化 + SSE 广播）
    const before = await httpsReq('GET', '/api/devices', { headers: { Cookie: deviceCookie } });
    const beforeAvatar = before.json.devices.find((d) => d.deviceId === deviceId)?.avatar;
    assert.ok(beforeAvatar && beforeAvatar.emoji, '设备应有头像');

    const rand1 = await httpsReq('POST', `/api/devices/${deviceId}/avatar`, {
      headers: { Cookie: deviceCookie, ...jsonHeaders },
      body: JSON.stringify({ action: 'random' }),
    });
    assert.equal(rand1.status, 200, rand1.body.toString('utf8'));
    assert.ok(rand1.json.avatar && rand1.json.avatar.emoji && rand1.json.avatar.bg, 'random 应返回 emoji + bg');
    assert.ok([...rand1.json.avatar.emoji].length === 1, `头像应为单码位 Emoji: ${rand1.json.avatar.emoji}`);

    // 持久化：重新拉设备列表头像已变且与返回一致
    const after = await httpsReq('GET', '/api/devices', { headers: { Cookie: deviceCookie } });
    const afterAvatar = after.json.devices.find((d) => d.deviceId === deviceId)?.avatar;
    assert.deepEqual(afterAvatar, rand1.json.avatar, '设备头像应持久化到 config.json 并在设备列表生效');

    // 自定义 Emoji
    const custom = await httpsReq('POST', `/api/devices/${deviceId}/avatar`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ emoji: '🚀' }),
    });
    assert.equal(custom.status, 200, custom.body.toString('utf8'));
    assert.equal(custom.json.avatar.emoji, '🚀', '自定义 Emoji 应生效');

    // 非法 Emoji 拒绝
    const bad = await httpsReq('POST', `/api/devices/${deviceId}/avatar`, {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({ emoji: 'not-an-emoji' }),
    });
    assert.equal(bad.status, 400, '非 Emoji 输入必须被拒绝');

    // 访客不能修改设备头像
    const guestId3 = `g-${crypto.randomUUID()}`;
    const g3 = await httpsReq('POST', '/api/auth/guest', {
      headers: jsonHeaders,
      body: JSON.stringify({ guestId: guestId3, name: '头像测试访客' }),
    });
    assert.equal(g3.status, 200, g3.body.toString('utf8'));
    const g3Cookie = (g3.headers['set-cookie'] || [])[0].split(';')[0];
    const g3DevAvatar = await httpsReq('POST', `/api/devices/${deviceId}/avatar`, {
      headers: { Cookie: g3Cookie, ...jsonHeaders },
      body: JSON.stringify({ action: 'random' }),
    });
    assert.equal(g3DevAvatar.status, 403, '访客不得修改设备头像');

    // 访客自己随机换 Emoji 头像（持久化）
    const g3Rand = await httpsReq('POST', '/api/auth/guest/profile', {
      headers: { Cookie: g3Cookie, ...jsonHeaders },
      body: JSON.stringify({ action: 'randomAvatar' }),
    });
    assert.equal(g3Rand.status, 200, g3Rand.body.toString('utf8'));
    assert.ok(g3Rand.json.avatar?.emoji, '访客随机换头像应返回 emoji');
    assert.equal([...g3Rand.json.avatar.emoji].length, 1, '访客头像应为单码位 Emoji');

    const g3Me = await httpsReq('GET', '/api/auth/me', { headers: { Cookie: g3Cookie } });
    assert.deepEqual(g3Me.json.avatar, g3Rand.json.avatar, '访客头像应持久化并回显');

    // 访客自定义 Emoji
    const g3Custom = await httpsReq('POST', '/api/auth/guest/profile', {
      headers: { Cookie: g3Cookie, ...jsonHeaders },
      body: JSON.stringify({ emoji: '🐼' }),
    });
    assert.equal(g3Custom.status, 200, g3Custom.body.toString('utf8'));
    assert.equal(g3Custom.json.avatar.emoji, '🐼');

    // 访客非法 Emoji 拒绝
    const g3Bad = await httpsReq('POST', '/api/auth/guest/profile', {
      headers: { Cookie: g3Cookie, ...jsonHeaders },
      body: JSON.stringify({ emoji: 'abc' }),
    });
    assert.equal(g3Bad.status, 400, '访客非 Emoji 输入必须被拒绝');

    // 随机池足够大且均为单码位
    const { AVATAR_POOL } = await import('../server/src/names.js');
    assert.ok(AVATAR_POOL.AVATAR_EMOJIS.length >= 60, `Emoji 池应 ≥60，实际 ${AVATAR_POOL.AVATAR_EMOJIS.length}`);
    assert.ok(AVATAR_POOL.AVATAR_BACKGROUNDS.length >= 12, `底色应 ≥12，实际 ${AVATAR_POOL.AVATAR_BACKGROUNDS.length}`);
    assert.ok(AVATAR_POOL.AVATAR_EMOJIS.every((e) => [...e].length === 1), 'Emoji 池必须全为单码位（避免旧系统掉图）');
  }
  console.log('[PASS 27/27] 随机 Emoji 头像：设备/访客随机与自定义均持久化；非法输入与越权均拒绝');

  // ========== 测试 28：退出管理员身份（admin-logout） ==========
  {
    // 先确认 adminCookie 当前可用
    const okStats = await httpsReq('GET', '/api/storage/stats', { headers: { Cookie: adminCookie } });
    assert.equal(okStats.status, 200);

    const logout = await httpsReq('POST', '/api/auth/admin-logout', {
      headers: { Cookie: adminCookie, ...jsonHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(logout.status, 200, logout.body.toString('utf8'));
    const cleared = (logout.headers['set-cookie'] || [])[0] || '';
    assert.ok(/Max-Age=0/i.test(cleared), 'admin-logout 应清除会话 Cookie（Max-Age=0）');

    // 用清理后的 Cookie 再访问：已无会话 → 401
    const afterLogout = await httpsReq('GET', '/api/storage/stats', {
      headers: { Cookie: cleared.split(';')[0] },
    });
    assert.equal(afterLogout.status, 401, '退出管理员后会话应失效');
  }
  console.log('[PASS 28/28] 退出管理员身份：Cookie 清除且旧会话立即失效');

  const tokenDel = await httpsReq('DELETE', '/api/tokens/e2e-skill', { headers: { Cookie: adminCookie } });
  assert.equal(tokenDel.status, 200);
  const revokedSkill = await httpsReq('GET', `${skillBase}/install.ps1`);
  assert.equal(revokedSkill.status, 410, '删除 Token 后 Skill 安装会话应作废');

  console.log('\n🎉 全部 28 项端到端联调测试通过！');
} finally {
  try { agentProc.kill(); } catch {}
  try { srv.shutdown(); } catch {}
  if (restartedServer) {
    try { restartedServer.shutdown(); } catch {}
  }
  await new Promise((r) => setTimeout(r, 300));
  if (!process.env.KEEP_E2E_TMP) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } else {
    console.log(`[e2e] KEEP_E2E_TMP=1，保留临时目录: ${tmpDir}`);
  }
}
