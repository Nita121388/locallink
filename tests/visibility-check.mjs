/**
 * P0 可见性规则验收（设计 §9.1 / §9.3）
 *
 * 规则：静态无权 → 不渲染；状态不满足 → 渲染但禁用并说明原因。
 * 本测试守两个回归点：
 *   1) 非管理员永远看不到「移除设备」（历史 bug：只看 dev.online，点了才 403）
 *   2) 管理员在离线设备上可点、在线设备上禁用且有原因
 *
 * 用法：node tests/visibility-check.mjs（需本机 Chrome/Chromium；CHROME_PATH 可覆盖）
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'tmp', 'visibility-check');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const CHROME =
  process.env.CHROME_PATH ||
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) =>
    fs.existsSync(p)
  ) ||
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe');
if (!fs.existsSync(CHROME)) {
  console.log(`[SKIP] 未找到 Chrome/Chromium: ${CHROME}（可用 CHROME_PATH 指定）`);
  process.exit(0);
}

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. 服务端（lan 模式，两台设备：一台离线、一台在线） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], {
  stdio: 'pipe',
});

const devOffline = crypto.randomUUID();
const devOnline = crypto.randomUUID();
const offToken = crypto.randomBytes(32).toString('hex');
const onToken = crypto.randomBytes(32).toString('hex');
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
    heartbeatSec: 5,
    rpcTimeoutMs: 15000,
    devices: [
      { deviceId: devOffline, label: 'OFFLINE-PC', tokenSha256: sha256Hex(offToken) },
      { deviceId: devOnline, label: 'ONLINE-PC', tokenSha256: sha256Hex(onToken) },
    ],
  })
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

// ---------- 2. agent-node 让 ONLINE-PC 真上线（不需要 Windows Agent） ----------
const agentCfgPath = path.join(root, 'agent.config.json');
fs.writeFileSync(
  agentCfgPath,
  JSON.stringify({
    baseUrl: BASE,
    certSha256: certFp,
    deviceId: devOnline,
    deviceToken: onToken,
    label: 'ONLINE-PC',
    inboxDir: path.join(root, 'inbox'),
    logsDir: path.join(root, 'agent-logs'),
    cacheDir: path.join(root, 'agent-cache'),
    presence: 'receive-only',
    identityPort: 0,
  })
);
const agent = spawn(process.execPath, [path.resolve(__dirname, '../agent-node/src/index.js'), '--config', agentCfgPath], {
  stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, LOCALLINK_IDENTITY_FILE: path.join(root, 'identity.json') },
});
let agentErr = '';
agent.stderr.on('data', (b) => {
  agentErr += b.toString('utf8');
});

let online = false;
for (let i = 0; i < 60 && !online; i++) {
  await sleep(250);
  online = srv.hub.isOnline(devOnline);
}
assert.ok(online, `agent-node 未上线。stderr:\n${agentErr.slice(0, 2000)}`);

// ---------- 3. Chrome + CDP ----------
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-port=9445',
    `--user-data-dir=${path.join(root, 'profile')}`,
    '--ignore-certificate-errors',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ],
  { stdio: 'ignore' }
);

let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) {
  await sleep(250);
  try {
    const list = await (await fetch('http://127.0.0.1:9445/json/list')).json();
    wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl || null;
  } catch {}
}
assert.ok(wsUrl, 'Chromium 启动失败');

const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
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
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description || 'exception');
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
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
const waitFor = async (expression, timeoutMs = 20000, label = '') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(200);
  }
  throw new Error('等待超时: ' + (label || expression));
};

/** 用服务端直接签一个会话，注入 Cookie 再加载页面（绕开门禁 UI，专注本测试要验的 DOM 规则） */
const openAs = async (token) => {
  await send('Network.enable');
  await send('Network.clearBrowserCookies');
  await send('Network.setCookie', { name: 'll_session', value: token, domain: '127.0.0.1', path: '/', secure: true });
  await send('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.querySelectorAll('.device-item').length >= 2`, 25000, '设备列表就绪');
};

const selectDevice = async (deviceId) => {
  await evaluate(`(() => { const n = document.querySelector('.device-item[data-id="${deviceId}"]'); if (n) n.click(); return !!n; })()`);
  await waitFor(`document.querySelector('.device-item[data-id="${deviceId}"]')?.classList.contains('active')`, 5000, '选中设备');
  await sleep(300); // 等 renderWorkspaceHead 落地
};

const btnState = (sel) =>
  evaluate(`(() => {
    const n = document.querySelector('${sel}');
    if (!n) return { exists: false };
    return { exists: true, hidden: n.classList.contains('hidden'), disabled: !!n.disabled, title: n.title || '' };
  })()`);

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // ---------- 场景 A：非管理员（本机主人身份，绑定 OFFLINE-PC）看别人 ----------
  console.log('\n[场景 A] 非管理员 · 选中 ONLINE-PC（别人的设备）');
  await openAs(srv.auth.createDeviceSession(devOffline).token);
  await selectDevice(devOnline);

  const rmNonAdmin = await btnState('#btn-remove-device');
  check('「移除设备」对非管理员不渲染（隐藏）', rmNonAdmin.hidden === true, JSON.stringify(rmNonAdmin));

  const offNonAdmin = await btnState('#btn-presence-off');
  check('「关闭执行」对非管理员不渲染（隐藏）', offNonAdmin.hidden === true, JSON.stringify(offNonAdmin));

  const trustNonAdmin = await btnState('#trust-switch');
  check('「安全/全信任」对非管理员看别人设备时隐藏（仅本机可见）', trustNonAdmin.hidden === true, JSON.stringify(trustNonAdmin));

  // ---------- 场景 B：管理员看离线设备 ----------
  console.log('\n[场景 B] 管理员 · 选中 OFFLINE-PC（离线）');
  await openAs(srv.auth.createAdminSession({}).token);
  await selectDevice(devOffline);

  const rmOffline = await btnState('#btn-remove-device');
  check('「移除设备」对管理员渲染', rmOffline.hidden === false, JSON.stringify(rmOffline));
  check('离线设备上「移除设备」可点', rmOffline.disabled === false, JSON.stringify(rmOffline));
  check('「移除设备」title 说明动作', /登记记录/.test(rmOffline.title), rmOffline.title);

  const offOffline = await btnState('#btn-presence-off');
  check('离线设备上「关闭执行」渲染', offOffline.hidden === false, JSON.stringify(offOffline));
  check('离线设备上「关闭执行」禁用', offOffline.disabled === true, JSON.stringify(offOffline));
  check('「关闭执行」title 说明离线原因', /离线/.test(offOffline.title), offOffline.title);

  // ---------- 场景 C：管理员看在线设备 ----------
  console.log('\n[场景 C] 管理员 · 选中 ONLINE-PC（在线，仅收件）');
  await selectDevice(devOnline);

  const rmOnline = await btnState('#btn-remove-device');
  check('在线设备上「移除设备」仍渲染（不消失，只禁用）', rmOnline.hidden === false, JSON.stringify(rmOnline));
  check('在线设备上「移除设备」禁用', rmOnline.disabled === true, JSON.stringify(rmOnline));
  check('「移除设备」title 说明在线原因', /在线/.test(rmOnline.title), rmOnline.title);

  const offOnline = await btnState('#btn-presence-off');
  check('在线但非「允许远程」时「关闭执行」禁用', offOnline.hidden === false && offOnline.disabled === true, JSON.stringify(offOnline));
  check('「关闭执行」title 说明当前无需关闭', /不是「允许远程」/.test(offOnline.title), offOnline.title);

  const trustOnline = await btnState('#trust-switch');
  check('管理员看他人设备时「安全/全信任」也隐藏（仅本机可见）', trustOnline.hidden === true, JSON.stringify(trustOnline));

  // 设备名称点击复制验证（拦截 clipboard.writeText 断言复制内容）
  const copiedName = await evaluate(`(async () => {
    let captured = '';
    const orig = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (t) => { captured = t; } },
    });
    document.getElementById('cur-device-name').click();
    await new Promise((r) => setTimeout(r, 80));
    if (orig) Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: orig } });
    return captured;
  })()`);
  check('点击设备名称可复制当前设备名（ONLINE-PC）', copiedName === 'ONLINE-PC', JSON.stringify(copiedName));

  check('全程零 JS 异常', errors.length === 0, errors.join(' | '));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { agent.kill(); } catch {}
  try { srv.shutdown(); } catch {}
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
