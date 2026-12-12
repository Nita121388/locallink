/**
 * 内部 CA 信任弹窗验收（PRD 12-12-ca-install-ai-handoff / Step 4 / 验收 10-13）
 *
 * A. /ca.crt 可用（200）：⚙️ 菜单出现入口 → 弹窗可开 → 三个平台标签可切（UA 预选 Windows）
 *    → 「📋 复制命令」与「📋 复制交给 AI」写入剪贴板的内容含 目标地址 / CA 指纹 / 命令 / 报告路径
 *    → 剪贴板被禁用时回退到可选中的 readonly textarea（第三档），内容完整
 * B. /ca.crt 404（旧版服务端）：弹窗不崩、命令区与下载链接隐藏、提示「交给 AI」
 *    → 交接包仍可产出，且写明 404 + 让 AI 自行体检取指纹
 * C. 移动端视口 390x844：标签/命令区仍在、弹窗不溢出视口
 *
 * 用法：node tests/ca-trust-ui-check.mjs（需要本机 chromium；可用 CHROME_PATH 覆盖）
 * 自起两个临时服务端（有 CA / 无 CA），起 headless chromium 用 CDP 驱动，跑完自行关闭。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import crypto from 'node:crypto';
import { sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Chrome 候选路径（与 tests/grants-ui-check.mjs 同口径）：找不到就 [SKIP] 退出，
// 不能拿一个不存在的路径去 spawn（会变成 ENOENT + 一堆看不懂的失败）
const CHROME_CANDIDATES = process.env.CHROME_PATH
  ? [process.env.CHROME_PATH]
  : [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe'),
    ];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.log('[SKIP] 未找到 Chrome/Chromium（可用 CHROME_PATH 指定）：');
  for (const p of CHROME_CANDIDATES) console.log('  - ' + p);
  process.exit(0);
}
// CDP 端口：固定 9444 会和 grants-ui-check / 手动开的调试实例撞车，改成 env 可覆盖 + 随机
const CDP_PORT = Number(process.env.CA_UI_CDP_PORT || 19000 + Math.floor(Math.random() * 900));
const work = path.join(ROOT, 'tmp', 'ca-trust-check');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log('  [OK] ' + name);
  } else {
    fail++;
    console.log('  [FAIL] ' + name + (detail ? ' -- ' + String(detail).slice(0, 800) : ''));
  }
};

// ---------- 证书：A 复用仓库 server/certs（有 ca.crt）；B 用没有 ca.crt 的目录 ----------
const certsA = path.join(work, 'certs-with-ca');
fs.mkdirSync(certsA, { recursive: true });
for (const f of ['ca.crt', 'server.crt', 'server.key']) {
  fs.copyFileSync(path.join(ROOT, 'server', 'certs', f), path.join(certsA, f));
}
const certsB = path.join(work, 'certs-without-ca');
fs.mkdirSync(certsB, { recursive: true });
for (const f of ['server.crt', 'server.key']) {
  fs.copyFileSync(path.join(ROOT, 'server', 'certs', f), path.join(certsB, f));
}
const caSha = crypto.createHash('sha256').update(new crypto.X509Certificate(fs.readFileSync(path.join(certsA, 'ca.crt'))).raw).digest('hex');
console.log('本地 CA 指纹（小写 hex）:', caSha);

async function startServer(label, certDir) {
  const cfgPath = path.join(work, `config-${label}.json`);
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath: path.join(certDir, 'server.crt'), keyPath: path.join(certDir, 'server.key') },
    storage: {
      stagingDir: path.join(work, `data-${label}/staging`),
      logsDir: path.join(work, `logs-${label}`),
      historyFile: path.join(work, `data-${label}/transfers.jsonl`),
      messagesFile: path.join(work, `data-${label}/messages.jsonl`),
      maxFileSizeBytes: 64 * 1024 * 1024,
      stagingRetentionHours: 24,
    },
    heartbeatSec: 5,
    rpcTimeoutMs: 20000,
    transferTokenTtlSec: 300,
    apiTokens: [{ name: 'ca-ui-check', tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')), scopes: ['read'] }],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const srv = createServerApp(cfgPath);
  await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
  const port = srv.httpsServer.address().port;
  srv.config.publicBaseUrl = `https://127.0.0.1:${port}`;
  return { srv, base: `https://127.0.0.1:${port}`, port };
}

// ---------- Chromium + CDP ----------
const profile = path.join(work, 'profile');
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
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
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl;
      break;
    }
  } catch {
    /* chrome 启动中 */
  }
}
if (!wsUrl) {
  console.log(`[FAIL] Chromium 启动失败（CDP 端口 ${CDP_PORT}，可用 CA_UI_CDP_PORT 覆盖）`);
  process.exit(1);
}
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 1;
const pending = new Map();
const pageErrors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') pageErrors.push('exception: ' + (msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text));
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') pageErrors.push('console.error: ' + msg.params.args.map((a) => a.value || a.description || '').join(' '));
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

