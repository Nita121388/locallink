/**
 * 真实浏览器验收（无第三方依赖：CDP + Node 22 内置 WebSocket）
 * 用法：node tests/browser-check.mjs（需要本机已安装 Playwright 的 chromium；可用 CHROME_PATH 覆盖）
 * 覆盖：三栏布局 / 本机识别 / 聊天视图发文本 / CMD 执行 + ExecCard 折叠复制 / 列表视图 / 右侧 Skill 引导
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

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
const execFileAsync = promisify(execFile);

// ---------- 1. 起服务端 + Agent ----------
const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
// 第二个参与者：CLI Token 身份（验证参与者条/点击筛选/名片真实统计）
const cliToken = crypto.randomBytes(32).toString('hex');
// 管理员 API Token（侧栏新流程需要主人批准凭证申请）
const adminApiToken = crypto.randomBytes(32).toString('hex');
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
  // 旧账号体系残留字段：去账号化后应被忽略（兼容测试）
  users: [{ username: 'legacy', salt: 'x', hash: 'y', scopes: ['admin'] }],
  admin: { username: 'legacy', passwordSalt: 'x', passwordHash: 'y', sessionTtlHours: 12 },
  apiTokens: [
    { name: 'browser-check-cli', tokenSha256: sha256Hex(cliToken), scopes: ['read', 'transfer', 'exec'] },
    { name: 'browser-check-admin', tokenSha256: sha256Hex(adminApiToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
  ],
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
};
fs.writeFileSync(path.join(root, 'agent-config.json'), JSON.stringify(agentCfg, null, 2));
// 2026-12-10 审计修复：Windows 专属（.exe 被控端）在 macOS/Linux 上无法运行，以前直接 EACCES 崩。
// 与 tests/e2e-test.mjs 同款守门：非 Windows 打印说明后跳过（跨平台链路用 tests/personal-e2e-test.mjs）。
if (process.platform !== 'win32') {
  console.log(`[skip] 本测试需要 Windows 编译产物 AnyDoorAgent.exe，当前平台 ${process.platform} 跳过。`);
  console.log('       跨平台替代：node docs/polish/tools/shot.mjs（agent-node 模拟设备，14 场景）');
  console.log('                     node tests/personal-e2e-test.mjs（agent-node 全链路）。');
  process.exit(0);
}
const agent = spawn(
  path.resolve('agent/bin/AnyDoorAgent.exe'),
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

// 把真实端口写回临时 config（approve-admin.js 从 config.json 读端口；不动其他字段以免丢 auth.secret）
{
  const cfgPath = path.join(root, 'server-config.json');
  const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  rawCfg.port = port;
  fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
}

try {
  // ---------- 3. 去账号化 + 权限纠偏：本机 Agent 自动免登为「本机设备主人」（非管理员） ----------
  await waitFor(`!!document.getElementById('auth-badge')`, 15000, '顶栏身份徽标');
  await waitFor(`/本机/.test(document.getElementById('auth-badge').textContent)`, 15000, '本机设备主人身份');
  const badgeText = await evaluate(`document.getElementById('auth-badge').textContent`);
  check('本机连服自动免登为设备主人（💻 本机 · 设备名）', /💻 本机 · BROWSER-PC/.test(badgeText), badgeText);
  check('设备主人不再自动是管理员（设计 08 权限纠偏）', !/管理员/.test(badgeText), badgeText);
  const accountUiGone = await evaluate(`({
    login: !!document.getElementById('login-overlay'),
    account: !!document.getElementById('account-overlay'),
    btnAccount: !!document.getElementById('btn-account'),
    btnLogout: !!document.getElementById('btn-logout'),
    btnMarkLocal: !!document.getElementById('btn-mark-local'),
    recovery: !!document.getElementById('recovery-overlay')
  })`);
  check(
    '登录/账号/退出/设为本机/恢复码 UI 全部消失',
    Object.values(accountUiGone).every((v) => !v),
    JSON.stringify(accountUiGone)
  );

  // ---------- 3a. ⚙️ 二级菜单：收纳身份信息 + 随机头像 + 管理员登录（主界面零打扰） ----------
  await evaluate(`document.getElementById('btn-settings').click(); true`);
  await sleep(200);
  const menuState = await evaluate(`(() => {
    const menu = document.getElementById('settings-menu');
    const adminBtn = document.getElementById('btn-admin-identity');
    const offBtn = document.getElementById('btn-admin-off');
    const sub = offBtn?.querySelector('.settings-item-sub');
    return {
      open: !menu.classList.contains('hidden'),
      adminInsideMenu: !!adminBtn && menu.contains(adminBtn),
      adminVisible: !!adminBtn && !adminBtn.classList.contains('hidden'),
      offVisible: !!offBtn && !offBtn.classList.contains('hidden'),
      tooltip: sub ? sub.textContent.trim() : '',
      hasRandomAvatar: !!document.getElementById('btn-random-avatar'),
      hasName: (document.getElementById('settings-name').textContent || '').length > 0,
      renameRandomInsideMenu: !!document.getElementById('btn-rename-device') && menu.contains(document.getElementById('btn-rename-device')),
      renameCustomInsideMenu: !!document.getElementById('btn-rename-custom') && menu.contains(document.getElementById('btn-rename-custom')),
      renameRandomVisible: !document.getElementById('btn-rename-device').classList.contains('hidden'),
      renameCustomVisible: !document.getElementById('btn-rename-custom').classList.contains('hidden'),
      // 与随机头像同组（同一 .settings-section）
      sameGroup: document.getElementById('btn-random-avatar').parentElement === document.getElementById('btn-rename-device').parentElement,
      headerHasRename: !!document.querySelector('.main-header-right #btn-rename-device, .main-header-right #btn-rename-custom, .main-title-row #btn-rename-custom'),
      // 旧入口不得回退（已收敛成「管理员登录」一个入口）
      legacyEntry: !!document.getElementById('btn-ssh-admin') || !!document.getElementById('btn-admin-logout'),
    };
  })()`);
  check('⚙️ 二级菜单可展开且含身份信息', menuState.open && menuState.hasName, JSON.stringify(menuState));
  check(
    '「换名」已收进 ⚙️ 二级菜单、与「随机换 Emoji 头像」同组',
    menuState.renameRandomInsideMenu && menuState.renameCustomInsideMenu && menuState.sameGroup && menuState.renameRandomVisible && menuState.renameCustomVisible,
    JSON.stringify(menuState)
  );
  check('工作区头部不再平铺换名按钮', menuState.headerHasRename === false);
  check('「🔑 管理员登录」收在二级菜单内（不在顶栏平铺）', menuState.adminInsideMenu && menuState.adminVisible);
  check('「取消管理员权限」有一行面向运维人员的副标题', /回到普通设备身份/.test(menuState.tooltip), menuState.tooltip.slice(0, 40));
  check('非管理员时只显示「管理员登录」，不显示「取消管理员权限」', menuState.offVisible === false);
  check('旧版「认证管理员 / 退出管理员」入口已不存在（单入口收敛）', menuState.legacyEntry === false, JSON.stringify(menuState));
  // 本机组件档案（版本 + 安装位置）：菜单行在页面加载后就该被 loadAgentMeta 填上
  await waitFor(`/AnyDoorAgent v\\d/.test(document.getElementById('settings-install-dir')?.textContent || '')`, 10000, '⚙️ 安装目录行显示组件版本');
  const installedSub = await evaluate(`document.getElementById('settings-install-dir').textContent`);
  check('⚙️「安装目录」行显示本机组件版本 + 实际安装位置', /AnyDoorAgent v\d+\.\d+\.\d+/.test(installedSub) && /[\\/]/.test(installedSub), installedSub);

  // ---------- 3d. 目录弹窗内的组件档案：版本 / 安装位置 / 配置文件（均可复制） ----------
  await evaluate(`document.getElementById('btn-settings').click(); true`);
  await sleep(150);
  await evaluate(`document.getElementById('btn-install-dir').click(); true`);
  await waitFor(`!document.getElementById('dir-settings-overlay').classList.contains('hidden')`, 8000, '目录弹窗打开');
  await waitFor(`!document.getElementById('dir-agent-meta').classList.contains('hidden')`, 8000, '组件档案区出现');
  const agentMeta = await evaluate(`({
    ver: document.getElementById('dir-agent-meta-ver').textContent,
    dir: document.getElementById('dir-agent-meta-dir').textContent,
    cfg: document.getElementById('dir-agent-meta-config').textContent,
    copyBtn: !!document.getElementById('btn-dir-meta-copy'),
  })`);
  check('目录弹窗显示组件名 + 版本', /AnyDoorAgent v\d+\.\d+\.\d+/.test(agentMeta.ver), agentMeta.ver);
  check('目录弹窗显示真实安装位置（非空路径）', /[\\/]/.test(agentMeta.dir) && agentMeta.dir.length > 3, agentMeta.dir);
  check('目录弹窗显示配置文件路径', /[\\/].+\.json$/.test(agentMeta.cfg), agentMeta.cfg);
  check('安装位置可一键复制', agentMeta.copyBtn === true);
  await evaluate(`document.getElementById('btn-dir-settings-cancel').click(); true`);
  await sleep(120);

  // 权限纠偏：普通设备会话无权访问服务端全局存储；Skill 抽屉与全局占用条均隐藏
  const ownerRestricted = await evaluate(`(async () => ({
    statsStatus: await fetch('/api/storage/stats', { credentials: 'same-origin' }).then(r => r.status),
    guideHidden: document.getElementById('guide-sidebar').classList.contains('hidden'),
    storageBarHidden: document.getElementById('server-storage-bar').classList.contains('hidden'),
  }))()`);
  check('设备主人访问 /api/storage/stats 返回 403', ownerRestricted.statsStatus === 403, String(ownerRestricted.statsStatus));
  // 设计演进：AI Skill 抽屉对「有设备身份」的会话开放（申请→审批可用），设备主人可见；
  // 但非管理员仍看不到服务端全局占用条
  check('设备主人可见 AI Skill 抽屉（申请主体闸门），但服务端占用条仍隐藏', ownerRestricted.guideHidden === false && ownerRestricted.storageBarHidden, JSON.stringify(ownerRestricted));

  // ---------- 3b. 走真实 UI 完成 SSH 免密管理员认证（弹窗 → 终端核销 → 自动升级） ----------
  await evaluate(`document.getElementById('btn-admin-identity').click(); true`);
  await waitFor(`(document.getElementById('admin-identity-cmd')?.textContent || '').includes('approve-admin.js')`, 12000, 'SSH 命令生成');
  const sshCmd = await evaluate(`document.getElementById('admin-identity-cmd').textContent`);
  check('认证弹窗展示一行 SSH 命令（BatchMode 免密）', /ssh -o BatchMode=yes .+server\/scripts\/approve-admin\.js [A-Z0-9]{8}/.test(sshCmd), sshCmd.slice(0, 70));
  const code = (sshCmd.match(/approve-admin\.js\s+([A-Z0-9]{8})/) || [])[1];
  check('弹窗展示 8 位一次性校验码', !!code, String(code));
  const countdown = await evaluate(`document.getElementById('admin-identity-status').textContent`);
  check('弹窗有倒计时状态条', /(剩余|等待命令执行…)\s*\d+s/.test(countdown), countdown);

  // 真实执行服务器核销脚本（模拟运维人员在服务器终端跑命令）
  // 注意：必须用异步 execFile，不能 execFileSync —— 服务端就在本进程内，同步阻塞会让请求永远等不到响应
  const approveRun = await execFileAsync(process.execPath, [path.resolve('server/scripts/approve-admin.js'), code], {
    encoding: 'utf8',
    env: { ...process.env, LOCALLINK_CONFIG: path.join(root, 'server-config.json') },
  });
  check('approve-admin.js 核销成功', approveRun.stdout.includes('✅'), approveRun.stdout.trim());

  // 网页应 1~2 秒内自动感知并升级为管理员
  await waitFor(`/👑 管理员/.test(document.getElementById('auth-badge').textContent)`, 15000, '自动升级为管理员');
  check('核销后网页自动升级为 👑 管理员', true);
  await sleep(1600);
  const afterUpgrade = await evaluate(`(async () => ({
    statsStatus: await fetch('/api/storage/stats', { credentials: 'same-origin' }).then(r => r.status),
    guideHidden: document.getElementById('guide-sidebar').classList.contains('hidden'),
    storageBarHidden: document.getElementById('server-storage-bar').classList.contains('hidden'),
    overlayHidden: document.getElementById('admin-identity-overlay').classList.contains('hidden'),
  }))()`);
  check('升级后可访问服务端全局存储（200）', afterUpgrade.statsStatus === 200, String(afterUpgrade.statsStatus));
  check('升级后 Skill 抽屉与服务端占用条恢复', !afterUpgrade.guideHidden && !afterUpgrade.storageBarHidden, JSON.stringify(afterUpgrade));
  check('认证成功后弹窗自动关闭', afterUpgrade.overlayHidden === true);

  // 菜单在管理员态变为「退出管理员身份」
  await evaluate(`document.getElementById('btn-settings').click(); true`);
  await sleep(150);
  const adminMenu = await evaluate(`({
    sshHidden: document.getElementById('btn-admin-identity').classList.contains('hidden'),
    logoutVisible: !document.getElementById('btn-admin-off').classList.contains('hidden'),
    role: document.getElementById('settings-role').textContent,
  })`);
  check('管理员态菜单只显示「取消管理员权限」', adminMenu.sshHidden && adminMenu.logoutVisible, JSON.stringify(adminMenu));
  await evaluate(`document.body.click(); true`);

  // ---------- 3c. 随机 Emoji 头像（点 ⚙️ 菜单 / 工作区头像） ----------
  const avatarBefore = await evaluate(`document.querySelector('.device-item .avatar').textContent.replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu,'') !== null ? document.querySelector('.device-item .avatar').textContent.trim() : ''`);
  await evaluate(`(async () => {
    document.getElementById('btn-settings').click();
    await new Promise(r => setTimeout(r, 100));
    document.getElementById('btn-random-avatar').click();
    return true;
  })()`);
  await sleep(1200);
  const avatarAfter = await evaluate(`document.querySelector('.device-item .avatar').textContent.trim()`);
  check('一键随机换 Emoji 头像（设备头像已变化并落库）', avatarAfter.length > 0 && avatarAfter !== avatarBefore, `${avatarBefore} -> ${avatarAfter}`);
  const avatarApi = await evaluate(`fetch('/api/devices', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.devices.find(x => x.deviceId === ${JSON.stringify(deviceId)})?.avatar?.emoji || '')`);
  check('随机头像已持久化到服务端', avatarApi.length > 0 && [...avatarApi].length === 1, String(avatarApi));
  // 回归：左侧列表与工作区头部必须显示「这台机器自己的」Emoji（不得回退成 👤 / 💻 占位）
  const avatarShown = await evaluate(`({
    list: document.querySelector('.device-item .avatar')?.textContent.trim() || '',
    header: document.getElementById('cur-device-avatar')?.textContent.trim() || '',
  })`);
  const listEmoji = avatarShown.list.replace(/\s/g, '');
  check(
    '左侧列表头像显示该设备的随机 Emoji（不是 👤 占位）',
    listEmoji.length > 0 && listEmoji !== '👤' && [...listEmoji][0] === avatarApi,
    `${avatarShown.list} vs api ${avatarApi}`
  );
  // 管理员登录后头像会叠 👑 角标（ed04310），对比时剥掉角标
  const stripCrown = (s) => String(s || '').replace(/👑/g, '').replace(/\s/g, '');
  check('工作区头部头像与列表/服务端一致', stripCrown(avatarShown.header) === avatarApi, `${avatarShown.header} vs ${avatarApi}`);
  // SSE init 不得用无头像的裸设备视图覆盖列表（本回归的根因）
  const afterReloadAvatar = await evaluate(`(async () => {
    await new Promise(r => setTimeout(r, 1500));
    return document.querySelector('.device-item .avatar')?.textContent.trim() || '';
  })()`);
  check('SSE 实时推送后头像不丢（列表仍为该 Emoji）', stripCrown(afterReloadAvatar) === avatarApi, `${afterReloadAvatar} vs ${avatarApi}`);

  // 菜单内的「随机换名」：点击后设备名变化并落库
  const nameBefore = await evaluate(`document.getElementById('cur-device-name').textContent`);
  await evaluate(`(async () => {
    document.getElementById('btn-settings').click();
    await new Promise(r => setTimeout(r, 100));
    document.getElementById('btn-rename-device').click();
    return true;
  })()`);
  await sleep(1200);
  const nameAfter = await evaluate(`document.getElementById('cur-device-name').textContent`);
  check('⚙️ 菜单内「随机换名」生效（设备名已变化）', nameAfter.length > 0 && nameAfter !== nameBefore, `${nameBefore} -> ${nameAfter}`);
  const nameApi = await evaluate(`fetch('/api/devices', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.devices.find(x => x.deviceId === ${JSON.stringify(deviceId)})?.label || '')`);
  check('随机换名已持久化到服务端', nameApi === nameAfter, `${nameApi} vs ${nameAfter}`);
  const menuClosedAfterRename = await evaluate(`document.getElementById('settings-menu').classList.contains('hidden')`);
  check('换名后菜单自动收起', menuClosedAfterRename === true);
  await evaluate(`document.body.click(); true`);
  // 恢复原名，避免影响后续「本机识别」断言（沿用同一 label 接口）
  await evaluate(`fetch('/api/devices/${deviceId}/label', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: ${JSON.stringify('BROWSER-PC')} })
  }).then(r => r.json()).then(d => d.label)`);
  await sleep(600);
  await evaluate(`document.body.click(); true`);

  // ---------- 3b. 本机三态接单开关：📤 仅发送 / 🛡️ 可收发 / ⚡ 允许远程 ----------
  await waitFor(`!document.getElementById('presence-switch').classList.contains('hidden')`, 15000, '接单开关可见');
  const initialSwitch = await evaluate(`[...document.querySelectorAll('#presence-switch button')].map(b => ({ v: b.dataset.value, label: b.textContent.trim(), active: b.classList.contains('active') }))`);
  check(
    '接单开关是三态且顺序为 仅发送 → 可收发 → 允许远程',
    initialSwitch.length === 3 &&
      initialSwitch.map((x) => x.v).join(',') === 'paused,receive-only,available' &&
      /仅发送/.test(initialSwitch[0].label) &&
      /可收发/.test(initialSwitch[1].label) &&
      /允许远程/.test(initialSwitch[2].label),
    JSON.stringify(initialSwitch)
  );
  const devPresenceNow = () =>
    `fetch('/api/devices', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.devices.find(x => x.deviceId === ${JSON.stringify(deviceId)})?.presence)`;

  // 📤 仅发送：本机不收内容，他人发送在 UI 侧就被拦住
  await evaluate(`[...document.querySelectorAll('#presence-switch button')].find(b => b.dataset.value === 'paused').click(); true`);
  await waitFor(`(async () => (await ${devPresenceNow()}) === 'paused')()`, 10000, '本机切到仅发送');
  const pausedUi = await evaluate(`({
    badge: document.getElementById('cur-presence-badge').textContent,
    sendDisabled: document.getElementById('btn-composer-send').disabled,
    hint: document.getElementById('composer-hint').textContent
  })`);
  check('「仅发送」状态徽标与提示正确', /仅发送/.test(pausedUi.badge) && /仅发送/.test(pausedUi.hint), JSON.stringify(pausedUi));
  check('「仅发送」下发送按钮被禁用（不收内容）', pausedUi.sendDisabled === true, JSON.stringify(pausedUi));

  // 🛡️ 可收发：恢复接收
  await evaluate(`[...document.querySelectorAll('#presence-switch button')].find(b => b.dataset.value === 'receive-only').click(); true`);
  await waitFor(`(async () => (await ${devPresenceNow()}) === 'receive-only')()`, 10000, '本机切到可收发');
  const receiveUi = await evaluate(`({
    badge: document.getElementById('cur-presence-badge').textContent,
    sendDisabled: document.getElementById('btn-composer-send').disabled
  })`);
  check('「可收发」恢复发送且徽标正确', receiveUi.sendDisabled === false && /可收发/.test(receiveUi.badge), JSON.stringify(receiveUi));

  // ⚡ 允许远程：持久生效
  await evaluate(`[...document.querySelectorAll('#presence-switch button')].find(b => b.dataset.value === 'available').click(); true`);
  await waitFor(
    `fetch('/api/devices', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.devices.find(x => x.deviceId === ${JSON.stringify(deviceId)})?.presence === 'available')`,
    10000,
    '本机切到允许远程'
  );
  check('本机网页一键切到「允许远程」并持久生效', true);

  // ---------- 4. 三栏布局 ----------
  const cols = await evaluate(`getComputedStyle(document.getElementById('layout')).gridTemplateColumns`);
  check('三栏布局（左/中/右）', String(cols).trim().split(/\s+/).length === 3, cols);

  // ---------- 5. 本机识别 ----------
  await waitFor(`document.querySelectorAll('.device-item').length > 0`, 10000, '设备列表渲染');
  await waitFor(`!document.getElementById('badge-local').classList.contains('hidden')`, 12000, '本机徽标');
  const devName = await evaluate(`document.getElementById('cur-device-name').textContent`);
  check('本机识别（仅 127.0.0.1 Agent 自证，自动置顶）', devName === 'BROWSER-PC', devName);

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

  // ---------- 9. 整区拖拽发文件（现行交互：拖入先入待发列表，确认后再发） ----------
  await evaluate(`(() => {
    const file = new File(['browser-drag-file'], 'browser-drop.txt', { type: 'text/plain' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.getElementById('chat-view').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  await waitFor(
    `[...document.querySelectorAll('#pending-file-list .pending-file-item .file-name')].some(n => n.textContent === 'browser-drop.txt')`,
    8000,
    '文件进待发列表'
  );
  check('整区拖拽文件先进待发列表（不静默直接发）', true);
  await evaluate(`document.querySelector('#btn-composer-send').click(); true`);
  await waitFor(`document.querySelectorAll('.file-card').length > 0`, 15000, '文件卡片出现');
  const fileBubble = await evaluate(`document.querySelector('.file-card .file-name')?.textContent || ''`);
  check('确认发送后文件卡片出现', fileBubble === 'browser-drop.txt', fileBubble);

  // ---------- 10. 右侧 AI/CLI 侧栏（2026-12-09 改版：申请 → 审批 → 安装命令） ----------
  const guideHeads = await evaluate(`[...document.querySelectorAll('#install-guide .guide-step-head h3')].map(h => h.textContent)`);
  check(
    '侧栏三步结构（申请凭证 / 安装 Skill / 怎么用）',
    guideHeads.includes('申请凭证') && guideHeads.includes('在本机安装 Skill'),
    JSON.stringify(guideHeads)
  );
  // 设备侧在抽屉里提交申请（新流程：填理由 → 服务端待审批 → 主人批 → 同位置出安装命令）
  await evaluate(`(() => {
    const form = document.querySelector('#install-guide .guide-form');
    if (!form) return false;
    form.querySelector('input[type="text"]').value = 'browser-check 申请凭证';
    form.querySelector('.btn-primary').click();
    return true;
  })()`);
  let pendJson = null;
  for (let i = 0; i < 20; i++) {
    const pend = await httpsReq('GET', '/api/tokens/requests/pending', { headers: { Authorization: `Bearer ${adminApiToken}` } });
    if ((pend.json?.requests || []).length) { pendJson = pend.json; break; }
    await sleep(300);
  }
  const tokenReqId = pendJson?.requests?.[0]?.requestId || '';
  check('设备侧申请提交成功（服务端收到待审批）', !!tokenReqId, JSON.stringify(pendJson || {}).slice(0, 160));
  const decide = await httpsReq('POST', `/api/tokens/requests/${tokenReqId}/decide`, {
    headers: { Authorization: `Bearer ${adminApiToken}` },
    body: { action: 'approve', days: 3 },
  });
  check('管理员批准凭证申请', decide.status === 200, `${decide.status} ${JSON.stringify(decide.json).slice(0, 120)}`);
  // 抽屉应在 3s 轮询 / SSE 补拉后自动出安装命令，不用刷新
  await waitFor(`(document.querySelector('#install-guide .guide-cmd')?.textContent || '').length > 40`, 20000, '安装命令生成');
  const psCmd = await evaluate(`document.querySelector('#install-guide .guide-cmd').textContent`);
  check(
    '获批后自动给出 Skill 安装命令（PowerShell，无 EncodedCommand）',
    psCmd.includes('powershell') && !psCmd.includes('EncodedCommand'),
    psCmd.slice(0, 60)
  );
  const unixCmd = await evaluate(`
    (async () => {
      const tab = [...document.querySelectorAll('#install-guide .guide-step .segmented button')].find(b => b.textContent.includes('macOS'));
      tab.click();
      await new Promise(r => setTimeout(r, 150));
      return document.querySelector('#install-guide .guide-cmd').textContent;
    })()
  `);
  check('可切到 macOS/Linux 安装命令', unixCmd.trim().startsWith('sh -c'), unixCmd.slice(0, 40));
  const promptCount = await evaluate(`document.querySelectorAll('#install-guide .prompt-item').length`);
  check('示例提问绑定当前设备', promptCount >= 3, String(promptCount));

  // ---------- 11. 无横幅 + 全站零「接入」字样（打开即用，零心理负担） ----------
  const noBanner = await evaluate(`({
    banner: !!document.getElementById('enroll-banner'),
    enrollBtn: !!document.getElementById('btn-enroll'),
    enrollLater: !!document.getElementById('btn-enroll-later'),
    lifecyclePause: !!document.getElementById('btn-lifecycle-pause'),
  })`);
  check(
    '顶部引导横幅与「一键接入/仅发消息」按钮已彻底移除',
    Object.values(noBanner).every((v) => !v),
    JSON.stringify(noBanner)
  );
  const bodyText = await evaluate(`document.body.innerText`);
  check('页面可见文案不含「接入」', !/接入/.test(bodyText), (bodyText.match(/.{0,12}接入.{0,12}/) || [''])[0]);
  const removeSelfInMenu = await evaluate(`({
    insideMenu: !!document.querySelector('#settings-menu #btn-remove-self'),
    visible: !document.getElementById('btn-remove-self').classList.contains('hidden')
  })`);
  check('「移除本机组件」收在 ⚙️ 菜单内（替代原横幅按钮）', removeSelfInMenu.insideMenu && removeSelfInMenu.visible, JSON.stringify(removeSelfInMenu));
  const provisionGone = await evaluate(`!document.getElementById('provision-overlay') && !document.getElementById('btn-provision')`);
  check('「新增设备」弹窗与入口已移除', provisionGone === true);

  // 关键回归：刷新页面后仍自动免登为管理员（无横幅，也不出错）
  await evaluate(`location.reload(); true`).catch(() => {});
  await sleep(2500);
  await waitFor(`/👑 管理员/.test(document.getElementById('auth-badge').textContent)`, 15000, '刷新后仍为管理员');
  check('重新加载后仍自动免登为管理员（无横幅打扰）', true);
  // 重新进入设备（刷新后需重新选中）
  await waitFor(`document.querySelectorAll('.device-item').length > 0`, 10000, '刷新后设备列表');

  // 造一条 CLI 身份的历史消息：保证会话里有「别人」，参与者条/筛选才有对象
  {
    const r = await httpsReq('POST', `/api/devices/${deviceId}/text`, {
      headers: { Authorization: `Bearer ${cliToken}` },
      body: { text: '来自 CLI 的旁证消息' },
    });
    check('CLI Token 身份写入文本（第二个参与者就位）', r.status === 200 || r.status === 202, `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
    await waitFor(
      `[...document.querySelectorAll('.bubble-text')].some(n => n.textContent.includes('来自 CLI 的旁证消息'))`,
      10000,
      'CLI 消息出现在时间线'
    );
  }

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

  // 名片统计必须落到真实数据（不再是「—」）：第一次出现/最近活跃/消息数/构成
  await waitFor(
    `(() => { const rows = [...document.querySelectorAll('.name-card-row')]; return rows.length >= 5 && !/…/.test(rows.map(r => r.lastElementChild.textContent).join('')) && rows[3].lastElementChild.textContent.includes('条'); })()`,
    8000,
    '名片真实统计'
  );
  const cardStats = await evaluate(`([...document.querySelectorAll('.name-card-row')].map(r => [r.firstElementChild.textContent, r.lastElementChild.textContent]))`);
  check(
    '名片统计为真实数据（时间/条数/构成）',
    cardStats.length >= 5 &&
      /\d{4}\/\d{1,2}\/\d{1,2}/.test(cardStats[1][1]) &&
      /条/.test(cardStats[3][1]) &&
      /文本 \d+ · 文件 \d+ · 命令 \d+/.test(cardStats[4][1]),
    JSON.stringify(cardStats)
  );
  await evaluate(`document.body.click(); true`);

  // ---------- 11c. 点击参与者筛选 ----------
  const chipCount = await evaluate(`document.querySelectorAll('#participants .participant-chip:not(.clear)').length`);
  check('参与者 chip 大于 1（此环境有多人参与）', chipCount > 1, String(chipCount));
  if (chipCount > 1) {
    const headerLabel = '参与者';
    const before = await evaluate(`document.querySelectorAll('#timeline .tl-row').length`);
    // 点第二个 chip（非「我」）进行筛选
    await evaluate(`document.querySelectorAll('#participants .participant-chip:not(.clear)')[1].click(); true`);
    await sleep(300);
    const filtered = await evaluate(`({
      active: document.querySelectorAll('#participants .participant-chip.active').length,
      rows: document.querySelectorAll('#timeline .tl-row').length,
      clearBtn: !!document.querySelector('#participants .participant-chip.clear'),
      aria: document.querySelector('#participants .participant-chip.active')?.getAttribute('aria-pressed')
    })`);
    check(
      '点参与者 chip 进入筛选（chip 激活 + 出现取消筛选）',
      filtered.active === 1 && filtered.clearBtn === true && filtered.aria === 'true',
      JSON.stringify(filtered)
    );
    check('筛选后消息条数不多于全部', filtered.rows <= before, `${filtered.rows} <= ${before}`);
    // 再点同一个 chip = 取消筛选
    await evaluate(`document.querySelectorAll('#participants .participant-chip.active')[0].click(); true`);
    await sleep(300);
    const after = await evaluate(`({
      active: document.querySelectorAll('#participants .participant-chip.active').length,
      rows: document.querySelectorAll('#timeline .tl-row').length
    })`);
    check('再点同一 chip 取消筛选，消息恢复全部', after.active === 0 && after.rows === before, JSON.stringify(after));
  }

  // 命令卡片（设计 2026-12-07 方案 A）：自己发起的居右，他人发起的居左，不再整行左对齐
  const execAlign = await evaluate(`(() => {
    const row = document.querySelector('.tl-row.exec-row');
    const card = document.querySelector('.exec-card');
    if (!row || !card) return null;
    const rowBox = row.getBoundingClientRect();
    const cardBox = card.getBoundingClientRect();
    const mine = row.classList.contains('right');
    const timeline = document.querySelector('.timeline').getBoundingClientRect();
    return {
      mine,
      // 我发的贴右缘，别人发的贴左缘
      edge: mine ? Math.abs(rowBox.right - timeline.right) < 40 : Math.abs(rowBox.left - timeline.left) < 2,
      centered: row.classList.contains('center'),
    };
  })()`);
  check(
    '命令卡片按发起人对齐（我发起居右，不居中）',
    !!execAlign && execAlign.mine && execAlign.edge && !execAlign.centered,
    JSON.stringify(execAlign)
  );

  // ---------- 12. 去账号化 + 本机自选执行权限（网页端） ----------
  {
    const devPresence = () =>
      `fetch('/api/devices', { credentials: 'same-origin' }).then(r => r.json()).then(d => d.devices.find(x => x.deviceId === ${JSON.stringify(deviceId)})?.presence)`;
    const gone = await evaluate(`({
      login: !!document.getElementById('login-overlay'),
      account: !!document.getElementById('btn-account'),
      logout: !!document.getElementById('btn-logout'),
      mark: !!document.getElementById('btn-mark-local'),
      overlay: !!document.getElementById('account-overlay'),
      authTabs: !!document.getElementById('auth-tabs')
    })`);
    check('无账号/登录/退出/手动认领入口', Object.values(gone).every((v) => !v), JSON.stringify(gone));

    const switchVisible = await evaluate(`!document.getElementById('presence-switch').classList.contains('hidden')`);
    check('本机工作区显示三态接单开关（仅发送 | 可收发 | 允许远程）', switchVisible === true);

    // 输入区四段：文本 / 文件 / PS / CMD
    const modeDefs = await evaluate(`[...document.querySelectorAll('#mode-switch button')].map(b => ({ v: b.dataset.value, hidden: b.classList.contains('hidden') }))`);
    check(
      '输入区是「发送方式」：文本 / 文件 / PS / CMD',
      modeDefs.map((m) => m.v).join(',') === 'text,file,powershell,cmd',
      JSON.stringify(modeDefs)
    );

    // 切到可收发：对方不允许远程 → PS / CMD 隐藏
    await evaluate(`[...document.querySelectorAll('#presence-switch button')].find(b => b.dataset.value === 'receive-only').click(); true`);
    await waitFor(`(async () => (await ${devPresence()}) === 'receive-only')()`, 10000, '切到可收发');
    await sleep(300);
    const receiveState = await evaluate(`({
      psHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'powershell').classList.contains('hidden'),
      cmdHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'cmd').classList.contains('hidden'),
      textHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'text').classList.contains('hidden'),
      fileHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'file').classList.contains('hidden'),
      mode: [...document.querySelectorAll('#mode-switch button')].find(b => b.classList.contains('active'))?.dataset.value,
    })`);
    check(
      '可收发时 PS/CMD 隐藏（按该机器允许权限决定），文本/文件仍在',
      receiveState.psHidden && receiveState.cmdHidden && !receiveState.textHidden && !receiveState.fileHidden,
      JSON.stringify(receiveState)
    );
    check('已停在命令模式时自动退回文本', receiveState.mode === 'text', String(receiveState.mode));

    // 切回允许远程：PS / CMD 重新出现
    await evaluate(`[...document.querySelectorAll('#presence-switch button')].find(b => b.dataset.value === 'available').click(); true`);
    await waitFor(`(async () => (await ${devPresence()}) === 'available')()`, 10000, '切回允许远程');
    await sleep(300);
    const availableState = await evaluate(`({
      psHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'powershell').classList.contains('hidden'),
      cmdHidden: [...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'cmd').classList.contains('hidden'),
    })`);
    check('切回「允许远程」后 PS/CMD 立即出现', !availableState.psHidden && !availableState.cmdHidden, JSON.stringify(availableState));

    // CMD 模式可正常发命令
    await evaluate(`[...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'cmd').click(); true`);
    await sleep(200);
    const execHint = await evaluate(`({ hint: document.getElementById('composer-hint').textContent, label: document.getElementById('btn-composer-send').textContent })`);
    check('CMD 模式下提示与按钮语义正确', /执行/.test(execHint.hint) && execHint.label === '执行', JSON.stringify(execHint));
    await evaluate(`[...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'text').click(); true`);

    // ---------- 文件模式：先入待发列表，再点发送 ----------
    await evaluate(`[...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'file').click(); true`);
    await sleep(200);
    const fileZone = await evaluate(`({
      mode: [...document.querySelectorAll('#mode-switch button')].find(b => b.classList.contains('active'))?.dataset.value,
      zoneVisible: !document.getElementById('composer-file-zone').classList.contains('hidden'),
    })`);
    // 现行交互：没有附件时不铺开待选区，输入区仍在（不能把「先选方式」错当成「已选文件」）
    check('切到「文件」发送方式（无附件时不铺开待发区）', fileZone.mode === 'file' && fileZone.zoneVisible === false, JSON.stringify(fileZone));

    await evaluate(`(() => {
      const input = document.getElementById('composer-file');
      const dt = new DataTransfer();
      dt.items.add(new File(['batch-one'], 'btach-1.txt', { type: 'text/plain' }));
      dt.items.add(new File(['batch-two'], 'batch-2.txt', { type: 'text/plain' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);
    const pending = await evaluate(`({
      count: document.querySelectorAll('.pending-file-item').length,
      zoneVisible: !document.getElementById('composer-file-zone').classList.contains('hidden'),
      sendDisabled: document.getElementById('btn-send-files').disabled,
      label: document.getElementById('btn-send-files').textContent,
    })`);
    check('选择文件后进入待发列表（可批量）', pending.count === 2 && pending.sendDisabled === false, JSON.stringify(pending));
    check('有待发文件时才铺开待发区', pending.zoneVisible === true, JSON.stringify(pending));
    check('发送按钮显示待发数量', /2/.test(pending.label), pending.label);

    await evaluate(`document.getElementById('btn-send-files').click(); true`);
    // 两条文件在 3s 聚合窗口内连发 → 按 12-10 设计折叠成一个文件组；若极端慢机间隔超窗口
    // 则退化为两张独立卡。两种形态都算「批量发送完成」，但都要能展开看到两个文件名。
    const batchForm = await (async () => {
      const groupedSel = `[...document.querySelectorAll('.msg-group.file-group')].some(g => g.querySelector('.group-count')?.textContent === '2')`;
      const singleSel = `[...document.querySelectorAll('.file-card .file-name')].some(n => n.textContent.includes('batch-2.txt'))`;
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (await evaluate(groupedSel)) return 'group';
        if (await evaluate(singleSel)) return 'singles';
        await sleep(200);
      }
      throw new Error('等待超时: 批量文件发送完成（既无 2 个文件的文件组，也无独立文件卡）');
    })();
    check('批量发送后两条文件聚合为文件组（慢机退化为独立卡）', batchForm === 'group' || batchForm === 'singles', batchForm);
    if (batchForm === 'group') {
      const groupInfo = await evaluate(`(() => {
        const g = [...document.querySelectorAll('.msg-group.file-group')].find(x => x.querySelector('.group-count')?.textContent === '2');
        return {
          collapsed: !g.classList.contains('open'),
          childCardsHidden: !g.querySelector('.group-items'),
          status: g.querySelector('.group-status')?.textContent || '',
          bytes: g.querySelector('.group-bytes')?.textContent || '',
        };
      })()`);
      check(
        '文件组默认折叠且汇总状态诚实（2 项 / 字节数）',
        groupInfo.collapsed && groupInfo.childCardsHidden && /2 项/.test(groupInfo.status) && /B/.test(groupInfo.bytes),
        JSON.stringify(groupInfo)
      );
      await evaluate(`(() => {
        const g = [...document.querySelectorAll('.msg-group.file-group')].find(x => x.querySelector('.group-count')?.textContent === '2');
        g.querySelector('.group-head').click();
        return true;
      })()`);
      await waitFor(
        `[...document.querySelectorAll('.msg-group.file-group .group-items .file-card .file-name')].filter(n => /batch-2\.txt|btach-1\.txt/.test(n.textContent)).length === 2`,
        8000,
        '展开文件组后看到两条文件卡'
      );
      const names = await evaluate(`[...document.querySelectorAll('.msg-group.file-group .group-items .file-card .file-name')].map(n => n.textContent)`);
      check(
        '展开后两条文件卡齐全',
        names.some((n) => n.includes('batch-2.txt')) && names.some((n) => n.includes('btach-1.txt')),
        JSON.stringify(names)
      );
    }
    const clearedPending = await (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        const n = await evaluate(`document.querySelectorAll('.pending-file-item').length`);
        if (n === 0) return 0;
        await sleep(200);
      }
      return await evaluate(`document.querySelectorAll('.pending-file-item').length`);
    })();
    check('批量发送后待发列表清空', clearedPending === 0, String(clearedPending));
    await evaluate(`[...document.querySelectorAll('#mode-switch button')].find(b => b.dataset.value === 'text').click(); true`);

    // ---------- 左侧列表：加入本机入口 与 🙈 ----------
    const sidebar = await evaluate(`({
      joinHidden: document.getElementById('btn-guest-join').classList.contains('hidden'),
      toggleHidden: document.getElementById('btn-toggle-self-visible').classList.contains('hidden'),
      isLocalVisible: !!document.querySelector('.device-item .tag-self'),
    })`);
    check('本机已有身份时「让这台电脑加入」隐藏、「🙈」可用', sidebar.joinHidden && !sidebar.toggleHidden && sidebar.isLocalVisible, JSON.stringify(sidebar));

    await evaluate(`document.getElementById('btn-toggle-self-visible').click(); true`);
    await sleep(400);
    const hidden = await evaluate(`({
      stillListed: !!document.querySelector('.device-item .tag-self'),
      toggleIcon: document.getElementById('btn-toggle-self-visible').textContent,
      toggleStillVisible: !document.getElementById('btn-toggle-self-visible').classList.contains('hidden'),
      workspaceStillWorks: !!document.getElementById('cur-device-name').textContent,
    })`);
    check('点「🙈」后本机从列表消失（功能不受影响）', hidden.stillListed === false && hidden.workspaceStillWorks, JSON.stringify(hidden));
    check('隐藏后仍可用「👁️」恢复', hidden.toggleStillVisible && /👁️/.test(hidden.toggleIcon), JSON.stringify(hidden));

    await evaluate(`document.getElementById('btn-toggle-self-visible').click(); true`);
    await sleep(400);
    check('点「👁️」后本机重新出现在列表', (await evaluate(`!!document.querySelector('.device-item .tag-self')`)) === true);

    // 后端二次确认：去账号化路由已移除
    const legacyLogin = await evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{}' }).then(r => r.status)`);
    check('浏览器侧 /api/auth/login 已移除（404）', legacyLogin === 404, String(legacyLogin));
  }

  // ---------- 12b. 未装组件的电脑：默认 📤 仅发送、零弹窗、主动点才引导 ----------
  {
    // 关掉本机 agent 并清 Cookie，模拟「没装组件的电脑打开网页」
    try { agent.kill(); } catch {}
    // 等 agent 真正退出（否则 127.0.0.1 自证探测仍会命中，拿到的就不是纯访客态）
    await sleep(3500);
    await send('Network.enable');
    await send('Network.clearBrowserCookies');
    await sleep(800);
    await send('Page.navigate', { url: BASE + '/' });
    await sleep(2500);
    await waitFor(`/访客/.test(document.getElementById('auth-badge').textContent)`, 20000, '访客身份');

    const guestUi = await evaluate(`(() => {
      const modes = [...document.querySelectorAll('#mode-switch button')];
      return {
        noBanner: !document.getElementById('enroll-banner'),
        headerSwitchHidden: document.getElementById('presence-switch').classList.contains('hidden'),
        modalHidden: document.getElementById('enable-receive-overlay').classList.contains('hidden'),
        modes: modes.map(b => b.dataset.value),
        psCmdHidden: modes.filter(b => ['powershell','cmd'].includes(b.dataset.value)).every(b => b.classList.contains('hidden')),
        addVisible: !document.getElementById('btn-guest-join').classList.contains('hidden'),
        hideSelfHidden: document.getElementById('btn-toggle-self-visible').classList.contains('hidden'),
        hint: document.getElementById('composer-hint').textContent,
        bodyHasJieru: /接入/.test(document.body.innerText),
      };
    })()`);
    check('未装组件时无任何引导横幅', guestUi.noBanner === true);
    check('页面可见文案不含「接入」', guestUi.bodyHasJieru === false);
    check('访客没有「本机收件状态」开关（那属于本机自己的聊天框）', guestUi.headerSwitchHidden === true);
    check('访客默认不弹任何安装弹窗', guestUi.modalHidden === true);
    check('访客输入区只有 文本 / 文件（无 PS / CMD）', guestUi.modes.join(',') === 'text,file' && guestUi.psCmdHidden, JSON.stringify(guestUi.modes));
    check('未装组件时出现「让这台电脑加入」入口', guestUi.addVisible === true);
    check('未加入本机时没有「🙈 隐藏本机」', guestUi.hideSelfHidden === true);
    check('访客可直接发文本（发送按钮可用）', (await evaluate(`document.getElementById('btn-composer-send').disabled`)) === false);

    // 点「＋」才弹出一次性安装引导
    await evaluate(`document.getElementById('btn-guest-join').click(); true`);
    await sleep(400);
    const modal = await evaluate(`({
      visible: !document.getElementById('enable-receive-overlay').classList.contains('hidden'),
      desc: document.getElementById('enable-receive-desc').textContent,
      downloadLabel: document.getElementById('btn-enable-download').textContent,
      hasJieru: /接入/.test(document.getElementById('enable-receive-overlay').innerText),
    })`);
    check('点「让这台电脑加入」才弹出一次性安装引导', modal.visible === true);
    check('引导弹窗文案不含「接入」且说明一次性安装', modal.hasJieru === false && /一次/.test(modal.desc), modal.desc.slice(0, 40));
    check('引导弹窗提供本机组件安装入口（生成可复制命令）', /命令/.test(modal.downloadLabel), modal.downloadLabel);

    await evaluate(`document.getElementById('btn-enable-later').click(); true`);
    await sleep(300);
    check('「继续仅发送」可无损关闭引导', (await evaluate(`document.getElementById('enable-receive-overlay').classList.contains('hidden')`)) === true);
  }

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
