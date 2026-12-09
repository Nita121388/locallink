import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 被控端自动更新（2026-12-09）：只验「检测 + 校验 + 不误替换」这一段。
 *
 * 三种服务端回应：
 *   1. 同版本          → 记「已是最新」，不下载；
 *   2. 更高版本但哈希错 → 下载后发现 SHA-256 不符，丢弃，exe 不动；
 *   3. 更低版本        → 不降级，不下载。
 *
 * 真正的「停服务→替换→起服务→失败回滚」只在服务模式发生，那一段由安装包现场验证。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const agentExe = path.join(projectRoot, 'agent', 'bin', 'AnyDoorAgent.exe');
const manifestPath = path.join(projectRoot, 'agent', 'bin', 'agent-manifest.json');

if (!fs.existsSync(agentExe) || !fs.existsSync(manifestPath)) {
  if (process.platform === 'win32') assert.fail(`缺少构建产物：${agentExe}（先运行 powershell -File .\\agent\\build.ps1）`);
  console.log(`[skip] 需要 Windows 编译产物，当前平台 ${process.platform} 跳过。`);
  process.exit(0);
}

const built = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^﻿/, ''));
const currentVersion = built.version; // 0.1.0.0
const exeSha = crypto.createHash('sha256').update(fs.readFileSync(agentExe)).digest('hex');

const root = path.join(projectRoot, 'tmp', `selfupdate-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
const certDir = path.join(root, 'certs');
fs.mkdirSync(certDir, { recursive: true });

// 自签证书
const certPath = path.join(certDir, 'server.crt');
const keyPath = path.join(certDir, 'server.key');
const cnfPath = path.join(certDir, 'openssl.cnf');
fs.writeFileSync(cnfPath, `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1\n`, 'ascii');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });
const fp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

const bump = (v, delta) => {
  const parts = v.split('.').map(Number);
  parts[parts.length - 1] += delta;
  return parts.join('.');
};

const scenarios = [
  { name: 'same-version', manifest: () => ({ ok: true, version: currentVersion, sha256: exeSha, size: fs.statSync(agentExe).size, url: '/agent/exe' }), expectLog: /已是最新/, expectDownload: false },
  { name: 'bad-sha', manifest: () => ({ ok: true, version: bump(currentVersion, 1), sha256: 'deadbeef'.repeat(8), size: fs.statSync(agentExe).size, url: '/agent/exe' }), expectLog: /SHA-256 校验失败/, expectDownload: true },
  { name: 'downgrade', manifest: () => ({ ok: true, version: '0.0.9.0', sha256: exeSha, size: fs.statSync(agentExe).size, url: '/agent/exe' }), expectLog: /已是最新/, expectDownload: false },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  [OK] ${label}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${label}${detail ? ' -- ' + detail : ''}`);
  }
};

const exeShaBefore = exeSha;

for (const sc of scenarios) {
  const dir = path.join(root, sc.name);
  fs.mkdirSync(dir, { recursive: true });
  const logsDir = path.join(dir, 'logs');
  const inboxDir = path.join(dir, 'inbox');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(inboxDir, { recursive: true });

  let downloads = 0;
  const srv = https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, (req, res) => {
    if (req.url === '/agent/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(sc.manifest()));
    }
    if (req.url === '/agent/exe') {
      downloads++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(fs.readFileSync(agentExe));
    }
    res.writeHead(404).end('nope');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const cfgPath = path.join(dir, 'agent-config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        // WSS 连不上没关系：自动更新只走 /agent/manifest 的 HTTPS，和连接解耦
        serverWssUrl: `wss://127.0.0.1:${port}/agent`,
        deviceId: crypto.randomUUID(),
        deviceToken: crypto.randomBytes(32).toString('hex'),
        pinnedCertSha256: [fp],
        dataDir: dir,
        identityFile: path.join(dir, 'identity.json'),
        autoUpdate: true,
        execEnabled: false,
      },
      null,
      2
    )
  );

  const agent = spawn(agentExe, ['--console', '--config', cfgPath, '--mutex', `SelfUpdate-${sc.name}-${process.pid}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(dir, 'identity.json'), LOCALLINK_UPDATE_TEST: '1', LOCALLINK_IDENTITY_PORTS: '18137' },
  });
  let out = '';
  agent.stdout.on('data', (d) => (out += d.toString()));
  agent.stderr.on('data', (d) => (out += d.toString()));

  let logText = '';
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const files = fs.readdirSync(logsDir).filter((f) => f.endsWith('.log'));
    logText = files.map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('\n');
    if (sc.expectLog.test(logText)) break;
    await sleep(300);
  }
  try {
    agent.kill();
  } catch {}
  await new Promise((r) => srv.close(r));
  await sleep(300);

  check(`[${sc.name}] 日志出现预期结论`, sc.expectLog.test(logText), logText.split('\n').filter(Boolean).slice(-3).join(' | '));
  check(`[${sc.name}] 下载次数符合预期（${sc.expectDownload ? '应该下载' : '不应下载'}）`, sc.expectDownload ? downloads === 1 : downloads === 0, `downloads=${downloads}`);
  const leftover = fs.existsSync(path.join(path.dirname(agentExe), '.update', 'AnyDoorAgent.exe.new'));
  check(`[${sc.name}] 没有留下半成品文件`, !leftover, String(leftover));
}

const exeShaAfter = crypto.createHash('sha256').update(fs.readFileSync(agentExe)).digest('hex');
check('被控端 exe 全程未被替换（控制台模式）', exeShaAfter === exeShaBefore, `${exeShaBefore.slice(0, 12)} -> ${exeShaAfter.slice(0, 12)}`);

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {}
console.log(`\n${fail === 0 ? '🎉' : '❌'} 自动更新检测：${pass} 项通过 / ${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
