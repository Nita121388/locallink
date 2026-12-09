/**
 * 复用身份重装（方案 A）验收：docs/design 跟「移除组件 ≠ 移除设备」
 *
 * 场景：
 *   1. 设备安装中 → 卸载组件（lifecycle uninstall）→ 设备记录保留、标记 uninstalledAt
 *   2. 浏览器还持有该设备会话 → 点「让这台电脑能收发」→ self-enroll 复用同一 deviceId
 *   3. 装好上线后仍是同一台设备（历史/授权/名字都在）
 *
 * 用法：node tests/reinstall-identity-test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'tmp', 'reinstall-identity');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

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

// ---------- 服务端（lan 模式，一台已装好的设备） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const devId = crypto.randomUUID();
const oldToken = crypto.randomBytes(32).toString('hex');
const cfgPath = path.join(root, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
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
    devices: [{ deviceId: devId, label: 'MY-PC', tokenSha256: sha256Hex(oldToken) }],
  })
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

/** 带会话 Cookie 的请求 */
const call = async (path, { method = 'GET', body, cookie } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json, setCookie: res.headers.get('set-cookie') || '' };
};

try {
  const cookie = `ll_session=${srv.auth.createDeviceSession(devId).token}`;

  console.log('\n[1] 卸载组件 → 身份保留');
  const un = await call(`/api/devices/${devId}/lifecycle`, { method: 'POST', body: { action: 'uninstall', keepLogs: true }, cookie });
  // agent 离线时 RPC 会失败，但记录应该被标记而不是删除
  const entry = srv.config.devices.find((d) => d.deviceId === devId);
  check('设备记录仍在（没被删除）', !!entry, JSON.stringify(srv.config.devices.map((d) => d.deviceId)));
  check('记录被标记 uninstalledAt', !!entry?.uninstalledAt, String(entry?.uninstalledAt));
  check('token 未被清空（重装可复用）', entry?.tokenSha256 === sha256Hex(oldToken), entry?.tokenSha256?.slice(0, 12));
  check('接口返回 identityKept', un.json?.identityKept === true, JSON.stringify(un.json));

  console.log('\n[2] 装回来：self-enroll 复用同一 deviceId');
  const enroll = await call('/api/devices/self-enroll', { method: 'POST', body: { platform: 'windows' }, cookie });
  check('self-enroll 成功', enroll.json?.ok === true, JSON.stringify(enroll.json).slice(0, 200));
  check('复用了原 deviceId（没有新建身份）', enroll.json?.deviceId === devId, `${enroll.json?.deviceId} vs ${devId}`);
  check('标记 reused=true', enroll.json?.reused === true, String(enroll.json?.reused));
  check('label 保持原值', enroll.json?.label === 'MY-PC', enroll.json?.label);
  check('设备列表里没有多出一台', srv.config.devices.filter((d) => d.deviceId !== devId).length === 0, JSON.stringify(srv.config.devices.map((d) => d.label)));

  console.log('\n[3] 新 token 生效、旧 token 失效');
  const after = srv.config.devices.find((d) => d.deviceId === devId);
  check('tokenSha256 已轮换', after?.tokenSha256 !== sha256Hex(oldToken), after?.tokenSha256?.slice(0, 12));
  check('uninstalledAt 已清空', !after?.uninstalledAt, String(after?.uninstalledAt));
  const oldLogin = await call('/api/auth/device-token-login', { method: 'POST', body: { deviceId: devId, deviceToken: oldToken } });
  check('旧 token 登录被拒（401）', oldLogin.status === 401, String(oldLogin.status));

  console.log('\n[4] 无会话时仍走新身份（回归）');
  const fresh = await call('/api/devices/self-enroll', { method: 'POST', body: { platform: 'windows' } });
  check('没有会话 → 建新身份', fresh.json?.ok === true && fresh.json?.deviceId !== devId, JSON.stringify({ id: fresh.json?.deviceId, reused: fresh.json?.reused }));
  check('新身份标记 reused=false', fresh.json?.reused === false, String(fresh.json?.reused));
} finally {
  try {
    srv.shutdown();
  } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
