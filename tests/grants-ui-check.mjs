/**
 * P4 界面验收（设计 2026-12-08-设备授权-grant.md §8 / §13）
 *
 * 覆盖：
 *   A. 设备详情三态胶囊：无授权 → 待审批 → 已授权
 *   B. 管理员授权管理面板：待审批卡片展示 6 位确认码、批准（选天数）、吊销
 *   C. 本机「谁能操作我」：列出被授权方并可在本机侧吊销
 *
 * 用法：node tests/grants-ui-check.mjs（需本机 Chrome/Chromium；CHROME_PATH 可覆盖）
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
const root = path.resolve(__dirname, '..', 'tmp', 'grants-ui-check');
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

// ---------- 1. 服务端（lan 模式 = grant enforce auto；三台离线设备） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], {
  stdio: 'pipe',
});

const devA = crypto.randomUUID(); // 申请方
const devB = crypto.randomUUID(); // 目标机（已有待审批申请）
const devC = crypto.randomUUID(); // 另一个目标机（无授权 → 申请按钮）
const tokenA = crypto.randomBytes(32).toString('hex');
const tokenB = crypto.randomBytes(32).toString('hex');
const tokenC = crypto.randomBytes(32).toString('hex');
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
      { deviceId: devA, label: 'DEV-A', tokenSha256: sha256Hex(tokenA) },
      { deviceId: devB, label: 'DEV-B', tokenSha256: sha256Hex(tokenB) },
      { deviceId: devC, label: 'DEV-C', tokenSha256: sha256Hex(tokenC) },
    ],
  })
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

// 预置一条待审批申请：A 想操作 B（read，3 天）
const pending = srv.grants.createRequest({
  granteeDeviceId: devA,
  targetDeviceIds: [devB],
  scopes: ['read'],
  days: 3,
  reason: '跑回归脚本',
  requestedBy: `device:${devA}`,
});
const code6 = pending.code6;
const code6Pretty = code6.replace(/(\d{3})(\d{3})/, '$1 $2');

// ---------- 2. Chrome + CDP ----------
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-port=9446',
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
    const list = await (await fetch('http://127.0.0.1:9446/json/list')).json();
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
const pendingMsgs = new Map();
const errors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pendingMsgs.has(msg.id)) {
    pendingMsgs.get(msg.id)(msg);
    pendingMsgs.delete(msg.id);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description || 'exception');
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = nextId++;
    pendingMsgs.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  const details = res.result?.exceptionDetails;
  if (details) throw new Error(details.exception?.description || details.text || 'evaluate failed');
  return res.result?.result?.value;
};
const shotsDir = process.env.GRANT_UI_SHOTS ? path.resolve(__dirname, '..', 'tmp', 'grants-ui-shots') : null;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
const shot = async (name) => {
  if (!shotsDir) return;
  const res = await send('Page.captureScreenshot', { format: 'png' });
  if (res.result?.data) fs.writeFileSync(path.join(shotsDir, `${name}.png`), Buffer.from(res.result.data, 'base64'));
};

const waitFor = async (expression, timeoutMs = 20000, label = '') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(200);
  }
  throw new Error('等待超时: ' + (label || expression));
};

/** 用服务端直接签一个会话，注入 Cookie 再加载页面 */
const openAs = async (token) => {
  await send('Network.enable');
  await send('Network.clearBrowserCookies');
  await send('Network.setCookie', { name: 'll_session', value: token, domain: '127.0.0.1', path: '/', secure: true });
  await send('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.querySelectorAll('.device-item').length >= 3`, 25000, '设备列表就绪');
};

const selectDevice = async (deviceId) => {
  await evaluate(`(() => { const n = document.querySelector('.device-item[data-id="${deviceId}"]'); if (n) n.click(); return !!n; })()`);
  await waitFor(`document.querySelector('.device-item[data-id="${deviceId}"]')?.classList.contains('active')`, 5000, '选中设备');
  await sleep(600); // 等 renderWorkspaceHead + 防抖后的 refreshGrants
};
const capsuleText = () => evaluate(`(document.getElementById('grant-capsule')?.textContent || '').trim()`);
const capsuleHidden = () => evaluate(`document.getElementById('grant-capsule')?.classList.contains('hidden') ?? true`);

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // ---------- 场景 A：申请方视角的三态胶囊 ----------
  console.log('\n[场景 A] 申请方 DEV-A · 三态胶囊');
  await openAs(srv.auth.createDeviceSession(devA).token);

  await selectDevice(devB);
  await waitFor(`/等管理员审批/.test(document.getElementById('grant-capsule')?.textContent || '')`, 10000, '待审批胶囊渲染');
  const pendingText = await capsuleText();
  check('目标 B 有待审批 → 胶囊显示「等管理员审批」', /等管理员审批/.test(pendingText), pendingText);
  check('待审批胶囊不显示「申请」按钮', !/申请操作这台设备/.test(pendingText), pendingText);
  await shot('A1-capsule-pending');

  // 顶栏 ⏳ 授权徽标：待审批时必须可见，且点击要有可见反馈（曾经是静默 no-op）
  const bell = await evaluate(`(() => ({ hidden: document.getElementById('grant-pending-bell')?.classList.contains('hidden'), badge: document.getElementById('grant-pending-badge')?.textContent || '' }))()`);
  check('待审批申请 → 顶栏 ⏳ 授权徽标可见且计数为 1', bell.hidden === false && bell.badge === '1', JSON.stringify(bell));
  await evaluate(`document.getElementById('grant-pending-bell').click()`);
  await waitFor(`/仍在等管理员审批/.test(document.getElementById('toast')?.textContent || '')`, 5000, '点击徽标给出可见反馈');
  check('点击徽标不再静默：弹出「仍在等管理员审批」提示', true);

  await selectDevice(devC);
  await waitFor(`/申请操作这台设备/.test(document.getElementById('grant-capsule')?.textContent || '')`, 10000, '申请胶囊渲染');
  const freeText = await capsuleText();
  check('目标 C 无授权 → 显示「申请操作这台设备」', /申请操作这台设备/.test(freeText), freeText);

  // 申请按钮打开弹窗，动作/天数/理由可填
  await evaluate(`document.querySelector('#grant-capsule button')?.click()`);
  await waitFor(`!document.getElementById('grant-request-overlay')?.classList.contains('hidden')`, 5000, '申请弹窗打开');
  const reqForm = await evaluate(`(() => ({
    read: !!document.getElementById('gr-scope-read')?.checked,
    days: document.getElementById('gr-days')?.value,
    reasonExists: !!document.getElementById('gr-reason'),
  }))()`);
  check('申请弹窗默认只勾「读取文件」', reqForm.read === true, JSON.stringify(reqForm));
  check('申请弹窗默认 7 天', reqForm.days === '7', JSON.stringify(reqForm));
  await shot('A2-grant-request-modal');
  await evaluate(`document.getElementById('btn-grant-req-cancel').click()`);

  // 本机自己：不显示申请胶囊
  await selectDevice(devA);
  check('本机设备不渲染授权胶囊', await capsuleHidden());

  // ---------- 场景 B：管理员审批面板 ----------
  console.log('\n[场景 B] 管理员 · 授权管理面板');
  await openAs(srv.auth.createAdminSession({}).token);
  await evaluate(`document.getElementById('btn-settings').click()`);
  await waitFor(`!document.getElementById('settings-menu')?.classList.contains('hidden')`, 5000, '设置菜单打开');
  const manageVisible = await evaluate(`!document.getElementById('btn-grant-manage')?.classList.contains('hidden')`);
  check('管理员在设置菜单看到「授权管理」', manageVisible === true);

  await evaluate(`document.getElementById('btn-grant-manage').click()`);
  await waitFor(`!document.getElementById('grant-manage-overlay')?.classList.contains('hidden')`, 5000, '授权管理弹窗打开');
  await waitFor(`document.querySelectorAll('#grant-pending-list .grant-req-card').length >= 1`, 10000, '待审批卡片渲染');
  const card = await evaluate(`(() => {
    const c = document.querySelector('#grant-pending-list .grant-req-card');
    return {
      text: c?.textContent || '',
      code: c?.querySelector('.grant-code6')?.textContent || '',
      days: c?.querySelector('.grant-days-select')?.value || '',
    };
  })()`);
  check('待审批卡片显示申请方 → 目标设备', /DEV-A/.test(card.text) && /DEV-B/.test(card.text), card.text);
  check('待审批卡片显著展示 6 位确认码（与申请一致）', card.code.replace(/\s/g, '') === code6, `${card.code} vs ${code6Pretty}`);
  check('待审批卡片显示申请理由', /跑回归脚本/.test(card.text), card.text);
  check('批准天数默认取申请值 3 天', card.days === '3', card.days);
  await shot('B1-grant-manage-pending');

  // 批准
  await evaluate(`document.querySelector('#grant-pending-list .btn-success')?.click()`);
  await waitFor(`document.querySelectorAll('#grant-pending-list .grant-req-card').length === 0`, 10000, '待审批卡片消失');
  const rowText = await evaluate(`document.getElementById('grant-table-body')?.textContent || ''`);
  check('授权表格出现已批准的记录', /DEV-A/.test(rowText) && /DEV-B/.test(rowText), rowText);
  check('授权表格显示剩余时间', /剩余/.test(rowText), rowText);
  await shot('B2-grant-manage-approved');

  // 回到申请方确认三态变成「已授权」
  await openAs(srv.auth.createDeviceSession(devA).token);
  await selectDevice(devB);
  await waitFor(`/剩余[ ]*3[ ]*天/.test(document.getElementById('grant-capsule')?.textContent || '')`, 10000, '已授权胶囊渲染');
  const activeText = await capsuleText();
  check('批准后目标 B 胶囊显示「剩余 N 天」', /剩余[ ]*3[ ]*天/.test(activeText), activeText);
  check('已授权胶囊提供「续期」入口', /续期/.test(activeText), activeText);
  await shot('A3-capsule-active');

  // ---------- 场景 C：目标机主人「谁能操作我」+ 吊销 ----------
  console.log('\n[场景 C] 目标机 DEV-B · 谁能操作我');
  await openAs(srv.auth.createDeviceSession(devB).token);
  await evaluate(`document.getElementById('btn-settings').click()`);
  await waitFor(`!document.getElementById('settings-menu')?.classList.contains('hidden')`, 5000, '设置菜单打开');
  const incomingVisible = await evaluate(`!document.getElementById('btn-grant-incoming')?.classList.contains('hidden')`);
  check('本机主人看到「谁能操作我」', incomingVisible === true);

  await evaluate(`document.getElementById('btn-grant-incoming').click()`);
  await waitFor(`!document.getElementById('grant-incoming-overlay')?.classList.contains('hidden')`, 5000, '弹窗打开');
  await waitFor(`document.querySelectorAll('#grant-incoming-list .grant-req-card').length >= 1`, 8000, '被授权方列表渲染');
  const incomingText = await evaluate(`document.getElementById('grant-incoming-list')?.textContent || ''`);
  check('「谁能操作我」列出 DEV-A', /DEV-A/.test(incomingText), incomingText);
  check('「谁能操作我」显示剩余时间与动作', /剩余/.test(incomingText) && /读取/.test(incomingText), incomingText);
  await shot('C1-incoming-list');

  // 目标机主人自己吊销（window.confirm 自动确认）
  await evaluate(`window.confirm = () => true`);
  await evaluate(`document.querySelector('#grant-incoming-list .btn-danger-soft')?.click()`);
  await waitFor(`document.querySelectorAll('#grant-incoming-list .grant-req-card').length === 0`, 10000, '吊销后列表清空');
  check('目标机主人可自行吊销，吊销后列表清空', true);

  // 吊销后申请方胶囊回到「申请」
  await openAs(srv.auth.createDeviceSession(devA).token);
  await selectDevice(devB);
  await waitFor(`/申请操作这台设备/.test(document.getElementById('grant-capsule')?.textContent || '')`, 10000, '吊销后胶囊回到申请');
  const afterRevoke = await capsuleText();
  check('吊销后目标 B 胶囊回到「申请操作这台设备」', /申请操作这台设备/.test(afterRevoke), afterRevoke);

  // ---------- 场景 D：移动端视口不塌陷 ----------
  console.log('\n[场景 D] 移动端视口（390×844）');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(500); // 等 CSS 媒体查询重排
  await selectDevice(devB);
  const mPendingText = await capsuleText();
  check('移动端仍显示授权胶囊（申请态）', /申请操作这台设备/.test(mPendingText), mPendingText);
  await evaluate(`document.querySelector('#grant-capsule button')?.click()`);
  await waitFor(`!document.getElementById('grant-request-overlay')?.classList.contains('hidden')`, 5000, '移动端申请弹窗打开');
  await shot('D1-mobile-request-modal');
  let overflow = await evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
  check('移动端申请弹窗不横向溢出', overflow <= 2, `scrollWidth 超出 ${overflow}px`);
  await evaluate(`document.getElementById('btn-grant-req-cancel').click()`);

  // 管理员面板也要能塞进手机宽度
  await openAs(srv.auth.createAdminSession({}).token);
  await selectDevice(devB);
  await evaluate(`document.getElementById('btn-settings').click()`);
  await waitFor(`!document.getElementById('settings-menu')?.classList.contains('hidden')`, 5000, '设置菜单打开');
  await evaluate(`document.getElementById('btn-grant-manage').click()`);
  await waitFor(`!document.getElementById('grant-manage-overlay')?.classList.contains('hidden')`, 5000, '移动端授权管理打开');
  overflow = await evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
  check('移动端授权管理面板不横向溢出', overflow <= 2, `scrollWidth 超出 ${overflow}px`);

  // ---------- 静态补充：移动端待办容器 ----------
  const mobile = await evaluate(`(() => ({
    list: !!document.getElementById('v2-grant-approve-list'),
    badge: !!document.getElementById('v2-approve-badge'),
  }))()`);
  check('移动端审批 Tab 有 grant 待办容器与徽标', mobile.list && mobile.badge, JSON.stringify(mobile));

  check('全程零 JS 异常', errors.length === 0, errors.join(' | '));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { srv.shutdown(); } catch {}
  await sleep(300);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
