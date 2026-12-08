#!/usr/bin/env node
/**
 * 打磨专用截图工具（零第三方依赖，Node 22+，CDP + 内置 WebSocket）
 *
 * 用途：为「前后对比」生成同一视角的可比截图。
 * 环境：进程内起 HTTPS 服务端 + 3 个 agent-node 模拟设备（其中一个为本机，供浏览器自动 device-login），
 *      再用无头 Chrome 按固定场景（same viewport / same actions）截图。
 *
 * 用法：
 *   node docs/polish/tools/shot.mjs --round R01 --phase before
 *   node docs/polish/tools/shot.mjs --round R01 --phase after  --scenes main-chat,settings-menu
 *   node docs/polish/tools/shot.mjs --round R01 --phase before --list   # 列出可用场景
 *
 * 产物：docs/polish/screenshots/<round>/<phase>/<scene>.png
 * 安全：所有临时数据落 tmp/polish-shot/（gitignore），不触碰真实配置/证书/用户数据。
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');
const TMP = path.join(ROOT, 'tmp', 'polish-shot');
const SHOTS_ROOT = path.join(ROOT, 'docs', 'polish', 'screenshots');
// Windows 上绝对路径必须转成 file:// URL，否则 ESM loader 报 ERR_UNSUPPORTED_ESM_URL_SCHEME
const { createServerApp } = await import(pathToFileURL(path.join(ROOT, 'server/src/server.js')).href);
const { sha256Hex } = await import(pathToFileURL(path.join(ROOT, 'server/src/auth.js')).href);

// ---------------- CLI ----------------
const argv = process.argv.slice(2);
const argValue = (name, def = null) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : def;
};
const ROUND = argValue('--round', 'R00');
const PHASE = argValue('--phase', 'before');
const ONLY = argValue('--scenes', '').split(',').map((s) => s.trim()).filter(Boolean);
// --seed-chat：给「本机」会话播种几条 CLI 身份的消息，让参与者条/名片统计有对象可拍
const SEED_CHAT = argv.includes('--seed-chat');
const OUT_DIR = path.join(SHOTS_ROOT, ROUND, PHASE);

// ---------------- 场景定义（同一场景前后必须完全一致） ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DESKTOP = { width: 1440, height: 900, mobile: false };
const MOBILE = { width: 390, height: 844, mobile: true };

/** 场景：setup 在页面里按用户视角操作，然后截图 */
const SCENES = [
  {
    name: 'main-chat',
    viewport: DESKTOP,
    waitFor: `document.querySelectorAll('#device-list .device-item').length >= 2`,
    setup: `true`,
  },
  {
    name: 'settings-menu',
    viewport: DESKTOP,
    setup: `(async () => { document.getElementById('btn-settings').click(); await new Promise(r=>setTimeout(r,300)); return true; })()`,
    reset: `document.body.click(); true`,
  },
  {
    name: 'list-view',
    viewport: DESKTOP,
    setup: `(async () => {
      const btns = [...document.querySelectorAll('#view-switch button')];
      const b = btns.find(x => /列表/.test(x.textContent));
      if (b) b.click();
      await new Promise(r=>setTimeout(r,300));
      return !!b;
    })()`,
    reset: `(async () => {
      const btns = [...document.querySelectorAll('#view-switch button')];
      const b = btns.find(x => /聊天/.test(x.textContent));
      if (b) b.click();
      await new Promise(r=>setTimeout(r,200));
      return true;
    })()`,
  },
  {
    name: 'device-chat',
    viewport: DESKTOP,
    setup: `(async () => {
      const items = [...document.querySelectorAll('#device-list .device-item')];
      const target = items.find(el => !el.classList.contains('active')) || items[items.length-1];
      if (target) target.click();
      await new Promise(r=>setTimeout(r,500));
      return true;
    })()`,
  },
  {
    name: 'chat-sent-text',
    viewport: DESKTOP,
    waitFor: `!!document.getElementById('composer-text') && !(document.getElementById('btn-composer-send')?.disabled)`,
    setup: `(async () => {
      // 确保有选中设备（首次打开没选中时点第一台）
      if (!document.querySelector('#device-list .device-item.active')) {
        const items = document.querySelectorAll('#device-list .device-item');
        if (items.length) items[0].click();
        await new Promise(r => setTimeout(r, 400));
      }
      const input = document.getElementById('composer-text');
      const btn = document.getElementById('btn-composer-send');
      if (!input || !btn || btn.disabled) return false;
      input.value = '打磨轮演示消息';
      btn.click();
      // 等本地乐观气泡 + SSE 回传确认（R3 状态机）
      await new Promise(r => setTimeout(r, 2200));
      return true;
    })()`,
  },
  {
    name: 'file-pending',
    viewport: DESKTOP,
    setup: `(async () => {
      // 待发文件列表（R3 文件状态机）：不可用文件对话框，按真实结构注入演示行
      const zone = document.getElementById('composer-file-zone');
      const list = document.getElementById('pending-file-list');
      if (!zone || !list) return false;
      zone.classList.remove('hidden');
      const mk = (name, size, note) => {
        const row = document.createElement('div');
        row.className = 'pending-file-item';
        row.dataset.demo = '1';
        row.innerHTML = '<span class="file-icon">📎</span>'
          + '<span class="file-name" title="' + name + '">' + name + '</span>'
          + '<span class="muted small-text">' + size + '</span>'
          + '<span class="grow"></span>'
          + (note ? '<span class="muted small-text">' + note + '</span>' : '')
          + '<button class="icon-btn tiny" type="button" title="移出待发列表">✕</button>';
        return row;
      };
      list.appendChild(mk('演示文件.zip', '2.4 MB', ''));
      list.appendChild(mk('汇报材料.pdf', '860 KB', ''));
      // 让发送按钮呈现真实的「发送 N 个文件」态（注入行不经过 store，需手动对齐按钮文案）
      const sendBtn = document.getElementById('btn-send-files');
      if (sendBtn) { sendBtn.textContent = '发送 2 个文件'; sendBtn.disabled = false; }
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`,
    reset: `(() => {
      document.querySelectorAll('#pending-file-list [data-demo]').forEach(n => n.remove());
      document.getElementById('composer-file-zone')?.classList.add('hidden');
      return true;
    })()`,
  },
  {
    name: 'tablet-main',
    viewport: { width: 768, height: 1024, mobile: false },
    waitFor: `document.querySelectorAll('#device-list .device-item').length >= 2`,
    setup: `true`,
  },
  {
    name: 'mobile-composer',
    viewport: MOBILE,
    setup: `(async () => {
      const items = document.querySelectorAll('#device-list .device-item');
      if (items.length) items[0].click();
      await new Promise(r => setTimeout(r, 400));
      document.getElementById('composer-text')?.focus();
      await new Promise(r => setTimeout(r, 400));
      return true;
    })()`,
  },
  {
    name: 'exec-direct-normal',
    viewport: DESKTOP,
    waitFor: `!!document.getElementById('composer-text')`,
    setup: `(async () => {
      // 1) 选中一台设备
      if (!document.querySelector('#device-list .device-item.active')) {
        const items = document.querySelectorAll('#device-list .device-item');
        if (items.length) items[0].click();
        await new Promise(r => setTimeout(r, 500));
      }
      // 2) 切到「允许远程」（本机设备主人可切；失败则返回 false 供 TL 判断）
      let presenceOk = false;
      try {
        const devId = document.querySelector('#device-list .device-item.active')?.dataset.id;
        if (devId) {
          const res = await fetch('/api/devices/' + encodeURIComponent(devId) + '/presence', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
          });
          presenceOk = res.ok;
          await new Promise(r => setTimeout(r, 700));
        }
      } catch (e) {}
      // 3) 切到 PS 模式（对方可执行时才显示）
      const psBtn = [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'powershell');
      if (!psBtn || psBtn.classList.contains('hidden')) return false;
      psBtn.click();
      await new Promise(r => setTimeout(r, 300));
      // 4) 输入演示命令并发送 → 直接执行（2026-12-08 起普通命令不再弹确认）
      const input = document.getElementById('composer-text');
      if (!input) return false;
      input.value = 'ipconfig /all';
      document.getElementById('btn-composer-send').click();
      await new Promise(r => setTimeout(r, 1400));
      return presenceOk;
    })()`,
    reset: `(async () => {
      document.getElementById('exec-confirm-cancel')?.click();
      document.getElementById('exec-confirm-overlay')?.classList.add('hidden');
      const devId = document.querySelector('#device-list .device-item.active')?.dataset.id;
      if (devId) {
        await fetch('/api/devices/' + encodeURIComponent(devId) + '/presence', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
        }).catch(() => {});
      }
      return true;
    })()`,
  },
  {
    // 参与者筛选：点别人的 chip → 时间线只剩 TA 的消息，chip 高亮 + 出现「取消筛选」
    name: 'participant-filter',
    viewport: DESKTOP,
    waitFor: `document.querySelectorAll('#participants .participant-chip:not(.clear)').length >= 2`,
    setup: `(async () => {
      // 先切到「有往来记录」的那台设备（--seed-chat 播种在某个具体设备上）
      for (const item of [...document.querySelectorAll('#device-list .device-item')]) {
        item.click();
        await new Promise(r => setTimeout(r, 350));
        if (document.querySelectorAll('#timeline .bubble-wrap').length) break;
      }
      const chips = [...document.querySelectorAll('#participants .participant-chip:not(.clear)')];
      if (chips.length < 2) return false;
      chips[1].click();
      await new Promise(r => setTimeout(r, 400));
      return document.querySelectorAll('#participants .participant-chip.active').length === 1;
    })()`,
    reset: `(async () => {
      document.querySelector('#participants .participant-chip.clear')?.click();
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`,
  },
  {
    // 名片真实统计：首次出现 / 最近活跃 / 消息数 / 文本·文件·命令构成
    name: 'name-card-stats',
    viewport: DESKTOP,
    waitFor: `document.querySelectorAll('#timeline .bubble-wrap .avatar').length >= 1`,
    setup: `(async () => {
      // 同上：先定位到有消息的设备，再点第一条消息的头像
      for (const item of [...document.querySelectorAll('#device-list .device-item')]) {
        if (document.querySelectorAll('#timeline .bubble-wrap .avatar').length) break;
        item.click();
        await new Promise(r => setTimeout(r, 350));
      }
      document.querySelector('#timeline .bubble-wrap .avatar')?.click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        const rows = [...document.querySelectorAll('.name-card-row')];
        if (rows.length >= 5 && rows[3].lastElementChild.textContent.includes('条')) return true;
      }
      return false;
    })()`,
    reset: `document.body.click(); true`,
  },
  {
    name: 'exec-confirm-danger', // 高危命令仍保留一次确认
    viewport: DESKTOP,
    waitFor: `!!document.getElementById('composer-text')`,
    setup: `(async () => {
      if (!document.querySelector('#device-list .device-item.active')) {
        const items = document.querySelectorAll('#device-list .device-item');
        if (items.length) items[0].click();
        await new Promise(r => setTimeout(r, 500));
      }
      let presenceOk = false;
      try {
        const devId = document.querySelector('#device-list .device-item.active')?.dataset.id;
        if (devId) {
          const res = await fetch('/api/devices/' + encodeURIComponent(devId) + '/presence', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
          });
          presenceOk = res.ok;
          await new Promise(r => setTimeout(r, 700));
        }
      } catch (e) {}
      const psBtn = [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'powershell');
      if (!psBtn || psBtn.classList.contains('hidden')) return false;
      psBtn.click();
      await new Promise(r => setTimeout(r, 300));
      const input = document.getElementById('composer-text');
      if (!input) return false;
      input.value = 'Remove-Item -Recurse C:/tmp';
      document.getElementById('btn-composer-send').click();
      await new Promise(r => setTimeout(r, 1400));
      return presenceOk;
    })()`,
    reset: `(async () => {
      document.getElementById('exec-confirm-cancel')?.click();
      document.getElementById('exec-confirm-overlay')?.classList.add('hidden');
      const devId = document.querySelector('#device-list .device-item.active')?.dataset.id;
      if (devId) {
        await fetch('/api/devices/' + encodeURIComponent(devId) + '/presence', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
        }).catch(() => {});
      }
      return true;
    })()`,
  },
  {
    name: 'ssh-admin-dialog',
    viewport: DESKTOP,
    setup: `(async () => {
      document.getElementById('btn-settings').click();
      await new Promise(r=>setTimeout(r,200));
      const b = document.getElementById('btn-ssh-admin');
      if (b && !b.classList.contains('hidden')) b.click();
      await new Promise(r=>setTimeout(r,600));
      return true;
    })()`,
    reset: `(async () => {
      const ov = document.getElementById('ssh-auth-overlay');
      if (ov) ov.classList.add('hidden');
      document.body.click();
      return true;
    })()`,
  },
  {
    name: 'mobile-main',
    viewport: MOBILE,
    setup: `true`,
    reset: null,
  },
];

