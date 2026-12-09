/**
 * 针对性验收（回归）：内网（lan）模式下，访客机器本机跑着「连别的服务器」的 Agent 时，
 * 侧栏的「＋ 本机加入」与「🛡️ 让这台电脑加入」入口必须仍然可见（不能被误判成本机吞掉）。
 *
 * 用法：node tests/guest-entry-check.mjs（需要本机已安装 Playwright 的 chromium；可用 CHROME_PATH 覆盖）
 * 场景来源：2026-12-07 线上问题——浏览器机器装有连个人云端的 Agent，
 * 打开公司内网页时 loopbackDeviceId 被写成外服设备 →「＋ / 🙈」双双消失，访客找不到加入入口。
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..', 'tmp', 'guest-entry-check');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  // 2026-12-10 审计修复：以前写死 Windows 的 playwright 路径，macOS/Linux 直接 ENOENT。
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1255/chrome-win64/chrome.exe'),
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('找不到 Chrome：设置 CHROME_PATH 指向可执行文件');
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
// 测试服务端用自签证书：页面侧已 --ignore-certificate-errors，Node 侧显式跳过验证
const getJson = (url) =>
  new Promise((resolve, reject) => {
    https
      .get(url, { rejectUnauthorized: false }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(d));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });

// --- 证书
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(
  cnfPath,
  ['distinguished_name = dn', 'x509_extensions = v3', 'prompt = no', '', '[dn]', 'CN = 127.0.0.1', '', '[v3]', 'subjectAltName = IP:127.0.0.1', ''].join('\n'),
  'ascii'
);
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

// --- lan 模式服务端：只有一台「别人的」设备
const fakeId = crypto.randomUUID();
const cfg = {
  host: '127.0.0.1',
  port: 0,
  publicBaseUrl: 'https://127.0.0.1:0',
  serverMode: 'lan',
  tls: { certPath, keyPath },
  storage: {
    stagingDir: path.join(root, 'data/staging'),
    logsDir: path.join(root, 'logs'),
    historyFile: path.join(root, 'data/t.jsonl'),
    messagesFile: path.join(root, 'data/m.jsonl'),
    maxFileSizeBytes: 64 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  heartbeatSec: 5,
  rpcTimeoutMs: 20000,
  transferTokenTtlSec: 300,
  apiTokens: [],
  devices: [{ deviceId: fakeId, label: 'OTHER-PC', tokenSha256: sha256Hex('x') }],
  // 内网页「🏠 去我的云端」入口：本机 agent 自己报的已加入网（旧的 config.cloudOrigin 已不再生效）
  cloudOrigin: 'https://config-leak.example.com',
};
const cfgPath = path.join(root, 'server-config.json');
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

// --- 假的本机 Agent 自证服务（只监听 loopback）：模拟「这台机器加入过哪些设备网」。
// 设备网入口的唯一依据就是它的 { profile, baseUrl }，与 config.cloudOrigin 无关。
const CLOUD_ORIGIN = 'https://my-cloud.example.com';
let identityPayload = {
  deviceId: 'OTHER-NET-PC',
  hostname: 'OTHER-NET-PC',
  label: 'OTHER-NET-PC',
  platform: 'windows',
  agentVer: '0.1.0',
  webLoginKey: 'x'.repeat(64),
  profile: 'personal',
  baseUrl: CLOUD_ORIGIN,
};
const fakeIdentity = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ ...identityPayload, identityPort: fakeIdentity.address().port }));
});
await new Promise((r) => fakeIdentity.listen(0, '127.0.0.1', r));
const fakeIdentityPort = fakeIdentity.address().port;

// --- Chromium (CDP)
const profile = path.join(root, 'profile');
const dbgPort = 9341;
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${profile}`,
  '--ignore-certificate-errors',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

let wsUrl = null;
for (let i = 0; i < 80; i++) {
  await sleep(250);
  try {
    const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl;
      break;
    }
  } catch {}
}
if (!wsUrl) {
  console.log('[FAIL] Chromium 启动失败');
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 1;
const pending = new Map();
const errors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'exception');
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  const d = res.result?.exceptionDetails;
  if (d) throw new Error(d.exception?.description || d.text || 'evaluate failed');
  return res.result?.result?.value;
};
const waitFor = async (expression, timeoutMs = 15000, label = '') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(200);
  }
  throw new Error('等待超时: ' + (label || expression));
};

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // 固定探测端口到假自证服务，避免被本机真实在跑的 Agent 干扰（确定性）
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.LOCALLINK_IDENTITY_PORTS = [${fakeIdentityPort}];`,
  });
  await send('Page.navigate', { url: BASE + '/' });
  await waitFor(`!!document.getElementById('auth-badge') && !document.getElementById('auth-badge').classList.contains('hidden')`, 20000, '身份徽标');

  const state = await evaluate(`(() => {
    const q = (id) => document.getElementById(id);
    const visible = (id) => { const n = q(id); return !!n && !n.classList.contains('hidden') && getComputedStyle(n).display !== 'none'; };
    return {
      badge: q('auth-badge').textContent,
      addSelf: !!document.getElementById('btn-add-self'), // R4 侧栏入口合并后该按钮已移除
      guestJoin: visible('btn-guest-join'),
      guestJoinText: q('btn-guest-join')?.textContent || '',
      toggleSelf: visible('btn-toggle-self-visible'),
      envSelect: visible('v2-env-switch') && !!q('v2-env-switch').querySelector('.env-select'),
      envOptions: [...(q('v2-env-switch')?.querySelectorAll('.env-select option') || [])].map((o) => o.value),
      envValue: q('v2-env-switch')?.querySelector('.env-select')?.value || '',
      jumpBtn: !!q('v2-env-switch')?.querySelector('.env-cloud-jump'),
      jumpTitle: q('v2-env-switch')?.querySelector('.env-cloud-jump')?.title || '',
      deviceCount: q('device-count')?.textContent,
    };
  })()`);
  console.log('  state =', JSON.stringify(state));
  check('访客身份（本机 Agent 连的是别的服务器）', /访客/.test(state.badge), state.badge);
  check('旧侧栏 ＋ 已下线（入口合并到底部 CTA）', state.addSelf === false, JSON.stringify(state));
  check('侧栏底部「🛡️ 让这台电脑加入」可见', state.guestJoin && /加入/.test(state.guestJoinText), JSON.stringify(state));
  check('没有伪造本机（🙈 隐藏本机不显示）', !state.toggleSelf, JSON.stringify(state));

  // 点一下 CTA：应弹出安装引导（不是死链）
  await evaluate(`document.getElementById('btn-guest-join').click(); true`);
  await sleep(300);
  const modalOpen = await evaluate(`!document.getElementById('enable-receive-overlay').classList.contains('hidden')`);
  check('点击入口能打开「让这台电脑能收发」引导', modalOpen);
  check(
    '本机只加入过这一个别的网：显示「去 xxx」跳转按钮（地址来自本机 agent 自报）',
    state.jumpBtn && !state.envSelect,
    JSON.stringify(state)
  );
  check(
    'config.cloudOrigin 不再被当成指路牌（不向访客泄露配置里的地址）',
    !state.envOptions.join(',').includes('config-leak.example.com') && !state.jumpTitle.includes('config-leak.example.com') && state.jumpTitle.includes('my-cloud.example.com'),
    JSON.stringify(state)
  );
  const infoJson = await getJson(`${BASE}/api/server/info`).catch(() => ({}));
  check('/api/server/info 不再下发 cloudOrigin', !('cloudOrigin' in infoJson), JSON.stringify(infoJson));

  // 反向场景：本机 Agent 报的就是「当前正在看的这个网」→ 没有别的网可去 → 入口整块隐藏
  identityPayload = { ...identityPayload, baseUrl: BASE, profile: 'work' };
  await send('Page.navigate', { url: BASE + '/' });
  await waitFor(`!!document.getElementById('auth-badge') && !document.getElementById('auth-badge').classList.contains('hidden')`, 20000, '身份徽标（第二次）');
  await sleep(500);
  const second = await evaluate(`(() => {
    const n = document.getElementById('v2-env-switch');
    return { hidden: !n || n.classList.contains('hidden') || getComputedStyle(n).display === 'none', html: n?.innerHTML || '' };
  })()`);
  check('只加入了当前这个网时，设备网入口整块隐藏', second.hidden, JSON.stringify(second));
  check('零 JS 错误', errors.length === 0, errors.join(' | '));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { srv.httpsServer.close(); } catch {}
  try { fakeIdentity.close(); } catch {}
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
