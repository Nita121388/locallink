#!/usr/bin/env node
/**
 * 本地个人模式演示（脱离公网看真实 UI）
 *
 * 只依赖 openssl + server/node_modules，全部产物落在项目根 tmp/（不写系统临时目录）：
 *   tmp/demo-personal/certs        自签 Root CA + 服务端证书
 *   tmp/demo-personal/config.json  personal 模式服务端配置（主口令：demo-passphrase）
 *   tmp/demo-personal/agent.json   agent-node 配置（设备 #1 = 本机）
 *
 * 用法：
 *   node scripts/run-personal-demo.mjs            # 起服务端 + 本机 Agent + 自动开浏览器
 *   node scripts/run-personal-demo.mjs --fresh    # 重建证书与配置
 *   node scripts/run-personal-demo.mjs --no-agent # 只看门禁页 / 工作台（无本机设备）
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServerApp } from '../server/src/server.js';
import { sha256Hex, hashMasterPassphrase } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const demoDir = path.join(root, 'tmp', 'demo-personal');
const args = process.argv.slice(2);
const fresh = args.includes('--fresh');
const noAgent = args.includes('--no-agent');
const MASTER = 'demo-passphrase';

if (fresh) fs.rmSync(demoDir, { recursive: true, force: true });
fs.mkdirSync(demoDir, { recursive: true });

// 先清理上次残留的演示 Agent（否则 8137-8146 身份端口会被占满）
/** 清理上次演示残留的 Agent：只按本演示记录的 pid 文件杀，绝不按进程名批量杀 node */
function killStaleAgents() {
  const pidFile = path.join(demoDir, 'agent.pid');
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (!pid || pid === process.pid) return;
  try {
    process.kill(pid);
    console.log('[demo] 已清理上次残留的 Agent pid=' + pid);
  } catch {
    // 进程已退出
  }
  try { fs.rmSync(pidFile, { force: true }); } catch {}
}
killStaleAgents();

// ---------------------------------------------------------------- 证书
const certDir = path.join(demoDir, 'certs');
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
if (!fs.existsSync(certPath)) {
  fs.mkdirSync(certDir, { recursive: true });
  const cnf = path.join(certDir, 'openssl.cnf');
  fs.writeFileSync(
    cnf,
    [
      '[req]',
      'distinguished_name = req_dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '',
      '[req_dn]',
      'CN = 127.0.0.1',
      '',
      '[v3_req]',
      'subjectAltName = IP:127.0.0.1, DNS:localhost',
      '',
    ].join('\n'),
    'ascii'
  );
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '365', '-config', cnf],
    { stdio: 'pipe' }
  );
}
const fingerprint = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

// ---------------------------------------------------------------- 配置
const credPath = path.join(demoDir, 'cred.json');
let cred = null;
if (!fresh && fs.existsSync(credPath)) {
  try {
    cred = JSON.parse(fs.readFileSync(credPath, 'utf8'));
  } catch {
    cred = null;
  }
}
const deviceId = cred?.deviceId || crypto.randomUUID();
const deviceToken = cred?.deviceToken || crypto.randomBytes(32).toString('hex');
const apiToken = cred?.apiToken || crypto.randomBytes(32).toString('hex');
fs.writeFileSync(credPath, JSON.stringify({ deviceId, deviceToken, apiToken }, null, 2), { mode: 0o600 });
const inbox = path.join(demoDir, 'inbox');
const cfgPath = path.join(demoDir, 'config.json');

if (!fs.existsSync(cfgPath) || fresh) {
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        serverMode: 'personal',
        host: '127.0.0.1',
        port: 0,
        publicBaseUrl: 'https://127.0.0.1:0',
        tls: { certPath, keyPath },
        storage: {
          stagingDir: path.join(demoDir, 'staging'),
          logsDir: path.join(demoDir, 'logs'),
          historyFile: path.join(demoDir, 'transfers.jsonl'),
          messagesFile: path.join(demoDir, 'messages.jsonl'),
          mobileStagingDir: path.join(demoDir, 'mobile-staging'),
        },
        heartbeatSec: 10,
        rpcTimeoutMs: 20000,
        auth: { guest: { enabled: false }, master: hashMasterPassphrase(MASTER) },
        apiTokens: [{ name: 'demo-owner', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
        devices: [
          {
            deviceId,
            label: '本机演示设备',
            tokenSha256: sha256Hex(deviceToken),
            platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
            deviceKind: 'desktop',
          },
        ],
      },
      null,
      2
    )
  );
}