if (argv.includes('--list')) {
  console.log(SCENES.map((s) => `${s.name}\t${s.viewport.width}x${s.viewport.height}`).join('\n'));
  process.exit(0);
}

// ---------------- 1. 临时环境（证书 + 服务端配置 + 3 台设备） ----------------
fs.mkdirSync(TMP, { recursive: true });
const CERT_DIR = path.join(TMP, 'certs');
const certPath = path.join(CERT_DIR, 'server.crt');
const keyPath = path.join(CERT_DIR, 'server.key');
if (!fs.existsSync(certPath)) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const cnfPath = path.join(CERT_DIR, 'openssl.cnf');
  fs.writeFileSync(cnfPath, ['[req]', 'distinguished_name = req_dn', 'x509_extensions = v3_req', 'prompt = no', '', '[req_dn]', 'CN = 127.0.0.1', '', '[v3_req]', 'subjectAltName = IP:127.0.0.1', ''].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-config', cnfPath], { stdio: 'pipe' });
}
const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();

const DEVICES = [
  { deviceId: crypto.randomUUID(), label: 'BROWSER-PC', local: true, identityPort: 8137 },
  { deviceId: crypto.randomUUID(), label: 'MAC-STUDIO', local: false },
  { deviceId: crypto.randomUUID(), label: 'NUC-ROOM', local: false },
];
const tokens = DEVICES.map(() => crypto.randomBytes(32).toString('hex'));
// 第二个参与者身份（CLI），用于参与者筛选 / 名片统计截图
const CLI_TOKEN = crypto.randomBytes(32).toString('hex');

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
  apiTokens: [{ name: 'shot-cli', tokenSha256: sha256Hex(CLI_TOKEN), scopes: ['read', 'transfer', 'exec'] }],
  devices: DEVICES.map((d, i) => ({ deviceId: d.deviceId, label: d.label, tokenSha256: sha256Hex(tokens[i]) })),
};
const serverCfgPath = path.join(TMP, 'server-config.json');
fs.writeFileSync(serverCfgPath, JSON.stringify(serverCfg, null, 2));

