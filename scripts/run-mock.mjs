#!/usr/bin/env node
/**
 * LocalLink 一键本地 Mock / 演示环境（零依赖，只需 Node 22 + 已编译的 Agent）
 *
 * 目标：在一台**没有内网、没有中心服务器**的机器上，把「服务端 + 被控端 Agent 自连」
 * 完整跑起来，浏览器打开就能看到真实的三栏工作台原型——不是静态假数据，
 * 而是真 Web 服务 + 真 WSS 自连 + 真文件/文本收发。
 *
 * 用法：
 *   node scripts/run-mock.mjs                # 服务端 + Agent 全链路，自动开浏览器
 *   node scripts/run-mock.mjs --no-agent     # 只起服务端（只有访客视角，设备列表为空）
 *   node scripts/run-mock.mjs --port 8200    # 换端口
 *   node scripts/run-mock.mjs --fresh        # 重建证书与配置（凭证会轮换）
 *   node scripts/run-mock.mjs --no-open      # 不自动开浏览器
 *   node scripts/run-mock.mjs --bare        # 初始状态：只有服务端、0 台设备、不播种数据
 *   node scripts/run-mock.mjs --reset       # 清空演示数据后重新播种（设备保持在线）
 *   node scripts/run-mock.mjs --fresh       # 重建证书与配置（凭证轮换，等于重装）
 *
 * 产物全部落在 <项目根>/tmp/mock/，不污染仓库（该目录已被 .gitignore 忽略）。
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MOCK_DIR = path.join(ROOT, 'tmp', 'mock');
const CERT_DIR = path.join(MOCK_DIR, 'certs');
const AGENT_DIR = path.join(MOCK_DIR, 'agent');
const CONFIG_PATH = path.join(MOCK_DIR, 'config.json');
const AGENT_CONFIG_PATH = path.join(AGENT_DIR, 'config.json');
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'server.js');
const AGENT_EXE = path.join(ROOT, 'agent', 'bin', 'LocalLinkAgent.exe');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const flagValue = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const PORT = Number(flagValue('--port', process.env.LOCALLINK_PORT || 8100));
const BARE = has('--bare'); // 初始状态：只有服务端，0 台设备，不播种（看「还没有设备 + 添加设备」）
const WITH_AGENT = !BARE && !has('--no-agent');
const OPEN_BROWSER = !has('--no-open');
const FRESH = has('--fresh'); // 重建证书与配置（凭证轮换）
const RESET = has('--reset') || BARE; // 清空演示数据（消息/传输/收件箱）后重新开始
const BASE_URL = `https://127.0.0.1:${PORT}`;
const WITH_SEED = !has('--no-seed');
// 两台模拟设备：固定 deviceId 让每次演示的设备名/数据稳定可复现
const EXTRA_DEVICES = [
  // presence: 让演示里有第二台「允许远程」的设备（否则只有本机能开 available，演示看不到跨设备执行）
  { deviceId: 'demo-workstation-0001', label: '演示工作站', token: 'mock-extra-token-workstation', presence: 'available' },
  { deviceId: 'demo-laptop-0002', label: '演示笔记本', token: 'mock-extra-token-laptop', presence: 'receive-only' },
];

const log = (msg) => console.log(`[mock] ${msg}`);
const warn = (msg) => console.warn(`[mock] ${msg}`);
const die = (msg, hint) => {
  console.error(`[mock] ✗ ${msg}`);
  if (hint) console.error(`       ${hint}`);
  process.exit(1);
};

// ---------------------------------------------------------------- 环境自检

if (Number.isNaN(PORT) || PORT < 1 || PORT > 65535) die(`端口不合法: ${argv.join(' ')}`);
if (!fs.existsSync(SERVER_ENTRY)) die(`找不到服务端入口: ${SERVER_ENTRY}`);
if (!fs.existsSync(path.join(ROOT, 'server', 'node_modules', 'express'))) {
  die('server/node_modules 缺失', '先在 server/ 下执行: npm install --registry=https://registry.npmmirror.com');
}

// ---------------------------------------------------------------- openssl 定位

function findOpenssl() {
  const exe = process.platform === 'win32' ? 'openssl.exe' : 'openssl';
  const probe = spawnSync(exe, ['version'], { encoding: 'utf8' });
  if (probe.status === 0) return exe;
  if (process.platform === 'win32') {
    const candidates = [
      'C:/Program Files/Git/usr/bin/openssl.exe',
      'C:/Program Files/Git/mingw64/bin/openssl.exe',
      'C:/Program Files (x86)/Git/usr/bin/openssl.exe',
    ];
    for (const c of candidates) if (fs.existsSync(c)) return c;
  }
  return null;
}

function runOpenssl(openssl, args) {
  // 注意：直接 spawn（不经过 bash），所以 -subj "/CN=..." 不会被 MSYS 路径转换污染
  if (!openssl) opensslBin = openssl = findOpenssl();
  if (!openssl) {
    die('未找到 openssl（指纹计算需要）', 'Windows 上装 Git for Windows 即自带');
  }
  const r = spawnSync(openssl, args, { encoding: 'utf8' });
  if (r.status !== 0) {
    die(`openssl 执行失败: openssl ${args.join(' ')}`, (r.stderr || r.stdout || '').trim());
  }
  return r.stdout;
}

function certFingerprint(certPath) {
  const out = runOpenssl(opensslBin, ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256']);
  return out.split('=').pop().replace(/:/g, '').trim().toLowerCase();
}

// ---------------------------------------------------------------- 证书

let opensslBin = null;

function ensureCerts() {
  const crt = path.join(CERT_DIR, 'server.crt');
  const key = path.join(CERT_DIR, 'server.key');
  const caCrt = path.join(CERT_DIR, 'ca.crt');
  const caKey = path.join(CERT_DIR, 'ca.key');

  if (FRESH) fs.rmSync(CERT_DIR, { recursive: true, force: true });
  if (fs.existsSync(crt) && fs.existsSync(key) && fs.existsSync(caKey)) {
    log(`复用已有证书: ${CERT_DIR}`);
    return;
  }

  opensslBin = findOpenssl();
  if (!opensslBin) {
    die(
      '未找到 openssl，无法生成自签名证书',
      'Windows 上装 Git for Windows 即自带（C:/Program Files/Git/usr/bin/openssl.exe）'
    );
  }
  fs.mkdirSync(CERT_DIR, { recursive: true });

  // 关键修复：原 gen-certs.sh 只判断 ca.key 是否存在就跳过整段，
  // 一旦上次在生成 ca.crt 时中断，就会永远缺 CA。这里按文件分别判断。
  if (!fs.existsSync(caKey)) {
    log('生成 Root CA 私钥（4096 位）');
    runOpenssl(opensslBin, ['genrsa', '-out', caKey, '4096']);
  }
  if (!fs.existsSync(caCrt)) {
    log('生成 Root CA 证书（10 年）');
    runOpenssl(opensslBin, [
      'req', '-x509', '-new', '-nodes', '-key', caKey, '-sha256', '-days', '3650',
      '-subj', '/CN=LocalLink Demo Root CA', '-out', caCrt,
    ]);
  }

  log('生成服务端证书（SAN=127.0.0.1 + localhost）');
  const srvKey = path.join(CERT_DIR, 'server.key');
  const csr = path.join(CERT_DIR, 'server.csr');
  const ext = path.join(CERT_DIR, 'server.ext');
  runOpenssl(opensslBin, ['genrsa', '-out', srvKey, '2048']);
  runOpenssl(opensslBin, [
    'req', '-new', '-key', srvKey, '-subj', '/CN=127.0.0.1', '-out', csr,
  ]);
  fs.writeFileSync(
    ext,
    [
      'authorityKeyIdentifier=keyid,issuer',
      'basicConstraints=CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectAltName = IP:127.0.0.1, DNS:localhost',
    ].join('\n'),
    'utf8'
  );
  runOpenssl(opensslBin, [
    'x509', '-req', '-in', csr, '-CA', caCrt, '-CAkey', caKey, '-CAcreateserial',
    '-out', crt, '-days', '825', '-sha256', '-extfile', ext,
  ]);
  fs.rmSync(csr, { force: true });
  fs.rmSync(ext, { force: true });
  log(`证书就绪: ${CERT_DIR}`);
}

// ---------------------------------------------------------------- 配置

function sha256Hex(v) {
  return crypto.createHash('sha256').update(v, 'utf8').digest('hex');
}

function ensureConfig() {
  if (!FRESH && fs.existsSync(CONFIG_PATH)) {
    const existing = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (existing.devices?.[0]?.deviceId && existing.__demoDeviceToken) {
      // 老配置可能没有模拟设备：补齐（不改既有 deviceId/证书，避免凭证轮换）
      if (!Array.isArray(existing.__demoExtras) || !existing.__demoExtras.length) {
        existing.__demoExtras = EXTRA_DEVICES.map((d) => ({ deviceId: d.deviceId, label: d.label, token: d.token }));
        existing.devices = [
          ...(existing.devices || []),
          ...EXTRA_DEVICES.filter((d) => !(existing.devices || []).some((x) => x.deviceId === d.deviceId)).map((d) => ({
            deviceId: d.deviceId,
            label: d.label,
            tokenSha256: sha256Hex(d.token),
          })),
        ];
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(existing, null, 2) + '\n', 'utf8');
        log('已为旧配置补齐两台模拟设备');
      }
      log(`复用已有配置: ${CONFIG_PATH}`);
      return existing;
    }
  }

  const deviceId = crypto.randomUUID();
  const deviceToken = crypto.randomBytes(32).toString('hex');
  const apiToken = crypto.randomBytes(32).toString('hex');

  // 明文 token 只存在本 demo 配置里（服务端只存哈希），Agent 需要它来自证身份
  const config = {
    host: '127.0.0.1',
    port: PORT,
    publicBaseUrl: BASE_URL,
    tls: { certPath: './certs/server.crt', keyPath: './certs/server.key' },
    storage: {
      stagingDir: './data/staging',
      logsDir: './logs',
      historyFile: './data/transfers.jsonl',
      messagesFile: './data/messages.jsonl',
      maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
      stagingRetentionHours: 24,
    },
    heartbeatSec: 15,
    rpcTimeoutMs: 15000,
    transferTokenTtlSec: 1800,
    auth: {
      deviceLogin: { enabled: true, scopes: ['read', 'transfer', 'exec', 'admin'] },
      guest: {
        enabled: true, allowRead: false, ratePerMinute: 20,
        maxFileBytes: 209715200, dailyBytes: 2147483648,
      },
    },
    apiTokens: [{ name: 'cli-demo', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [
      { deviceId, label: 'MOCK-DEMO', tokenSha256: sha256Hex(deviceToken) },
      // 两台模拟设备（agent-node 进程）演示「我的设备网」多设备切换
      ...EXTRA_DEVICES.map((d) => ({ deviceId: d.deviceId, label: d.label, tokenSha256: sha256Hex(d.token) })),
    ],
    // demo 专用：模拟设备的明文 token（Agent 需要自证身份）
    __demoExtras: EXTRA_DEVICES.map((d) => ({ deviceId: d.deviceId, label: d.label, token: d.token })),
    // demo 专用字段：方便脚本把明文凭证交给 Agent 与 CLI（真实部署不会这样存）
    __demoDeviceToken: deviceToken,
    __demoApiToken: apiToken,
  };

  fs.mkdirSync(MOCK_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  log(`已生成配置: ${CONFIG_PATH}`);
  return config;
}

function ensureAgentConfig(config) {
  fs.mkdirSync(path.join(AGENT_DIR, 'inbox'), { recursive: true });
  fs.mkdirSync(path.join(AGENT_DIR, 'logs'), { recursive: true });
  const fp = certFingerprint(path.join(CERT_DIR, 'server.crt'));
  const agentCfg = {
    serverWssUrl: `wss://127.0.0.1:${PORT}/agent`,
    deviceId: config.devices[0].deviceId,
    deviceToken: config.__demoDeviceToken,
    pinnedCertSha256: [fp],
    inboxDir: path.join(AGENT_DIR, 'inbox').replace(/\\/g, '/'),
    allowedRoots: [path.join(AGENT_DIR, 'inbox').replace(/\\/g, '/')],
    logsDir: path.join(AGENT_DIR, 'logs').replace(/\\/g, '/'),
    maxConcurrentTransfers: 3,
  };
  if (FRESH || !fs.existsSync(AGENT_CONFIG_PATH)) {
    fs.writeFileSync(AGENT_CONFIG_PATH, JSON.stringify(agentCfg, null, 2) + '\n', 'utf8');
    log(`已生成 Agent 配置: ${AGENT_CONFIG_PATH}`);
  } else {
    const cur = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'));
    cur.serverWssUrl = agentCfg.serverWssUrl;
    cur.deviceId = agentCfg.deviceId;
    cur.deviceToken = agentCfg.deviceToken;
    cur.pinnedCertSha256 = agentCfg.pinnedCertSha256;
    fs.writeFileSync(AGENT_CONFIG_PATH, JSON.stringify(cur, null, 2) + '\n', 'utf8');
  }
}

// ---------------------------------------------------------------- 探测是否已有服务

// 自签名证书在演示环境里是预期行为，用 https 模块显式放行（等价于只对本次探测放开校验，
// 且不改全局 NODE_TLS_REJECT_UNAUTHORIZED，避免污染子进程之外的行为）
function requestJson(pathname, headers = {}, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = https.request(
      { host: '127.0.0.1', port: PORT, path: pathname, headers, rejectUnauthorized: false, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function healthOk() {
  const j = await requestJson('/api/health');
  return j?.ok === true;
}

// ---------------------------------------------------------------- 主流程

const children = [];
let shuttingDown = false;

function openBrowser(url) {
  const cmd =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref();
  } catch { /* 打不开就算了，URL 已经打印 */ }
}

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`正在退出（${reason}）…`);
  for (const c of children) {
    try {
      if (process.platform === 'win32') {
        // 按 PID 结束自己起的子进程树（禁止按进程名批量杀 node）
        spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        c.kill('SIGTERM');
      }
    } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 600);
}