// ---------------------------------------------------------------- 启动
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const base = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = base;

console.log('==============================================================');
console.log(' 任意门 AnyDoor · 本地个人模式演示');
console.log(` 地址        : ${base}`);
console.log(` 主口令      : ${MASTER}`);
console.log(` 证书指纹    : ${fingerprint.slice(0, 24)}…`);
console.log(' 页面流程    : 门禁页 → 主口令登录 或 6 位码敲门 → 工作台');
console.log(' 提示        : 浏览器会提示自签证书，点「继续访问」即可');
console.log('==============================================================');

// ---------------------------------------------------------------- 演示种子数据
// 让界面一打开就有内容可看：多平台设备 + 各类消息（文本/文件/命令/图片/手机）
async function seedDemoData() {
  // 只在首次启动注入，避免每次重启都重复一遍（--fresh 会重建目录，自然重灌）
  const seededFlag = path.join(demoDir, '.seeded');
  if (fs.existsSync(seededFlag)) {
    console.log('[demo] 已有种子数据，跳过注入（--fresh 可重建）');
    return;
  }
  fs.writeFileSync(seededFlag, String(Date.now()));
  const cfg = srv.config;
  const apiAudit = srv.audit;
  const add = (label, patch) => {
    if (cfg.devices.some((d) => d.label === label)) return cfg.devices.find((d) => d.label === label);
    const entry = {
      deviceId: crypto.randomUUID(),
      label,
      tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')),
      ...patch,
    };
    cfg.devices.push(entry);
    return entry;
  };

  const mac = add('MacBook-Pro', { platform: 'macos', deviceKind: 'desktop', lanGroup: 'home', powerMode: 'always-on' });
  const win = add('家里台式机', {
    platform: 'windows',
    deviceKind: 'desktop',
    lanGroup: 'home',
    powerMode: 'wol-sleep',
    macAddresses: ['AA:BB:CC:11:22:33'],
  });
  const phone = add('我的 iPhone', { platform: 'mobile', deviceKind: 'mobile', capabilities: ['text', 'file'] });
  srv.auth._persistConfig?.();

  const messages = srv.messageStore;
  const push = (deviceId, patch) => {
    const rec = messages.add({ deviceId, actor: 'owner:demo', ...patch });
    return rec;
  };
  const now = Date.now();
  const ago = (min) => now - min * 60_000;

  const me = { id: 'owner:master', kind: 'user', name: '我', avatar: { emoji: '🧑', bg: '#e2e8f0' }, trust: 'verified' };
  const peer = (dev) => ({ id: `device:${dev.deviceId}`, kind: 'device', name: dev.label, avatar: { emoji: '🖥️', bg: '#e2e8f0' }, trust: 'device' });

  // 与 MacBook 的对话
  push(mac.deviceId, { kind: 'text', direction: 'outbound', sender: me, visibility: 'public', status: 'done', ts: ago(42), data: { text: '晚上把新配置传上去，先看下容器状态。' } });
  push(mac.deviceId, {
    kind: 'exec',
    direction: 'outbound',
    sender: me,
    visibility: 'public',
    status: 'done',
    ts: ago(41),
    data: {
      shell: 'zsh',
      script: 'docker ps --format "table {{.Names}}	{{.Status}}"',
      exitCode: 0,
      durationMs: 142,
      stdout: 'NAMES               STATUS\nlocallink-server    Up 14 days\ncaddy-proxy         Up 14 days\npostgres-personal   Up 14 days',
      stderr: '',
    },
  });
  push(mac.deviceId, { kind: 'file', direction: 'inbound', sender: peer(mac), visibility: 'public', status: 'done', ts: ago(38), data: { filename: 'caddy-backup-1204.conf', size: 4300, transferDirection: 'download', transferStatus: 'ready', isDemo: true } });
  push(mac.deviceId, { kind: 'text', direction: 'inbound', sender: peer(mac), visibility: 'public', status: 'done', ts: ago(30), data: { text: '配置已更新，缓存也清过了 ✅' } });

  // 与家里台式机
  push(win.deviceId, { kind: 'file', direction: 'inbound', sender: peer(win), visibility: 'public', status: 'done', ts: ago(120), data: { filename: '家庭相册备份清单.xlsx', size: 131072, transferDirection: 'download', transferStatus: 'ready', isDemo: true } });
  push(win.deviceId, {
    kind: 'exec',
    direction: 'outbound',
    sender: me,
    visibility: 'public',
    status: 'error',
    ts: ago(115),
    data: { shell: 'powershell', script: 'Get-Volume | Select DriveLetter,SizeRemaining', exitCode: 1, durationMs: 210, stdout: '', stderr: '该设备当前为「仅收发」，未开启允许远程执行。' },
  });
  push(win.deviceId, { kind: 'text', direction: 'inbound', sender: peer(win), visibility: 'public', status: 'done', ts: ago(110), data: { text: '我这边风扇有点响，晚点再看盘。' } });

  // 与手机
  push(phone.deviceId, { kind: 'text', direction: 'inbound', sender: peer(phone), visibility: 'public', status: 'done', ts: ago(75), data: { text: '刚拍了客厅尺寸草图，传到电脑里啦。' } });
  push(phone.deviceId, { kind: 'file', direction: 'inbound', sender: peer(phone), visibility: 'public', status: 'done', ts: ago(74), data: { filename: '客厅尺寸草图.jpg', size: 1887436, transferDirection: 'download', transferStatus: 'ready', isDemo: true } });
  push(phone.deviceId, { kind: 'text', direction: 'outbound', sender: me, visibility: 'public', status: 'done', ts: ago(70), data: { text: '收到，清晰得很 👍' } });

  // 与 cloudcone（本机 Agent 那台）
  const cloud = cfg.devices.find((d) => d.label === '本机演示设备') || cfg.devices[0];
  if (cloud) {
    push(cloud.deviceId, { kind: 'text', direction: 'outbound', sender: me, visibility: 'public', status: 'done', ts: ago(20), data: { text: '帮我看看磁盘还剩多少。' } });
    push(cloud.deviceId, {
      kind: 'exec',
      direction: 'outbound',
      sender: me,
      visibility: 'public',
      status: 'done',
      ts: ago(19),
      data: { shell: 'bash', script: 'df -h /', exitCode: 0, durationMs: 38, stdout: 'Filesystem      Size  Used Avail Use% Mounted on\n/dev/vda1        40G  5.5G   32G  15% /', stderr: '' },
    });
  }
  apiAudit?.write?.({ action: 'demo.seeded', devices: cfg.devices.length });
  console.log('[demo] 已注入演示数据：' + cfg.devices.length + ' 台设备');
}

