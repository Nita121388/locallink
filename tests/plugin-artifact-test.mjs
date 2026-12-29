/**
 * Phase 1 集成测试：插件产物回传（artifactUploadUrl -> 聊天流图片气泡）、
 * apps.refresh 免重连刷新（含旧 Agent 降级）、权限闸门、安全防护（符号链接/超限/失败回收）
 * 与真实 plugins/quick-screenshot/ 端到端验证。
 *
 * 用法：node tests/plugin-artifact-test.mjs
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
const tmpDir = path.join(projectRoot, 'tmp', `plugin-artifact-${process.pid}`);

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

// ---------------------------------------------------------------- 环境搭建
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
const legacyDeviceId = crypto.randomUUID();
const legacyDeviceToken = crypto.randomBytes(32).toString('hex');
const adminToken = crypto.randomBytes(32).toString('hex');
const execOnlyToken = crypto.randomBytes(32).toString('hex');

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
      },
      devices: [
        { deviceId, label: 'p1-agent', platform: process.platform === 'win32' ? 'windows' : 'linux', tokenSha256: sha256Hex(deviceToken) },
        { deviceId: legacyDeviceId, label: 'legacy-agent', platform: 'windows', tokenSha256: sha256Hex(legacyDeviceToken) },
      ],
      apiTokens: [
        { name: 'admin', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
        { name: 'exec-only', tokenSha256: sha256Hex(execOnlyToken), scopes: ['read', 'exec'] },
      ],
    },
    null,
    2
  )
);

const isWin = process.platform === 'win32';
function writeApp(id, manifest, winScript, unixScript) {
  const dir = path.join(appsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (isWin && winScript != null) fs.writeFileSync(path.join(dir, 'run.ps1'), winScript, 'utf8');
  if (!isWin && unixScript != null) {
    const p = path.join(dir, 'run.sh');
    fs.writeFileSync(p, unixScript, 'utf8');
    fs.chmodSync(p, 0o755);
  }
}

// 最小合法 1x1 PNG（base64）
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

// App 1: 正常回传 PNG 产物
writeApp(
  'make-png',
  {
    id: 'make-png',
    name: '生成测试图',
    version: '1.0.0',
    kind: 'action',
    icon: '🖼️',
    artifacts: { enabled: true, sendToChat: true, maxBytes: 1024 * 1024 },
  },
  `$bytes = [Convert]::FromBase64String('${TINY_PNG_B64}')\n[IO.File]::WriteAllBytes((Join-Path $env:LL_ARTIFACT_DIR 'demo.png'), $bytes)\nWrite-Output 'MADE_PNG'\n`,
  `#!/bin/sh\nprintf '%s' '${TINY_PNG_B64}' | base64 -d > "$LL_ARTIFACT_DIR/demo.png"\necho MADE_PNG\n`
);

// App 2: 未声明 artifacts（不应拿到 LL_ARTIFACT_DIR）
writeApp(
  'no-artifact',
  { id: 'no-artifact', name: '普通脚本' },
  `Write-Output ("DIR=" + $env:LL_ARTIFACT_DIR)\n`,
  `#!/bin/sh\necho "DIR=$LL_ARTIFACT_DIR"\n`
);

// App 3: 故意产出超 maxBytes 的大文件（maxBytes=2048，写入 4096 字节）
writeApp(
  'too-big',
  {
    id: 'too-big',
    name: '超限产物',
    artifacts: { enabled: true, sendToChat: true, maxBytes: 2048 },
  },
  `$b = New-Object byte[] 4096\n[IO.File]::WriteAllBytes((Join-Path $env:LL_ARTIFACT_DIR 'big.bin'), $b)\nWrite-Output 'BIG_WRITTEN'\n`,
  `#!/bin/sh\ndd if=/dev/zero of="$LL_ARTIFACT_DIR/big.bin" bs=4096 count=1 2>/dev/null\necho BIG_WRITTEN\n`
);

// App 4: 退出码非 0（即使写了文件也不应上传，且服务端须回收槽位）
writeApp(
  'fail-app',
  {
    id: 'fail-app',
    name: '失败脚本',
    artifacts: { enabled: true, sendToChat: true, maxBytes: 1024 * 1024 },
  },
  `Set-Content -Path (Join-Path $env:LL_ARTIFACT_DIR 'orphan.png') -Value 'abc'\nWrite-Error 'boom'\nexit 2\n`,
  `#!/bin/sh\necho abc > "$LL_ARTIFACT_DIR/orphan.png"\nexit 2\n`
);

// App 5: 在 LL_ARTIFACT_DIR 中创建符号链接（必须被 lstatSync 拦截）
const secretHostFile = path.join(tmpDir, 'host-secret.txt');
fs.writeFileSync(secretHostFile, 'TOP_SECRET_DO_NOT_LEAK', 'utf8');
writeApp(
  'symlink-attack',
  {
    id: 'symlink-attack',
    name: '符号链接测试',
    artifacts: { enabled: true, sendToChat: true, maxBytes: 1024 * 1024 },
  },
  // 用 node fs.symlinkSync（Windows 若无符号链接权限则用 junction/跳测，下面用 node 尝试并打印结果）
  `node -e "const fs=require('fs'),p=require('path'); try { fs.symlinkSync(process.argv[1], p.join(process.env.LL_ARTIFACT_DIR, 'leak.txt')); console.log('LINK_OK'); } catch (e) { console.log('LINK_SKIP:' + e.code); }" "${secretHostFile.replace(/\\/g, '\\\\')}"\n`,
  `#!/bin/sh\nln -s "${secretHostFile}" "$LL_ARTIFACT_DIR/leak.txt"\necho LINK_OK\n`
);

// 复制真实 plugins/quick-screenshot/ 进 appsDir 验证实机截屏
const qsSrc = path.join(projectRoot, 'plugins', 'quick-screenshot');
const qsDst = path.join(appsDir, 'quick-screenshot');
fs.cpSync(qsSrc, qsDst, { recursive: true });

const { httpsServer } = createServerApp(serverCfgPath);
await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
const { port } = httpsServer.address();
const baseUrl = `https://127.0.0.1:${port}`;
console.log(`[plugin-artifact-test] 服务端: ${baseUrl}`);

function apiReq(method, urlPath, body, token = adminToken, raw = false) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      `${baseUrl}${urlPath}`,
      {
        method,
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (raw) {
            resolve({ status: res.statusCode, headers: res.headers, buf });
            return;
          }
          const rawStr = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(rawStr); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, raw: rawStr });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 启动真实 agent-node
const agentCfgPath = path.join(agentRoot, 'config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify(
    {
      defaultProfile: 'test',
      profiles: {
        test: {
          label: 'p1-agent',
          baseUrl,
          certSha256: certFingerprint,
          deviceId,
          deviceToken,
          platform: isWin ? 'windows' : 'linux',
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

async function waitForApps(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await apiReq('GET', `/api/devices/${deviceId}/apps`);
    if (r.status === 200 && predicate(r.json?.data)) return r.json.data;
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error(`等待 apps 满足条件超时。agent 日志：\n${agentLogs.join('')}`);
}

// 模拟旧版 Agent（不认识 apps.refresh，回 E_INTERNAL）
let legacyWs = null;
async function connectLegacyAgent() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/agent`, { rejectUnauthorized: false });
    ws.on('open', () => {
      ws.send(JSON.stringify({
        v: 1,
        id: 'hello-legacy',
        type: 'hello',
        ts: Date.now(),
        data: {
          deviceId: legacyDeviceId,
          hostname: 'LEGACY-HOST',
          os: 'Windows NT 10.0',
          arch: 'x64',
          agentVer: '0.1.0',
          token: legacyDeviceToken,
          capabilities: ['file', 'text', 'exec'],
          presence: 'available',
        },
      }));
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type === 'hello.ok') {
        ws.send(JSON.stringify({ v: 1, id: 'evt-1', type: 'apps.list', ts: Date.now(), data: { apps: [{ id: 'old-app', name: '旧小程序', timeoutSec: 60, confirm: false, params: [] }], invalid: [] } }));
        legacyWs = ws;
        resolve();
      } else if (m.type === 'apps.refresh') {
        ws.send(JSON.stringify({ v: 1, id: m.id, type: 'err', ts: Date.now(), data: { code: 'E_INTERNAL', msg: '不支持的消息类型: apps.refresh' } }));
      }
    });
    ws.on('error', reject);
  });
}

try {
  console.log('\n=== A. 产物回传与聊天流图片气泡 ===');

  await step('A1 上线清单包含 Manifest v2 字段（version/kind/artifacts）', async () => {
    const data = await waitForApps((d) => d?.online && (d.apps || []).some((a) => a.id === 'make-png'));
    const app = data.apps.find((a) => a.id === 'make-png');
    assert.equal(app.version, '1.0.0');
    assert.equal(app.kind, 'action');
    assert.deepEqual(app.artifacts, { enabled: true, sendToChat: true, maxBytes: 1024 * 1024 });
    const plain = data.apps.find((a) => a.id === 'no-artifact');
    assert.equal(plain.artifacts, undefined);
  });

  await step('A2 缺 transfer 权限的 token 调用回传型小程序被 403 E_DENY 拦截', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/make-png/run`, { params: {} }, execOnlyToken);
    assert.equal(r.status, 403);
    assert.equal(r.json?.code, 'E_DENY');
  });

  await step('A3 运行 make-png 自动上传 PNG、校验 SHA-256、落盘聊天图片消息且可 inline 预览', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/make-png/run`, { params: {} });
    assert.equal(r.status, 200, `status=${r.status} body=${r.raw}`);
    assert.equal(r.json?.ok, true);
    assert.equal(r.json.data.exitCode, 0);
    const art = r.json.data.artifact;
    assert.ok(art && art.transferId, `应返回 artifact，实际: ${r.raw}`);
    assert.equal(art.filename, 'demo.png');
    assert.equal(art.sentToChat, true);
    assert.ok(art.msgId, '应自动创建聊天消息 msgId');
    const expectedBuf = Buffer.from(TINY_PNG_B64, 'base64');
    assert.equal(art.size, expectedBuf.length);
    assert.equal(art.sha256, crypto.createHash('sha256').update(expectedBuf).digest('hex'));

    // inline 预览返回原字节与 image/png
    const preview = await apiReq('GET', `/api/transfers/${encodeURIComponent(art.transferId)}/file?inline=1`, null, adminToken, true);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.ok(preview.buf.equals(expectedBuf), '下载预览字节与原始 PNG 必须完全一致');

    // 聊天流包含该条 kind:'file' 消息
    const msgs = await apiReq('GET', `/api/devices/${deviceId}/messages?limit=20`);
    const found = (msgs.json?.messages || []).find((m) => m.msgId === art.msgId);
    assert.ok(found, '消息流应包含自动落盘的文件消息');
    assert.equal(found.kind, 'file');
    assert.equal(found.status, 'ready');
    assert.equal(found.data.transferId, art.transferId);
    assert.equal(found.data.filename, 'demo.png');
    assert.equal(found.data.appId, 'make-png');
  });

  await step('A4 普通无 artifacts 小程序不注入 LL_ARTIFACT_DIR 也不回传产物', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/no-artifact/run`, { params: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.exitCode, 0);
    assert.match(r.json.data.stdout, /^DIR=\s*$/m);
    assert.equal(r.json.data.artifact, undefined);
  });

  console.log('\n=== B. 安全防护与异常回收 ===');

  await step('B1 产物超 maxBytes 被拒绝上传且回收槽位', async () => {
    const beforeFiles = fs.readdirSync(stagingDir).length;
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/too-big/run`, { params: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.exitCode, 0);
    assert.equal(r.json.data.artifact, undefined);
    assert.equal(r.json.data.artifactError?.code, 'E_LIMIT');
    assert.equal(fs.readdirSync(stagingDir).length, beforeFiles, '不应残留 staging 文件');
  });

  await step('B2 脚本非 0 退出不上传产物且回收槽位', async () => {
    const beforeFiles = fs.readdirSync(stagingDir).length;
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/fail-app/run`, { params: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.exitCode, 2);
    assert.equal(r.json.data.artifact, undefined);
    assert.equal(fs.readdirSync(stagingDir).length, beforeFiles, '失败运行不应残留 staging 文件');
  });

  await step('B3 符号链接产物被 lstatSync 拒绝（若 OS 允许创建符号链接）', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/symlink-attack/run`, { params: {} });
    assert.equal(r.status, 200);
    if ((r.json.data.stdout || '').includes('LINK_SKIP:')) {
      console.log(`       (跳过：当前 Windows 账户无创建符号链接特权 -> ${r.json.data.stdout.trim()})`);
      return;
    }
    assert.equal(r.json.data.artifact, undefined, '符号链接绝不允许上传');
    assert.equal(r.json.data.artifactError?.code, 'E_DENY');
  });

  console.log('\n=== C. apps.refresh 免重连刷新与旧 Agent 降级 ===');

  await step('C1 运行中新增/删除小程序，?refresh=1 免重连立刻生效', async () => {
    writeApp('hot-added', { id: 'hot-added', name: '热加入' }, `Write-Output 'HOT'\n`, `#!/bin/sh\necho HOT\n`);
    const r1 = await apiReq('GET', `/api/devices/${deviceId}/apps?refresh=1`);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.data.refreshed, true);
    assert.ok(r1.json.data.apps.some((a) => a.id === 'hot-added'), '新增目录应在 refresh 后立即出现');

    fs.rmSync(path.join(appsDir, 'hot-added'), { recursive: true, force: true });
    const r2 = await apiReq('GET', `/api/devices/${deviceId}/apps?refresh=1`);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.data.refreshed, true);
    assert.ok(!r2.json.data.apps.some((a) => a.id === 'hot-added'), '删除目录应在 refresh 后立即消失');
  });

  await step('C2 旧版 Agent 不认识 apps.refresh 时平滑降级返回缓存', async () => {
    await connectLegacyAgent();
    await new Promise((r) => setTimeout(r, 150));
    const r = await apiReq('GET', `/api/devices/${legacyDeviceId}/apps?refresh=1`);
    assert.equal(r.status, 200);
    assert.equal(r.json.data.refreshed, false);
    assert.equal(r.json.data.apps.length, 1);
    assert.equal(r.json.data.apps[0].id, 'old-app');
  });

  console.log('\n=== D. 真实 plugins/quick-screenshot 端到端截屏 ===');

  await step('D1 运行 plugins/quick-screenshot 截出真实 PNG 并回传聊天流', async () => {
    const r = await apiReq('POST', `/api/devices/${deviceId}/apps/quick-screenshot/run`, { params: { format: 'png' } });
    assert.equal(r.status, 200, `status=${r.status} body=${r.raw}`);
    assert.equal(r.json.data.exitCode, 0, `stderr=${r.json.data.stderr} stdout=${r.json.data.stdout}`);
    const art = r.json.data.artifact;
    assert.ok(art && art.transferId, `应回传截图 artifact，实际: ${r.raw}`);
    assert.match(art.filename, /^screenshot-\d{8}-\d{6}\.png$/);
    assert.ok(art.size > 4096, `截图体积应 > 4KB，实际 ${art.size}`);

    const imgRes = await apiReq('GET', `/api/transfers/${encodeURIComponent(art.transferId)}/file?inline=1`, null, adminToken, true);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers['content-type'], 'image/png');
    // 校验 PNG 魔数 89 50 4E 47
    assert.equal(imgRes.buf[0], 0x89);
    assert.equal(imgRes.buf[1], 0x50);
    assert.equal(imgRes.buf[2], 0x4e);
    assert.equal(imgRes.buf[3], 0x47);
    console.log(`       (实测截屏成功: ${art.filename}, ${art.size} bytes, msgId=${art.msgId})`);
  });
} finally {
  try { legacyWs?.close(); } catch {}
  try { agentProc.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  httpsServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
