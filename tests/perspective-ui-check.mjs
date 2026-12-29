/**
 * 真实浏览器视角验收（rules 1A + 2A + 接收方本机视角 + inbound-local）
 *
 * 在真实 Chromium 里渲染：
 *   1. 他人设备房间（SMART-IPC）：
 *      - skill-fwca（CLI）发的文件和执行的命令同在左侧（不再左右横跳）
 *      - skill-fwca 命令头部写「skill-fwca 发起」+ CLI 标签，脚注写「skill-fwca (CLI)」（绝不出现「我」）
 *      - 文件送达状态明确写「SMART-IPC 已接收」（不再写含糊的「对方已接收」）
 *      - SMART-IPC 放入收件箱（inbound-local）在左侧，显示「SMART-IPC 放入收件箱」并直接带「保存到本机」按钮
 *      - 我从 SMART-IPC 拉取的 download 文件排左侧（2A），显示「待保存到本机 · 来自 SMART-IPC」
 *      - 我自己发的文件和命令排右侧，标注「我」
 *   2. 切换到本机房间（MY-PC）：
 *      - skill-fwca 发给本机的文件排左侧，图标 ⬇，状态显示「本机已接收」（绝不把自己叫「对方」）
 *
 * 用法：node tests/perspective-ui-check.mjs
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
const root = path.resolve(__dirname, '..', 'tmp', 'perspective-ui-check');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const CHROME =
  process.env.CHROME_PATH ||
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) =>
    fs.existsSync(p)
  ) ||
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe');
if (!fs.existsSync(CHROME)) {
  console.log(`[SKIP] 未找到 Chrome/Chromium: ${CHROME}`);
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

const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], {
  stdio: 'pipe',
});

const devSelf = crypto.randomUUID();
const devRemote = crypto.randomUUID();
const selfToken = crypto.randomBytes(32).toString('hex');
const remoteToken = crypto.randomBytes(32).toString('hex');
const cfgPath = path.join(root, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    mode: 'lan',
    tls: { certPath, keyPath },
    auth: {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      deviceLogin: { enabled: true },
      guest: { enabled: true },
    },
    devices: [
      { deviceId: devSelf, label: 'MY-PC', tokenSha256: sha256Hex(selfToken), builtin: true },
      { deviceId: devRemote, label: 'SMART-IPC', tokenSha256: sha256Hex(remoteToken) },
    ],
    storage: {
      stagingDir: path.join(root, 'staging'),
      logsDir: path.join(root, 'logs'),
      historyFile: path.join(root, 'transfers.jsonl'),
      messagesFile: path.join(root, 'messages.jsonl'),
      labelHistoryFile: path.join(root, 'label-history.jsonl'),
      appsFile: path.join(root, 'apps.json'),
      feedbackFile: path.join(root, 'feedbacks.jsonl'),
      feedbackFilesDir: path.join(root, 'feedback-files'),
    },
  })
);

const srv = createServerApp(cfgPath);
await new Promise((resolve) => srv.httpsServer.listen(0, '127.0.0.1', resolve));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

// 直接写入覆盖所有视角场景的历史消息（避免时间接近被分组合并，间隔 10s）
const t0 = Date.now() - 120000;
const senderMe = { id: `device:${devSelf}`, kind: 'device', name: 'MY-PC', trust: 'device' };
const senderCli = { id: 'token:skill-fwca', kind: 'bot', name: 'skill-fwca', trust: 'token' };
const senderRemote = { id: `device:${devRemote}`, kind: 'device', name: 'SMART-IPC', trust: 'device' };

// SMART-IPC 房间消息
srv.messageStore.add({
  deviceId: devRemote,
  kind: 'file',
  direction: 'outbound',
  actor: 'token:skill-fwca',
  sender: senderCli,
  visibility: 'public',
  status: 'done',
  ts: t0 + 10000,
  data: { transferDirection: 'upload', transferStatus: 'completed', transferId: 'tr-cli-up', filename: 'deploy.ps1', size: 1500, finalPath: 'C:\\inbox\\deploy.ps1' },
});
srv.messageStore.add({
  deviceId: devRemote,
  kind: 'exec',
  direction: 'outbound',
  actor: 'token:skill-fwca',
  sender: senderCli,
  visibility: 'public',
  status: 'done',
  ts: t0 + 25000,
  data: { shell: 'powershell', script: 'echo cli-run', stdout: 'cli-run', exitCode: 0, durationMs: 42 },
});
srv.messageStore.add({
  deviceId: devRemote,
  kind: 'file',
  direction: 'inbound',
  actor: `device:${devRemote}`,
  sender: senderRemote,
  visibility: 'public',
  status: 'done',
  ts: t0 + 40000,
  data: { transferDirection: 'inbound-local', inboundLocal: true, filename: 'instrument.log', size: 2048, finalPath: 'C:\\inbox\\instrument.log' },
});
srv.messageStore.add({
  deviceId: devRemote,
  kind: 'file',
  direction: 'inbound',
  actor: `device:${devSelf}`,
  sender: senderMe,
  visibility: 'public',
  status: 'ready',
  ts: t0 + 55000,
  data: { transferDirection: 'download', transferStatus: 'ready', transferId: 'tr-my-dl', filename: 'pulled.csv', size: 512 },
});
srv.messageStore.add({
  deviceId: devRemote,
  kind: 'file',
  direction: 'outbound',
  actor: `device:${devSelf}`,
  sender: senderMe,
  visibility: 'public',
  status: 'done',
  ts: t0 + 70000,
  data: { transferDirection: 'upload', transferStatus: 'completed', transferId: 'tr-my-up', filename: 'my-upload.txt', size: 128, finalPath: 'C:\\inbox\\my-upload.txt' },
});

// MY-PC（本机）房间消息：skill-fwca 发文件给本机
srv.messageStore.add({
  deviceId: devSelf,
  kind: 'file',
  direction: 'outbound',
  actor: 'token:skill-fwca',
  sender: senderCli,
  visibility: 'public',
  status: 'done',
  ts: t0 + 85000,
  data: { transferDirection: 'upload', transferStatus: 'completed', transferId: 'tr-to-self', filename: 'to-my-pc.zip', size: 4096, finalPath: 'C:\\Users\\me\\AnyDoor\\inbox\\to-my-pc.zip' },
});

const chromePort = 9451;
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${chromePort}`,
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
    const list = await (await fetch(`http://127.0.0.1:${chromePort}/json/list`)).json();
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

try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  // 以 MY-PC（device:<devSelf>）身份签发会话 Cookie
  const sess = srv.auth.createDeviceSession(devSelf, { remember: false });
  await send('Network.setCookie', {
    name: srv.auth.cookieName,
    value: encodeURIComponent(sess.token),
    url: BASE,
    httpOnly: true,
    secure: true,
  });

  await send('Page.navigate', { url: BASE });
  await sleep(1600);

  // 选 SMART-IPC
  await evaluate(`(() => {
    const el = [...document.querySelectorAll('.device-item')].find(x => x.dataset.id === ${JSON.stringify(devRemote)});
    if (el) el.click();
    return !!el;
  })()`);
  await sleep(700);

  const remoteView = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#timeline .tl-row')].map((r) => {
      const side = r.classList.contains('right') ? 'right' : 'left';
      const fileName = r.querySelector('.file-name')?.textContent || '';
      const fileIcon = r.querySelector('.file-icon')?.textContent || '';
      const fileMeta = r.querySelector('.file-meta')?.textContent || '';
      const fileFoot = r.querySelector('.file-foot')?.textContent || '';
      const saveBtn = r.querySelector('.file-actions button.btn-ghost')?.textContent || '';
      const execOwner = r.querySelector('.exec-owner')?.textContent || '';
      const execFoot = r.querySelector('.exec-foot')?.textContent || '';
      return { side, fileName, fileIcon, fileMeta, fileFoot, saveBtn, execOwner, execFoot };
    });
    const chips = [...document.querySelectorAll('#participants .participant-chip')].map((c) => c.textContent.trim());
    return { rows, chips };
  })()`);

  const byFile = (name) => remoteView.rows.find((r) => r.fileName === name);
  const cliFileRow = byFile('deploy.ps1');
  const cliExecRow = remoteView.rows.find((r) => r.execOwner.includes('skill-fwca'));
  const localInboxRow = byFile('instrument.log');
  const pullRow = byFile('pulled.csv');
  const myUpRow = byFile('my-upload.txt');

  console.log('\n[场景 1] 查看他人设备 SMART-IPC');
  check('CLI 上传文件 deploy.ps1 排左侧（1A）', cliFileRow?.side === 'left', JSON.stringify(cliFileRow));
  check('CLI 文件状态写「SMART-IPC 已接收」而非「对方已接收」',
    cliFileRow?.fileMeta.includes('SMART-IPC 已接收') && !cliFileRow?.fileMeta.includes('对方已接收'),
    JSON.stringify(cliFileRow));
  check('CLI 文件脚注写「skill-fwca (CLI)」', cliFileRow?.fileFoot.includes('skill-fwca (CLI)'), JSON.stringify(cliFileRow));
  check('CLI 执行命令排左侧且头部带 skill-fwca 发起 + CLI',
    cliExecRow?.side === 'left' && cliExecRow?.execOwner.includes('skill-fwca 发起') && cliExecRow?.execOwner.includes('CLI'),
    JSON.stringify(cliExecRow));
  check('CLI 执行命令脚注写 skill-fwca (CLI) 且绝不写「我」',
    cliExecRow?.execFoot.includes('skill-fwca (CLI)') && !cliExecRow?.execFoot.includes('· 我'),
    JSON.stringify(cliExecRow));
  check('SMART-IPC 本地放入收件箱（inbound-local）排左侧 + ⬇ + 「SMART-IPC 放入收件箱」 + 「保存到本机」',
    localInboxRow?.side === 'left' &&
      localInboxRow?.fileIcon === '⬇' &&
      localInboxRow?.fileMeta.includes('SMART-IPC 放入收件箱') &&
      localInboxRow?.saveBtn === '保存到本机',
    JSON.stringify(localInboxRow));
  check('我从 SMART-IPC 拉取的文件排左侧（2A）+ 「待保存到本机 · 来自 SMART-IPC」 + 「保存到本机」',
    pullRow?.side === 'left' &&
      pullRow?.fileMeta.includes('待保存到本机 · 来自 SMART-IPC') &&
      pullRow?.saveBtn === '保存到本机',
    JSON.stringify(pullRow));
  check('我上传给 SMART-IPC 的文件排右侧 + 脚注「我」 + 「SMART-IPC 已接收」',
    myUpRow?.side === 'right' &&
      myUpRow?.fileFoot.includes('· 我') &&
      myUpRow?.fileMeta.includes('SMART-IPC 已接收'),
    JSON.stringify(myUpRow));
  check('参与者栏给 CLI 成员带 CLI 角色微标',
    remoteView.chips.some((c) => c.includes('skill-fwca') && c.includes('CLI')),
    JSON.stringify(remoteView.chips));

  // 切换到本机 MY-PC
  await evaluate(`(() => {
    const el = [...document.querySelectorAll('.device-item')].find(x => x.dataset.id === ${JSON.stringify(devSelf)});
    if (el) el.click();
    return !!el;
  })()`);
  await sleep(700);

  const selfView = await evaluate(`(() => {
    return [...document.querySelectorAll('#timeline .tl-row')].map((r) => ({
      side: r.classList.contains('right') ? 'right' : 'left',
      fileName: r.querySelector('.file-name')?.textContent || '',
      fileIcon: r.querySelector('.file-icon')?.textContent || '',
      fileMeta: r.querySelector('.file-meta')?.textContent || '',
      fileFoot: r.querySelector('.file-foot')?.textContent || '',
    }));
  })()`);
  const toSelfRow = selfView.find((r) => r.fileName === 'to-my-pc.zip');

  console.log('\n[场景 2] 切换到本机 MY-PC（接收方视角）');
  check('CLI 发给本机的文件排左侧 + 图标 ⬇',
    toSelfRow?.side === 'left' && toSelfRow?.fileIcon === '⬇',
    JSON.stringify(toSelfRow));
  check('本机收到的文件状态写「本机已接收」（不出现「对方已接收」）',
    toSelfRow?.fileMeta.includes('本机已接收') && !toSelfRow?.fileMeta.includes('对方已接收'),
    JSON.stringify(toSelfRow));
  check('全程零 JS 异常', errors.length === 0, errors.join(' | '));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { srv.shutdown(); } catch {}
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
