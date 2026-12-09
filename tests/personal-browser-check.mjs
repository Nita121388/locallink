/**
 * 个人公网模式真实浏览器验收（设计 09 §9.4）
 *
 * 覆盖：P1 门禁/6 位码敲门 → 实时获批 → 合体安装指引 → P4 工作台（环境胶囊/接入新设备双 Tab/本地 SVG 真二维码）
 *      → P5 公司离线只读 → P6 移动端 4 Tab / 紧急关闭执行，全程零 JS 错误。
 *
 * 用法：node tests/personal-browser-check.mjs（需本机 Chromium；CHROME_PATH 可覆盖）
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex, hashMasterPassphrase } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'tmp', 'personal-browser-check');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

// 2026-12-10 审计修复：补 macOS/Linux Chrome 候选，否则本机永远 SKIP、这个 UI 回归形同虚设
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe'),
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[CHROME_CANDIDATES.length - 1];
if (!fs.existsSync(CHROME)) {
  console.log(`[SKIP] 未找到 Chromium: ${CHROME}（可用 CHROME_PATH 指定）`);
  process.exit(0);
}

// ---------- 证书 + personal 服务端 ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const MASTER = 'browser-master-pass';
const apiToken = crypto.randomBytes(32).toString('hex');
const deviceId = crypto.randomUUID();
const cfgPath = path.join(root, 'config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    serverMode: 'personal',
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(root, 'staging'),
      logsDir: path.join(root, 'logs'),
      historyFile: path.join(root, 'transfers.jsonl'),
      messagesFile: path.join(root, 'messages.jsonl'),
      mobileStagingDir: path.join(root, 'mobile-staging'),
    },
    heartbeatSec: 5,
    rpcTimeoutMs: 10000,
    auth: { master: hashMasterPassphrase(MASTER), guest: { enabled: true } },
    apiTokens: [{ name: 'browser-owner', tokenSha256: sha256Hex(apiToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [{ deviceId, label: 'BROWSER-CLOUD', tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')), platform: 'linux' }],
  })
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const httpsReq = (method, urlPath, { headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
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
          } catch {}
          resolve({ status: res.statusCode, headers: { 'set-cookie': res.headers['set-cookie'] || [] }, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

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

const errors = [];
const navEvents = []; // Page.frameNavigated / frameRequestedNavigation 的 URL，用来断言「选中即跳转」
const profileDir = path.join(root, 'profile');
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-port=9444',
    `--user-data-dir=${profileDir}`,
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
    const list = await (await fetch('http://127.0.0.1:9444/json/list')).json();
    const page = list.find((t) => t.type === 'page');
    wsUrl = page?.webSocketDebuggerUrl || null;
  } catch {}
}
if (!wsUrl) {
  console.log('[FAIL] Chromium 启动失败');
  try { chrome.kill(); } catch {}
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
  if (msg.method === 'Page.frameNavigated' && msg.params?.frame?.url) navEvents.push(msg.params.frame.url);
  if (msg.method === 'Page.frameRequestedNavigation' && msg.params?.url) navEvents.push(msg.params.url);
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description || 'exception');
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    errors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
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
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(200);
  }
  throw new Error('等待超时: ' + (label || expression));
};

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // 设备网入口的唯一依据是本机 agent 自报的已加入网（2026-12-08 改）：
  // 用一个假自证服务声明「这台机器加入了 2 个网：本页这个云端 + 一个公司网」，
  // 并把公司网的本机快照写进 localStorage，才能验到下拉切换 + 离线只读。
  const WORK_ORIGIN = 'https://work-net.example.com';
  const fakeIdentity = (payload) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ hostname: 'FAKE', platform: 'windows', agentVer: '0.1.0', webLoginKey: 'x'.repeat(64), ...payload }));
    });
    return srv;
  };
  const idCloud = fakeIdentity({ deviceId: 'FAKE-CLOUD', profile: 'personal', baseUrl: BASE });
  const idWork = fakeIdentity({ deviceId: 'FAKE-WORK', profile: 'work', baseUrl: WORK_ORIGIN });
  await new Promise((r) => idCloud.listen(0, '127.0.0.1', r));
  await new Promise((r) => idWork.listen(0, '127.0.0.1', r));
  const sealedWorkCache = JSON.stringify({
    updatedAt: Date.now(),
    devices: [{ deviceId: 'cached-pc-1', label: 'CACHED-PC', platform: 'windows', online: false, status: 'cached' }],
    messages: { 'cached-pc-1': [{ id: 'm1', from: 'cached-pc-1', to: 'me', kind: 'text', text: '缓存消息', ts: Date.now() }] },
  });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.LOCALLINK_IDENTITY_PORTS = [${idCloud.address().port}, ${idWork.address().port}];
      try { localStorage.setItem('locallink_cache_${WORK_ORIGIN}', ${JSON.stringify(sealedWorkCache)}); } catch {}
    `,
  });
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1600);

  // ---------- P1 门禁页 ----------
  await waitFor(`!document.getElementById('v2-gate').classList.contains('hidden')`, 15000, '门禁页出现');
  const gateState = await evaluate(`(() => {
    const g = document.getElementById('v2-gate');
    return {
      title: g.querySelector('.g-title')?.textContent || '',
      badge: g.querySelector('.g-net')?.textContent || '',
      hasName: !!g.querySelector('.g-input'),
      hasFallback: !!g.querySelector('.g-claim-toggle'),
      hasBodyList: !!document.querySelector('#device-list .device-item'),
    };
  })()`);
  check('未认证访问渲染门禁页（不泄露设备列表）', /加入设备网|确认身份/.test(gateState.title) && /设备网/.test(gateState.badge) && !gateState.hasBodyList, JSON.stringify(gateState));
  check('门禁页含设备名输入与主口令折叠兜底', gateState.hasName && gateState.hasFallback);

  // 「让 AI agent 替我加入」：敲门前就能一键复制（路径/服务端地址/设备名都填好）
  await evaluate(`(() => {
    const input = document.querySelector('#v2-gate .g-input');
    input.value = 'Browser-MacBook';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const agentCmd = await evaluate(`(() => {
    const btns = [...document.querySelectorAll('#v2-gate .g-agent-btn')];
    const btn = btns[0];
    if (!btn) return null;
    // 无头浏览器读剪贴板要权限：拦一下 writeText 把内容接住（测完还原）
    window.__copied = '';
    window.__origWriteText = navigator.clipboard && navigator.clipboard.writeText;
    if (window.__origWriteText) navigator.clipboard.writeText = async (t) => { window.__copied = String(t); };
    btn.click();
    return btn.textContent;
  })()`);
  check('敲门前就有「复制命令给 AI agent」入口', /AI agent/.test(agentCmd || ''), String(agentCmd));
  const agentCopy = await evaluate(`(async () => {
    await new Promise((r) => setTimeout(r, 300));
    const got = window.__copied || '';
    if (window.__origWriteText && navigator.clipboard) navigator.clipboard.writeText = window.__origWriteText;
    return got;
  })()`);
  check(
    '复制的命令含 pair request + 服务端地址 + 设备名',
    /pair request/.test(agentCopy) && agentCopy.includes('--server https://') && agentCopy.includes('Browser-MacBook'),
    String(agentCopy).slice(0, 160)
  );

  // 敲门
  await evaluate(`(() => {
    document.querySelector('#v2-gate .g-btn-primary').click();
    return true;
  })()`);
  await waitFor(`!!document.querySelector('#v2-gate .g-code6')`, 15000, '等待审批态');
  const waitState = await evaluate(`(() => {
    const g = document.getElementById('v2-gate');
    return {
      name: g.querySelector('.g-code6')?.textContent || '',
      label: g.querySelector('.g-code-label')?.textContent || '',
      agentBtn: !!g.querySelector('.g-code-box .g-agent-btn'),
    };
  })()`);
  check('等待审批只显示设备名，不再展示 6 位确认码', /Browser-MacBook/.test(waitState.name) && !/\d{3}\s\d{3}/.test(waitState.name), JSON.stringify(waitState));
  check('等待态提示去别的设备点同意 + 可交给 AI 接手', /同意加入/.test(waitState.label) && waitState.agentBtn, JSON.stringify(waitState));

  // 服务端主人审批
  const master = await httpsReq('POST', '/api/auth/master-login', { body: { passphrase: MASTER } });
  const masterCookie = (master.headers['set-cookie'][0] || '').split(';')[0];
  const pending = await httpsReq('GET', '/api/pair/pending', { headers: { Cookie: masterCookie } });
  const req = (pending.json?.requests || []).find((r) => r.deviceName === 'Browser-MacBook');
  check('主人端待审批列表按设备名就能认出是哪台', !!req, JSON.stringify((pending.json?.requests || []).map((r) => r.deviceName)));
  await httpsReq('POST', `/api/pair/${req.requestId}/decide`, { headers: { Cookie: masterCookie }, body: { action: 'approve' } });

  // 新设备浏览器自动换凭证 + 展示安装引导（Windows 主推下载双击安装）
  await waitFor(`!!document.querySelector('#v2-gate .g-success')`, 15000, '获批成功态');
  const approved = await evaluate(`({
    hasCmd: !!document.querySelector('#v2-gate .g-cmd-box code'),
    cmd: document.querySelector('#v2-gate .g-cmd-box code')?.textContent || '',
    download: document.querySelector('#v2-gate .g-actions-row a.g-btn')?.getAttribute('href') || '',
    actions: document.querySelectorAll('#v2-gate .g-actions-row > *').length,
    copyLabel: document.querySelector('#v2-gate .g-actions-row .g-btn-primary')?.textContent || '',
    detect: !!document.querySelector('#v2-gate .g-detect'),
    help: document.querySelectorAll('#v2-gate details').length,
    steps: document.querySelectorAll('#v2-gate .g-step').length,
  })`);
  check('获批后展示安装引导（安装命令或 .cmd 下载）', (approved.hasCmd && /install\.(sh|ps1)/.test(approved.cmd)) || /install\.cmd$/.test(approved.download), JSON.stringify({ cmd: approved.cmd.slice(0, 60), download: approved.download }));
  check('提供「已上线」自动检测条 + 失败帮助', approved.detect && approved.help >= 1, JSON.stringify({ detect: approved.detect, help: approved.help }));
  // 2026-12-10 审计：下载双击安装（.cmd）只在 Windows 浏览器出现（v2.js deviceInstallHint isWin）。
  // 非 Windows 上断言「只有复制」+ 命令是 curl 版，避免平台相关误报。
  if (process.platform === 'win32') {
    check('复制命令与下载安装两种方式并列可见', approved.actions === 2 && /一键复制安装命令/.test(approved.copyLabel || '') && /install.cmd$/.test(approved.download), JSON.stringify({ actions: approved.actions, copy: /一键复制/.test(approved.copyLabel || ''), download: approved.download }));
  } else {
    check('非 Windows：复制 curl 安装命令（无 .cmd 下载）', approved.actions === 1 && /一键复制安装命令/.test(approved.copyLabel || '') && /curl -fsSL/.test(approved.cmd), JSON.stringify({ actions: approved.actions, copy: /一键复制/.test(approved.copyLabel || ''), cmd: approved.cmd.slice(0, 60) }));
  }
  check('安装说明含 4 步进度', approved.steps === 4, String(approved.steps));

  // 刷新进入工作台（Cookie 已签给新设备）
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1800);
  await waitFor(`!!document.getElementById('v2-env-switch') && !document.getElementById('v2-env-switch').classList.contains('hidden')`, 15000, '工作台环境胶囊');
  const wb = await evaluate(`({
    gateHidden: document.getElementById('v2-gate').classList.contains('hidden'),
    envIsSelect: !!document.querySelector('#v2-env-switch .env-select'),
    envOptions: document.querySelectorAll('#v2-env-switch .env-select option').length,
    addBtn: !document.getElementById('v2-sidebar-add').classList.contains('hidden'),
    bell: !document.getElementById('v2-approval-bell').classList.contains('hidden'),
    devices: document.querySelectorAll('#device-list .device-item').length,
    platformTags: document.querySelectorAll('#device-list .micro-tag').length,
  })`);
  check('P4 工作台：设备网入口（只列本机已加入的网）+ 接入新设备入口 + 审批铃铛', wb.gateHidden && wb.envIsSelect && wb.envOptions >= 2 && wb.addBtn && wb.bell, JSON.stringify(wb));
  check('设备行展示平台微标', wb.platformTags >= 1, String(wb.platformTags));

  // 接入新设备双 Tab + 真二维码
  await evaluate(`document.getElementById('v2-sidebar-add').click(); true`);
  await waitFor(`!document.getElementById('v2-add-device-overlay').classList.contains('hidden')`, 5000, '接入弹窗');
  const desktopTab = await evaluate(`({
    tabs: document.querySelectorAll('#v2-add-device-body .modal-tab').length,
    url: document.querySelector('#v2-add-device-body .pair-url-row code')?.textContent || '',
  })`);
  check('接入弹窗含电脑/手机双 Tab + 敲门网址', desktopTab.tabs === 2 && desktopTab.url.startsWith('https://'), JSON.stringify(desktopTab));

  await evaluate(`document.querySelectorAll('#v2-add-device-body .modal-tab')[1].click(); true`);
  await waitFor(`!!document.querySelector('#v2-add-device-body .qr-box svg')`, 10000, '二维码 SVG');
  const qr = await evaluate(`(() => {
    const svg = document.querySelector('#v2-add-device-body .qr-box svg');
    return { rects: svg.querySelectorAll('rect').length, size: svg.getAttribute('viewBox'), countdown: /有效剩余/.test(document.querySelector('#v2-add-device-body .qr-meta')?.textContent || '') };
  })()`);
  check('手机 Tab 渲染本地 SVG 真二维码（多模块 + 倒计时）', qr.rects > 100 && qr.countdown, JSON.stringify(qr));
  await evaluate(`document.getElementById('v2-add-device-close').click(); true`);

  // P5 已加入的另一个设备网（公司网）：下拉只做导航，不再页内假切
  const p5 = await evaluate(`(() => {
    const sel = document.querySelector('#v2-env-switch .env-select');
    return {
      hasSelect: !!sel,
      options: [...(sel?.options || [])].map((o) => o.value),
      value: sel?.value || '',
      offlineStrip: document.getElementById('v2-offline-strip').classList.contains('visible'),
      jumpBtn: !!document.querySelector('#v2-env-switch .env-cloud-jump'),
    };
  })()`);
  check('P5 环境下拉列出本机已加入的两个网，并选中当前网', p5.hasSelect && p5.options.length >= 2 && p5.options.includes(WORK_ORIGIN) && p5.value === BASE, JSON.stringify(p5));
  check('P5 页内假切与跳转按钮残影都已移除', !p5.jumpBtn && !p5.offlineStrip, JSON.stringify(p5));

  // 选中别的网 = 真跳转：先挂监听，再改 select
  const navWait = (async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (navEvents.some((u) => u.startsWith(WORK_ORIGIN))) return true;
      await sleep(150);
    }
    return false;
  })();
  await evaluate(`(() => {
    const sel = document.querySelector('#v2-env-switch .env-select');
    sel.value = ${JSON.stringify(WORK_ORIGIN)};
    sel.dispatchEvent(new Event('change'));
    return true;
  })()`);
  check('P5 选中另一个设备网即跳转到该网址', await navWait, JSON.stringify(navEvents));
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1800);
  await waitFor(`!!document.getElementById('v2-env-switch')`, 15000, '回到本网工作台');

  // P6 移动端
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(600);
  const mobile = await evaluate(`({
    bodyClass: document.body.classList.contains('v2-mobile'),
    tabbar: getComputedStyle(document.getElementById('v2-tabbar')).display,
    tabs: document.querySelectorAll('#v2-tabbar [data-mtab]').length,
  })`);
  check('P6 <=768px 启用移动布局与底部 4 Tab', mobile.bodyClass && mobile.tabs === 4 && mobile.tabbar !== 'none', JSON.stringify(mobile));
  await evaluate(`document.querySelector('#v2-tabbar [data-mtab="me"]').click(); true`);
  await sleep(300);
  const meTab = await evaluate(`({
    sheet: getComputedStyle(document.getElementById('v2-m-me')).display !== 'none',
    emergency: !!document.getElementById('v2-emergency-exec-off'),
    envSelect: !!document.getElementById('v2-mobile-env'),
    register: !!document.getElementById('v2-register-mobile'),
  })`);
  check('P6「我的」Tab：环境下拉 + 紧急关闭执行安全阀 + 手机登记', meTab.sheet && meTab.emergency && meTab.envSelect && meTab.register, JSON.stringify(meTab));
  await evaluate(`document.querySelector('#v2-tabbar [data-mtab="approve"]').click(); true`);
  await sleep(300);
  check('P6 审批 Tab 可打开（红点/审批列表容器存在）', await evaluate(`getComputedStyle(document.getElementById('v2-m-approve')).display !== 'none'`));

  check('全程零 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '));

  console.log(`\n${fail === 0 ? '🎉' : '❌'} personal 浏览器验收：${pass} 项通过 / ${fail} 项失败`);
} catch (err) {
  console.log("[FAIL] 浏览器验收异常: " + (err && err.message ? err.message : err));
  if (errors.length) console.log("  JS 错误: " + errors.slice(0, 2).join(" | "));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { srv.shutdown(); } catch {}
  await sleep(400);
  // Windows 上 headless Chrome 刚退出时 profile 仍被占用，清理失败不影响验收结论
  if (!process.env.KEEP_E2E_TMP) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  }
  process.exit(fail === 0 ? 0 : 1);
}
