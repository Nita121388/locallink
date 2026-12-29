/**
 * Phase 2 集成测试：内置工具市场、SHA-256 验签、设备主权安装/审批、停用/启用/卸载、
 * 损坏包不破坏既有插件、以及 system-pulse 实机执行。
 *
 * 用法：node tests/plugin-marketplace-test.mjs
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
const tmpDir = path.join(projectRoot, 'tmp', `plugin-market-${process.pid}`);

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
const otherDeviceId = crypto.randomUUID();
const otherDeviceToken = crypto.randomBytes(32).toString('hex');
const adminToken = crypto.randomBytes(32).toString('hex');
const selfToken = crypto.randomBytes(32).toString('hex');
const otherToken = crypto.randomBytes(32).toString('hex');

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
        { deviceId, label: 'target-dev', platform: process.platform === 'win32' ? 'windows' : 'linux', tokenSha256: sha256Hex(deviceToken) },
        { deviceId: otherDeviceId, label: 'other-dev', platform: 'linux', tokenSha256: sha256Hex(otherDeviceToken) },
      ],
      apiTokens: [
        { name: 'admin-cli', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
        { name: 'self-cli', tokenSha256: sha256Hex(selfToken), deviceId, scopes: ['read', 'transfer', 'exec'] },
        { name: 'other-cli', tokenSha256: sha256Hex(otherToken), deviceId: otherDeviceId, scopes: ['read', 'transfer', 'exec'] },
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
console.log(`[plugin-market-test] 服务端: ${baseUrl}`);

const selfCookie = `${srv.auth.cookieName}=${srv.auth.createDeviceSession(deviceId).token}`;
const otherCookie = `${srv.auth.cookieName}=${srv.auth.createDeviceSession(otherDeviceId).token}`;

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
          label: 'target-dev',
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

try {
  await waitOnline();

  await step('M1 市场目录返回 quick-screenshot 与 system-pulse（带 SHA-256）', async () => {
    const r = await apiReq('GET', `/api/apps/catalog?deviceId=${deviceId}`, null, selfCookie);
    assert.equal(r.status, 200);
    assert.equal(r.json.data.isOwnDevice, true);
    const ids = r.json.data.items.map((i) => i.id);
    assert.ok(ids.includes('quick-screenshot'), `应含 quick-screenshot，实际: ${ids}`);
    assert.ok(ids.includes('system-pulse'), `应含 system-pulse，实际: ${ids}`);
    for (const item of r.json.data.items) {
      assert.match(item.bundleSha256, /^[a-f0-9]{64}$/);
      assert.equal(item.installStatus, 'not_installed');
    }
  });

  await step('M2 非本机（含 admin、其他设备与 CLI Token）直接安装被 403 拦截（设备主权红线）', async () => {
    const r1 = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'system-pulse' }, adminToken);
    assert.equal(r1.status, 403, `admin 不得强装: ${r1.raw}`);
    assert.equal(r1.json?.code, 'E_DENY');
    const r2 = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'system-pulse' }, otherCookie);
    assert.equal(r2.status, 403);
    assert.ok(['E_DENY', 'E_NO_GRANT'].includes(r2.json?.code), r2.raw);
    const r3 = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'system-pulse' }, selfToken);
    assert.equal(r3.status, 403, 'CLI Token 也不得绕过本机会话自装插件');
    assert.equal(r3.json?.code, 'E_DENY');
  });

  await step('M3 本机会话一键安装 system-pulse，落盘 plugins.json 并可立即运行', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/install`, { pluginId: 'system-pulse' }, selfCookie);
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.json.data.plugin.id, 'system-pulse');
    assert.equal(r.json.data.plugin.enabled, true);
    assert.ok(fs.existsSync(path.join(appsDir, 'plugins.json')), '应生成 plugins.json');
    assert.ok(fs.existsSync(path.join(appsDir, 'system-pulse', 'manifest.json')));

    const runRes = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/run`, { params: {} }, adminToken);
    assert.equal(runRes.status, 200, runRes.raw);
    assert.equal(runRes.json.data.exitCode, 0, runRes.json.data.stderr);
    assert.match(runRes.json.data.stdout, /系统概览/);
  });

  await step('M4 跨设备/管理员发起安装申请 -> 管理员无法越权审批 -> 目标本机同意后自动安装 quick-screenshot', async () => {
    const reqRes = await apiReq('POST', `/api/devices/${deviceId}/apps/install-requests`, { pluginId: 'quick-screenshot', note: '需要截图排查' }, adminToken);
    assert.equal(reqRes.status, 201, reqRes.raw);
    const requestId = reqRes.json.data.request.requestId;

    // 管理员也不能替别人点批准
    const badApprove = await apiReq('POST', `/api/devices/${deviceId}/apps/install-requests/${requestId}/approve`, {}, adminToken);
    assert.equal(badApprove.status, 403);
    assert.equal(badApprove.json?.code, 'E_DENY');

    // 本机会话同意并自动安装
    const okApprove = await apiReq('POST', `/api/devices/${deviceId}/apps/install-requests/${requestId}/approve`, {}, selfCookie);
    assert.equal(okApprove.status, 200, okApprove.raw);
    assert.equal(okApprove.json.data.request.status, 'approved');
    assert.ok(okApprove.json.data.apps.some((a) => a.id === 'quick-screenshot'));
  });

  await step('M5 停用插件后运行被拦截，且管理员不能替本机重新启用；本机重新启用后恢复运行', async () => {
    // admin 可以作为安全阀停用
    const dis = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/state`, { enabled: false }, adminToken);
    assert.equal(dis.status, 200, dis.raw);
    const blockedRun = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/run`, { params: {} }, adminToken);
    assert.equal(blockedRun.status, 403);
    assert.equal(blockedRun.json?.code, 'E_DENY');

    // admin 不能替本机重新启用（扩权）
    const badEn = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/state`, { enabled: true }, adminToken);
    assert.equal(badEn.status, 403);

    // 本机重新启用后恢复运行
    const okEn = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/state`, { enabled: true }, selfCookie);
    assert.equal(okEn.status, 200, okEn.raw);
    const runAgain = await apiReq('POST', `/api/devices/${deviceId}/apps/system-pulse/run`, { params: {} }, selfCookie);
    assert.equal(runAgain.status, 200);
    assert.equal(runAgain.json.data.exitCode, 0);
  });

  await step('M6 校验 SHA-256 不匹配时严格抛出 E_SHA 且不破坏既有插件', async () => {
    const { PluginManager } = await import('../agent-node/src/pluginManager.js');
    const pm = new PluginManager(appsDir);
    const token = srv.appsCatalog.issueBundleToken('system-pulse', deviceId);
    let errCode = '';
    try {
      await pm.installFromBundle({
        pluginId: 'system-pulse',
        expectedSha256: '0'.repeat(64),
        bundleUrl: `${baseUrl}/api/apps/catalog/system-pulse/bundle/${token}`,
        certSha256: certFingerprint,
      });
    } catch (err) {
      errCode = err.code || '';
    }
    assert.equal(errCode, 'E_SHA', `应严格报 E_SHA，实际: ${errCode}`);
    assert.ok(fs.existsSync(path.join(appsDir, 'system-pulse', 'manifest.json')), '既有插件不能被破坏');
  });

  await step('M7 卸载插件后清理目录与 plugins.json，清单立即移除', async () => {
    const del = await apiReq('DELETE', `/api/devices/${deviceId}/apps/system-pulse`, null, selfCookie);
    assert.equal(del.status, 200, del.raw);
    assert.ok(!fs.existsSync(path.join(appsDir, 'system-pulse')), '目录应已删除');
    const stateJson = JSON.parse(fs.readFileSync(path.join(appsDir, 'plugins.json'), 'utf8'));
    assert.equal(stateJson.plugins['system-pulse'], undefined);
    const listRes = await apiReq('GET', `/api/devices/${deviceId}/apps`, null, selfCookie);
    assert.ok(!listRes.json.data.apps.some((a) => a.id === 'system-pulse'));
  });
} finally {
  try { agentProc.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  srv.httpsServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