async function main() {
  log(`项目根: ${ROOT}`);
  log(`演示目录: ${MOCK_DIR}`);

  const already = await healthOk();
  if (already && !FRESH) {
    log(`检测到 ${BASE_URL} 已有 LocalLink 服务在跑 → 直接复用`);
    if (WITH_AGENT) warn('复用模式下不会重复拉起 Agent；如需完整演示请先停掉旧进程再运行本脚本');
    printBanner(`https://127.0.0.1:${PORT}`);
    if (OPEN_BROWSER) openBrowser(`https://127.0.0.1:${PORT}`);
    return;
  }

  if (RESET) {
    for (const rel of ['data', 'agent/inbox', 'dev-0', 'dev-1']) {
      fs.rmSync(path.join(MOCK_DIR, rel), { recursive: true, force: true });
    }
    log('已清空演示数据（消息/传输/收件箱），本次为「首次使用」状态');
  }
  ensureCerts();
  const config = ensureConfig();
  ensureAgentConfig(config);

  log(`启动服务端 (port ${PORT})`);
  const server = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, LOCALLINK_CONFIG: CONFIG_PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  const serverLog = [];
  const pipe = (d) => {
    const s = d.toString('utf8');
    serverLog.push(s);
    if (serverLog.length > 200) serverLog.shift();
    process.stdout.write(s.replace(/^/gm, '  | '));
  };
  server.stdout.on('data', pipe);
  server.stderr.on('data', pipe);
  server.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[mock] ✗ 服务端异常退出 (code ${code})`);
      shutdown('server exited');
    }
  });

  const deadline = Date.now() + 20000;
  let up = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    if (await healthOk()) { up = true; break; }
    if (shuttingDown) return;
  }
  if (!up) {
    die(`服务端 20s 内未就绪，日志:\n${serverLog.join('')}`, `检查端口 ${PORT} 是否被占用`);
  }
  log('服务端就绪 ✓');

  if (WITH_AGENT) {
    if (!fs.existsSync(AGENT_EXE)) {
      warn('agent/bin/LocalLinkAgent.exe 不存在 → 跳过 Agent（页面将只有访客视角）');
      warn('先编译: powershell -ExecutionPolicy Bypass -File .\\agent\\build.ps1');
    } else {
      log(`启动被控端 Agent（--console）`);
      const agent = spawn(AGENT_EXE, ['--console', '--config', AGENT_CONFIG_PATH, '--mutex', `LocalLinkMock-${PORT}`], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
        // 演示环境的身份记也落在 tmp/mock 里，不碰宿主机 ProgramData
        env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(MOCK_DIR, 'identity.json') },
      });
      children.push(agent);
      const agentLog = [];
      const pipeA = (d) => {
        const s = d.toString('utf8');
        agentLog.push(s);
        if (agentLog.length > 300) agentLog.shift();
      };
      agent.stdout.on('data', pipeA);
      agent.stderr.on('data', pipeA);
      agent.on('exit', (code) => {
        if (!shuttingDown) warn(`Agent 退出 (code ${code}) — 页面将显示设备离线`);
      });

      // 等 Agent 上线（服务端 /api/devices 显示 online:true）
      const devDeadline = Date.now() + 15000;
      let online = false;
      while (Date.now() < devDeadline) {
        await new Promise((r) => setTimeout(r, 500));
        const j = await requestJson('/api/devices', { Authorization: `Bearer ${config.__demoApiToken}` });
        if (j?.devices?.some((d) => d.online)) { online = true; break; }
      }
      if (online) log('被控端已自连上线 ✓');
      else {
        warn('Agent 15s 内未上线，最近日志：');
        console.warn(agentLog.join('').replace(/^/gm, '  | '));
      }
    }
  }

  // 两台模拟设备（agent-node 进程）：让「我的设备网」有多台设备可切
  if (WITH_AGENT && fs.existsSync(path.join(ROOT, 'agent-node', 'src', 'index.js'))) {
    const extras = config.__demoExtras || [];
    const fp = certFingerprint(path.join(CERT_DIR, 'server.crt'));
    for (let i = 0; i < extras.length; i++) {
      const ex = extras[i];
      // 旧配置里的 __demoExtras 可能没有 presence 字段：以脚本内的常量定义为准
      const preset = EXTRA_DEVICES.find((d) => d.deviceId === ex.deviceId);
      const presence = (preset && preset.presence) || ex.presence || 'receive-only';
      const dir = path.join(MOCK_DIR, `dev-${i}`, 'inbox');
      fs.mkdirSync(dir, { recursive: true });
      // 给模拟设备预置几个文件，文件列表视图才有内容
      fs.mkdirSync(path.join(dir, 'documents'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'documents', '说明.txt'), `这是「${ex.label}」收件箱里的示例文件。\n`, 'utf8');
      const cfgPath = path.join(MOCK_DIR, `dev-${i}.json`);
      fs.writeFileSync(
        cfgPath,
        JSON.stringify(
          {
            serverWssUrl: `wss://127.0.0.1:${PORT}/agent`,
            deviceId: ex.deviceId,
            deviceToken: ex.token,
            pinnedCertSha256: [fp],
            inboxDir: dir.replace(/\\/g, '/'),
            allowedRoots: [dir.replace(/\\/g, '/')],
            logsDir: path.join(MOCK_DIR, `dev-${i}`, 'logs').replace(/\\/g, '/'),
            maxConcurrentTransfers: 2,
            // Agent 启动时的接单状态（演示：工作站=允许远程，笔记本=可收发）
            presence,
          },
          null,
          2
        )
      );
      const proc = spawn(process.execPath, [path.join(ROOT, 'agent-node', 'src', 'index.js'), '--config', cfgPath], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(MOCK_DIR, 'identity-agent-node.json') },
      });
      children.push(proc);
      proc.stdout.on('data', () => {});
      proc.stderr.on('data', () => {});
      proc.on('exit', (code) => {
        if (!shuttingDown) warn(`模拟设备 ${ex.label} 退出 (code ${code})`);
      });
    }
    // 等它们上线
    const exDeadline = Date.now() + 12000;
    while (Date.now() < exDeadline) {
      await new Promise((r) => setTimeout(r, 400));
      const j = await requestJson('/api/devices', { Authorization: `Bearer ${config.__demoApiToken}` });
      const onlineIds = new Set((j?.devices || []).filter((d) => d.online).map((d) => d.deviceId));
      if (extras.length && extras.every((e) => onlineIds.has(e.deviceId))) break;
    }
    const check = await requestJson('/api/devices', { Authorization: `Bearer ${config.__demoApiToken}` });
    const onlineCount = (check?.devices || []).filter((d) => d.online).length;
    log(`模拟设备就绪：共 ${onlineCount} 台在线`);
  }

  // 演示数据播种（文本/文件/命令/收缩箱目录），可用 --no-seed 跳过
  if (WITH_SEED && WITH_AGENT) {
    log('播种演示数据（双向文本 + 文件 + 命令）…');
    await new Promise((resolve) => {
      const seeder = spawn(process.execPath, [path.join(ROOT, 'scripts', 'seed-mock.mjs'), '--port', String(PORT)], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const pipeS = (d) => process.stdout.write(d.toString('utf8').replace(/^/gm, '  | '));
      seeder.stdout.on('data', pipeS);
      seeder.stderr.on('data', pipeS);
      seeder.on('exit', () => resolve());
      seeder.on('error', () => resolve());
    });
  }

  printBanner(BASE_URL);
  if (OPEN_BROWSER) openBrowser(BASE_URL);
}

function printBanner(url) {
  const line = '─'.repeat(64);
  console.log(`\n${line}`);
  console.log(`  LocalLink Mock 演示环境已启动`);
  console.log(`  网页工作台 : ${url}`);
  console.log(`  API Token  : 见 ${path.relative(ROOT, CONFIG_PATH)} 的 __demoApiToken`);
  console.log(`  收件箱     : ${path.relative(ROOT, path.join(AGENT_DIR, 'inbox'))}`);
  if (!WITH_AGENT) console.log(`  初始状态   : 没有设备上线（页面为访客视角 + 「添加设备」空态）`);
  console.log(`  提示       : 要恢复完整演示数据 → 重启时加 --reset；要全新凭证 → 加 --fresh`);
  console.log(`  按 Ctrl+C 退出并清理子进程`);
  console.log(`${line}\n`);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((e) => {
  console.error('[mock] ✗ 未捕获异常:', e);
  shutdown('fatal');
});