// 清空上一次运行留下的 mock 消息/传输记录，保证「同场景同输入」截图可比（tmp 为可丢弃的 mock 数据）
fs.rmSync(path.join(TMP, 'data', 'messages.jsonl'), { force: true });
fs.rmSync(path.join(TMP, 'data', 'transfers.jsonl'), { force: true });

const srv = createServerApp(serverCfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;
// 写回端口（approve-admin 等脚本从 config.json 读）
const rawCfg = JSON.parse(fs.readFileSync(serverCfgPath, 'utf8'));
rawCfg.port = port;
fs.writeFileSync(serverCfgPath, JSON.stringify(rawCfg, null, 2));

// ---------------- 2. agent-node 模拟设备 ----------------
const agentProcs = [];
for (let i = 0; i < DEVICES.length; i++) {
  const d = DEVICES[i];
  const inbox = path.join(TMP, `agent-${i}-inbox`);
  fs.mkdirSync(inbox, { recursive: true });
  const agentCfg = {
    serverWssUrl: `wss://127.0.0.1:${port}/agent`,
    deviceId: d.deviceId,
    deviceToken: tokens[i],
    pinnedCertSha256: [certFp],
    inboxDir: inbox,
    allowedRoots: [inbox],
    logsDir: path.join(TMP, `agent-${i}-logs`),
    maxConcurrentTransfers: 3,
    ...(d.identityPort ? { identityPort: d.identityPort } : {}),
  };
  const cfgPath = path.join(TMP, `agent-${i}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(agentCfg, null, 2));
  const proc = spawn(process.execPath, [path.join(ROOT, 'agent-node/src/index.js'), '--config', cfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (b) => process.env.SHOT_DEBUG && process.stderr.write(`[agent${i}] ${b}`));
  agentProcs.push(proc);
}

// 等服务端就绪
const httpsReq = (method, urlPath, headers = {}, body = null) =>
  new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const finalHeaders = payload
      ? { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers }
      : headers;
    const req = https.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent: false, rejectUnauthorized: false, headers: finalHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
let ready = false;
for (let i = 0; i < 80 && !ready; i++) {
  await sleep(250);
  ready = await httpsReq('GET', '/api/health').then((r) => r.status === 200).catch(() => false);
}
if (!ready) throw new Error('服务端未就绪');
await sleep(2500); // 等 agent 上线

// 播种：本机会话里放几条「CLI 身份」的消息（参与者条/点击筛选/名片统计需要有别人）
if (SEED_CHAT) {
  const localDevice = DEVICES.find((d) => d.local) || DEVICES[0];
  const auth = { Authorization: `Bearer ${CLI_TOKEN}` };
  const lines = ['来自 CLI 的第一条消息', 'CLI 再补一条（同一人，只占一个参与者 chip）'];
  for (const text of lines) {
    const r = await httpsReq('POST', `/api/devices/${localDevice.deviceId}/text`, auth, { text });
    if (r.status >= 400) console.warn(`播种文本失败：${r.status} ${r.body.slice(0, 120)}`);
    await sleep(150);
  }
}

// ---------------- 3. 无头 Chrome（CDP） ----------------
// 跨平台找 Chrome：CHROME_PATH > Playwright 自带 chromium > 系统安装路径
const chromeCandidates = [
  process.env.CHROME_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1255/chrome-win64/chrome.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1243/chrome-win64/chrome.exe'),
  process.env['PROGRAMFILES'] ? path.join(process.env['PROGRAMFILES'], 'Google/Chrome/Application/chrome.exe') : null,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const CHROME = chromeCandidates.find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('找不到 Chrome：设置 CHROME_PATH 指向可执行文件');
const cdpPort = 9300 + Math.floor(Math.random() * 400);
const profileDir = path.join(TMP, 'chrome-profile');
fs.rmSync(profileDir, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profileDir}`,
  '--ignore-certificate-errors',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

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
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails || {};
    const where = d.url ? ' @ ' + d.url.split('/').pop() + ':' + d.lineNumber + ':' + d.columnNumber : '';
    pageErrors.push('exception' + where + ': ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text || '?' ).toString().slice(0, 500));
  }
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

// ---------------- 4. 截图 ----------------
fs.mkdirSync(OUT_DIR, { recursive: true });
await send('Runtime.enable');
await send('Page.enable');

const orderedScenes = SCENES.filter((s) => !ONLY.length || ONLY.includes(s.name));
let okCount = 0;
const failures = [];
for (const scene of orderedScenes) {
  try {
    await send('Emulation.setDeviceMetricsOverride', {
      width: scene.viewport.width,
      height: scene.viewport.height,
      deviceScaleFactor: 1,
      mobile: scene.viewport.mobile,
    });
    await send('Page.navigate', { url: BASE + '/' });
    await sleep(1800);
    await waitFor(`document.readyState === 'complete' && !document.getElementById('sse-status')?.classList.contains('offline')`, 20000);
    if (scene.waitFor) await waitFor(scene.waitFor, 20000);
    if (scene.setup && scene.setup !== 'true') await evaluate(scene.setup);
    await sleep(600);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (!shot.result?.data) throw new Error('captureScreenshot 无数据');
    const file = path.join(OUT_DIR, `${scene.name}.png`);
    fs.writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
    okCount++;
    console.log(`  [OK] ${scene.name} -> ${path.relative(ROOT, file)}`);
    if (scene.reset) await evaluate(scene.reset).catch(() => {});
  } catch (err) {
    failures.push(`${scene.name}: ${err.message}`);
    console.log(`  [FAIL] ${scene.name}: ${err.message}`);
  }
}

if (pageErrors.length) console.log('  [页面错误] ' + [...new Set(pageErrors)].join('\n          | '));
console.log(`\n完成 ${okCount}/${orderedScenes.length} 张 -> ${path.relative(ROOT, OUT_DIR)}`);

cleanup();
process.exit(failures.length ? 1 : 0);

function cleanup() {
  try { ws?.close(); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  for (const p of agentProcs) { try { p.kill('SIGKILL'); } catch {} }
  try { srv.httpsServer.close(); } catch {}
}