if (!args.includes('--no-seed')) {
  try {
    await seedDemoData();
  } catch (err) {
    console.warn('[demo] 种子数据注入失败（不影响使用）:', err.message);
  }
}

// ---------------------------------------------------------------- 本机 Agent（设备 #1）
let agentProc = null;
if (!noAgent) {
  const agentCfgPath = path.join(demoDir, 'agent.json');
  fs.writeFileSync(
    agentCfgPath,
    JSON.stringify(
      {
        label: '本机演示设备',
        baseUrl: base,
        certSha256: fingerprint,
        deviceId,
        deviceToken,
        platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
        lanGroup: 'demo',
        powerMode: 'battery-friendly',
        presence: 'receive-only',
        inboxDir: inbox,
        allowedRoots: [inbox],
        logsDir: path.join(demoDir, 'agent-logs'),
        cacheDir: path.join(demoDir, 'cache'),
      },
      null,
      2
    )
  );
  agentProc = spawn(process.execPath, [path.join(root, 'agent-node', 'src', 'index.js'), '--config', agentCfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try { fs.writeFileSync(path.join(demoDir, 'agent.pid'), String(agentProc.pid)); } catch {}
  agentProc.stdout.on('data', (d) => process.stdout.write(`[agent] ${d}`));
  agentProc.stderr.on('data', (d) => process.stderr.write(`[agent] ${d}`));
}

// 自动打开浏览器
const openCmd =
  process.platform === 'win32' ? ['cmd', ['/c', 'start', '', base]] : process.platform === 'darwin' ? ['open', [base]] : ['xdg-open', [base]];
try {
  const child = spawn(openCmd[0], openCmd[1], { stdio: 'ignore', detached: true });
  child.unref();
} catch {
  // 打开失败不影响服务
}

const shutdown = () => {
  try {
    agentProc?.kill();
  } catch {}
  try {
    srv.shutdown();
  } catch {}
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