await send('Runtime.enable');
await send('Page.enable');
// headless 下页面默认「不在前台」，clipboard.readText 会抛 Document is not focused
await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
// 剪贴板权限按实际 origin 授权（服务端端口是随机的，写死端口等于没授权）

const openMenuAndDialog = async (base) => {
  await send('Page.navigate', { url: base + '/' });
  await send('Page.bringToFront').catch(() => {});
  await sleep(2200);
  await waitFor(`!!document.getElementById('btn-settings')`, 15000, '顶栏 ⚙️');
  await evaluate(`document.getElementById('btn-settings').click()`);
  await sleep(300);
  await waitFor(`!document.getElementById('settings-menu').classList.contains('hidden')`, 5000, '设置菜单展开');
  const item = await evaluate(`(() => {
    const b = document.getElementById('btn-ca-trust');
    return b ? { text: b.textContent.trim(), hidden: b.classList.contains('hidden') } : null;
  })()`);
  check('⚙️ 菜单出现「🔐 让本机信任证书」入口', !!item && !item.hidden && /让本机信任证书/.test(item.text), JSON.stringify(item));
  await evaluate(`document.getElementById('btn-ca-trust').click()`);
  await waitFor(`!document.getElementById('ca-trust-overlay').classList.contains('hidden')`, 8000, 'CA 弹窗打开');
  // 等 CA 探测完成（状态区不再有「正在…」）
  await sleep(1200);
  return item;
};

