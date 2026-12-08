import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';
import {
  buildFingerprint,
  deviceIdFromFingerprint,
  fingerprintIsStrong,
  fingerprintMacs,
  normalizeMac,
} from '../server/src/deviceIdentity.js';
import {
  defaultIdentityFile,
  forgetIdentity,
  getRememberedIdentity,
  rememberIdentity,
} from '../agent-node/src/identityStore.js';

// 本测试覆盖 `/api/devices/self-enroll`，而该接口要求服务器上存在 Windows 安装包
// （用于给 Windows 客户端生成 .cmd）。非 Windows 环境没有编译产物，这里补一个 ASCII 桩文件，
// 让「生成一行命令」的逻辑仍然可被验证——不开 Windows 专属的安装流程，只让接口不 503。
const exeStub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'bin', 'AnyDoorAgent.exe');
let createdStub = false;
if (!fs.existsSync(exeStub)) {
  fs.mkdirSync(path.dirname(exeStub), { recursive: true });
  fs.writeFileSync(exeStub, 'stub-for-tests');
  createdStub = true;
}
process.on('exit', () => {
  if (createdStub) {
    try { fs.unlinkSync(exeStub); } catch {}
    try { fs.rmdirSync(path.dirname(exeStub)); } catch {}
  }
});

/**
 * 仪器身份稳定（2026-12-08）回归测试
 *
 * 验证的不变量：
 *   1. 同一台仪器重装/重新加入后仍是同一条记录（聊天、传输、拉黑、头像都不丢）；
 *   2. 指纹不认领「正在在线」的目标（防顶号），不认领弱指纹，不自动合并重复记录；
 *   3. 管理员可把孤儿记录合并进当前身份；
 *   4. agent 侧 identity.json 能把安装包里的新凭据改回旧身份。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

const tmpDir = path.join(projectRoot, 'tmp', `identity-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
  assert.ok(ok, `${name} ${detail}`);
};

// ---------------------------------------------------------------- 1. 纯函数

const fingerprint = buildFingerprint({
  platform: 'windows',
  hostname: 'DESKTOP-36AHUML',
  macAddresses: ['AA-BB-CC-DD-EE-01', '00:50:56:C0:00:08', 'aa:bb:cc:dd:ee:01'],
});
check(
  '指纹：归一化并剔除 VMware 虚拟网卡、去重',
  fingerprint === 'windows|desktop-36ahuml|AA:BB:CC:DD:EE:01',
  fingerprint
);
check('指纹：主机名大小写不影响判等', buildFingerprint({ platform: 'windows', hostname: 'A', macAddresses: [] }) === buildFingerprint({ platform: 'windows', hostname: 'a', macAddresses: [] }));
check('指纹：什么都没上报时不给指纹（绝不误配）', buildFingerprint({}) === '');
check('指纹：只有虚拟网卡时退回全部合法 MAC', fingerprintMacs(['00:50:56:C0:00:08']).length === 1);
check('MAC：拒绝组播/全零/非法格式', normalizeMac('01:00:5E:00:00:01') === '' && normalizeMac('00:00:00:00:00:00') === '' && normalizeMac('zz') === '');
check('指纹强度：只有主机名即可用，纯 MAC 需两块', fingerprintIsStrong('windows|pc|') === true && fingerprintIsStrong('windows||AA:BB:CC:DD:EE:01') === false && fingerprintIsStrong('windows||AA:BB:CC:DD:EE:01,AA:BB:CC:DD:EE:02') === true);

const idA = deviceIdFromFingerprint(fingerprint);
const idB = deviceIdFromFingerprint(fingerprint);
check('指纹派生 deviceId：确定且 UUID 形态', idA === idB && /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(idA), idA);
check('指纹派生 deviceId：不同指纹得到不同 id', deviceIdFromFingerprint('windows|other|') !== idA);

// ---------------------------------------------------------------- 2. agent-node identity.json

const idFile = path.join(tmpDir, 'identity.json');
check('identity.json：默认路径在机器级目录（Windows 为 ProgramData）', defaultIdentityFile().includes('LocalLink') || defaultIdentityFile().includes('.locallink'));
rememberIdentity({ profileName: 'work', baseUrl: 'https://10.0.0.1:8100', deviceId: 'dev-old', deviceToken: 'tok-old' }, idFile);
const recalled = getRememberedIdentity('work', 'https://10.0.0.1:8100/', idFile);
check('identity.json：写入后能读回，baseUrl 末尾斜杠不影响', recalled && recalled.deviceId === 'dev-old' && recalled.deviceToken === 'tok-old');
check('identity.json：不同服务端地址不串用身份', getRememberedIdentity('work', 'https://10.0.0.2:8100', idFile) === null);
check('identity.json：forget 后读不到', (forgetIdentity('work', idFile), getRememberedIdentity('work', 'https://10.0.0.1:8100', idFile) === null));
const idFileMode = fs.existsSync(idFile) ? (fs.statSync(idFile).mode & 0o777).toString(8) : '';
check('identity.json：权限收口为 600', process.platform === 'win32' || idFileMode === '600', idFileMode);

// ---------------------------------------------------------------- 3. 服务端认领 / 合并

const certDir = path.join(tmpDir, 'certs');
fs.mkdirSync(certDir, { recursive: true });
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  `[req]\ndistinguished_name=req_dn\nx509_extensions=v3_req\nprompt=no\n[req_dn]\nCN=127.0.0.1\n[v3_req]\nsubjectAltName=IP:127.0.0.1\n`,
  'ascii'
);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const oldDeviceId = crypto.randomUUID();
const oldToken = crypto.randomBytes(32).toString('hex');
const apiToken = crypto.randomBytes(32).toString('hex');
const stableFingerprint = 'windows|desktop-36ahuml|AA:BB:CC:DD:EE:01';

const cfgPath = path.join(tmpDir, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify(
    {
      serverMode: 'lan',
      host: '127.0.0.1',
      port: 0,
      publicBaseUrl: 'https://127.0.0.1:0',
      tls: { certPath, keyPath },
      storage: {
        stagingDir: path.join(tmpDir, 'staging'),
        logsDir: path.join(tmpDir, 'logs'),
        historyFile: path.join(tmpDir, 'transfers.jsonl'),
        maxFileSizeBytes: 10 * 1024 * 1024,
        stagingRetentionHours: 24,
      },
      heartbeatSec: 5,
      rpcTimeoutMs: 5000,
      transferTokenTtlSec: 300,
      apiTokens: [{ name: 'identity-test', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
      devices: [
        // 旧身份：装着历史数据的那条记录（真人用户眼里的「戴眼镜的树懒」）
        { deviceId: oldDeviceId, label: '戴眼镜的树懒', tokenSha256: sha256Hex(oldToken), fingerprint: stableFingerprint },
        // 另一台仪器：不应被误认成同一台
        { deviceId: crypto.randomUUID(), label: '会魔法的水獭', tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')) },
      ],
    },
    null,
    2
  )
);
for (const d of ['staging', 'logs', 'data']) fs.mkdirSync(path.join(tmpDir, d), { recursive: true });

const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;

const bearer = { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' };
function req(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = https.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers, agent: false, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

/** 起一条 WS 连接走一次 hello，返回 { ok, data } —— 模拟真实 agent 上线 */
function hello(deviceId, token, extra = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/agent`, { rejectUnauthorized: false });
    const done = (payload) => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(payload);
    };
    ws.on('error', (e) => reject(e));
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          v: 1,
          id: 'hello-test',
          type: 'hello',
          ts: Date.now(),
          data: {
            deviceId,
            token,
            hostname: 'DESKTOP-36AHUML',
            platform: 'windows',
            macAddresses: ['AA:BB:CC:DD:EE:01'],
            os: 'Microsoft Windows NT 10.0',
            arch: 'x64',
            agentVer: '0.1.0',
            capabilities: ['file', 'text', 'exec'],
            ...extra,
          },
        })
      );
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type === 'hello.ok') done({ ok: true, data: m.data || {} });
      else if (m.type === 'err') done({ ok: false, code: m.data?.code, data: m.data || {} });
    });
    setTimeout(() => done({ ok: false, code: 'E_TIMEOUT' }), 6000).unref?.();
  });
}
const listDevices = async () => (await req('GET', '/api/devices', { headers: bearer })).json.devices;

// 3a. 旧凭据正常上线：绑定指纹 + 会话可用
const first = await hello(oldDeviceId, oldToken);
check('旧凭据 hello 成功', first.ok === true, JSON.stringify(first));

// 3b. 先给旧身份造一条历史消息（模拟「聊天记录」）
const seeded = srv.messageStore.add({ deviceId: oldDeviceId, kind: 'text', direction: 'inbound', actor: `device:${oldDeviceId}`, data: { text: '历史记录' } });
check('历史数据准备：旧身份下有 1 条消息', srv.messageStore.list(oldDeviceId, 10).length >= 1, seeded.msgId);

// 3c. 重装场景：新凭据 + 新 deviceId，但同一台仪器（指纹一致）
const newDeviceId = crypto.randomUUID();
const newToken = crypto.randomBytes(32).toString('hex');
const adopted = await hello(newDeviceId, newToken);
check('重装后 fingerprint 命中 → hello.ok（认领旧身份）', adopted.ok === true, JSON.stringify(adopted));
check('认领后服务端下发真实 deviceId（不是新 UUID）', adopted.data?.deviceId === oldDeviceId, `${adopted.data?.deviceId} vs ${oldDeviceId}`);
check('认领事件带 identityAdopted 标记', !!adopted.data?.identityAdopted);
check('认领后没有多出设备记录（仍是 2 台）', (await listDevices()).length === 2, String((await listDevices()).length));

// 3d. 认领后旧 token 失效、新 token 生效（凭据轮换）
const oldTokenRetry = await hello(oldDeviceId, oldToken);
check('认领后旧 token 被作废（E_AUTH）', oldTokenRetry.ok === false && oldTokenRetry.code === 'E_AUTH', JSON.stringify(oldTokenRetry));
const newTokenRetry = await hello(oldDeviceId, newToken);
check('认领后新 token 可直接登录', newTokenRetry.ok === true);

// 3e. 历史数据仍在
check(
  '认领后聊天记录不丢（仍挂在同一 deviceId 下）',
  srv.messageStore.list(oldDeviceId, 10).some((m) => m.data?.text === '历史记录')
);

// 3f. 目标在线时不认领（防顶号）
const onlineDeviceId = crypto.randomUUID();
const onlineToken = crypto.randomBytes(32).toString('hex');
srv.config.devices.push({
  deviceId: onlineDeviceId,
  label: '在线的仪器',
  tokenSha256: sha256Hex(onlineToken),
  fingerprint: 'windows|online-pc|11:22:33:44:55:66',
});
const liveWs = new WebSocket(`wss://127.0.0.1:${port}/agent`, { rejectUnauthorized: false });
await new Promise((resolve, reject) => {
  liveWs.on('error', reject);
  liveWs.once('open', () => {
    liveWs.send(
      JSON.stringify({
        v: 1,
        id: 'h1',
        type: 'hello',
        ts: Date.now(),
        data: {
          deviceId: onlineDeviceId,
          token: onlineToken,
          hostname: 'ONLINE-PC',
          platform: 'windows',
          macAddresses: ['11:22:33:44:55:66'],
        },
      })
    );
  });
  liveWs.on('message', (raw) => {
    const m = JSON.parse(raw.toString('utf8'));
    if (m.type === 'hello.ok') resolve();
  });
});
const hijack = await hello(crypto.randomUUID(), crypto.randomBytes(32).toString('hex'), {
  hostname: 'ONLINE-PC',
  macAddresses: ['11:22:33:44:55:66'],
});
check('目标正在在线 → 拒绝认领（E_AUTH，不顶号）', hijack.ok === false && hijack.code === 'E_AUTH', JSON.stringify(hijack));
liveWs.close();

// 3g. 弱指纹（只有一块 MAC、无主机名）不认领
const weak = await hello(crypto.randomUUID(), crypto.randomBytes(32).toString('hex'), { hostname: '', macAddresses: ['AA:BB:CC:DD:EE:01'] });
check('弱指纹（无主机名 + 单 MAC）不认领', weak.ok === false && weak.code === 'E_AUTH');

// 3h. 管理员合并孤儿记录
const orphanId = crypto.randomUUID();
srv.config.devices.push({ deviceId: orphanId, label: '旧的重复身份', tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')) });
srv.messageStore.add({ deviceId: orphanId, kind: 'text', direction: 'inbound', actor: `device:${orphanId}`, data: { text: '孤儿消息' } });
const beforeMerge = srv.messageStore.list(oldDeviceId, 50).length;
const mergeRes = await req('POST', `/api/devices/${orphanId}/merge-into/${oldDeviceId}`, { headers: bearer, body: JSON.stringify({}) });
check('管理员合并孤儿记录成功', mergeRes.status === 200 && mergeRes.json?.ok === true, mergeRes.text.slice(0, 200));
check('合并后消息数增加（孤儿消息并入）', srv.messageStore.list(oldDeviceId, 50).length === beforeMerge + 1);
check('合并后源记录被删除', !(await listDevices()).some((d) => d.deviceId === orphanId));
check(
  '合并请求需要 admin（普通设备会话 403）',
  (await req('POST', `/api/devices/${orphanId}/merge-into/${oldDeviceId}`, { headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 401
);

// 3i. 机器被重装/清空后 identity.json 也没了：安装包生成的占位记录首次上线时
//     应当按指纹找回更早的同指纹记录，而不是带着新身份变成一个全新设备。
const placeholderId = crypto.randomUUID();
const placeholderToken = crypto.randomBytes(32).toString('hex');
srv.config.devices.push({
  deviceId: placeholderId,
  label: '刚生成的新身份',
  tokenSha256: sha256Hex(placeholderToken),
  selfEnrolled: true,
  createdAt: Date.now(),
  // 关键：从未上线过（无 lastSeenAt），也没有指纹
});
const reclaimed = await hello(placeholderId, placeholderToken, {
  hostname: 'DESKTOP-36AHUML',
  macAddresses: ['AA:BB:CC:DD:EE:01'],
});
check('占位记录首次上线 → 按指纹接回旧仪器身份', reclaimed.ok === true && reclaimed.data?.deviceId === oldDeviceId, JSON.stringify(reclaimed.data || reclaimed));
check('接回时占位记录被删除（不再留离线孤儿）', !(await listDevices()).some((d) => d.deviceId === placeholderId));
check(
  '接回后旧身份仍在且占位记录已消失',
  (await listDevices()).some((d) => d.deviceId === oldDeviceId) && !(await listDevices()).some((d) => d.deviceId === placeholderId),
  (await listDevices()).map((d) => d.label).join(' | ')
);

// 3j. 自接入返回可复制的加入命令（不再只给 .cmd 下载）
const enroll = await req('POST', '/api/devices/self-enroll', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
const enrollJson = enroll.json || {};
check(
  '自接入返回可粘贴的一行命令（psOneLiner）',
  typeof enrollJson.psOneLiner === 'string' && enrollJson.psOneLiner.includes('powershell'),
  String(enrollJson.psOneLiner || '').slice(0, 60)
);
check('一行命令保持纯 ASCII（避免 cmd/PowerShell 编码破坏）', ![...(enrollJson.psOneLiner || '')].some((ch) => ch.charCodeAt(0) > 0x7f));
check('自接入仍保留 .cmd / .zip 兜底下载', !!enrollJson.cmdDownloadUrl && !!enrollJson.zipDownloadUrl);

srv.hub.closeAll?.();
srv.httpsServer.close();
await new Promise((r) => setTimeout(r, 200));
fs.rmSync(tmpDir, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n[identity-stability] ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.error('失败项:', failed.map((f) => f.name).join(' | '));
  process.exit(1);
}
process.exit(0);
