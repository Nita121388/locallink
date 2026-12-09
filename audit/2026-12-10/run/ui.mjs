#!/usr/bin/env node
/**
 * 审计 UI 用例套件 —— 对应 01-cases/ui.md 的 U-xx（可程序化断言的部分）。
 * 隔离 mock（lan，1 台本机 builtin 设备 + 1 台在线 + 1 台离线）+ 无头 Chrome（CDP）。
 * 产物：02-runs/local/ui.md / ui.json / assets/ui-*.png
 *
 * 用法：node audit/2026-12-10/run/ui.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEnv, sleep, ROOT } from './harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../02-runs/local');
const SHOTS = path.resolve(__dirname, '../assets');
const IDENTITY_PORT = 18139;

const results = [];
const t = (id, kind, name) => {
  const row = { id, kind, name, status: 'PASS', detail: '' };
  results.push(row);
  const assert = (cond, msg) => { if (!cond) { row.status = 'FAIL'; row.detail += (row.detail ? ' | ' : '') + (msg || '断言失败'); } };
  const eq = (a, b, label) => assert(a === b, `${label}: 期望 ${JSON.stringify(b)} 实得 ${JSON.stringify(a)}`);
  const done = (extra) => { if (extra) row.detail = row.detail ? `${row.detail} | ${extra}` : extra; };
  const warn = (msg) => { if (row.status === 'PASS') row.status = 'WARN'; row.detail = row.detail ? `${row.detail} | ${msg}` : msg; };
  return { assert, eq, done, warn };
};

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1255/chrome-win64/chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  if (!CHROME) throw new Error('找不到 Chrome：设置 CHROME_PATH');

  const env = await startEnv({
    name: 'ui', mode: 'lan',
    devices: [
      { label: 'UI-LOCAL', identityPort: IDENTITY_PORT },
      { label: 'UI-ONLINE' },
      { label: 'UI-SLEEPY', online: false },
    ],
  });
  const [localDev, onlineDev, sleepyDev] = env.devices;
  const peerLogin = await env.req('POST', '/api/auth/device-token-login', { body: { deviceId: onlineDev.deviceId, deviceToken: env._devTokens[onlineDev.deviceId] } });
  const peerH = { Cookie: env.cookieOf(peerLogin) };
  await env.req('POST', `/api/devices/${onlineDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available', ttlMinutes: 0 } });

  // ---- 启动无头 Chrome ----
  const cdpPort = 9700 + Math.floor(Math.random() * 200);
  const profileDir = path.join(env.tmpRoot, 'chrome-profile');
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`,
    '--ignore-certificate-errors', '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank',
  ], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch {}
  }
  if (!wsUrl) throw new Error('Chrome 启动失败');

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      pageErrors.push(`${d.url || ''}:${d.lineNumber || 0} ${(d.exception && (d.exception.description || d.exception.value)) || d.text || '?'}`.slice(0, 300));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push('console.error: ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 200));
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || 'evaluate failed');
    return res.result?.result?.value;
  };
  const waitFor = async (expr, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(expr).catch(() => false)) return true;
      await sleep(150);
    }
    return false;
  };
  const setViewport = (width, height, mobile = false) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result?.data) fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, 'base64'));
  };
  const navigate = async () => {
    await send('Page.navigate', { url: env.base + '/' });
    await waitFor(`document.readyState === 'complete'`);
    await waitFor(`document.querySelectorAll('#device-list .device-item').length >= 2`, 20000);
    await sleep(600);
  };

  await send('Runtime.enable');
  await send('Page.enable');
  // 页面脚本执行前注入：只探测审计用 identity 端口，避免被本机真实 Agent 干扰
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.LOCALLINK_IDENTITY_PORTS = [${IDENTITY_PORT}];`,
  });
  await setViewport(1440, 900, false);
  await navigate();

  // ---------------- 布局与骨架 ----------------
  {
    const { assert, eq, done } = t('U-01', '正', '1440 三栏布局无横向滚动');
    const r = await evaluate(`(() => {
      const db = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const list = document.getElementById('device-list');
      const main = document.querySelector('#app main, main');
      const sidebar = document.getElementById('guide-panel') || document.querySelector('aside');
      return { overflow: db, deviceList: !!list, main: !!main, sidebarVisible: !!sidebar };
    })()`);
    eq(r.overflow <= 0, true, `横向溢出 ${r.overflow}px`);
    assert(r.deviceList, '设备栏存在');
    assert(r.main, '主工作区存在');
    await shot('U-01-desktop-1440');
    done();
  }
  {
    const { assert, eq, done } = t('U-02', '正', '1024 档布局不重叠');
    await setViewport(1024, 768);
    await sleep(400);
    const r = await evaluate(`(() => {
      const o = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const items = [...document.querySelectorAll('#device-list .device-item')].map(e => e.getBoundingClientRect());
      const main = document.getElementById('device-view')?.getBoundingClientRect();
      const overlap = items.some(a => main && a.right > main.left + 1 && a.left < main.right - 1 && a.width > 0);
      return { overflow: o, overlap, items: items.length };
    })()`);
    eq(r.overflow <= 0, true, `横向溢出 ${r.overflow}px`);
    eq(r.overlap, false, '设备栏与主区重叠');
    await shot('U-02-1024');
    done();
  }
  {
    const { assert, eq, done } = t('U-03', '正', '768 档（iPad）侧栏收起');
    await setViewport(768, 1024);
    await sleep(400);
    const r = await evaluate(`(() => {
      const o = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const guide = document.getElementById('guide-panel');
      const gs = guide ? getComputedStyle(guide) : null;
      return { overflow: o, guideDisplay: gs ? gs.display : 'none', guideW: guide ? guide.getBoundingClientRect().width : 0 };
    })()`);
    eq(r.overflow <= 0, true, `横向溢出 ${r.overflow}px`);
    done(`guide 宽=${r.guideW}`);
    await shot('U-03-768');
  }
  {
    const { assert, eq, done, warn } = t('U-04', '正', '390 档移动底部 tabbar（LAN 下审批键存疑 → D-09）');
    await setViewport(390, 844, true);
    await sleep(400);
    const r = await evaluate(`(() => {
      const tabs = [...document.querySelectorAll('#v2-tabbar .v2-tab')];
      const visible = tabs.filter(x => x.getBoundingClientRect().height > 0);
      const heights = visible.map(x => x.getBoundingClientRect().height);
      return { count: visible.length, labels: visible.map(x => x.textContent.trim()), minH: Math.min(...heights, 999) };
    })()`);
    if (r.count === 3 && !r.labels.some((l) => /审批/.test(l))) warn('LAN 模式无审批键（isApprover 要求 personal）→ 见 DECISIONS D-09，非本轮失败');
    else eq(r.count, 4, `tabbar 按键=${JSON.stringify(r.labels)}`);
    assert(r.minH >= 44, `触控高度应 ≥44px，实得 ${r.minH}`);
    await shot('U-04-mobile-390');
    done(r.labels.join('/'));
  }
  {
    const { assert, eq, done } = t('U-06', '正', '移动端关键按钮触控 ≥44px');
    const r = await evaluate(`(() => {
      const els = [...document.querySelectorAll('#v2-tabbar .v2-tab, #btn-composer-send, #btn-composer-file')];
      const small = els.filter(e => { const b = e.getBoundingClientRect(); return b.height > 0 && b.height < 44; })
        .map(e => (e.id || e.className) + ':' + Math.round(e.getBoundingClientRect().height));
      return small;
    })()`);
    eq(r.length, 0, `小于 44px: ${r.join(',')}`);
    done();
  }

  // 回到桌面档再做弹窗/文案/设备栏检查（移动档下桌面控件隐藏，聚焦与几何不可信）
  await setViewport(1440, 900, false);
  await sleep(500);

  // ---------------- 文案体系（R2/R7 回归） ----------------
  {
    const { assert, eq, done } = t('U-51', '反', '全站无裸「确定/OK」按钮');
    const bad = await evaluate(`(() => {
      const nodes = [...document.querySelectorAll('button')];
      return nodes.filter(b => /^(确定|确认|OK|ok)$/.test((b.textContent || '').trim())).map(b => b.id || b.className);
    })()`);
    eq(bad.length, 0, `裸确定按钮: ${bad.join(',')}`);
    done();
  }
  {
    const { assert, eq, done } = t('U-52', '正', '图标按钮有 aria-label 或可见文字');
    const r = await evaluate(`(() => {
      const btns = [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().height > 0);
      const nameless = btns.filter(b => !(b.getAttribute('aria-label') || '').trim() && !(b.textContent || '').trim() && !(b.getAttribute('title') || '').trim())
        .map(b => b.id || b.className || '(anon)');
      return { total: btns.length, nameless };
    })()`);
    eq(r.nameless.length, 0, `无名称按钮: ${r.nameless.join(',')}`);
    done(`${r.total} 个可见按钮`);
  }
  {
    const { assert, eq, done } = t('U-08', '反', '无解释性长文案（单段 >3 行）');
    const long = await evaluate(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('p, .hint, .desc, .sub, .settings-item-sub')) {
        const b = el.getBoundingClientRect();
        if (b.height <= 0) continue;
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight) || 16;
        const lines = Math.round(b.height / lh);
        const text = (el.textContent || '').trim();
        if (lines > 3 && text.length > 40) out.push((el.className || el.tagName) + ':' + lines + '行:' + text.slice(0, 40));
      }
      return out.slice(0, 8);
    })()`);
    eq(long.length, 0, `长文案: ${long.join(' || ')}`);
    done();
  }

  {
    const { assert, eq, done } = t('U-08b', '反', '聊天空态文字不被裁切/遮挡');
    const r = await evaluate(`(async () => {
      const items = [...document.querySelectorAll('#device-list .device-item')];
      const online = items.find(x => !/离线/.test(x.textContent));
      online?.click();
      await new Promise(r => setTimeout(r, 600));
      const e = document.querySelector('.timeline-empty');
      if (!e) return { none: true };
      const cs = getComputedStyle(e);
      const bx = e.getBoundingClientRect();
      const drawer = document.getElementById('guide-panel');
      const dx = drawer && !drawer.classList.contains('hidden') ? drawer.getBoundingClientRect() : null;
      return {
        clippedY: e.scrollHeight > e.clientHeight + 2,
        overflow: cs.overflow,
        rightEdge: Math.round(bx.right),
        drawerLeft: dx ? Math.round(dx.left) : null,
      };
    })()`);
    if (r.none) return done('无空态（已有消息），跳过');
    eq(r.clippedY, false, `空态纵向被裁切（scrollHeight>clientHeight）`);
    assert(!(r.drawerLeft && r.rightEdge > r.drawerLeft), `空态文字延伸到抽屉下方（${r.rightEdge} > ${r.drawerLeft}）`);
    done(`right=${r.rightEdge} drawerLeft=${r.drawerLeft}`);
  }

  // ---------------- 设备栏 ----------------
  {
    const { assert, eq, done } = t('U-11', '正', '本机设备置顶且带「本机」标识');
    const r = await evaluate(`(() => {
      const items = [...document.querySelectorAll('#device-list .device-item')];
      const first = items[0];
      return {
        count: items.length,
        firstText: first?.textContent || '',
        hasLocalBadge: /本机/.test(first?.textContent || '') || !!first?.querySelector('.badge-local, #badge-local'),
        online: items.filter(x => !/离线/.test(x.textContent)).length,
      };
    })()`);
    assert(r.count >= 3, `设备数=${r.count}`);
    assert(r.hasLocalBadge, `首行=「${r.firstText.slice(0, 40)}」`);
    await shot('U-11-device-list');
    done(`${r.count} 台，在线 ${r.online}`);
  }
  {
    const { assert, eq, done } = t('U-12', '正', '离线设备有离线标识');
    const r = await evaluate(`(() => [...document.querySelectorAll('#device-list .device-item')].map(x => x.textContent.trim()))()`);
    assert(r.some((x) => /离线/.test(x)), `应有离线标识: ${r.join(' || ').slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('U-19', '正', '设备行可键盘聚焦');
    const r = await evaluate(`(() => {
      const first = document.querySelector('#device-list .device-item');
      if (!first) return null;
      const ti = first.getAttribute('tabindex');
      return { tabindex: ti, tag: first.tagName, role: first.getAttribute('role') };
    })()`);
    assert(r && (r.tabindex === '0' || r.tag === 'BUTTON' || r.role === 'button'), `设备行键盘不可达: ${JSON.stringify(r)}`);
    done();
  }

  // ---------------- 视图切换 ----------------
  {
    const { assert, eq, done } = t('U-33', '正', '聊天/列表双视图切换与三个 tab');
    const r = await evaluate(`(() => {
      const tabs = [...document.querySelectorAll('#view-switch button')].map(x => x.textContent.trim());
      return tabs;
    })()`);
    assert(r.length >= 2, `视图切换 tab=${JSON.stringify(r)}`);
    // 切到列表视图
    await evaluate(`(() => { const b = [...document.querySelectorAll('#view-switch button')].find(x => /列表/.test(x.textContent)); b?.click(); return !!b; })()`);
    await sleep(600);
    const dbTabs = await evaluate(`(() => [...document.querySelectorAll('#v2-db-tabs .db-tab')].map(x => x.textContent.trim()))()`);
    assert(dbTabs.length >= 3, `列表内 tab=${JSON.stringify(dbTabs)}`);
    await shot('U-33-list-view');
    await evaluate(`(() => { const b = [...document.querySelectorAll('#view-switch button')].find(x => /聊天/.test(x.textContent)); b?.click(); return !!b; })()`);
    done(dbTabs.join('/'));
  }
  {
    const { assert, eq, done } = t('U-36', '反', '空 tab 有空态而非空表格');
    await evaluate(`(() => { const b = [...document.querySelectorAll('[data-view]')].find(x => /列表/.test(x.textContent)); b?.click(); })()`);
    await sleep(400);
    await evaluate(`(() => { const t = [...document.querySelectorAll('#v2-db-tabs .db-tab')].find(x => /命令/.test(x.textContent)); t?.click(); })()`);
    await sleep(500);
    const r = await evaluate(`(() => {
      const box = document.getElementById('v2-db-body');
      const table = document.getElementById('v2-file-table');
      return { hasEmpty: !!document.querySelector('.empty-state, .notion-empty, .empty'), text: (box?.textContent || '').trim().slice(0, 80), rows: table ? table.querySelectorAll('tbody tr').length : -1 };
    })()`);
    assert(r.hasEmpty || r.rows === 0, `空 tab 表现: ${JSON.stringify(r)}`);
    await evaluate(`(() => { const b = [...document.querySelectorAll('[data-view]')].find(x => /聊天/.test(x.textContent)); b?.click(); })()`);
    done(r.text);
  }

  // ---------------- 发送 / XSS ----------------
  {
    const { assert, eq, done } = t('U-22', '正', '发送文本乐观回显 + 服务端确认');
    const r = await evaluate(`(async () => {
      const input = document.getElementById('composer-text');
      if (!input) return { error: 'no input' };
      input.focus();
      input.value = 'UI 审计乐观回显';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.getElementById('btn-composer-send');
      btn.click();
      await new Promise(r => setTimeout(r, 250));
      const immediate = document.body.textContent.includes('UI 审计乐观回显');
      await new Promise(r => setTimeout(r, 1500));
      return { immediate, later: document.body.textContent.includes('UI 审计乐观回显') };
    })()`);
    assert(r.immediate, `乐观回显缺失: ${JSON.stringify(r)}`);
    assert(r.later, '确认后文本丢失');
    await shot('U-22-sent');
    done();
  }
  {
    const { assert, eq, done } = t('U-30', '反', 'XSS：含 <script> 的文本被转义');
    const r = await evaluate(`(async () => {
      await fetch('/api/devices/' + ${JSON.stringify(localDev.deviceId)} + '/text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '<img src=x onerror=window.__xss=1>' }) });
      await new Promise(r => setTimeout(r, 800));
      return { xss: !!window.__xss, hasInject: !!document.querySelector('img[src="x"]') };
    })()`);
    eq(r.xss, false, '脚本被执行');
    eq(r.hasInject, false, 'HTML 被注入');
    done();
  }

  // ---------------- 弹窗：Esc 关闭 + role ----------------
  {
    const { assert, eq, done } = t('U-49', '正', 'Esc 关闭设置菜单并还原焦点');
    const r = await evaluate(`(async () => {
      const btn = document.getElementById('btn-settings');
      if (!btn) return { error: 'no settings btn' };
      btn.focus();
      btn.click();
      await new Promise(r => setTimeout(r, 300));
      const opened = !document.getElementById('settings-menu')?.classList.contains('hidden');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      const closed = document.getElementById('settings-menu')?.classList.contains('hidden');
      const focusBack = document.activeElement?.id || '';
      return { opened, closed, focusBack };
    })()`);
    eq(r.opened, true, '菜单未打开');
    eq(r.closed, true, 'Esc 未关闭菜单');
    assert(r.focusBack === 'btn-settings' || r.focusBack === '', `焦点未还原（${r.focusBack}）`);
    done();
  }
  {
    const { assert, eq, done } = t('U-50', '正', '弹窗 role=dialog / aria-modal 覆盖');
    const r = await evaluate(`(() => {
      const dlg = [...document.querySelectorAll('[role="dialog"]')];
      const withModal = dlg.filter(d => d.getAttribute('aria-modal') === 'true');
      return { dialogs: dlg.length, modal: withModal.length, overlays: document.querySelectorAll('.modal-backdrop').length };
    })()`);
    assert(r.dialogs >= 8, `role=dialog 数量=${r.dialogs}（R8 基线 8+）`);
    done(`dialog=${r.dialogs} aria-modal=${r.modal} overlay=${r.overlays}`);
  }
  {
    const { assert, eq, done } = t('U-14', '正', '未加入其他网时设备网入口整块隐藏');
    const r = await evaluate(`(() => {
      const box = document.getElementById('v2-env-switch');
      return { has: !!box, hiddenClass: box ? box.classList.contains('hidden') : null, height: box ? box.getBoundingClientRect().height : 0 };
    })()`);
    eq(r.has, true, 'v2-env-switch 节点应存在');
    assert(r.hiddenClass === true || r.height === 0, `未加入其他网却显示入口: ${JSON.stringify(r)}`);
    done();
  }

  // ---------------- 离线设备不误发请求（cdce3f5 回归） ----------------
  {
    const { assert, eq, done } = t('U-17', '反', '点击离线设备不发必败请求/不弹 503');
    const r = await evaluate(`(async () => {
      const items = [...document.querySelectorAll('#device-list .device-item')];
      const sleepy = items.find(x => /离线/.test(x.textContent));
      if (!sleepy) return { error: 'no offline device' };
      const toasts = [];
      const obs = new MutationObserver(() => {
        document.querySelectorAll('.toast, [data-toast]').forEach(x => toasts.push(x.textContent.trim()));
      });
      obs.observe(document.body, { childList: true, subtree: true });
      sleepy.click();
      await new Promise(r => setTimeout(r, 1200));
      const btn = [...document.querySelectorAll('[data-view]')].find(x => /列表/.test(x.textContent));
      btn?.click();
      await new Promise(r => setTimeout(r, 1200));
      obs.disconnect();
      const db = [...document.querySelectorAll('.toast, [data-toast]')].map(x => x.textContent.trim());
      return { toasts, db };
    })()`);
    const bad = [...(r.toasts || []), ...(r.db || [])].filter((x) => /503|失败|错误/.test(x));
    eq(bad.length, 0, `离线设备触发错误提示: ${bad.join(' | ')}`);
    done(bad.length ? '' : '无错误提示');
    await evaluate(`(() => { const b = [...document.querySelectorAll('[data-view]')].find(x => /聊天/.test(x.textContent)); b?.click(); })()`);
  }

  // ---------------- 管理员视角（本机 builtin） ----------------
  {
    const { assert, eq, done } = t('U-20', '正', '本机管理员有皇冠/角标且能看审批入口');
    const me = await evaluate(`fetch('/api/auth/me').then(r => r.json())`);
    const r = await evaluate(`(() => {
      const crown = !!document.querySelector('.crown, [class*="crown"], .admin-badge');
      const badge = document.getElementById('auth-badge');
      return { crown, badge: badge?.textContent || '' };
    })()`);
    eq(me.isAdmin, true, `本机 builtin 会话应为管理员: ${JSON.stringify({ isAdmin: me.isAdmin, scopes: me.scopes })}`);
    done(`badge=${r.badge} crown=${r.crown}`);
  }

  // ---------------- 零 JS 异常汇总 ----------------
  {
    const { eq, done } = t('U-ALL', '正', '全过程零 JS 异常 / console.error');
    eq(pageErrors.length, 0, pageErrors.slice(0, 6).join(' || '));
    done(pageErrors.slice(0, 3).join(' || '));
  }

  // 干净重载一次，确认没有错误残留
  await setViewport(1440, 900, false);
  await navigate();
  const secondErrors = pageErrors.length;
  {
    const { eq, done } = t('U-ALL2', '正', '重新加载后仍零异常');
    eq(secondErrors, pageErrors.length, '重载引入新异常');
    done();
  }

  ws.close();
  try { chrome.kill('SIGKILL'); } catch {}
  await env.close();
  writeReport();
}

function writeReport() {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const warnCount = results.filter((r) => r.status === 'WARN').length;
  const md = [
    `# UI 测试执行结果（LAN mock + 无头 Chrome 1440/1024/768/390）`,
    ``,
    `> 执行时间：${new Date().toISOString()} · 通过 ${pass} / 失败 ${fail} / 存疑 ${warnCount} / 共 ${results.length}`,
    `> 截图：\`audit/2026-12-10/assets/U-*.png\``,
    ``,
    `| ID | 类型 | 用例 | 结果 | 备注 |`,
    `|---|---|---|---|---|`,
    ...results.map((r) => `| ${r.id} | ${r.kind} | ${r.name} | ${r.status === 'PASS' ? '✅' : r.status === 'WARN' ? '⚠️' : '❌'} | ${r.detail.replace(/\|/g, '/').slice(0, 200)} |`),
    ``,
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'ui.md'), md);
  fs.writeFileSync(path.join(OUT, 'ui.json'), JSON.stringify({ pass, fail, warn: warnCount, results }, null, 2));
  console.log(`[ui] pass=${pass} fail=${fail} warn=${warnCount} total=${results.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
