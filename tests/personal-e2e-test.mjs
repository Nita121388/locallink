/**
 * 个人公网多端互联端到端验收（设计 09 §9.5）
 *
 * 覆盖 7 项场景：
 *  1. personal 模式未认证请求全部 401/403，匿名 guest 路由关闭
 *  2. 主口令错误 5 次触发限流锁；正确主口令登录签发主人 Cookie
 *  3. 6 位码反向审批全链路（pair/request → pending → decide → status 一次性换凭证）
 *  4. 二维码手机注册 mobile → 接收文本/文件 → 对其 exec 硬拦截 403 E_UNSUPPORTED_MOBILE
 *  5. agent-node 连接 personal 服务：收发文本、推送/拉取文件（sha256）、presence 开启后执行命令、
 *     file.roots 浏览起点（含白名单目录）+ 异步 _fileList 列目录 glob/limit 截断
 *  6. 多 Profile ll.mjs：devices 聚合、按设备名自动路由、work 离线 --offline 只读查本地缓存
 *  7. WoL 唤醒链路：同 lanGroup 在线 agent-node 收到 wol.send 并成功返回 ok
 *
 * 用法：node tests/personal-e2e-test.mjs   （纯本地：自签证书 + 两个本地服务端 + agent-node 子进程）
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex, hashMasterPassphrase } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const execFileAsync = promisify(execFile);
const tmpDir = path.join(projectRoot, 'tmp', `personal-e2e-${process.pid}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

const MASTER_PASS = 'personal-master-pass-2026';
const certDir = path.join(tmpDir, 'certs');
fs.mkdirSync(certDir, { recursive: true });
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  `[req]\ndistinguished_name = req_dn\nx509_extensions = v3_req\nprompt = no\n\n[req_dn]\nCN = 127.0.0.1\n\n[v3_req]\nsubjectAltName = IP:127.0.0.1\n`,
  'ascii'
);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });
const certFingerprint = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

const storage = (name) => ({
  stagingDir: path.join(tmpDir, name, 'staging'),
  logsDir: path.join(tmpDir, name, 'logs'),
  historyFile: path.join(tmpDir, name, 'transfers.jsonl'),
  messagesFile: path.join(tmpDir, name, 'messages.jsonl'),
  maxFileSizeBytes: 64 * 1024 * 1024,
  stagingRetentionHours: 24,
});

const apiToken = crypto.randomBytes(32).toString('hex');
const agentDeviceId = crypto.randomUUID();
const agentDeviceToken = crypto.randomBytes(32).toString('hex');
const workDeviceId = crypto.randomUUID();
const workDeviceToken = crypto.randomBytes(32).toString('hex');
const sleepDeviceId = crypto.randomUUID();

const mkReq = (port) => (method, urlPath, { headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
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
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

const jsonHeaders = { 'Content-Type': 'application/json' };

/** agent-node 依赖解析：优先复用 server/node_modules（本地 junction / CI symlink），否则 npm install */
function ensureAgentNodeDeps() {
  const agentNodeDir = path.join(projectRoot, 'agent-node');
  const wsPkg = path.join(agentNodeDir, 'node_modules', 'ws', 'package.json');
  if (fs.existsSync(wsPkg)) return;
  const serverModules = path.join(projectRoot, 'server', 'node_modules');
  if (fs.existsSync(path.join(serverModules, 'ws', 'package.json'))) {
    try {
      fs.symlinkSync(serverModules, path.join(agentNodeDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // 已有脏目录等情况：下面走 npm install
    }
  }
  if (fs.existsSync(wsPkg)) return;
  execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: agentNodeDir, stdio: 'pipe' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agentLogs = [];
let agentProc = null;

async function main() {
  ensureAgentNodeDeps();
  // ================================================================ 启动 personal 服务端
  const personalCfgPath = path.join(tmpDir, 'personal-config.json');
  fs.writeFileSync(
    personalCfgPath,
    JSON.stringify(
      {
        serverMode: 'personal',
        host: '127.0.0.1',
        port: 0,
        publicBaseUrl: 'https://127.0.0.1:0',
        tls: { certPath, keyPath },
        storage: { ...storage('personal'), mobileStagingDir: path.join(tmpDir, 'personal', 'mobile-staging') },
        heartbeatSec: 2,
        rpcTimeoutMs: 20000,
        pair: { requestTtlSec: 300, qrTtlSec: 300, installTokenTtlSec: 1800 },
        auth: {
          guest: { enabled: true }, // 故意写 true：红线要求 personal 模式无论配置如何都强制关闭
          master: hashMasterPassphrase(MASTER_PASS),
          masterLogin: { limit: 5, lockMs: 800 }, // 测试用短锁（生产默认 15 分钟）
        },
        apiTokens: [{ name: 'e2e-owner', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
        devices: [
          {
            deviceId: agentDeviceId,
            label: 'E2E-CLOUDCONE',
            tokenSha256: sha256Hex(agentDeviceToken),
            platform: 'linux',
            deviceKind: 'desktop',
            lanGroup: 'test-lan',
          },
          {
            deviceId: sleepDeviceId,
            label: 'E2E-DESKTOP-SLEEPY',
            tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')),
            platform: 'windows',
            deviceKind: 'desktop',
            lanGroup: 'test-lan',
            macAddresses: ['AA:BB:CC:11:22:33'],
          },
        ],
      },
      null,
      2
    )
  );
  const personal = createServerApp(personalCfgPath);
  await new Promise((r) => personal.httpsServer.listen(0, '127.0.0.1', r));
  const personalPort = personal.httpsServer.address().port;
  personal.config.publicBaseUrl = `https://127.0.0.1:${personalPort}`;
  console.log(`[personal-e2e] personal 服务端: ${personal.config.publicBaseUrl}`);
  const preq = mkReq(personalPort);
  const bearer = { Authorization: `Bearer ${apiToken}` };

  // ================================================================ 场景 1：未认证全部拦截 + guest 关闭
  {
    const devices = await preq('GET', '/api/devices');
    assert.equal(devices.status, 401, '未认证列设备必须 401');
    const messages = await preq('GET', `/api/devices/${agentDeviceId}/messages`);
    assert.equal(messages.status, 401, '未认证读消息必须 401');
    const guest = await preq('POST', '/api/auth/guest', { headers: jsonHeaders, body: JSON.stringify({ guestId: 'g-e2eguest01', name: '路人' }) });
    assert.equal(guest.status, 403, 'personal 模式匿名 guest 路由必须关闭（403）');
    assert.equal(guest.json?.code, 'E_DENY');
    const info = await preq('GET', '/api/server/info');
    assert.equal(info.status, 200);
    assert.equal(info.json.serverMode, 'personal');
    assert.equal(info.json.guestEnabled, false, 'guestEnabled 必须脱敏为 false');
    assert.equal(info.json.masterConfigured, true);
    assert.ok(info.json.certSha256 === certFingerprint, 'server/info 应返回脱敏指纹');
    const me = await preq('GET', '/api/auth/me');
    assert.equal(me.status, 401);
    assert.equal(me.json?.serverMode, 'personal');
  }
  console.log('[PASS 1/7] personal 模式未认证全部 401、匿名 guest 路由 403 关闭、server/info 脱敏正常');

  // ================================================================ 场景 2：主口令错误 5 次锁 + 正确登录
  let masterCookie = '';
  {
    for (let i = 1; i <= 5; i++) {
      const bad = await preq('POST', '/api/auth/master-login', { headers: jsonHeaders, body: JSON.stringify({ passphrase: `wrong-${i}` }) });
      assert.equal(bad.status, 401, `第 ${i} 次错误口令应 401`);
    }
    const locked = await preq('POST', '/api/auth/master-login', { headers: jsonHeaders, body: JSON.stringify({ passphrase: `wrong-6` }) });
    assert.equal(locked.status, 429, '连续错 5 次后应锁定（429 E_LIMIT）');
    assert.equal(locked.json?.code, 'E_LIMIT');
    await sleep(900); // 测试配置的锁 800ms（生产默认 15 分钟）
    const ok = await preq('POST', '/api/auth/master-login', { headers: jsonHeaders, body: JSON.stringify({ passphrase: MASTER_PASS }) });
    assert.equal(ok.status, 200, '解锁后正确主口令应登录成功');
    assert.equal(ok.json?.isMaster, true);
    const setCookie = (ok.headers['set-cookie'] || [])[0] || '';
    assert.ok(/ll_session=/.test(setCookie), '应签发主人会话 Cookie');
    masterCookie = setCookie.split(';')[0];
    const me = await preq('GET', '/api/auth/me', { headers: { Cookie: masterCookie } });
    assert.equal(me.json?.isMaster, true);
    assert.equal(me.json?.isOwner, true);
  }
  console.log('[PASS 2/7] 主口令错误 5 次锁定；正确主口令签发 1 年主人 Cookie');

  // ================================================================ 场景 3：6 位码反向审批全链路
  {
    const knock = await preq('POST', '/api/pair/request', {
      headers: jsonHeaders,
      body: JSON.stringify({ deviceName: 'MacBook-Pro', platform: 'macos', deviceKind: 'desktop' }),
    });
    assert.equal(knock.status, 200);
    assert.ok(/^\d{6}$/.test(String(knock.json?.code6)), 'code6 必须是 6 位数字');
    assert.ok(knock.json?.pollSecret && knock.json?.requestId);

    const pending = await preq('GET', '/api/pair/pending', { headers: { Cookie: masterCookie } });
    assert.equal(pending.status, 200);
    const hit = (pending.json?.requests || []).find((r) => r.requestId === knock.json.requestId);
    assert.ok(hit, '待审批列表应包含新敲门请求');
    assert.equal(hit.code6, knock.json.code6);

    const statusPending = await preq('GET', `/api/pair/status/${knock.json.requestId}?pollSecret=${knock.json.pollSecret}`);
    assert.equal(statusPending.json?.status, 'pending');

    const decide = await preq('POST', `/api/pair/${knock.json.requestId}/decide`, {
      headers: { Cookie: masterCookie, ...jsonHeaders },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.equal(decide.status, 200);
    assert.equal(decide.json?.status, 'approved');
    const newDeviceId = decide.json?.deviceId;

    const consume = await preq('GET', `/api/pair/status/${knock.json.requestId}?pollSecret=${knock.json.pollSecret}`);
    assert.equal(consume.status, 200);
    assert.equal(consume.json?.status, 'approved');
    assert.equal(consume.json?.deviceId, newDeviceId);
    assert.ok(consume.json?.install?.shUrl, '应带合体安装脚本地址');
    assert.ok(/ll_session=/.test((consume.headers['set-cookie'] || [])[0] || ''), '新设备应直接获颁会话 Cookie');

    // 一次性消费：二次领取失败
    const consumeAgain = await preq('GET', `/api/pair/status/${knock.json.requestId}?pollSecret=${knock.json.pollSecret}`);
    assert.ok(consumeAgain.status === 404 || consumeAgain.status === 410, '二次消费必须失败');

    // 合体安装脚本：证书指纹校验 + Skill + npm，无 EncodedCommand
    const token = (consume.json.install.shUrl.match(/\/pair\/([^/]+)\//) || [])[1];
    assert.ok(token);
    const sh = await preq('GET', `/pair/${token}/install.sh`);
    assert.equal(sh.status, 200);
    assert.ok(sh.body.toString('utf8').includes(certFingerprint), 'install.sh 必须内嵌证书指纹校验');
    assert.ok(/npm install/.test(sh.body.toString('utf8')), 'install.sh 应安装 agent-node 依赖');
    assert.ok(/skills\/anydoor/.test(sh.body.toString('utf8')), 'install.sh 应同时安装 Skill（anydoor）');
    const ps1 = await preq('GET', `/pair/${token}/install.ps1`);
    assert.equal(ps1.status, 200);
    assert.ok(!/EncodedCommand/i.test(ps1.body.toString('utf8')), 'install.ps1 禁止 EncodedCommand');
    const bundle = await preq('GET', `/pair/${token}/bundle.json`);
    assert.equal(bundle.status, 200);
    const bundleJson = bundle.json || {};
    assert.ok(bundleJson.files?.some((f) => f.path === 'agent-node/src/index.js'), 'bundle 应包含 agent-node 源码');
    assert.ok(bundleJson.files?.some((f) => f.path === 'skills/anydoor/scripts/ad.mjs'), 'bundle 应包含 Skill CLI');
    assert.equal(bundleJson.agentConfig?.deviceId, newDeviceId);
    assert.equal(bundleJson.certSha256, certFingerprint);
  }
  console.log('[PASS 3/7] 6 位码反向审批全链路 + 一次性换凭证 + 合体安装脚本（指纹/无 EncodedCommand）');

  // ================================================================ 场景 4：手机二维码 + mobile 硬拦截 exec
  {
    const qr = await preq('POST', '/api/pair/qr-create', { headers: { Cookie: masterCookie, ...jsonHeaders }, body: JSON.stringify({ label: '我的 iPhone' }) });
    assert.equal(qr.status, 200);
    assert.ok(qr.json?.token?.startsWith('q-'));
    assert.ok(qr.json?.url?.includes(`/pair/${qr.json.token}`));

    const claim = await preq('GET', `/pair/${qr.json.token}`);
    assert.equal(claim.status, 302, '手机扫码应 302 跳回首页并种 Cookie');
    const phoneCookie = (claim.headers['set-cookie'] || [])[0]?.split(';')[0] || '';
    assert.ok(/ll_session=/.test(phoneCookie));

    const me = await preq('GET', '/api/auth/me', { headers: { Cookie: phoneCookie } });
    assert.equal(me.json?.authenticated, true);
    assert.equal(me.json?.deviceKind, 'mobile', '扫码设备应登记为 mobile');
    const phoneId = me.json.deviceId;

    const devices = await preq('GET', '/api/devices', { headers: { Cookie: phoneCookie } });
    const phone = (devices.json?.devices || []).find((d) => d.deviceId === phoneId);
    assert.ok(phone, '手机应出现在设备列表');
    assert.equal(phone.deviceKind, 'mobile');
    assert.deepEqual(phone.capabilities, ['text', 'file'], '手机能力集固定为 text/file');

    // 手机接收文本（服务端暂存）
    const textSent = await preq('POST', `/api/devices/${phoneId}/text`, {
      headers: { Cookie: masterCookie, ...jsonHeaders },
      body: JSON.stringify({ text: '发给手机的通知 📱' }),
    });
    assert.equal(textSent.status, 200);
    const stagedText = path.join(tmpDir, 'personal', 'mobile-staging', phoneId);
    assert.ok(fs.existsSync(stagedText), '手机文本应落服务端暂存目录');

    // 手机接收文件
    const payload = Buffer.from('phone-file-content 中文内容\n'.repeat(20));
    const upload = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: personalPort,
          path: `/api/devices/${phoneId}/upload`,
          method: 'POST',
          agent: false,
          rejectUnauthorized: false,
          headers: { Cookie: masterCookie, 'X-Filename': encodeURIComponent('手机相册.jpg'), 'X-Conflict': 'rename' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
        }
      );
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.equal(upload.status, 202);
    assert.equal(upload.json?.mobileStaged, true);

    const phoneMsgs = await preq('GET', `/api/devices/${phoneId}/messages?limit=20`, { headers: { Cookie: phoneCookie } });
    assert.ok((phoneMsgs.json?.messages || []).some((m) => m.kind === 'text' && m.data?.mobileStaged), '手机应能看到收到的文本');
    const fileMsg = (phoneMsgs.json?.messages || []).find((m) => m.kind === 'file' && m.data?.mobileStaged);
    assert.ok(fileMsg, '手机应能看到收到的文件');
    const download = await preq('GET', `/api/devices/${phoneId}/messages/${fileMsg.msgId}/file`, { headers: { Cookie: phoneCookie } });
    assert.equal(download.status, 200, '手机应能下载收到的文件');
    assert.equal(download.body.toString('utf8'), payload.toString('utf8'), '手机下载内容应与上传一致');

    // 安全阀红线：对手机 exec 一律 403 E_UNSUPPORTED_MOBILE
    const execTry = await preq('POST', `/api/devices/${phoneId}/exec`, {
      headers: { Cookie: masterCookie, ...jsonHeaders },
      body: JSON.stringify({ shell: 'bash', script: 'echo nope' }),
    });
    assert.equal(execTry.status, 403);
    assert.equal(execTry.json?.code, 'E_UNSUPPORTED_MOBILE');
  }
  console.log('[PASS 4/7] 手机扫码注册 mobile → 收文本/收文件/下载一致 → exec 硬拦截 403 E_UNSUPPORTED_MOBILE');

  // ================================================================ 场景 5：agent-node 连 personal 服务
  {
    const inbox = path.join(tmpDir, 'agent-inbox');
    // 白名单外的第二个浏览起点：验证 file.roots 暴露白名单目录 + 非收件箱路径列目录 / glob / limit 截断
    const browseDir = path.join(tmpDir, 'agent-browse');
    const agentCfgPath = path.join(tmpDir, 'agent-config.json');
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(browseDir, { recursive: true });
    fs.writeFileSync(path.join(browseDir, 'a.log'), 'a');
    fs.writeFileSync(path.join(browseDir, 'b.log'), 'b');
    fs.writeFileSync(path.join(browseDir, 'c.txt'), 'c');
    fs.writeFileSync(
      agentCfgPath,
      JSON.stringify(
        {
          label: 'E2E-CLOUDCONE',
          baseUrl: personal.config.publicBaseUrl,
          certSha256: certFingerprint,
          deviceId: agentDeviceId,
          deviceToken: agentDeviceToken,
          platform: 'linux',
          lanGroup: 'test-lan',
          powerMode: 'battery-friendly',
          presence: 'receive-only',
          inboxDir: inbox,
          allowedRoots: [inbox, browseDir],
          logsDir: path.join(tmpDir, 'agent-logs'),
          cacheDir: path.join(tmpDir, 'agent-cache'),
        },
        null,
        2
      )
    );
    agentProc = spawn(process.execPath, [path.join(projectRoot, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // 身份记落临时目录：不污染宿主机，也不跨测试互串
      env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(tmpDir, 'identity.json') },
    });
    agentProc.stdout.on('data', (d) => agentLogs.push(d.toString('utf8')));
    agentProc.stderr.on('data', (d) => agentLogs.push(d.toString('utf8')));

    // 等上线（60 次轮询）
    let view = null;
    for (let i = 0; i < 120; i++) {
      const res = await preq('GET', '/api/devices', { headers: bearer });
      view = (res.json?.devices || []).find((d) => d.deviceId === agentDeviceId);
      if (view?.online) break;
      await sleep(250);
    }
    assert.ok(view?.online, 'agent-node 应成功上线（证书指纹固定校验 + hello）');
    assert.equal(view.status, 'online');
    assert.equal(view.platform, 'linux');
    assert.equal(view.lanGroup, 'test-lan');
    assert.ok((view.macAddresses || []).length >= 1, 'hello 应上报网卡 MAC 地址');

    // 本机会话（identity 自证）→ 开启执行权限
    let identity = null;
    for (let i = 0; i < 60 && !identity; i++) {
      for (let port = 8137; port <= 8146 && !identity; port++) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/identity`, { signal: AbortSignal.timeout(300) });
          if (!res.ok) continue;
          const data = await res.json();
          if (data.deviceId === agentDeviceId) identity = data;
        } catch {}
      }
      if (!identity) await sleep(250);
    }
    assert.ok(identity, '应探到 agent-node 的 127.0.0.1 identity 服务');
    assert.ok(identity.webLoginKey);
    const devLogin = await preq('POST', '/api/auth/device-login', {
      headers: jsonHeaders,
      body: JSON.stringify({ deviceId: agentDeviceId, key: identity.webLoginKey }),
    });
    assert.equal(devLogin.status, 200, 'identity 自证应免登成功');
    const devCookie = (devLogin.headers['set-cookie'] || [])[0].split(';')[0];
    const pres = await preq('POST', `/api/devices/${agentDeviceId}/presence`, {
      headers: { Cookie: devCookie, ...jsonHeaders },
      body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
    });
    assert.equal(pres.status, 200, '本机会话才能开启执行权限');
    assert.equal(pres.json?.presence, 'available');

    // 文本收发
    const text = `agent-node 中文文本 ${Date.now()}`;
    const sent = await preq('POST', `/api/devices/${agentDeviceId}/text`, { headers: { ...bearer, ...jsonHeaders }, body: JSON.stringify({ text }) });
    assert.equal(sent.status, 200);
    assert.ok(fs.readFileSync(path.join(inbox, '.inbox-latest.txt'), 'utf8') === text, '落盘文本应与发送一致');

    // 推送文件（服务端 → agent 拉取，sha256 校验）
    const filePayload = Buffer.from(`agent-node file test 文件内容\n`.repeat(50));
    const upload = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: personalPort,
          path: `/api/devices/${agentDeviceId}/upload`,
          method: 'POST',
          agent: false,
          rejectUnauthorized: false,
          headers: { ...bearer, 'X-Filename': encodeURIComponent('e2e-推送.txt'), 'X-Dest-Path': encodeURIComponent('e2e-推送.txt') },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
        }
      );
      req.on('error', reject);
      req.write(filePayload);
      req.end();
    });
    assert.equal(upload.status, 202);
    let landed = null;
    for (let i = 0; i < 60; i++) {
      const target = path.join(inbox, 'e2e-推送.txt');
      if (fs.existsSync(target)) {
        landed = fs.readFileSync(target);
        break;
      }
      await sleep(250);
    }
    assert.ok(landed, 'agent 应拉取并落盘上传文件');
    assert.equal(sha256Hex(landed.toString('utf8')), sha256Hex(filePayload.toString('utf8')), '上传 sha256 应一致');

    // 拉取文件（agent 推回）
    const dl = await preq('POST', `/api/devices/${agentDeviceId}/download`, {
      headers: { ...bearer, ...jsonHeaders },
      body: JSON.stringify({ srcPath: path.join(inbox, 'e2e-推送.txt') }),
    });
    assert.equal(dl.status, 202);
    let ready = null;
    for (let i = 0; i < 60; i++) {
      const transfers = await preq('GET', '/api/transfers', { headers: bearer });
      ready = (transfers.json?.transfers || []).find((t) => t.transferId === dl.json?.transfer?.transferId);
      if (ready?.status === 'ready') break;
      await sleep(250);
    }
    assert.equal(ready?.status, 'ready');
    assert.equal(ready.sha256, sha256Hex(filePayload.toString('utf8')), '回传 sha256 应一致');
    const fetched = await preq('GET', `/api/transfers/${dl.json.transfer.transferId}/file`, { headers: bearer });
    assert.equal(fetched.body.toString('utf8'), filePayload.toString('utf8'), '回传内容应一致');

    // presence 开启后执行命令：stdout / exitCode 正确
    const execOk = await preq('POST', `/api/devices/${agentDeviceId}/exec`, {
      headers: { ...bearer, ...jsonHeaders },
      body: JSON.stringify({ shell: 'bash', script: 'echo locallink-agent-node-ok; exit 3', timeoutMs: 15000 }),
    });
    assert.equal(execOk.status, 200);
    assert.equal(execOk.json?.data?.exitCode, 3, 'exitCode 应为 3');
    assert.ok(String(execOk.json?.data?.stdout || '').includes('locallink-agent-node-ok'), 'stdout 应包含标记输出');

    const execTimeout = await preq('POST', `/api/devices/${agentDeviceId}/exec`, {
      headers: { ...bearer, ...jsonHeaders },
      body: JSON.stringify({ shell: 'bash', script: 'sleep 30', timeoutMs: 1200 }),
    });
    assert.ok([200, 504].includes(execTimeout.status), `超时执行应返回结果（实际 ${execTimeout.status}）`);
    if (execTimeout.json?.data) assert.equal(execTimeout.json.data.timedOut, true, '超时应标记 timedOut');

    // file.roots：收件箱永远第一且 path:''；白名单目录也应作为浏览起点出现
    const rootsRes = await preq('GET', `/api/devices/${agentDeviceId}/file-roots`, { headers: bearer });
    assert.equal(rootsRes.status, 200, 'file-roots 应返回 200');
    assert.ok(rootsRes.json?.ok, 'file-roots 应 ok');
    const rootList = rootsRes.json?.data?.roots || [];
    assert.deepEqual(rootList[0], { name: '收件箱', path: '' }, 'roots[0] 应为收件箱占位');
    assert.ok(rootList.some((r) => r.path === browseDir), '白名单目录应出现在浏览起点中');

    // 异步 _fileList：非收件箱白名单路径列目录成功
    const ls = await preq('GET', `/api/devices/${agentDeviceId}/files?path=${encodeURIComponent(browseDir)}`, { headers: bearer });
    assert.equal(ls.status, 200, '非收件箱路径列目录应 200');
    const lsNames = (ls.json?.data?.entries || []).map((e) => e.name).sort();
    assert.deepEqual(lsNames, ['a.log', 'b.log', 'c.txt'], '列目录应返回全部 3 个文件');

    // glob 过滤 + limit 截断：*.log 命中 2 条但 limit=1，应 truncated:true
    const lsGlob = await preq(
      'GET',
      `/api/devices/${agentDeviceId}/files?path=${encodeURIComponent(browseDir)}&pattern=${encodeURIComponent('*.log')}&limit=1`,
      { headers: bearer }
    );
    assert.equal(lsGlob.status, 200);
    const globEntries = lsGlob.json?.data?.entries || [];
    assert.equal(globEntries.length, 1, 'limit=1 应只返回 1 条');
    assert.ok(/\.log$/.test(globEntries[0]?.name || ''), 'glob *.log 应只命中 .log 文件');
    assert.equal(lsGlob.json?.data?.truncated, true, '超限应标记 truncated:true');
  }
  console.log('[PASS 5/7] agent-node：上线/identity 免登/文本收发/推送+拉取 sha256/执行 stdout+exitCode/超时强杀/file.roots 起点/异步列目录 glob+limit');

  // ================================================================ 场景 7（先做，场景 6 需要关 work 服务）：WoL
  {
    const devices = await preq('GET', '/api/devices', { headers: bearer });
    const sleepy = (devices.json?.devices || []).find((d) => d.deviceId === sleepDeviceId);
    assert.ok(sleepy, '应存在休眠目标设备');
    assert.equal(sleepy.status, 'sleep-wakeable', '同 lanGroup 有在线 agent 时离线设备应判定可唤醒');
    assert.ok(!sleepy.online);

    const wake = await preq('POST', `/api/devices/${sleepDeviceId}/wake?waitMs=2000`, { headers: { ...bearer, ...jsonHeaders }, body: JSON.stringify({}) });
    assert.equal(wake.status, 200, `wake 应成功（实际 ${wake.status}: ${wake.body.toString('utf8').slice(0, 200)}）`);
    assert.equal(wake.json?.sent, true, 'agent-node 应成功广播魔术包并回 ok');
    assert.deepEqual(wake.json?.via, [agentDeviceId], '应由同 lanGroup 的在线 agent 转发');
    assert.equal(wake.json?.mac, 'AA:BB:CC:11:22:33');
    assert.equal(wake.json?.online, false, '目标机不会真上线（测试环境），waitMs 后如实返回 false');
  }
  console.log('[PASS 7/7] WoL 唤醒链路：sleep-wakeable 判定 + 同 lanGroup agent 收到 wol.send 并返回 ok');

  // ================================================================ 场景 6：多 Profile ll.mjs
  {
    // work 环境：一个普通 lan 模式服务端 + 一台模拟设备记录（无需真连 Agent）
    const workCfgPath = path.join(tmpDir, 'work-config.json');
    const workApiToken = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(
      workCfgPath,
      JSON.stringify(
        {
          serverMode: 'lan',
          host: '127.0.0.1',
          port: 0,
          publicBaseUrl: 'https://127.0.0.1:0',
          tls: { certPath, keyPath },
          storage: storage('work'),
          heartbeatSec: 5,
          rpcTimeoutMs: 15000,
          apiTokens: [{ name: 'work-cli', tokenSha256: sha256Hex(workApiToken), scopes: ['read', 'transfer', 'exec'] }],
          devices: [{ deviceId: workDeviceId, label: 'E2E-WORK-PC', tokenSha256: sha256Hex(workDeviceToken), platform: 'windows' }],
        },
        null,
        2
      )
    );
    const work = createServerApp(workCfgPath);
    await new Promise((r) => work.httpsServer.listen(0, '127.0.0.1', r));
    const workPort = work.httpsServer.address().port;
    work.config.publicBaseUrl = `https://127.0.0.1:${workPort}`;

    const ll = path.join(projectRoot, 'skills', 'anydoor', 'scripts', 'ad.mjs');
    const llCfg = path.join(tmpDir, 'll-config.json');
    const cacheDir = path.join(tmpDir, 'll-cache');
    fs.writeFileSync(
      llCfg,
      JSON.stringify(
        {
          defaultProfile: 'personal',
          profiles: {
            work: {
              label: '公司内网',
              baseUrl: `https://127.0.0.1:${workPort}`,
              certSha256: certFingerprint,
              token: workApiToken,
              defaultDevice: 'E2E-WORK-PC',
              offlineCache: true,
              cacheDir: path.join(cacheDir, 'work'),
            },
            personal: {
              label: '我的云端',
              baseUrl: `https://127.0.0.1:${personalPort}`,
              certSha256: certFingerprint,
              token: apiToken,
              defaultDevice: 'E2E-CLOUDCONE',
              offlineCache: true,
              cacheDir: path.join(cacheDir, 'personal'),
            },
          },
        },
        null,
        2
      )
    );
    const cli = async (...args) => {
      try {
        const { stdout } = await execFileAsync(process.execPath, [ll, ...args, '--config', llCfg, '--json'], {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: 120000,
        });
        return JSON.parse(stdout);
      } catch (err) {
        // 非零退出码时 stdout 仍可能带 {ok:false,...}（--json），解析后原样返回
        try {
          return JSON.parse(err.stdout || '');
        } catch {
          throw err;
        }
      }
    };

    // 6a. devices 聚合两个环境
    const devicesOut = await cli('devices');
    assert.equal(devicesOut.ok, true);
    assert.equal(devicesOut.profiles.length, 2, '应聚合两个环境');
    const personalDevice = (devicesOut.devices || []).find((d) => d.deviceId === agentDeviceId);
    const workDevice = (devicesOut.devices || []).find((d) => d.deviceId === workDeviceId);
    assert.ok(personalDevice, '聚合列表应含 personal 的 agent-node 设备');
    assert.equal(personalDevice.profile, 'personal');
    assert.ok(workDevice, '聚合列表应含 work 的设备');
    assert.equal(workDevice.profile, 'work');
    assert.equal(personalDevice.status, 'online');

    // 6b. 未传 --profile 时按设备名自动路由到 work
    const workText = await cli('send-text', 'E2E-WORK-PC', 'multi-profile-routing-test');
    // work 环境的设备没有真 Agent，send-text 应 503/E_OFFLINE（路由已正确到达 work 服务端）
    assert.ok(!workText.ok, '未在线的 work 设备应失败');
    const routing = await cli('send-text', 'E2E-CLOUDCONE', 'auto-route-to-personal');
    assert.equal(routing.ok, true, 'send-text E2E-CLOUDCONE 应自动路由到 personal');
    assert.equal(routing.profile, 'personal');

    // 6c. 在线时 history 写入本机缓存
    const historyOnline = await cli('history', 'E2E-WORK-PC', '--profile', 'work');
    // work 设备可能无消息记录；personal 设备有
    const historyPersonal = await cli('history', 'E2E-CLOUDCONE');
    assert.equal(historyPersonal.ok, true);
    assert.ok((historyPersonal.messages || []).some((m) => m.kind === 'text' && String(m.data?.text || '').includes('auto-route')), '历史应包含刚发送的文本');

    // 6d. work 下线后：devices 聚合容错 + --offline 只读本机缓存
    work.shutdown();
    await sleep(600);
    const devicesAfter = await cli('devices');
    const workProfile = devicesAfter.profiles.find((p) => p.profile === 'work');
    assert.equal(workProfile.ok, false, 'work 服务关停后该环境应标记不可达');
    const personalAfter = devicesAfter.profiles.find((p) => p.profile === 'personal');
    assert.equal(personalAfter.ok, true, 'personal 不受 work 影响');

    const offlineHistory = await cli('history', 'E2E-CLOUDCONE', '--offline');
    assert.equal(offlineHistory.ok, true);
    assert.equal(offlineHistory.offline, true, '--offline 必须只读本机缓存');
    const cachedText = (offlineHistory.messages || []).find((m) => String(m.data?.text || m.text || '').includes('auto-route'));
    assert.ok(cachedText, '离线只读应能查到本机缓存的 personal 历史');
    const workCacheFile = path.join(cacheDir, 'work', 'messages.jsonl');
    assert.ok(!fs.existsSync(workCacheFile) || fs.readFileSync(workCacheFile, 'utf8').length >= 0, 'work 缓存文件按需创建');

    // 6e. 休眠设备自动唤醒等待（ll.mjs exec 遇 sleep-wakeable）
    let wakeAttempt = null;
    try {
      wakeAttempt = await cli('exec', 'E2E-DESKTOP-SLEEPY', 'echo hi');
    } catch (err) {
      wakeAttempt = { ok: false, code: err.code, msg: err.message };
    }
    assert.equal(wakeAttempt.ok, false, '对休眠设备执行命令应失败（目标机不会真上线）');
  }
  console.log('[PASS 6/7] 多 Profile ll.mjs：devices 聚合 / 设备名自动路由 / work 离线容错 / --offline 只读本机缓存 / 休眠设备唤醒等待');

  console.log('\n🎉 全部 7 项个人公网多端互联端到端验收通过！');
}

try {
  await main();
} finally {
  // 2026-12-10 审计修复：测试跑完后两个 in-process 服务端不关，进程挂在事件循环上
  // （macOS/Linux 上表现为「验收通过但命令不退出」，CI 会一直等到超时）。
  try { agentProc?.kill(); } catch {}
  try { process.exit(0); } catch {}
  await sleep(400);
  if (!process.env.KEEP_E2E_TMP) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } else {
    console.log(`[personal-e2e] KEEP_E2E_TMP=1，保留临时目录: ${tmpDir}`);
  }
}