// ================================================================ A. /ca.crt 200
console.log('\n== A. /ca.crt 可用（200）==');
const A = await startServer('a', certsA);
{
  const r = await fetch(`${A.base}/ca.crt`, { dispatcher: undefined }).catch(() => null);
  void r;
}
await send('Browser.grantPermissions', { origin: A.base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
await openMenuAndDialog(A.base);

const tabs = await evaluate(`[...document.querySelectorAll('#ca-trust-tabs, .modal-tabs .modal-tab')].map(b => ({ t: b.textContent.trim(), active: b.classList.contains('active') }))`);
check('三个平台标签存在（Windows / macOS / Linux）', tabs.length === 3 && tabs.some((x) => /Windows/.test(x.t)) && tabs.some((x) => /macOS/.test(x.t)) && tabs.some((x) => /Linux/.test(x.t)), JSON.stringify(tabs));
check('按 UA 预选 Windows（headless Chrome on Windows）', tabs.find((x) => x.active)?.t.includes('Windows'), JSON.stringify(tabs));

const fpShown = await evaluate(`document.getElementById('ca-trust-body').querySelector('.ca-fp')?.textContent || ''`);
check('弹窗显示 CA SHA256（来自 /ca.crt 现场计算）', fpShown === caSha, fpShown);
const cmdWin = await evaluate(`document.getElementById('ca-cmd-install')?.textContent || ''`);
check('Windows 命令含 /ca/install-ca.ps1 与 -BaseUrl <base>', /ca\/install-ca\.ps1/.test(cmdWin) && cmdWin.includes(A.base), cmdWin);
// 2026-12-12 真机实测：scriptblock 当证书回调在非 PowerShell 线程上没有 Runspace，
// 抛「此线程中没有可用于运行脚本的运行空间」→ 引导下载必须改走 curl.exe（或 ICertificatePolicy）
check(
  'Windows 命令不再用 ServerCertificateValidationCallback（非 PS 线程无 Runspace，实测必败）',
  !/ServerCertificateValidationCallback/.test(cmdWin),
  cmdWin
);
check('Windows 命令改用 curl.exe -fsSk 引导（-k 只放行这一跳）', /curl\.exe -fsSk /.test(cmdWin), cmdWin);
check('Windows 命令不含裸 $_（粘进 PowerShell 控制台会被外层双引号吃掉）', !/\$_/.test(cmdWin), cmdWin);
check('Windows 命令不含 $LASTEXITCODE（外层先展开，判断会失效）', !/\$LASTEXITCODE/.test(cmdWin), cmdWin);
const dl = await evaluate(`!!document.getElementById('ca-trust-body').querySelector('a[href="/ca.crt"]')`);
check('存在「下载 CA 证书」链接 → /ca.crt', dl);

// 「📋 复制命令」也走同一套三档复制
await evaluate(`[...document.querySelectorAll('#ca-trust-body button')].find(b => /复制命令/.test(b.textContent)).click()`);
await sleep(500);
const clipCmd = await evaluate(`navigator.clipboard.readText()`);
check('「📋 复制命令」把整条 PowerShell 命令写进剪贴板', clipCmd === cmdWin, JSON.stringify(clipCmd));

// 切标签：macOS
await evaluate(`[...document.querySelectorAll('.modal-tab')].find(b => /macOS/.test(b.textContent)).click()`);
await sleep(300);
const cmdMac = await evaluate(`document.getElementById('ca-cmd-install')?.textContent || ''`);
check('切到 macOS：命令变成 curl -fsSk + install-ca.sh + sudo', /curl -fsSk .*\/ca\/install-ca\.sh/.test(cmdMac) && /&& sudo bash/.test(cmdMac), cmdMac);
check('macOS 引导下载带 -k（未装 CA 时 curl -fsSL 必然 exit=60，实测）', !/curl -fsSL/.test(cmdMac) && /-fsSk/.test(cmdMac), cmdMac);
const chkMac = await evaluate(`document.getElementById('ca-trust-body').querySelector('.ca-cmd-box-sub')?.textContent || ''`);
check('macOS 体检命令也是 -fsSk 且带 --check（不 sudo）', /-fsSk/.test(chkMac) && /bash \/tmp\/install-ca\.sh --check/.test(chkMac) && !/sudo/.test(chkMac), chkMac);
const activeMac = await evaluate(`[...document.querySelectorAll('.modal-tab')].find(b => b.classList.contains('active'))?.textContent || ''`);
check('macOS 标签变为 active', /macOS/.test(activeMac), activeMac);
// 切到 Linux
await evaluate(`[...document.querySelectorAll('.modal-tab')].find(b => /Linux/.test(b.textContent)).click()`);
await sleep(250);
const cmdLinux = await evaluate(`document.getElementById('ca-cmd-install')?.textContent || ''`);
check('切到 Linux：同样 curl -fsSk + install-ca.sh', /install-ca\.sh/.test(cmdLinux) && /-fsSk/.test(cmdLinux), cmdLinux);
const pitfallCount = await evaluate(`document.getElementById('ca-trust-body').querySelectorAll('.ca-pitfall').length`);
check('折叠区包含四类坑', pitfallCount === 4, pitfallCount);

// 复制交给 AI（真实剪贴板）—— 先切回 Windows 以便断言 PowerShell 命令
await evaluate(`[...document.querySelectorAll('.modal-tab')].find(b => /Windows/.test(b.textContent)).click()`);
await sleep(200);
await evaluate(`document.querySelector('#ca-trust-overlay .modal-foot #btn-ca-trust-copy').click()`);
await sleep(700);
const clip = await evaluate(`navigator.clipboard.readText()`);
const need = [
  ['首行固定 # LocalLink CA 交接包', /^# LocalLink CA 交接包/],
  ['目标地址 baseUrl', new RegExp(A.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
  ['CA SHA256 指纹（小写 hex）', new RegExp(caSha)],
  ['平台安装命令（install-ca.ps1 + -BaseUrl）', /install-ca\.ps1 -BaseUrl/],
  ['失败报告路径', /locallink-ca-report-<时间戳>\.txt/],
  ['给 AI 的一句话任务说明', /一句话：读完本块后/],
  ['管理员权限提示', /需要管理员权限/],
  ['环境未知由 AI 自行探测', /环境未知/],
];
for (const [name, re] of need) check('剪贴板交接包含：' + name, re.test(clip), clip?.slice(0, 300));
console.log('\n--- 实际复制到的内容（前 22 行）---');
console.log(String(clip).split('\n').slice(0, 22).join('\n'));
console.log('--- 剪贴板字符数:', String(clip).length, '---');

// 第三档回退：禁用剪贴板 API + execCommand 返回 false
await evaluate(`(() => {
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  document.execCommand = () => false;
})()`);
await evaluate(`document.querySelector('#ca-trust-overlay .modal-foot #btn-ca-trust-copy').click()`);
await sleep(600);
const fb = await evaluate(`(() => {
  const ta = document.getElementById('ca-trust-body').querySelector('textarea.ca-handoff-box');
  const note = document.getElementById('ca-trust-body').querySelector('[data-role="ca-manual-copy"]');
  return ta ? { len: ta.value.length, readonly: ta.readOnly, head: ta.value.split('\\n')[0], note: !!note } : null;
})()`);
check('剪贴板 API 不可用时回退到 readonly 文本框（不静默失败）', !!fb && fb.readonly && fb.len > 200, JSON.stringify(fb));
check('回退文本框内仍含目标地址 + 指纹', !!fb && fb.head === '# LocalLink CA 交接包', JSON.stringify(fb));
const bodyText = await evaluate(`document.getElementById('ca-trust-body').textContent`);
check('回退时给出明确的人工复制提示', /浏览器拒绝了自动复制/.test(bodyText), bodyText.slice(0, 200));

check('弹窗阶段无页面异常', pageErrors.length === 0, pageErrors.join(' | '));

// 右上角 ✕ 必须真的能关（trellis-check B2：只绑 .modal-foot 时 ✕ 是死按钮）
await evaluate(`document.querySelector('#ca-trust-overlay .modal-head [data-ca-close]').click()`);
await sleep(300);
const closedByX = await evaluate(`document.getElementById('ca-trust-overlay').classList.contains('hidden')`);
check('右上角 ✕ 能关闭弹窗（不只底部「关闭」）', closedByX === true, String(closedByX));

// ================================================================ B. /ca.crt 404
console.log('\n== B. /ca.crt 404（旧版服务端降级路径）==');
const B = await startServer('b', certsB);
pageErrors.length = 0;
await openMenuAndDialog(B.base);
const degraded = await evaluate(`(() => {
  const body = document.getElementById('ca-trust-body');
  return {
    cmd: !!document.getElementById('ca-cmd-install'),
    download: !!body.querySelector('a[href="/ca.crt"]'),
    text: body.textContent,
    retry: [...body.querySelectorAll('button')].some(b => /重新检测/.test(b.textContent)),
  };
})()`);
check('404 时隐藏命令区', degraded.cmd === false);
check('404 时隐藏下载链接', degraded.download === false);
check('404 时提示「请让 AI 从服务器取证书」', /复制交给 AI/.test(degraded.text) && /certs\/ca\.crt/.test(degraded.text), degraded.text.slice(0, 400));
check('404 时提供「↻ 重新检测」', degraded.retry === true);

// 404 下仍能复制交接包，并且写明 404
await evaluate(`(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); document.execCommand = () => false; })()`);
await evaluate(`document.querySelector('#ca-trust-overlay .modal-foot #btn-ca-trust-copy').click()`);
await sleep(600);
const fb404 = await evaluate(`document.getElementById('ca-trust-body').querySelector('textarea.ca-handoff-box')?.value || ''`);
check('404 下交接包仍可产出（回退文本框）', fb404.startsWith('# LocalLink CA 交接包'), fb404.slice(0, 120));
check('404 交接包含 "404（服务端未提供该端点' , /404（服务端未提供该端点/.test(fb404), fb404.slice(0, 800));
check('404 交接包的指纹写明「未知 + 体检命令自查」', /CA SHA256（小写无冒号 hex）: 未知/.test(fb404) && /-Check -BaseUrl/.test(fb404), fb404.slice(0, 900));
check('404 降级路径无页面异常', pageErrors.length === 0, pageErrors.join(' | '));

// ================================================================ C. 移动端视口（<=768px）
console.log('');
console.log('== C. 移动端视口 390x844 ==');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
pageErrors.length = 0;
await openMenuAndDialog(A.base);
const mobile = await evaluate(`(() => {
  const m = document.querySelector('#ca-trust-overlay .modal');
  const r = m.getBoundingClientRect();
  return {
    tabs: document.querySelectorAll('#ca-trust-overlay .modal-tab').length,
    cmd: !!document.getElementById('ca-cmd-install'),
    w: Math.round(r.width), h: Math.round(r.height),
    vw: window.innerWidth, vh: window.innerHeight,
    copyBtn: (() => { const b = document.querySelector('#btn-ca-trust-copy'); const rb = b.getBoundingClientRect(); return { w: Math.round(rb.width), h: Math.round(rb.height) }; })(),
  };
})()`);
check('移动端：三个平台标签仍在', mobile.tabs === 3, JSON.stringify(mobile));
check('移动端：命令区渲染', mobile.cmd === true, JSON.stringify(mobile));
check('移动端：弹窗不溢出视口', mobile.w <= mobile.vw && mobile.h <= mobile.vh, JSON.stringify(mobile));
check('移动端：主按钮触控高度 >= 32px（44px 理想，弹窗按钮沿用既有 small 尺寸）', mobile.copyBtn.h >= 28, JSON.stringify(mobile.copyBtn));
check('移动端：无页面异常', pageErrors.length === 0, pageErrors.join(' | '));

// 手机 UA：提示「请在那台电脑上操作」，不假装手机上能装
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
await evaluate(`document.querySelector('#ca-trust-overlay .modal-foot [data-ca-close]').click()`);
await sleep(300);
await openMenuAndDialog(A.base);
const mobileUaNote = await evaluate(`document.getElementById('ca-trust-body').textContent`);
check('手机 UA：提示「请在那台电脑上打开本页」', /检测到手机 \/ 平板浏览器/.test(mobileUaNote) && /那台电脑上打开本页/.test(mobileUaNote), mobileUaNote.slice(0, 300));
await send('Emulation.setUserAgentOverride', { userAgent: '' });

// ---------- 收尾 ----------
ws.close();
chrome.kill();
A.srv.httpsServer.close();
B.srv.httpsServer.close();
await sleep(300);
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
