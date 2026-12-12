/**
 * 消息批量聚合组 · 真浏览器验收（任务 12-10-ui-batch-groups）
 * 设计：docs/design/2026-12-10-消息批量聚合组.md §9
 *
 * 覆盖 PRD 验收标准（命令组部分）：
 *   U1 连续 5 条 fast 间隔命令 → 1 个命令组（组头计数 5，折叠态无子卡）
 *   U2 展开 → 5 张原 execCard（重跑/删除等操作在）
 *   U3 间隔超阈值的命令 → 独立卡片，不并入已有组
 *   U4 关闭聚合开关 → 回到逐条渲染（6 张独立卡）
 *   U5 组内单条删除 → 组头计数同步（5 → 4）
 * 文件组/图片组的分组算法由 tests/grouping-test.mjs 纯函数覆盖，
 * 九宫格视觉见 docs/design/2026-12-10-消息批量聚合组-原型.html。
 *
 * 用法：node tests/grouping-ui-check.mjs（需要本机 Chrome，CHROME_PATH 可覆盖）
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'grouping-ui-check');
const SHOT_DIR = path.join(ROOT, 'tmp', 'grouping-ui-check', 'shots');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 子进程句柄（cleanup 声明在文件尾，函数提升可用；任何未捕获异常都不能泄漏 agent/chrome）
let crashed = false;
process.on('uncaughtException', (err) => {
  if (crashed) return;
  crashed = true;
  console.error('未捕获异常：', err);
  try { cleanup(); } catch {}
  process.exit(1);
});
const { createServerApp } = await import(pathToFileURL(path.join(ROOT, 'server/src/server.js')).href);
const { sha256Hex } = await import(pathToFileURL(path.join(ROOT, 'server/src/auth.js')).href);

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

// ---------------- 1. 临时环境（证书 + 服务端 + 1 台本机设备） ----------------
const CERT_DIR = path.join(TMP, 'certs');
const certPath = path.join(CERT_DIR, 'server.crt');
const keyPath = path.join(CERT_DIR, 'server.key');
fs.mkdirSync(CERT_DIR, { recursive: true });
const cnfPath = path.join(CERT_DIR, 'openssl.cnf');
fs.writeFileSync(cnfPath, ['[req]', 'distinguished_name = req_dn', 'x509_extensions = v3_req', 'prompt = no', '', '[req_dn]', 'CN = 127.0.0.1', '', '[v3_req]', 'subjectAltName = IP:127.0.0.1', ''].join('\n'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-config', cnfPath], { stdio: 'pipe' });
const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();

// identity 端口用非默认值，页面加载前用 window.LOCALLINK_IDENTITY_PORTS 覆盖探测，
// 避免与本机真实跑着的 Agent（8137）互相干扰；随机取一个当前确实可绑定的端口
const IDENTITY_PORT = await (async () => {
  const net = await import('node:net');
  for (let i = 0; i < 20; i++) {
    const port = 19000 + Math.floor(Math.random() * 900);
    const ok = await new Promise((resolve) => {
      const srvProbe = net.createServer();
      srvProbe.once('error', () => resolve(false));
      srvProbe.listen(port, '127.0.0.1', () => srvProbe.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('找不到可用的 identity 端口');
})();
const DEVICE_ID = crypto.randomUUID();
const DEVICE_TOKEN = crypto.randomBytes(32).toString('hex');

const serverCfg = {
  host: '127.0.0.1',
  port: 0,
  publicBaseUrl: 'https://127.0.0.1:0',
  tls: { certPath, keyPath },
  storage: {
    stagingDir: path.join(TMP, 'data/staging'),
    logsDir: path.join(TMP, 'logs'),
    historyFile: path.join(TMP, 'data/transfers.jsonl'),
    messagesFile: path.join(TMP, 'data/messages.jsonl'),
    maxFileSizeBytes: 64 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  heartbeatSec: 5,
  rpcTimeoutMs: 20000,
  transferTokenTtlSec: 300,
  devices: [{ deviceId: DEVICE_ID, label: 'BROWSER-PC', tokenSha256: sha256Hex(DEVICE_TOKEN) }],
};
const serverCfgPath = path.join(TMP, 'server-config.json');
fs.writeFileSync(serverCfgPath, JSON.stringify(serverCfg, null, 2));
const srv = createServerApp(serverCfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

// ---------------- 2. agent-node（被控端 + identity 供浏览器免登录） ----------------
const agentCfg = {
  serverWssUrl: `wss://127.0.0.1:${port}/agent`,
  deviceId: DEVICE_ID,
  deviceToken: DEVICE_TOKEN,
  pinnedCertSha256: [certFp],
  inboxDir: path.join(TMP, 'agent-inbox'),
  allowedRoots: [path.join(TMP, 'agent-inbox')],
  logsDir: path.join(TMP, 'agent-logs'),
  maxConcurrentTransfers: 3,
  identityPort: IDENTITY_PORT,
};
const agentCfgPath = path.join(TMP, 'agent.json');
fs.writeFileSync(agentCfgPath, JSON.stringify(agentCfg, null, 2));
const agent = spawn(process.execPath, [path.join(ROOT, 'agent-node/src/index.js'), '--config', agentCfgPath], {
  stdio: ['ignore', 'pipe', 'pipe'],
  // 隔离机器级身份册：绝不能碰本机真实 ~/.anydoor/identity.json（否则会拿旧身份连测试服务器）
  env: {
    ...process.env,
    LOCALLINK_IDENTITY_FILE: path.join(TMP, 'identity.json'),
    ANYDOOR_HOME: path.join(TMP, 'anydoor-home'),
  },
});
const agentErr = [];
agent.stderr.on('data', (b) => agentErr.push(String(b)));
const httpsReq = (method, urlPath) =>
  new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent: false, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
let ready = false;
for (let i = 0; i < 80 && !ready; i++) {
  await sleep(250);
  ready = await httpsReq('GET', '/api/health').then((r) => r.status === 200).catch(() => false);
}
if (!ready) {
  console.error('服务端未就绪');
  process.exit(1);
}
await sleep(2500); // 等 agent 上线

// ---------------- 3. 无头 Chrome（CDP） ----------------
const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  // 兜底：Playwright 装的 chromium（与 grants-ui-check / browser-check 同源）
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe'),
].filter(Boolean);
const CHROME = chromeCandidates.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('找不到 Chrome：设置 CHROME_PATH 指向可执行文件');
  process.exit(1);
}
const cdpPort = 9700 + Math.floor(Math.random() * 200);
const profileDir = path.join(TMP, 'chrome-profile');
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profileDir}`,
  '--ignore-certificate-errors',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore', detached: true }); // detached：按进程组整组 kill，避免渲染子进程泄漏
let wsUrl = null;
for (let i = 0; i < 100 && !wsUrl; i++) {
  await sleep(200);
  try {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) wsUrl = page.webSocketDebuggerUrl;
  } catch {}
}
if (!wsUrl) {
  cleanup();
  throw new Error('Chrome 启动失败');
}
const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 1;
const pending = new Map();
const pageErrors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === 'Runtime.exceptionThrown') pageErrors.push('exception: ' + (msg.params.exceptionDetails?.text || '?'));
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    pageErrors.push('console.error: ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 300));
  }
};
const send = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  const details = res.result?.exceptionDetails;
  if (details) throw new Error(details.exception?.description || details.text || 'evaluate failed');
  return res.result?.result?.value;
};
const waitFor = async (expr, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expr).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
};
await send('Runtime.enable');
await send('Page.enable');
// 页面加载前覆盖 identity 探测端口（只认本测试的 agent）
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.LOCALLINK_IDENTITY_PORTS = [${IDENTITY_PORT}];` });
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
// device-login 依赖 agent 自证服务就绪；agent 起得慢时首次 boot 可能落在 guest，重载重试
let loginMode = '';
for (let attempt = 0; attempt < 3; attempt++) {
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(2200);
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('composer-text')`, 20000);
  loginMode = await evaluate(`fetch('/api/auth/me', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.loginMode).catch(() => '')`);
  if (loginMode === 'device') break;
}
if (loginMode !== 'device') {
  console.error('浏览器未完成本机 device-login（loginMode=' + loginMode + '），无法执行命令');
  cleanup();
  process.exit(1);
}
await evaluate(`(() => { const items = document.querySelectorAll('#device-list .device-item'); if (items.length) items[0].click(); return true; })()`);
await sleep(600);
const devId = await evaluate(`document.querySelector('#device-list .device-item.active')?.dataset.id || ''`);

// ---------------- 4. 用例 ----------------

// 打开「允许远程」，然后连发 5 条命令（间隔远小于 3s 阈值）
console.log('\n[U1] 连续 5 条 fast 间隔命令 → 1 个命令组');
{
  const pres = await evaluate(`fetch('/api/devices/' + encodeURIComponent(${JSON.stringify(devId)}) + '/presence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin', body: JSON.stringify({ mode: 'available', ttlMinutes: 0 })
  }).then(r => r.ok)`);
  await sleep(700);
  for (let i = 1; i <= 5; i++) {
    const ok = await evaluate(`fetch('/api/devices/' + encodeURIComponent(${JSON.stringify(devId)}) + '/exec', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ shell: 'cmd', script: 'echo group-${i}', timeoutMs: 15000 })
    }).then(r => r.ok)`);
    if (!ok) {
      check('命令发送成功（前置）', false, `第 ${i} 条失败`);
      cleanup();
      process.exit(1);
    }
  }

  const okGroup = await waitFor(`document.querySelectorAll('#timeline .msg-group.exec-group').length === 1 && document.querySelector('#timeline .msg-group .group-count')?.textContent === '5'`, 15000);
  const collapsed = await evaluate(`!document.querySelector('#timeline .msg-group .group-items')`);
  const statusText = await evaluate(`document.querySelector('#timeline .msg-group .group-status')?.textContent || ''`);
  check('出现 1 个命令组，组头计数 5', okGroup);
  check('默认折叠（不渲染子卡）', collapsed);
  check(`组头汇总状态展示成功（实际：${statusText}）`, /成功 5|运行中/.test(statusText));
  await shot('u1-group-collapsed');
}

console.log('\n[U2] 展开组 → 5 张原 execCard');
{
  await evaluate(`document.querySelector('#timeline .msg-group .group-head').click()`);
  const expanded = await waitFor(`document.querySelectorAll('#timeline .msg-group .group-items .exec-card').length === 5`, 8000);
  check('展开后 5 张 execCard', expanded);
  const aria = await evaluate(`document.querySelector('#timeline .msg-group .group-head')?.getAttribute('aria-expanded')`);
  check('组头 aria-expanded 同步为 true', aria === 'true');
  await shot('u2-group-expanded');
}

console.log('\n[U3] 间隔超阈值的命令 → 独立卡片，不并入已有组');
{
  await sleep(3600); // 超过 3s 阈值
  await evaluate(`fetch('/api/devices/' + encodeURIComponent(${JSON.stringify(devId)}) + '/exec', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ shell: 'cmd', script: 'echo slow-one', timeoutMs: 15000 })
  }).then(r => r.ok)`);
  const okSlow = await waitFor(`document.querySelectorAll('#timeline .exec-card').length === 6`, 15000);
  const groupCount = await evaluate(`document.querySelector('#timeline .msg-group .group-count')?.textContent`);
  check('新命令显示为独立卡片（共 6 张 execCard：组内 5 展开中 + 1 独立）', okSlow);
  check(`组头计数仍为 5（实际：${groupCount}）`, groupCount === '5');
}

console.log('\n[U4] 关闭聚合开关 → 回到逐条渲染');
{
  await evaluate(`(async () => { document.getElementById('btn-settings').click(); await new Promise(r=>setTimeout(r,300)); document.getElementById('btn-group-msgs').click(); await new Promise(r=>setTimeout(r,200)); document.body.click(); return true; })()`);
  const cards = await waitFor(`document.querySelectorAll('#timeline .exec-row .exec-card').length === 6 && document.querySelectorAll('#timeline .msg-group').length === 0`, 8000);
  check('开关关闭后 6 张独立卡、无组', cards);
  await shot('u4-ungrouped');
  // 开回去
  await evaluate(`(async () => { document.getElementById('btn-settings').click(); await new Promise(r=>setTimeout(r,300)); document.getElementById('btn-group-msgs').click(); await new Promise(r=>setTimeout(r,200)); document.body.click(); return true; })()`);
  const back = await waitFor(`document.querySelectorAll('#timeline .msg-group').length >= 1`, 8000);
  check('重新打开后恢复分组', back);
}

console.log('\n[U5] 组内单条删除 → 组头计数同步（5 → 4）');
{
  // 展开组（若 U4 关掉后重开，折叠记忆丢失，重新点开）
  await evaluate(`(() => { const h = document.querySelector('#timeline .msg-group .group-head'); if (h && h.getAttribute('aria-expanded') !== 'true') h.click(); return true; })()`);
  const okCards = await waitFor(`document.querySelectorAll('#timeline .msg-group .group-items .exec-card').length === 5`, 8000);
  if (!okCards) {
    check('展开组内 5 张卡（前置）', false);
  } else {
    const msgId = await evaluate(`document.querySelector('#timeline .msg-group .group-items .exec-card')?.dataset.msgid || ''`);
    const deleted = await evaluate(`fetch('/api/devices/' + encodeURIComponent(${JSON.stringify(devId)}) + '/messages/' + encodeURIComponent(${JSON.stringify(msgId)}) + '?deleteStaging=0', {
      method: 'DELETE', credentials: 'same-origin'
    }).then(r => r.ok)`);
    const okCount = await waitFor(`document.querySelector('#timeline .msg-group .group-count')?.textContent === '4'`, 15000);
    check('删除一条后组头计数 4', deleted && okCount);
    await shot('u5-after-delete');
  }
}

if (pageErrors.length) console.log('  [页面错误] ' + [...new Set(pageErrors)].join(' | ').slice(0, 400));
if (agentErr.length) console.log('  [agent stderr] ' + agentErr.join('').slice(0, 400));
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
cleanup();
process.exit(fail === 0 ? 0 : 1);

async function shot(name) {
  try {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    if (res.result?.data) fs.writeFileSync(path.join(SHOT_DIR, `${name}.png`), Buffer.from(res.result.data, 'base64'));
  } catch {}
}

function cleanup() {
  try { ws?.close(); } catch {}
  // 整组杀：chrome/agent 各自的子进程（渲染器等）一并退，不留孤儿
  for (const proc of [chrome, agent]) {
    try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
  }
  try { srv.httpsServer.close(); } catch {}
}
