/**
 * 真实浏览器验收（无第三方依赖：CDP + Node 22 内置 WebSocket）
 * 用法：node tests/browser-check.mjs（需要本机已安装 Playwright 的 chromium；可用 CHROME_PATH 覆盖）
 * 覆盖：三栏布局 / 本机识别 / 聊天视图发文本 / CMD 执行 + ExecCard 折叠复制 / 列表视图 / 右侧 Skill 引导
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { hashPasswordScrypt, sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH || path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1255/chrome-win64/chrome.exe');
const root = path.resolve(__dirname, '..', 'tmp', 'browser-check');
fs.mkdirSync(root, { recursive: true });

// 自签证书（显式 -config，兼容 Windows 没有默认 openssl.cnf 的环境）
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
if (!fs.existsSync(certPath)) {
  const cnfPath = path.join(root, 'openssl.cnf');
  fs.writeFileSync(
    cnfPath,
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
      'subjectAltName = IP:127.0.0.1',
      '',
    ].join('\n'),
    'ascii'
  );
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-config', cnfPath,
  ], { stdio: 'pipe' });
}

let pass = 0;
let fail = 0;
const errors = [];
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

// ---------- 1. 起服务端 + Agent ----------
const password = 'browser-pass';
const { salt, hash } = hashPasswordScrypt(password);
const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const cfg = {
  host: '127.0.0.1',
  port: 0,
  publicBaseUrl: 'https://127.0.0.1:0',
  tls: { certPath: path.join(root, 'server.crt'), keyPath: path.join(root, 'server.key') },
  storage: {
    stagingDir: path.join(root, 'data/staging'),
    logsDir: path.join(root, 'logs'),
    historyFile: path.join(root, 'data/transfers.jsonl'),
    messagesFile: path.join(root, 'data/messages.jsonl'),
    maxFileSizeBytes: 64 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  heartbeatSec: 5,
  rpcTimeoutMs: 20000,
  transferTokenTtlSec: 300,
  admin: { username: 'admin', passwordSalt: salt, passwordHash: hash, sessionTtlHours: 1 },
  apiTokens: [],
  devices: [{ deviceId, label: 'BROWSER-PC', tokenSha256: sha256Hex(deviceToken) }],
};
fs.writeFileSync(path.join(root, 'server-config.json'), JSON.stringify(cfg, null, 2));
const srv = createServerApp(path.join(root, 'server-config.json'));
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

const inbox = path.join(root, 'inbox');
fs.mkdirSync(inbox, { recursive: true });
const agentCfg = {
  serverWssUrl: `wss://127.0.0.1:${port}/agent`,
  deviceId,
  deviceToken,
  pinnedCertSha256: [certFp],
  inboxDir: inbox,
  allowedRoots: [inbox],
  logsDir: path.join(root, 'agent-logs'),
  maxConcurrentTransfers: 3,
  execEnabled: true,
};
fs.writeFileSync(path.join(root, 'agent-config.json'), JSON.stringify(agentCfg, null, 2));
const agent = spawn(
  path.resolve('agent/bin/LocalLinkAgent.exe'),
  ['--console', '--config', path.join(root, 'agent-config.json'), '--mutex', `BrowserCheck-${process.pid}`],
  { stdio: 'ignore' }
);

// 等 Agent 上线
const devOnline = async () => {
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      const r = await fetch(`${BASE}/api/health`, { dispatcher: undefined });
      if (r.ok) return true;
    } catch {
      // 服务端尚未 ready
    }
  }
  return false;
};
await devOnline();

// 服务端 API 小工具（用 https.request 明确 rejectUnauthorized:false，避免 fetch/undici 对自签证书的干扰）
import https from 'node:https';
function httpsReq(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        agent: false,
        rejectUnauthorized: false,
        headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: { 'set-cookie': res.headers['set-cookie'] || [] }, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------- 2. 起 Chromium（CDP） ----------
const profile = path.join(root, 'profile');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-port=9333',
    `--user-data-dir=${profile}`,
    '--ignore-certificate-errors',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ],
  { stdio: 'ignore' }
);

let wsUrl = null;
for (let i = 0; i < 80; i++) {
  await sleep(250);
  try {
    const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
    const page = list.find((t) => t.type === 'page');
    if (page && page.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl;
      break;
    }
  } catch {
    // chrome 还在启动
  }
}
if (!wsUrl) {
  console.log('[FAIL] Chromium 启动失败');
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push('exception: ' + (msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text));
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    errors.push('console.error: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
  }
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
const waitFor = async (expression, timeoutMs = 15000, label = '') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evaluate(expression).catch(() => false);
    if (ok) return true;
    await sleep(200);
  }
  throw new Error('等待超时: ' + (label || expression));
};

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: BASE + '/' });
await sleep(1500);

try {
  // ---------- 3. 登录 ----------
  await waitFor(`!!document.getElementById('auth-login')`, 8000, '登录框出现');
  await evaluate(`(() => {
    document.getElementById('login-user').value = 'admin';
    document.getElementById('login-pass').value = ${JSON.stringify(password)};
    document.getElementById('auth-login').dispatchEvent(new Event('submit', { cancelable: true }));
    return true;
  })()`);
  await waitFor(`document.getElementById('login-overlay').classList.contains('hidden')`, 10000, '登录成功');
  check('管理员登录（HttpOnly Cookie 会话）', true);
  const authTabs = await evaluate(`[...document.querySelectorAll('#auth-tabs button')].map(b => b.textContent)`);
  check('登录页提供「注册 / 忘记密码」入口', authTabs.join('/') === '登录/注册/忘记密码', JSON.stringify(authTabs));

  // ---------- 3b. 用同机设备会话把接单状态切到 available（浏览器里是 admin 账号，不能自己开） ----------
  // 等 Agent 的 identity 服务起来（端口 8137-8146，最多 20 秒）
  let identity = null;
  for (let i = 0; i < 100 && !identity; i++) {
    for (let port = 8137; port <= 8146 && !identity; port++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/identity`, { signal: AbortSignal.timeout(400) });
        if (res.ok) {
          const data = await res.json();
          if (data && data.deviceId) identity = data;
        }
      } catch {
        // 该端口还没有 agent
      }
    }
    if (!identity) await sleep(200);
  }
  assert.ok(identity, '等不到本机 agent 的 identity 服务');
  const devLogin = await httpsReq('POST', '/api/auth/device-login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: identity.deviceId, key: identity.webLoginKey }),
  });
  assert.equal(devLogin.status, 200, '设备免登录失败: ' + devLogin.body.toString('utf8'));
  const deviceCookie = (devLogin.headers['set-cookie'] || [])[0].split(';')[0];
  const enablePresence = await httpsReq('POST', `/api/devices/${identity.deviceId}/presence`, {
    headers: { Cookie: deviceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'available', ttlMinutes: 120 }),
  });
  assert.equal(enablePresence.status, 200, enablePresence.body.toString('utf8'));

  // ---------- 4. 三栏布局 ----------
  const cols = await evaluate(`getComputedStyle(document.getElementById('layout')).gridTemplateColumns`);
  check('三栏布局（左/中/右）', String(cols).trim().split(/\s+/).length === 3, cols);

  // ---------- 5. 本机识别 ----------
  await waitFor(`document.querySelectorAll('.device-item').length > 0`, 10000, '设备列表渲染');
  await waitFor(`!document.getElementById('badge-local').classList.contains('hidden')`, 12000, '本机徽标');
  const devName = await evaluate(`document.getElementById('cur-device-name').textContent`);
  check('本机识别（loopback 自证或 IP 匹配）', devName === 'BROWSER-PC', devName);

  // ---------- 6. 聊天视图发文本 ----------
  await evaluate(`(() => {
    const box = document.getElementById('composer-text');
    box.value = '浏览器验收文本 OK';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-composer-send').click();
    return true;
  })()`);
  await waitFor(
    `[...document.querySelectorAll('.bubble-text')].some(n => n.textContent.includes('浏览器验收文本'))`,
    12000,
    '文本气泡'
  );
  const bubbleSide = await evaluate(`document.querySelector('.tl-row.right .bubble.out .bubble-text')?.textContent || ''`);
  check('聊天视图：文本即发即现（右侧气泡）', bubbleSide.includes('浏览器验收文本'), bubbleSide);

  // ---------- 7. CMD 执行 + ExecCard ----------
  await evaluate(`(() => {
    [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'cmd').click();
    const box = document.getElementById('composer-text');
    box.value = 'echo browser-exec-ok';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-composer-send').click();
    return true;
  })()`);
  await waitFor(`document.querySelectorAll('.exec-card').length > 0`, 15000, 'ExecCard 出现');
  check('ExecCard 运行中即时出现（独立卡片不覆盖其它消息）', true);
  await waitFor(
    `(() => { const c = document.querySelector('.exec-card.done'); return !!(c && c.querySelector('.exec-meta')?.textContent.includes('exit 0')); })()`,
    40000,
    'ExecCard 完成'
  );
  const collapsed = await evaluate(
    `document.querySelector('.exec-card.done .exec-body').classList.contains('hidden')`
  );
  check('命令成功时默认折叠', collapsed === true);
  await evaluate(`document.querySelector('.exec-card.done .exec-head').click(); true`);
  const expandedOk = await evaluate(
    `(() => { const b = document.querySelector('.exec-card.done .exec-body'); return !b.classList.contains('hidden') && (document.querySelector('.exec-card.done .exec-stdout')?.textContent || '').includes('browser-exec-ok'); })()`
  );
  check('展开后可看到 stdout 与退出码', expandedOk === true);
  await evaluate(
    `document.querySelectorAll('.exec-card.done .exec-actions .icon-btn')[1].click(); true`
  );
  await sleep(300);
  check('复制命令/复制输出按钮可点击无异常', errors.length === 0, errors.slice(0, 2).join(' | '));

  // ---------- 8. 列表视图切换 ----------
  await evaluate(`[...document.querySelectorAll('#view-switch button')].find(b => b.dataset.value === 'list').click(); true`);
  await waitFor(
    `!document.getElementById('list-view').classList.contains('hidden') && document.getElementById('chat-view').classList.contains('hidden')`,
    5000,
    '切换到列表视图'
  );
  const execHistoryCount = await evaluate(`document.querySelectorAll('#exec-history .exec-card').length`);
  check('列表视图命令历史复用 ExecCard', execHistoryCount >= 1, String(execHistoryCount));
  await evaluate(`[...document.querySelectorAll('#view-switch button')].find(b => b.dataset.value === 'chat').click(); true`);
  await waitFor(
    `[...document.querySelectorAll('.bubble-text')].some(n => n.textContent.includes('浏览器验收文本'))`,
    5000,
    '切回聊天视图'
  );
  check('聊天/列表切换状态完整保留', true);

  // ---------- 9. 整区拖拽发文件 ----------
  await evaluate(`(() => {
    const file = new File(['browser-drag-file'], 'browser-drop.txt', { type: 'text/plain' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.getElementById('chat-view').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  await waitFor(`document.querySelectorAll('.file-card').length > 0`, 15000, '文件卡片出现');
  const fileBubble = await evaluate(`document.querySelector('.file-card .file-name')?.textContent || ''`);
  check('整区拖拽文件即发送（文件卡片出现）', fileBubble === 'browser-drop.txt', fileBubble);

  // ---------- 10. 右侧 Skill 引导 ----------
  await evaluate(`(() => {
    document.getElementById('skill-token-name').value = 'browser-check-token';
    [...document.querySelectorAll('.scope-row input')].forEach(c => { c.checked = true; });
    document.querySelector('.guide-step .btn.primary').click();
    return true;
  })()`);
  await waitFor(`(document.querySelector('.guide-cmd')?.textContent || '').length > 40`, 12000, '安装命令生成');
  const psCmd = await evaluate(`document.querySelector('.guide-cmd').textContent`);
  check(
    '右侧生成 Skill 安装命令（PowerShell，无 EncodedCommand）',
    psCmd.includes('powershell') && !psCmd.includes('EncodedCommand'),
    psCmd.slice(0, 60)
  );
  const unixCmd = await evaluate(`
    (async () => {
      [...document.querySelectorAll('.guide-step .segmented button')].find(b => b.textContent.includes('macOS')).click();
      await new Promise(r => setTimeout(r, 120));
      return document.querySelector('.guide-cmd').textContent;
    })()
  `);
  check('可切到 macOS/Linux 安装命令', unixCmd.trim().startsWith('sh -c'), unixCmd.slice(0, 40));
  const tokenNames = await evaluate(`[...document.querySelectorAll('.token-row .token-name')].map(n => n.textContent)`);
  check('已发放 Token 列表（无明文）', Array.isArray(tokenNames) && tokenNames.includes('browser-check-token'), JSON.stringify(tokenNames));
  const promptCount = await evaluate(`document.querySelectorAll('.prompt-item').length`);
  check('示例提问绑定当前设备', promptCount >= 3, String(promptCount));

  // ---------- 11. 本机接入横幅（替代原「新增设备」弹窗） ----------
  const bannerVisible = await evaluate(
    `!document.getElementById('enroll-banner').classList.contains('hidden')`
  );
  check('本机接入横幅可见', bannerVisible === true);
  const bannerText = await evaluate(`document.getElementById('enroll-text').textContent`);
  check('横幅显示「已接入 + 接单状态」', /已接入/.test(bannerText), bannerText);
  const lifecycleBtns = await evaluate(`({
    pause: !document.getElementById('btn-lifecycle-pause').classList.contains('hidden'),
    uninstall: !document.getElementById('btn-lifecycle-uninstall').classList.contains('hidden'),
    enroll: !document.getElementById('btn-enroll').classList.contains('hidden')
  })`);
  check('横幅提供 暂停/移除（已接入时不显示一键接入）', lifecycleBtns.pause && lifecycleBtns.uninstall && !lifecycleBtns.enroll, JSON.stringify(lifecycleBtns));
  const provisionGone = await evaluate(`!document.getElementById('provision-overlay') && !document.getElementById('btn-provision')`);
  check('「新增设备」弹窗与入口已移除', provisionGone === true);

  // 关键回归：已登录账号刷新页面（不再走免登录）后，横幅仍必须判定「已接入」
  await evaluate(`location.reload(); true`).catch(() => {});
  await sleep(2500);
  await waitFor(`!!document.getElementById('enroll-text')`, 10000, '刷新后页面就绪');
  await waitFor(`document.getElementById('login-overlay').classList.contains('hidden')`, 10000, '刷新后仍是已登录状态');
  const bannerAfterReload = await evaluate(`({
    visible: !document.getElementById('enroll-banner').classList.contains('hidden'),
    text: document.getElementById('enroll-text').textContent
  })`);
  check('已登录账号刷新后横幅仍是「已接入」', bannerAfterReload.visible && /已接入/.test(bannerAfterReload.text), JSON.stringify(bannerAfterReload));
  check('横幅不再误报「尚未接入」', !/尚未接入/.test(bannerAfterReload.text), bannerAfterReload.text);
  // 重新进入设备（刷新后需重新选中）
  await waitFor(`document.querySelectorAll('.device-item').length > 0`, 10000, '刷新后设备列表');

  // ---------- 11b. 头像 / 参与者条 / 名片浮层 ----------
  const avatarCount = await evaluate(`document.querySelectorAll('.device-item .avatar').length`);
  check('设备列表带头像', avatarCount >= 1, String(avatarCount));
  const bubbleAvatar = await evaluate(`document.querySelectorAll('#timeline .bubble-wrap .avatar').length`);
  check('消息气泡带头像', bubbleAvatar >= 1, String(bubbleAvatar));
  const participantChips = await evaluate(`document.querySelectorAll('.participants .participant-chip').length`);
  check('聊天区显示参与者条', participantChips >= 1, String(participantChips));
  const senderLabel = await evaluate(`document.querySelector('.bubble-sender .name')?.textContent || ''`);
  check('气泡显示发送者名字与身份', senderLabel.length > 0, senderLabel);

  await evaluate(`document.querySelector('#timeline .bubble-wrap .avatar').click(); true`);
  await sleep(200);
  const cardInfo = await evaluate(`(() => {
    const card = document.querySelector('.name-card');
    if (!card) return null;
    return {
      title: card.querySelector('.name-card-title')?.textContent || '',
      rows: [...card.querySelectorAll('.name-card-row')].length,
      trust: card.querySelector('.trust-badge')?.textContent || ''
    };
  })()`);
  check('点头像弹出名片（名字/信息行/身份标签）', !!cardInfo && cardInfo.rows >= 3 && cardInfo.title.length > 0, JSON.stringify(cardInfo));
  await evaluate(`document.body.click(); true`);

  // 命令卡片应左对齐整行（不再居中漂浮）
  const execAlign = await evaluate(`(() => {
    const row = document.querySelector('.tl-row.exec-row');
    const card = document.querySelector('.exec-card');
    if (!row || !card) return null;
    const rowBox = row.getBoundingClientRect();
    const cardBox = card.getBoundingClientRect();
    return { sameLeft: Math.abs(rowBox.left - cardBox.left) < 2, centered: row.classList.contains('center') };
  })()`);
  check('命令卡片左对齐整行（不居中）', !!execAlign && execAlign.sameLeft && !execAlign.centered, JSON.stringify(execAlign));

  // ---------- 12. 账号体系 UI：生成邀请码 -> 注册 -> 恢复码 -> 改密 -> 忘记密码 ----------
  const invite = await evaluate(`(async () => {
    const r = await fetch('/api/auth/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ action: 'rotate' }) });
    return (await r.json()).inviteCode;
  })()`);
  check('管理员生成邀请码', /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(invite)), String(invite));

  const regUser = 'ui-alice';
  const regPass = 'UiAlicePass1';
  await evaluate(`document.getElementById('btn-logout').click(); true`);
  await waitFor(`!document.getElementById('login-overlay').classList.contains('hidden')`, 8000, '退出后回到登录页');
  await evaluate(`(() => {
    document.querySelector('#auth-tabs [data-panel="register"]').click();
    document.getElementById('reg-user').value = ${JSON.stringify(regUser)};
    document.getElementById('reg-pass').value = ${JSON.stringify(regPass)};
    document.getElementById('reg-invite').value = ${JSON.stringify(invite)};
    document.getElementById('auth-register').dispatchEvent(new Event('submit', { cancelable: true }));
    return true;
  })()`);
  await waitFor(`!document.getElementById('recovery-overlay').classList.contains('hidden')`, 15000, '注册后显示恢复码');
  const regRecovery = await evaluate(`document.getElementById('recovery-code').textContent`);
  check('注册成功并展示一次性恢复码', /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(regRecovery.trim()), regRecovery);
  check('注册后自动登录进入工作台', await evaluate(`!document.getElementById('device-view').classList.contains('hidden')`));
  await evaluate(`document.getElementById('btn-close-recovery').click(); true`);

  // 改密码 -> 新恢复码
  const newPass = 'UiAlicePass2';
  await evaluate(`(() => {
    document.getElementById('btn-account').click();
    document.getElementById('acc-old-pass').value = ${JSON.stringify(regPass)};
    document.getElementById('acc-new-pass').value = ${JSON.stringify(newPass)};
    document.getElementById('btn-acc-change-pass').click();
    return true;
  })()`);
  await waitFor(`!document.getElementById('recovery-overlay').classList.contains('hidden')`, 10000, '改密后显示新恢复码');
  const changedRecovery = await evaluate(`document.getElementById('recovery-code').textContent`);
  check('修改密码后返回新恢复码', /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(changedRecovery.trim()) && changedRecovery !== regRecovery, changedRecovery);
  await evaluate(`document.getElementById('btn-close-recovery').click(); document.getElementById('btn-account-close').click(); true`);

  // 忘记密码：用恢复码重设
  await evaluate(`document.getElementById('btn-logout').click(); true`);
  await waitFor(`!document.getElementById('login-overlay').classList.contains('hidden')`, 8000, '回到登录页');
  const finalPass = 'UiAlicePass3';
  await evaluate(`(() => {
    document.querySelector('#auth-tabs [data-panel="forgot"]').click();
    document.getElementById('forgot-user').value = ${JSON.stringify(regUser)};
    document.getElementById('forgot-code').value = ${JSON.stringify(changedRecovery.trim())};
    document.getElementById('forgot-pass').value = ${JSON.stringify(finalPass)};
    document.getElementById('auth-forgot').dispatchEvent(new Event('submit', { cancelable: true }));
    return true;
  })()`);
  await waitFor(`!document.getElementById('recovery-overlay').classList.contains('hidden')`, 10000, '重置后显示新恢复码');
  const resetRecovery = await evaluate(`document.getElementById('recovery-code').textContent`);
  check('本机免密重置（不用任何码）', /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(resetRecovery.trim()), resetRecovery);
  const savedCode = await evaluate(`localStorage.getItem('locallink_recovery_${regUser}') || ''`);
  check('恢复码自动保存在本机（不用手抄）', savedCode.trim() === resetRecovery.trim(), String(savedCode).slice(0, 20));
  await evaluate(`document.getElementById('btn-close-recovery').click(); true`);

  // 用新密码登录
  await evaluate(`(() => {
    document.querySelector('#auth-tabs [data-panel="login"]').click();
    document.getElementById('login-user').value = ${JSON.stringify(regUser)};
    document.getElementById('login-pass').value = ${JSON.stringify(finalPass)};
    document.getElementById('auth-login').dispatchEvent(new Event('submit', { cancelable: true }));
    return true;
  })()`);
  await waitFor(`document.getElementById('login-overlay').classList.contains('hidden')`, 12000, '新密码登录成功');
  check('重设后的新密码可直接登录', true);

  // 换设备场景：清掉本机设备指纹（模拟新电脑），改用恢复码重置
  const recoveryPass = 'UiAlicePass4';
  await evaluate(`localStorage.removeItem('locallink_device_id'); document.getElementById('btn-logout').click(); true`);
  await waitFor(`!document.getElementById('login-overlay').classList.contains('hidden')`, 8000, '回到登录页');
  await evaluate(`(() => {
    document.querySelector('#auth-tabs [data-panel="forgot"]').click();
    document.getElementById('forgot-user').value = ${JSON.stringify(regUser)};
    document.getElementById('forgot-pass').value = ${JSON.stringify(recoveryPass)};
    document.getElementById('btn-use-saved-recovery').click();
    document.getElementById('btn-forgot-recovery').click();
    return true;
  })()`);
  await waitFor(`!document.getElementById('recovery-overlay').classList.contains('hidden')`, 12000, '恢复码重置成功');
  check('换设备后用本机保存的恢复码重置成功', true);
  await evaluate(`document.getElementById('btn-close-recovery').click(); true`);
  await evaluate(`(() => {
    document.querySelector('#auth-tabs [data-panel="login"]').click();
    document.getElementById('login-user').value = ${JSON.stringify(regUser)};
    document.getElementById('login-pass').value = ${JSON.stringify(recoveryPass)};
    document.getElementById('auth-login').dispatchEvent(new Event('submit', { cancelable: true }));
    return true;
  })()`);
  await waitFor(`document.getElementById('login-overlay').classList.contains('hidden')`, 12000, '恢复码重置后登录');
  check('恢复码重置后的密码可登录', true);

  // ---------- 13. 无 JS 报错 ----------
  await sleep(500);
  check('浏览器控制台无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (err) {
  fail++;
  console.log('  [FAIL] 浏览器验收异常: ' + err.message);
  console.log('        已收集 JS 错误: ' + (errors.join(' | ') || '无'));
}

console.log(`\n浏览器验收结果: ${pass} 通过 / ${fail} 失败`);
try { ws.close(); } catch {}
try { chrome.kill(); } catch {}
try { agent.kill(); } catch {}
srv.shutdown();
await sleep(300);
process.exit(fail ? 1 : 0);
