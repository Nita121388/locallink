#!/usr/bin/env node
/**
 * 本机脚本安全策略（execPolicy: safe | trust）验收测试
 *
 * 覆盖：
 *  1. 设备默认 execPolicy === 'safe'，在「允许远程」状态下放行常规命令，但服务端拦截破坏性命令（403 E_DENY）；
 *  2. 非本机身份（包括管理员）企图替他人开启 'trust' → 403 E_DENY；
 *  3. 本机自己切到 'trust' → 200 并持久化到 config.json，此时高危命令放行通过；
 *  4. 管理员可将他人从 'trust' 降级回 'safe'（安全阀）→ 200，再次拦截高危命令；
 *  5. 非法 policy 枚举 → 400 E_BAD_REQ；普通非本机设备无权修改他人策略 → 403 E_DENY。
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
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'exec-policy-test');

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  [OK] ${name}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${name}${detail ? ` -- ${detail}` : ''}`);
  }
};

function genCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const cnfPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-config', cnfPath, '-keyout', keyPath, '-out', certPath, '-days', '2'], { stdio: 'pipe' });
  const fp = new crypto.X509Certificate(fs.readFileSync(certPath, 'utf8')).fingerprint256.replace(/:/g, '').toLowerCase();
  return { keyPath, certPath, fp };
}

function httpsReq(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
      rejectUnauthorized: false,
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  const { keyPath, certPath, fp } = genCert(path.join(TMP, 'certs'));
  const targetId = 'dev-policy-target';
  const targetToken = 'tok-target-' + crypto.randomBytes(8).toString('hex');
  const otherId = 'dev-policy-other';
  const otherToken = 'tok-other-' + crypto.randomBytes(8).toString('hex');
  const adminToken = 'tok-admin-' + crypto.randomBytes(8).toString('hex');

  const cfgPath = path.join(TMP, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    serverMode: 'lan',
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(TMP, 'data', 'staging'),
      logsDir: path.join(TMP, 'logs'),
      historyFile: path.join(TMP, 'data', 'transfers.jsonl'),
      messagesFile: path.join(TMP, 'data', 'messages.jsonl'),
      labelHistoryFile: path.join(TMP, 'data', 'label-history.jsonl'),
      appsFile: path.join(TMP, 'data', 'apps.json'),
      diagFile: path.join(TMP, 'data', 'install-diags.jsonl'),
      feedbackFile: path.join(TMP, 'data', 'feedbacks.jsonl'),
      feedbackFilesDir: path.join(TMP, 'data', 'feedback-files'),
      runtimeDir: path.join(TMP, 'data', 'runtime'),
    },
    apiTokens: [{ name: 'adm', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [
      { deviceId: targetId, label: 'TARGET-PC', tokenSha256: sha256Hex(targetToken) },
      { deviceId: otherId, label: 'OTHER-PC', tokenSha256: sha256Hex(otherToken) },
    ],
  }, null, 2));

  const ctx = createServerApp(cfgPath);
  const srv = ctx.httpsServer;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  ctx.config.publicBaseUrl = `https://127.0.0.1:${port}`;

  // 拉起真实 agent-node（作为 TARGET-PC 在线并允许远程）
  const agentCfgPath = path.join(TMP, 'agent-node.json');
  fs.writeFileSync(agentCfgPath, JSON.stringify({
    deviceId: targetId,
    deviceToken: targetToken,
    baseUrl: `https://127.0.0.1:${port}`,
    certSha256: fp,
    label: 'TARGET-PC',
    platform: process.platform === 'win32' ? 'windows' : 'linux',
    presence: 'available',
    inboxDir: path.join(TMP, 'inbox'),
    allowedRoots: ['*'],
    logsDir: path.join(TMP, 'agent-logs'),
    cacheDir: path.join(TMP, 'agent-cache'),
    identityFile: path.join(TMP, 'identity.json'),
    runtime: { identityPort: 0 },
  }, null, 2));

  const agent = spawn(process.execPath, [path.join(ROOT, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
    stdio: 'ignore',
  });

  try {
    const adminHdr = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const targetCookie = `${ctx.auth.cookieName}=${ctx.auth.createDeviceSession(targetId).token}`;
    const otherCookie = `${ctx.auth.cookieName}=${ctx.auth.createDeviceSession(otherId).token}`;
    const targetHdr = { Cookie: targetCookie, 'Content-Type': 'application/json' };
    const otherHdr = { Cookie: otherCookie, 'Content-Type': 'application/json' };

    // 等 agent 上线
    let online = false;
    for (let i = 0; i < 40; i++) {
      const r = await httpsReq(port, 'GET', '/api/devices', adminHdr);
      const d = (r.json?.devices || []).find((x) => x.deviceId === targetId);
      if (d?.online) { online = true; break; }
      await sleep(200);
    }
    assert.ok(online, 'TARGET-PC 应上线');

    // 本机切到 available
    const pres = await httpsReq(port, 'POST', `/api/devices/${targetId}/presence`, targetHdr, JSON.stringify({ mode: 'available', ttlMinutes: 0 }));
    assert.equal(pres.status, 200);

    // 1. 默认 execPolicy === 'safe'
    const list1 = await httpsReq(port, 'GET', '/api/devices', adminHdr);
    const dev1 = (list1.json?.devices || []).find((x) => x.deviceId === targetId);
    check('设备默认 execPolicy 为 safe', dev1?.execPolicy === 'safe', JSON.stringify(dev1?.execPolicy));

    // 2. safe 模式下放行常规命令
    const okExec = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec`, adminHdr,
      JSON.stringify({ shell: process.platform === 'win32' ? 'cmd' : 'bash', script: 'echo safe-ok' }));
    check('safe 模式下放行常规命令（echo safe-ok）', okExec.status === 200 && okExec.json?.ok === true, JSON.stringify(okExec.json));

    // 3. safe 模式下拦截破坏性命令（对管理员和 CLI 同样生效）
    const blkRm = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec`, adminHdr,
      JSON.stringify({ shell: 'cmd', script: 'rm -rf /tmp/never' }));
    check('safe 模式下拦截破坏性命令（403 E_DENY）', blkRm.status === 403 && blkRm.json?.code === 'E_DENY', JSON.stringify(blkRm.json));

    const blkDel = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec`, adminHdr,
      JSON.stringify({ shell: 'powershell', script: 'Remove-Item C:\\temp\\x' }));
    check('safe 模式下拦截 PowerShell Remove-Item（403 E_DENY）', blkDel.status === 403 && blkDel.json?.code === 'E_DENY');

    // 4. 权限红线：非法枚举 400、普通他人 403、管理员不能替别人开 trust（403）
    const badEnum = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec-policy`, targetHdr, JSON.stringify({ policy: 'yolo' }));
    check('非法 policy 枚举返回 400 E_BAD_REQ', badEnum.status === 400 && badEnum.json?.code === 'E_BAD_REQ');

    const otherSet = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec-policy`, otherHdr, JSON.stringify({ policy: 'trust' }));
    check('普通非本机设备无权修改他人安全策略（403）',
      otherSet.status === 403 && ['E_DENY', 'E_DENY_DEVICE', 'E_NO_GRANT'].includes(otherSet.json?.code),
      JSON.stringify(otherSet.json));

    const adminTrust = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec-policy`, adminHdr, JSON.stringify({ policy: 'trust' }));
    check('管理员也不能替别人开启全信任（403 E_DENY）', adminTrust.status === 403 && adminTrust.json?.code === 'E_DENY');

    // 5. 本机自己开启 trust → 持久化 + 放行原先被拦截的命令关键词（用 echo/无害参数验证已通过网关）
    const selfTrust = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec-policy`, targetHdr, JSON.stringify({ policy: 'trust' }));
    check('本机自己开启全信任成功（200）', selfTrust.status === 200 && selfTrust.json?.execPolicy === 'trust');

    const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).devices.find((d) => d.deviceId === targetId);
    check('execPolicy=trust 已持久化到 config.json', persisted?.execPolicy === 'trust');

    // 在 trust 模式下传一条包含关键词但本身无害的命令（`echo ok && rem rm` 里的 `rm` 命中正则，但在 cmd 中不执行删除）
    const trustExec = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec`, adminHdr,
      JSON.stringify({ shell: process.platform === 'win32' ? 'cmd' : 'bash', script: process.platform === 'win32' ? 'echo trust-pass & rem del' : 'echo trust-pass # rm' }));
    check('全信任模式下高危关键词不再被网关拦截', trustExec.status === 200 && trustExec.json?.ok === true, JSON.stringify(trustExec.json));

    // 6. 管理员安全阀：允许替别人降级回 safe
    const adminDown = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec-policy`, adminHdr, JSON.stringify({ policy: 'safe' }));
    check('管理员可替别人降级回 safe（安全阀，200）', adminDown.status === 200 && adminDown.json?.execPolicy === 'safe');

    const blkAgain = await httpsReq(port, 'POST', `/api/devices/${targetId}/exec`, adminHdr,
      JSON.stringify({ shell: 'cmd', script: 'shutdown /s /t 0' }));
    check('降级回 safe 后高危命令再次被拦截（403 E_DENY）', blkAgain.status === 403 && blkAgain.json?.code === 'E_DENY');
  } finally {
    try { agent.kill('SIGKILL'); } catch {}
    try { ctx.shutdown(); } catch {}
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
