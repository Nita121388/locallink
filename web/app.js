/**
 * AnyDoor Web 入口（零构建 ES Modules）
 *
 * 三栏：设备栏 / 工作区（聊天 · 列表双视图）/ AI Skill 引导侧栏
 * 状态与组件复用：store.js + components/*
 */
import * as store from './store.js';
import { bindDropAndPaste } from './components/dropZone.js';
import { renderExecCard } from './components/execCard.js';
import { renderFileCard, renderTransferRow } from './components/fileCard.js';
import { createInstallGuide } from './components/installGuide.js';
import * as v2 from './v2.js?v=20261230a';
import { mountVersionBadge } from './components/versionBadge.js';
import { GROUP_GAP_MS, groupTimeline } from './grouping.js';
import {
  describeExecPerspective,
  describeGroupSender,
  isCliSender,
  isMineSender,
  messageSide,
  senderDisplayLabel,
  senderRoleTag,
} from './perspective.js';
import { renderMessageGroup } from './components/messageGroup.js';
import { initAppsView, mountAppsView, onAppsChangedEvent, renderAppsView, resetAppsView } from './components/appsView.js?v=20261230b';
import { initPluginBridge, openPluginUi } from './pluginBridge.js';
import {
  $,
  COPY,
  copyButton,
  copyText,
  el,
  escapeHtml,
  fmtBytes,
  fmtDateTime,
  fmtTime,
  pill,
  segmentedTabs,
  toast,
} from './components/ui.js';

/** 兼容不同版本的 store.js（浏览器可能缓存着旧版）：没有 isSelfDevice 就退回 isLocalDevice */
function isSelf(dev) {
  if (typeof store.isSelfDevice === 'function') return store.isSelfDevice(dev);
  return typeof store.isLocalDevice === 'function' ? store.isLocalDevice(dev) : false;
}

// ---------------------------------------------------------------- 可见性工具（设计 §9.1）
//
// 规则：按钮为什么不可用，只有两种原因，必须分开处理——
//   静态无权（这个身份永远不能做）      → 不渲染，DOM 里就没有
//   状态不满足（离线/暂停/未授权/未选择）→ 渲染但禁用，并在 title 里说清原因
//
// 反例（历史 bug）：「移除设备」只看在线状态、不看 isAdmin，
// 于是非管理员在别人的离线设备上看到按钮，点了 403。成因就是把两者塞进同一个布尔。

/** 静态无权：直接不渲染 */
export function gateRender(node, allowed) {
  if (!node) return;
  node.classList.toggle('hidden', !allowed);
}

/** 有权但状态不满足：渲染 + 禁用 + 原因（enabled 时 reason 仍会作为 title 保留） */
export function gateState(node, enabled, reason = '') {
  if (!node) return;
  node.disabled = !enabled;
  if (reason) node.title = reason;
  node.classList.toggle('is-disabled', !enabled);
}

/** 容器类控件（如分段开关）：权限靠 gateRender，状态禁用所有子按钮 */
export function gateStateGroup(container, enabled, reason = '') {
  if (!container) return;
  container.classList.toggle('is-disabled', !enabled);
  if (reason) container.title = reason;
  for (const child of container.querySelectorAll('button')) child.disabled = !enabled;
}

// ---------------------------------------------------------------- API

export async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {},
    ...opts,
  });
  if (res.status === 401) {
    // 去账号化（铁律 1）：会话失效时静默重走「探测本机 agent 免登 → 访客」，绝不弹登录框
    if (!opts._reauth) {
      const reOk = await reauthenticate();
      if (reOk) return api(url, { ...opts, _reauth: true });
    }
    throw new Error('会话已失效，请刷新页面重试');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || json?.ok === false) {
    const err = new Error(json?.msg || `HTTP ${res.status}`);
    err.code = json?.code;
    throw err;
  }
  return json;
}

// ---------------------------------------------------------------- 文案常量 + 友好错误（三段式）

/** 反复出现的固定文案：同一句话只写一次，改一处全站生效 */
/** 底层错误 → {原因, 下一步}，供三段式错误文案使用 */
function classifyError(err) {
  const m = String(err?.message || err || '').trim();
  const code = err?.code || '';
  if (err?.name === 'TypeError' || /failed to fetch|network ?error|load failed/i.test(m)) {
    return { reason: '连不上服务器', next: '检查网络后重试' };
  }
  // 认证类错误要单独给话，否则「主口令不正确」会被说成「身份没有权限」
  if (code === 'E_UNCONFIGURED' || /尚未设置个人主口令/.test(m)) {
    return { reason: '服务器还没设置主口令', next: '用上方那条服务器命令认证即可' };
  }
  if (code === 'E_AUTH' && /主口令/.test(m)) {
    return { reason: '主口令不正确', next: '确认后再试，或直接用上方那条服务器命令' };
  }
  if (/校验码已过期|已过期或已使用/.test(m)) {
    return { reason: '命令已过期', next: '点「↻ 换一条」重新生成' };
  }
  if (/\b401\b|会话已失效|unauthorized/i.test(m)) return { reason: '登录状态已过期', next: '刷新页面即可恢复' };
  if (code === 'E_AUTH') return { reason: '认证失败', next: '检查凭据，或用上方那条服务器命令' };
  // 设备授权（Grant）：跨设备敏感操作现在会返回 E_NO_GRANT / E_EXPIRED / E_REVOKED 三种
  if (code === 'E_NO_GRANT' || /需要先向管理员申请|授权不含/.test(m)) {
    return { reason: '你对这台设备还没有操作授权', next: '点设备头部的「🎫 申请操作这台设备」向管理员申请' };
  }
  if (code === 'E_EXPIRED') return { reason: '你对这台设备的授权已到期', next: '点设备头部的「🎫 申请操作这台设备」重新申请' };
  if (code === 'E_REVOKED') return { reason: '你对这台设备的授权已被吊销', next: '如仍需要，可点设备头部重新申请或联系管理员' };
  if (/本机身份只能操作本机设备/.test(m)) return { reason: '本机身份只能看自己这台设备', next: '切回本机设备，或到 ⚙️ 里认证管理员后再看其他设备' };
  if (/\b403\b|权限|forbidden/i.test(m)) return { reason: '当前身份没有权限', next: '需要管理员身份时可在 ⚙️ 里认证' };
  if (/离线|offline|不在线|未上线/.test(m)) return { reason: '对方设备离线', next: '等它上线后再试' };
  if (/超时|timeout|timed out|ETIMEDOUT/i.test(m)) return { reason: '等待超时了', next: '设备可能繁忙，可重试一次' };
  if (/\b404\b|不存在|not found/i.test(m)) return { reason: '对象不存在', next: '可能已被移除或下线，刷新后重试' };
  return { reason: m || '未知原因', next: '稍后重试' };
}

/** 三段式错误：<动作>失败：<原因>。<下一步> */
function friendlyError(action, err) {
  const { reason, next } = classifyError(err);
  return `${action}失败：${reason}。${next}`;
}

// ---------------------------------------------------------------- 本机 agent 探测 + 设备免登录

/**
 * 探测端口清单。默认 8137-8146；自动化测试可用 `window.LOCALLINK_IDENTITY_PORTS = [18137]`
 * 在页面加载前覆盖，避免被本机真实跑着的 Agent 干扰（测试确定性）。
 */
/** 用户主动取消过管理员：以后不再自动升级，直到他再次点「管理员登录」 */
const LS_NO_ADMIN = 'locallink_no_admin';

const IDENTITY_PORTS = (() => {
  const override = globalThis.LOCALLINK_IDENTITY_PORTS;
  if (Array.isArray(override) && override.length) return override.map((p) => Number(p)).filter(Boolean);
  return [8137, 8138, 8139, 8140, 8141, 8142, 8143, 8144, 8145, 8146];
})();

/**
 * 探测同机全部 agent（只监听 127.0.0.1）。命中即可拿到 deviceId + webLoginKey，
 * 这是唯一不被 NAT 干扰的「本机」证据，也是免登录凭据。
 * 同机可能跑多个 agent 实例，也可能是**一个进程多个设备网**（profiles 数组，2026-12-09 起）：
 * 两种形态都展开成多条身份，逐个尝试 device-login。
 * 每个身份自带 profile/baseUrl —— 这就是「这台机器加入过哪些设备网」的唯一依据（v2 的环境入口用它）。
 */
async function probeLocalAgents() {
  const probes = IDENTITY_PORTS.map(async (port) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 600);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/identity`, { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) return [];
      const data = await res.json();
      if (!data || !data.deviceId) return [];
      const base = { ...data, identityPort: data.identityPort || port };
      // 多网单进程（2026-12-09）：一个端口会以 profiles 数组自报自己加入过的所有网
      const list = Array.isArray(data.profiles) && data.profiles.length ? data.profiles : null;
      if (!list) return [base];
      return list.map((p) => ({
        ...base,
        ...p,
        deviceId: p.deviceId || base.deviceId,
        webLoginKey: p.webLoginKey || base.webLoginKey,
        identityPort: base.identityPort,
      }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  });
  const results = await Promise.all(probes);
  const flat = [];
  for (const list of results) for (const item of list) flat.push(item);
  return flat;
}

/** 已探测到的同机 agent 身份列表（端口顺序） */
let localAgentIdentities = [];

/** 把本机自证清单同步给 store：v2 的「设备网」入口只认这份证据 */
function publishLocalAgents() {
  store.state.localAgents = localAgentIdentities;
  store.emit('localAgents');
}

/** 逐个尝试用同机 agent 换会话；返回 device-login 成功的那个身份（即连到本服务端的「本机」） */
async function deviceLoginAnyAgent() {
  for (const identity of localAgentIdentities) {
    try {
      await deviceLogin(identity);
      store.state.loopbackDeviceId = identity.deviceId;
      store.state.agentIdentity = identity;
      return identity;
    } catch {
      // 该 agent 连的是别的服务端（device-login 401）：继续试下一个
    }
  }
  return null;
}

/** 免登录：拿本机 agent 提供的凭据换会话 */
async function deviceLogin(identity) {
  const res = await fetch('/api/auth/device-login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: identity.deviceId, key: identity.webLoginKey }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.msg || `设备免登录失败 (HTTP ${res.status})`);
  }
  return res.json();
}

// ---------------------------------------------------------------- 匿名访客身份

const LS_GUEST_ID = 'locallink_guest_id';
const LS_GUEST_NAME = 'locallink_guest_name';

function guestId() {
  let id = localStorage.getItem(LS_GUEST_ID);
  if (!id) {
    id = 'g-' + (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
    localStorage.setItem(LS_GUEST_ID, id);
  }
  return id;
}

async function ensureGuestSession() {
  try {
    const res = await fetch('/api/auth/guest', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: guestId(), name: localStorage.getItem(LS_GUEST_NAME) || '' }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.msg || '访客会话创建失败');
    localStorage.setItem(LS_GUEST_NAME, data.name || '');
    return data;
  } catch (err) {
    console.warn('访客身份不可用:', err.message);
    return null;
  }
}

// ---------------------------------------------------------------- 管理员身份（服务器命令 / 主口令）
//
// 一个入口、一个弹窗，界面本身说明两种方式：上面是可在服务器上执行的命令（免口令），
// 下面是主口令输入。任一成功即成为管理员（1 年）。不再有「认领」「认证」两个相似菜单项。

let adminState = null; // { challengeId, expiresAt, timer, lastPoll }

function stopAdminPoll() {
  if (adminState?.timer) clearInterval(adminState.timer);
  adminState = null;
}

function closeAdminIdentity() {
  stopAdminPoll();
  closeOverlay('admin-identity-overlay');
}

async function openAdminIdentity() {
  closeSettingsMenu();
  try { localStorage.removeItem(LS_NO_ADMIN); } catch {}
  openOverlay('admin-identity-overlay', { focus: '#btn-admin-identity-copy' });
  if ($('admin-identity-pass')) $('admin-identity-pass').value = '';
  await renewAdminChallenge();
}

async function renewAdminChallenge() {
  stopAdminPoll();
  const status = $('admin-identity-status');
  const cmd = $('admin-identity-cmd');
  if (!status || !cmd) return;
  status.className = 'ssh-status';
  status.textContent = COPY.generating;
  cmd.textContent = COPY.generating;
  try {
    const data = await api('/api/auth/ssh-challenge', { method: 'POST', body: JSON.stringify({}) });
    adminState = { challengeId: data.challengeId, expiresAt: data.expiresAt, lastPoll: 0, timer: null };
    cmd.textContent = data.command;
    cmd.title = data.command;
    copyText(data.command).catch(() => {});
    const tick = async () => {
      if (!adminState) return;
      const remain = Math.max(0, Math.round((adminState.expiresAt - Date.now()) / 1000));
      if (remain <= 0) {
        status.className = 'ssh-status error';
        status.textContent = '命令已过期 · ↻ 换一条';
        stopAdminPoll();
        return;
      }
      if (Date.now() - adminState.lastPoll >= 1400) {
        adminState.lastPoll = Date.now();
        try {
          const r = await api('/api/auth/ssh-claim', {
            method: 'POST',
            body: JSON.stringify({ challengeId: adminState.challengeId }),
          });
          if (r.status === 'approved') {
            status.className = 'ssh-status done';
            status.textContent = '✅ 认证成功';
            stopAdminPoll();
            setTimeout(() => location.reload(), 700);
            return;
          }
        } catch {
          // 未核销/已被消费：下一轮再看
        }
      }
      status.className = 'ssh-status';
      status.textContent = `⏳ 等待命令执行… ${remain}s`;
    };
    adminState.timer = setInterval(tick, 1000);
    tick();
  } catch (err) {
    status.className = 'ssh-status error';
    status.textContent = friendlyError('生成命令', err);
  }
}

async function submitAdminPassphrase() {
  const input = $('admin-identity-pass');
  const status = $('admin-identity-status');
  const pass = String(input?.value || '').trim();
  if (!pass) {
    input?.focus();
    return;
  }
  status.className = 'ssh-status';
  status.textContent = '验证中…';
  try {
    await api('/api/auth/master-login', { method: 'POST', body: JSON.stringify({ passphrase: pass }) });
    status.className = 'ssh-status done';
    status.textContent = '✅ 认证成功';
    stopAdminPoll();
    setTimeout(() => location.reload(), 700);
  } catch (err) {
    status.className = 'ssh-status error';
    status.textContent = friendlyError('认证', err);
  }
}

async function cancelAdminIdentity() {
  closeSettingsMenu();
  const me = store.state.me || {};
  try {
    if (me.loginMode === 'device') {
      // 设备会话：降级为普通设备身份（不注销、不断开），并记住「不要自动升回管理员」
      await api('/api/auth/demote', { method: 'POST', body: JSON.stringify({}) });
      localStorage.setItem(LS_NO_ADMIN, '1');
    } else {
      await api('/api/auth/admin-logout', { method: 'POST', body: JSON.stringify({}) });
      localStorage.setItem(LS_NO_ADMIN, '1');
    }
    toast('已取消管理员权限', 'info');
    setTimeout(() => location.reload(), 500);
  } catch (err) {
    toast(friendlyError('取消管理员权限', err), 'error');
  }
}

$('btn-admin-identity').onclick = () => openAdminIdentity();
$('btn-admin-off').onclick = () => cancelAdminIdentity();
$('btn-admin-identity-close').onclick = () => closeAdminIdentity();
$('btn-admin-identity-renew').onclick = () => renewAdminChallenge();
$('btn-admin-identity-copy').onclick = async () => {
  const text = $('admin-identity-cmd')?.textContent || '';
  const ok = await copyText(text);
  toast(ok ? COPY.copyOk('命令') : COPY.copyFailed, ok ? 'info' : 'error');
};
$('btn-admin-identity-pass').onclick = () => submitAdminPassphrase();
$('admin-identity-pass')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    submitAdminPassphrase();
  }
});
$('admin-identity-overlay')?.addEventListener('click', (ev) => {
  if (ev.target.id === 'admin-identity-overlay') closeAdminIdentity();
});

/** 刷新本机 agent 身份列表；命中即标记「本机已装 Agent」 */
async function detectAgent() {
  localAgentIdentities = await probeLocalAgents();
  if (localAgentIdentities.length) {
    store.state.agentPresent = true;
    if (!store.state.agentIdentity) store.state.agentIdentity = localAgentIdentities[0];
  }
  publishLocalAgents();
  return localAgentIdentities;
}

async function fetchMe() {
  return fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
}

/**
 * 会话建立顺序（设计 07 铁律 1/2）：
 *   1. 本机装了 Agent 且能自证 -> device-login（自动管理员，免密）
 *   2. 否则 -> 匿名访客会话（可发文本/隔离文件，不弹登录框）
 */
async function establishSession() {
  // 个人公网模式（设计 09 §3.1）：未认证访问全部拦在门禁页，绝不创建匿名访客
  await v2.loadServerInfo();
  await detectAgent();
  // 本机组件档案（版本 / 安装位置）：仅一次 127.0.0.1 请求，失败不影响主流程；
  // 拿到后回填 ⚙️ 菜单行与页脚（目录弹窗打开时也会自行刷新）
  loadAgentMeta()
    .catch(() => {})
    .finally(() => {
      if (!$('settings-menu')?.classList.contains('hidden')) renderSettingsMenu();
    });
  let me = await fetchMe();
  if (v2.isPersonal()) {
    if (!me.authenticated && me.deviceLoginEnabled !== false && localAgentIdentities.length) {
      const hit = await deviceLoginAnyAgent();
      if (hit) me = await fetchMe();
    }
    // 老会话升级：会话权限是登录时签进 Cookie 的。服务端后来把「个人模式设备＝管理员」
    // 补齐后，旧 Cookie 里仍然只有 read/transfer/exec —— 刷新多少次都是「本机不是管理员」。
    // 这里静默换一张新会话（本机自证 → 失败再按出口 IP 认领），用户无感。
    if (me.authenticated && me.loginMode === 'device' && !me.isAdmin && localStorage.getItem(LS_NO_ADMIN) !== '1') {
      let upgraded = false;
      if (me.deviceLoginEnabled !== false && localAgentIdentities.length) {
        upgraded = !!(await deviceLoginAnyAgent());
      }
      if (!upgraded) {
        try {
          await api('/api/auth/ip-claim', { method: 'POST', body: JSON.stringify({}) });
          upgraded = true;
        } catch {
          // 都失败就保持现状，界面按普通设备显示
        }
      }
      if (upgraded) me = await fetchMe();
    }
    return me;
  }
  if ((!me.authenticated || me.loginMode === 'guest') && me.deviceLoginEnabled !== false) {
    const hit = await deviceLoginAnyAgent();
    if (hit) me = await fetchMe();
  }
  if (!me.authenticated) {
    await ensureGuestSession();
    me = await fetchMe();
  }
  return me;
}

/** 401 后静默重认证（绝不弹登录框）；成功返回 true */
let reauthing = null;
async function reauthenticate() {
  if (reauthing) return reauthing;
  reauthing = (async () => {
    try {
      const me = await establishSession();
      if (!me || !me.authenticated) return false;
      await onLoggedIn(me);
      return true;
    } catch {
      return false;
    } finally {
      reauthing = null;
    }
  })();
  return reauthing;
}

async function boot() {
  try {
    const me = await establishSession();
    if (!me || !me.authenticated) {
      // 个人模式：门禁 / 6 位码敲门页（P1），绝不弹访客会话
      if (v2.maybeShowGate(me)) return;
      toast('无法建立会话：请确认服务端在线，或在本机安装 Agent', 'error');
      return;
    }
    await onLoggedIn(me);
  } catch (err) {
    toast(friendlyError('初始化', err), 'error');
  }
}

/**
 * 访客会话巡检升级：页面开着不动、期间装好了 Agent（或 Agent 上线）时，
 * 自动探测 → device-login → 刷新身份，免去手动刷新页面。
 */
let guestUpgradeTimer = null;
function startGuestUpgradeWatch() {
  if (guestUpgradeTimer) return;
  guestUpgradeTimer = setInterval(async () => {
    const me = store.state.me;
    if (!me || me.loginMode !== 'guest') {
      clearInterval(guestUpgradeTimer);
      guestUpgradeTimer = null;
      return;
    }
    localAgentIdentities = await probeLocalAgents();
    publishLocalAgents();
    if (!localAgentIdentities.length) return;
    const hit = await deviceLoginAnyAgent();
    if (!hit) return;
    const fresh = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
    if (fresh && fresh.authenticated && fresh.loginMode === 'device') {
      clearInterval(guestUpgradeTimer);
      guestUpgradeTimer = null;
      await onLoggedIn(fresh);
      toast('已识别本机 Agent，自动切换为管理员身份', 'info');
    }
  }, 8000);
}

// ---------------------------------------------------------------- 改名后的全局同步
/**
 * 改名要同步的地方不止左栏和头部：
 *   左栏列表 / 工作区标题 / ⚙️ 菜单里的名字 / 顶栏身份胶囊 / 时间线的参与者名 / 拖拽提示
 * 其中顶栏和菜单读的是 me.deviceLabel（登录那一刻的快照），不更新就会一直是旧名。
 */
function applyDeviceLabel(deviceId, label) {
  const dev = store.deviceById(deviceId);
  if (dev) store.upsertDevice({ ...dev, label });
  if (store.state.me?.deviceId === deviceId) store.state.me = { ...store.state.me, deviceLabel: label };
  renderDevices();
  renderWorkspaceHead();
  renderAuthBadge(); // 内部会再调 renderSettingsMenu
  renderSettingsMenu();
  renderTimeline(); // 参与者 chips 里也有名字
  if ($('drag-target-name') && store.state.selectedDeviceId === deviceId) $('drag-target-name').textContent = label;
}

// ---------------------------------------------------------------- 管理员角标（头像上更明显）

/**
 * 给头像打「管理员」角标：金圈 + 左上角小皇冠。
 * 用途：设置菜单头像、工作区头部头像、本机设备行头像——一眼能看出现在是谁在管。
 */
export function markAdminAvatar(node, isAdmin) {
  if (!node) return;
  // 头像本身已经是 👑 时不用再叠一个角标（否则两个皇冠）
  const alreadyCrown = String(node.firstChild?.nodeValue || node.textContent || '').includes('👑');
  const want = !!isAdmin && !alreadyCrown;
  node.classList.toggle('avatar-admin', !!isAdmin);
  let pin = node.querySelector('.avatar-admin-pin');
  if (want) {
    if (!pin) {
      pin = document.createElement('span');
      pin.className = 'avatar-admin-pin';
      pin.textContent = '👑';
      pin.setAttribute('aria-hidden', 'true');
      node.appendChild(pin);
    }
  } else if (pin) {
    pin.remove();
  }
}

// ---------------------------------------------------------------- 身份徽标（三层身份，设计 08 §2）

function renderAuthBadge() {
  const badge = $('auth-badge');
  if (!badge) return;
  const me = store.state.me;
  if (!me || !me.authenticated) {
    badge.classList.add('hidden');
    renderSettingsMenu();
    return;
  }
  badge.classList.remove('hidden');
  const isAdmin = (me.scopes || []).includes('admin');
  if (me.loginMode === 'device') {
    const label = me.deviceLabel || me.deviceId || '本机设备';
    if (isAdmin) {
      badge.className = 'identity-pill auth-badge admin-badge';
      badge.textContent = '👑 管理员';
      badge.title = '管理员（本机组件已认证）：可审批新设备、管理全部设备与本机执行权限';
    } else {
      badge.className = 'identity-pill auth-badge device-badge';
      badge.textContent = `💻 本机 · ${label}`;
      badge.title = '这台电脑的管理员：可管理本机聊天框/收件箱/存储与本机执行权限开关；全局管理员请点右上 ⚙️';
    }
  } else if (me.loginMode === 'admin') {
    badge.className = 'identity-pill auth-badge admin-badge';
    badge.textContent = '👑 管理员';
    badge.title = '已通过 SSH 免密认证的管理员，可管理全部设备与服务端全局存储';
  } else {
    const a = me.avatar || { emoji: '🦊' };
    badge.className = 'identity-pill auth-badge guest-badge';
    badge.textContent = `${a.emoji || '🦊'} 访客 · ${me.displayName || '未命名'}`;
    badge.title = '匿名访客：可发文本与隔离文件；点 ⚙️ 可改名片/换头像或认证管理员';
  }
  renderSettingsMenu();
}

// 访客名片：点徽标打开 ⚙️ 菜单（改昵称 / 随机换头像 / 认证管理员）
$('auth-badge').onclick = () => {
  const me = store.state.me;
  if (!me || !me.authenticated) return;
  openSettingsMenu();
};

// ---------------------------------------------------------------- ⚙️ 设置与信息（二级菜单，设计 08 §3.1）

// 2026-12-10 审计：Esc 关闭设置菜单时把焦点还给触发按钮（键盘可达性）。
// 点击菜单外关闭时不抢焦点（用户正要点别处）。
let settingsMenuOpener = null;
function closeSettingsMenu({ restoreFocus = false } = {}) {
  const menu = $('settings-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  menu.classList.add('hidden');
  if (restoreFocus && settingsMenuOpener && document.contains(settingsMenuOpener)) {
    settingsMenuOpener.focus({ preventScroll: true });
  }
  settingsMenuOpener = null;
}
function openSettingsMenu() {
  const menu = $('settings-menu');
  if (!menu) return;
  settingsMenuOpener = document.activeElement;
  menu.classList.remove('hidden');
  renderSettingsMenu();
}

function renderSettingsMenu() {
  const menu = $('settings-menu');
  if (!menu) return;
  const me = store.state.me || {};
  const isAdmin = store.state.isAdmin;
  // 身份信息区
  const av = $('settings-avatar');
  const localDev = me.deviceId ? store.deviceById(me.deviceId) : null;
  // 顺序很重要：本机设备会话下「设备记录里的头像」才是最新的（换 Emoji 经 SSE 更新到这里），
  // me.avatar 是登录那一刻的快照，放在前面会让菜单头像永远停在旧值。
  const a =
    (me.loginMode === 'device' ? localDev?.avatar || me.avatar : me.avatar || localDev?.avatar) ||
    (me.loginMode === 'admin' || isAdmin
      ? { emoji: '👑', bg: 'linear-gradient(135deg,#fde68a,#d97706)' }
      : { emoji: '🦊', bg: 'linear-gradient(135deg,#fbcfe8,#ec4899)' });
  av.textContent = a.emoji || '⚙️';
  av.style.background = a.bg || '';
  markAdminAvatar(av, isAdmin);
  $('settings-name').textContent =
    me.loginMode === 'device'
      ? me.deviceLabel || '本机设备'
      : me.loginMode === 'admin'
        ? '管理员'
        : me.displayName || '访客';
  $('settings-role').textContent = isAdmin
    ? me.loginMode === 'device'
      ? '👑 管理员（本机组件已认证）'
      : me.isMaster
        ? '👑 管理员（主口令认领）'
        : '👑 管理员（SSH 口令认证）'
    : me.loginMode === 'device'
      ? '💻 本机设备（仅管理这台电脑）'
      : '🦊 匿名访客';
  // 个性化：所有人都能换自己的头像；昵称仅访客
  const isGuest = me.actorKind === 'guest';
  const canAvatar = isGuest || me.loginMode === 'device' || isAdmin;
  $('btn-random-avatar').classList.toggle('hidden', !canAvatar);
  $('btn-edit-guest-name').classList.toggle('hidden', !isGuest);
  // 换名：跟随机头像同组（本机主人管理本机 / 管理员管理当前选中设备）
  const dev = store.selectedDevice();
  const canRename = !!dev && !isGuest && (isAdmin || store.isLocalDevice(dev));
  $('btn-rename-device').classList.toggle('hidden', !canRename);
  $('btn-rename-custom').classList.toggle('hidden', !canRename);
  // 名字历史是只读能力：选了设备就能看（跨设备受服务端 grant 管控），不要求改名的权限
  $('btn-rename-history').classList.toggle('hidden', !dev || isGuest);
  if (canRename) $('btn-rename-custom').title = `当前设备：${dev.label || dev.name || dev.deviceId}`;
  // 分割线下的运维管理项
  // 个人公网模式没有 SSH 运维门槛：主人身份由主口令授予，SSH 认证入口仅公司内网模式显示
  // 管理员身份：一个入口（未认证）+ 一个取消（已认证）。是否显示只看「现在是不是管理员」。
  $('btn-admin-identity').classList.toggle('hidden', isAdmin);
  // 只要现在是管理员就允许取消：设备会话走降级（保留设备身份），主口令/SSH 走注销
  $('btn-admin-off').classList.toggle('hidden', !isAdmin);
  // 移除本机组件（原横幅里的「移除」收进菜单，仅本机主人/管理员可见）
  const canRemoveSelf = !!me.deviceId && (me.loginMode === 'device' || isAdmin);
  $('btn-remove-self').classList.toggle('hidden', !canRemoveSelf);
  // 消息聚合组（12-10-ui-batch-groups）：子项随开关显隐，副标题反映当前状态
  $('group-msgs-sub').textContent = store.state.groupMessages
    ? '已开启：连续命令/文件折叠成组'
    : '已关闭：逐条显示命令与文件';
  $('btn-group-expand').classList.toggle('hidden', !store.state.groupMessages);
  $('group-expand-sub').textContent = store.state.groupAlwaysExpand ? '已开启：组默认展开' : '组默认折叠，点组头展开';
  // 设备授权入口（设计 §8.2/§8.3）：
  //   「授权管理」= 全局审批视角，只给管理员（👑）；
  //   「本机访问授权」= 这台电脑自己的安全阀，本机设备会话就能看。
  $('btn-grant-manage').classList.toggle('hidden', !v2.isApprover());
  $('btn-grant-incoming').classList.toggle('hidden', !me.deviceId);
  // 安装目录（下次装本机组件用；与「让这台电脑收发」弹窗里是同一个本机设置）。
  // 装了组件且拿到档案时升级为「组件版本 + 实际安装位置」（agentMeta 由 loadAgentMeta 填充）
  const dirSub = $('settings-install-dir');
  if (dirSub) {
    dirSub.textContent = agentMeta
      ? `${agentMeta.title}${agentMeta.location ? ` · ${agentMeta.location}` : ''}`
      : getInstallDir();
  }
  $('settings-foot').textContent = [
    me.clientIp ? `出口 IP: ${me.clientIp}` : '',
    me.deviceId
      ? `本机组件已装${agentMeta?.ver ? ` v${agentMeta.ver}` : ''}（可收发）`
      : '本机未装组件（仅发送）',
  ]
    .filter(Boolean)
    .join(' · ');
}

$('btn-settings').onclick = (ev) => {
  ev.stopPropagation();
  const menu = $('settings-menu');
  if (menu.classList.contains('hidden')) openSettingsMenu();
  else closeSettingsMenu();
};
document.addEventListener('click', (ev) => {
  const menu = $('settings-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  if (!menu.contains(ev.target) && ev.target.id !== 'btn-settings' && ev.target.id !== 'auth-badge') closeSettingsMenu();
});
// 位置下拉：点外部关闭（点按钮本身由它自己的 click 处理切换）
document.addEventListener('click', (ev) => {
  const pop = $('browse-locations');
  if (!pop || pop.classList.contains('hidden')) return;
  const btn = $('btn-locations');
  if (!pop.contains(ev.target) && ev.target !== btn && !btn?.contains(ev.target)) closeLocations();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    closeSettingsMenu({ restoreFocus: true });
    closeLocations();
    // 2026-12-10 审计修复：这里曾调用 157e67b 已删除的 closeSshAuth()，
    // 导致每次按 Esc 都抛 ReferenceError（页面错误日志被污染；弹窗关闭逻辑后续代码被中断）。
    // 弹窗各自的 Esc 由 openOverlay() 统一绑定，无需在这里再关。
  }
});

/**
 * R8 弹窗统一助手：显示/隐藏 + Esc 关闭 + 焦点管理（打开时聚焦弹窗内元素，关闭时还原给触发元素）。
 * focus 优先级：显式传入 > [data-autofocus] > 取消类次要按钮 > 首个可聚焦元素。
 */
const overlayFocusBack = new Map(); // overlayId -> 打开时的 document.activeElement
function openOverlay(id, { focus = null } = {}) {
  const overlay = $(id);
  if (!overlay) return;
  if (!overlay.classList.contains('hidden')) return; // 已打开：不重复绑定监听
  overlayFocusBack.set(id, document.activeElement);
  overlay.classList.remove('hidden');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  const pick =
    (typeof focus === 'string' ? overlay.querySelector(focus) : focus) ||
    overlay.querySelector('[data-autofocus]') ||
    overlay.querySelector('.btn-secondary, .btn-danger-soft') ||
    overlay.querySelector('button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])');
  setTimeout(() => { if (pick?.focus) pick.focus(); }, 30);
  const onKey = (ev) => {
    if (ev.key === 'Escape' && !overlay.classList.contains('hidden')) {
      ev.stopPropagation();
      closeOverlay(id);
    }
  };
  overlay._escHandler = onKey;
  document.addEventListener('keydown', onKey);
}
function closeOverlay(id) {
  const overlay = $(id);
  if (!overlay) return;
  if (overlay._escHandler) {
    document.removeEventListener('keydown', overlay._escHandler);
    overlay._escHandler = null;
  }
  overlay.classList.add('hidden');
  const back = overlayFocusBack.get(id);
  overlayFocusBack.delete(id);
  if (back && document.contains(back) && typeof back.focus === 'function') setTimeout(() => back.focus(), 0);
}

/**
 * 「点遮罩关弹窗」的守卫（R12）：
 * 历史 bug：在弹窗里拖选一段文字（路径、IP、命令），松手落到遮罩上——浏览器把这次拖拽的
 * 终点算成一次 click，target 变成遮罩 → 弹窗自己关了，选中的东西也没了。
 * 规则：只有「按下和松开都在遮罩空白处」且「当时没有文本选区」才算点了遮罩。
 * 用捕获阶段拦，就一次把所有弹窗（含 v2 的）都管住，不需要逐个改监听。
 */
let lastPointerDownOnBackdrop = null;
document.addEventListener(
  'pointerdown',
  (ev) => {
    const t = ev.target;
    lastPointerDownOnBackdrop = t && t.classList && t.classList.contains('modal-backdrop') ? t : null;
  },
  true
);
document.addEventListener(
  'click',
  (ev) => {
    const t = ev.target;
    if (!t || !t.classList || !t.classList.contains('modal-backdrop')) return;
    const selected = String(window.getSelection?.() ?? '').trim();
    if (selected || lastPointerDownOnBackdrop !== t) {
      // 拖选文字 / 从弹窗内部拖到遮罩上：不算「点遮罩」，放行给页面自己的逻辑，但不许关
      ev.stopPropagation();
      ev.preventDefault();
    }
  },
  true
);

/** 随机换 Emoji 头像：访客换自己的；设备主人换本机；管理员换当前选中设备 */
async function randomizeAvatar() {
  const me = store.state.me || {};
  try {
    if (me.actorKind === 'guest') {
      const data = await api('/api/auth/guest/profile', {
        method: 'POST',
        body: JSON.stringify({ action: 'randomAvatar' }),
      });
      store.state.me = { ...me, avatar: data.avatar };
      renderAuthBadge();
      renderTimeline();
      toast(`已换头像 ${data.avatar?.emoji || ''}`, 'info');
      return;
    }
    const target = me.loginMode === 'device' ? me.deviceId : store.state.selectedDeviceId;
    if (!target) return toast(COPY.pickDevice, 'error');
    await api(`/api/devices/${encodeURIComponent(target)}/avatar`, {
      method: 'POST',
      body: JSON.stringify({ action: 'random' }),
    });
    // 成功后由 SSE device.avatar 广播驱动界面刷新，这里不重复拉取
  } catch (err) {
    toast(friendlyError('换头像', err), 'error');
  }
}

$('btn-random-avatar').onclick = () => randomizeAvatar();

// 访客改昵称（保留原有交互，入口收进 ⚙️ 菜单）
$('btn-edit-guest-name').onclick = async () => {
  const me = store.state.me;
  if (!me || me.actorKind !== 'guest') return;
  const name = window.prompt('给自己起个名字（1-24 字）', me.displayName || '');
  if (name === null) return;
  try {
    const data = await api('/api/auth/guest/profile', {
      method: 'POST',
      body: JSON.stringify({ name: name.trim() }),
    });
    store.state.me = { ...me, displayName: data.name, avatar: data.avatar || me.avatar };
    if (data.name) localStorage.setItem('locallink_guest_name', data.name);
    renderAuthBadge();
    renderTimeline();
    toast('已更新访客名片', 'info');
  } catch (err) {
    toast(friendlyError('更新名片', err), 'error');
  }
};

async function onLoggedIn(me) {
  store.state.me = me;
  store.state.isAdmin = (me.scopes || []).includes('admin');
  store.state.isOwner = !!(me.isOwner || me.isMaster || store.state.isAdmin);
  // 「管理员」= 带 👑 徽标的身份（主口令 / SSH admin）。个人模式下每台已审批设备都算 owner，
  // 但台账与审批只该给管理员看，否则普通设备会看到别人（甚至 admin 范围）的凭证。
  store.state.canManageTokens = !!(me.isMaster || store.state.isAdmin);
  // 本机判定唯一依据：同机 Agent 通过 127.0.0.1 identity 自证（probeLocalAgents 拿到的 deviceId）。
  // 不能因为「浏览器持有该设备的会话 Cookie」就当作本机——否则会出现「本机 · 离线」的矛盾显示
  // （典型场景：新设备刚通过 6 位码审批、还没装 Agent）。
  // 铁律（2026-12-07 修复）：loopbackDeviceId 只能指向「本服务器设备列表里真实存在」的设备。
  // 探测到的本机 Agent 可能连的是另一台服务器（如个人云端）：它的 deviceId 不在本服务器列表里，
  // 绝不能设为 loopback——否则侧栏的「＋ 本机加入 / 🙈 隐藏本机」两个按钮会同时消失（访客再也找不到入口）。
  const probedIds = new Set((localAgentIdentities || []).map((x) => x.deviceId).filter(Boolean));
  if (probedIds.size) {
    if (me.deviceId && probedIds.has(me.deviceId)) {
      // device-login 成功：本会话本身就是这台设备的身份，最强证据
      store.state.loopbackDeviceId = me.deviceId;
    } else {
      // 访客等场景：只有服务端列表里真实登记、且是本机探测到的设备，才算本机
      store.state.loopbackDeviceId = store.state.devices.find((d) => probedIds.has(d.deviceId))?.deviceId || '';
    }
    store.state.deviceLogin = me.loginMode === 'device';
  } else {
    // 本机没装/没跑 Agent：不能冒充本机
    store.state.loopbackDeviceId = '';
    store.state.deviceLogin = false;
  }
  store.state.clientIp = me.clientIp || '';
  // 顶栏身份徽标：管理员（本机）/ 访客
  renderAuthBadge();
  document.querySelectorAll('.admin-only').forEach((n) => n.classList.toggle('hidden', !store.state.isAdmin));
  await Promise.all([
    refreshDevices(),
    refreshAiPanel(),
    refreshServerStorage(),
  ]);
  connectSse();
  renderAll();
  // 设备授权：拉一次本机视角列表（三态胶囊 / ⏳ 徽标渲染依赖它）
  refreshGrants();
  // 右上角版本身份徽标（参考 tabshelf）：数据来自 /api/server/info 的 versionInfo
  mountVersionBadge($('version-badge'), store.state.serverInfo?.versionInfo || null);
  // v2 扩展（个人公网模式挂载双环境/审批/接入新设备/移动端；局域网模式仅写公司本机快照）
  v2.initV2({ api, toast, loadMessages, renderAll, refreshDevices, refreshTokens });
  // 访客态时开启巡检：期间装好 Agent / Agent 上线，自动升级为设备管理员
  if (me.loginMode === 'guest') startGuestUpgradeWatch();
}

// ---------------------------------------------------------------- 数据加载

async function refreshDevices() {
  const data = await api('/api/devices');
  store.setDevices(data.devices || []);
  // 自动识别本机并默认选中
  const local = store.detectLocalDevice();
  if (local && !store.state.selectedDeviceId) store.selectDevice(local.deviceId);
  $('badge-local').classList.toggle('hidden', true);
}

/** 主人视角：全部凭证台账 + 待审批申请 */
async function refreshTokens() {
  try {
    const data = await api('/api/tokens');
    store.setTokens(data.tokens || []);
    store.setTokenRequests(data.requests || []);
  } catch {
    store.setTokens([]);
    store.setTokenRequests([]);
  }
}

/** 设备视角：自己名下的凭证 + 自己在等的申请（非主人也有） */
async function refreshMyTokens() {
  if (!store.state.me?.deviceId) {
    store.setMyTokens([]);
    store.setMyTokenRequests([]);
    return;
  }
  try {
    const data = await api('/api/tokens/self');
    store.setMyTokens(data.tokens || []);
    store.setMyTokenRequests(data.requests || []);
  } catch {
    /* 拉不到就保持原状：抽屉里按空展示 */
  }
}

/** 抽屉数据源：管理员看全局台账，普通设备只看自己（访客两边都没有） */
function refreshAiPanel() {
  return Promise.all([store.state.canManageTokens ? refreshTokens() : Promise.resolve(), refreshMyTokens()]);
}

/** deviceId -> 上次拉取失败原因；渲染时优先显示「加载失败」而不是伪装成空记录 */
const messageLoadErrors = new Map();

// ---------------------------------------------------------------- 本地乐观回显（R3 状态机）

/** 未确认的文本发送：deviceId -> [{tempId,text,target,ts,status:'pending'|'failed',reason}]（刷新即丢，可接受） */
const localTextSends = new Map();
/** 待发文件上传状态：File -> {status:'uploading'|'failed', pct, reason}（上传成功/移出列表后清除） */
const pendingFileStates = new Map();
/** 进行中的上传：File -> XMLHttpRequest（供「取消」按钮 abort） */
const activeUploads = new Map();

function addLocalText(deviceId, text, target) {
  const list = localTextSends.get(deviceId) || [];
  const entry = {
    tempId: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    deviceId,
    text,
    target: target || 'inbox',
    ts: Date.now(),
    status: 'pending',
    reason: '',
  };
  list.push(entry);
  localTextSends.set(deviceId, list);
  return entry;
}

function removeLocalText(deviceId, tempId) {
  const list = localTextSends.get(deviceId);
  if (!list) return;
  const idx = list.findIndex((e) => e.tempId === tempId);
  if (idx >= 0) list.splice(idx, 1);
  if (!list.length) localTextSends.delete(deviceId);
}

/** SSE 确认回传：按文本 FIFO 移除最老的「发送中」本地条目（同文本连发也不会错配） */
function consumeLocalText(deviceId, text) {
  const list = localTextSends.get(deviceId);
  if (!list || typeof text !== 'string') return;
  const idx = list.findIndex((e) => e.status === 'pending' && e.text === text);
  if (idx >= 0) list.splice(idx, 1);
  if (!list.length) localTextSends.delete(deviceId);
}

/** 服务器消息列表里是否已有同文本的发出记录（SSE 丢包/重连时自愈用） */
function hasServerTextSince(deviceId, text, sinceTs) {
  const list = store.state.messages.get(deviceId) || [];
  return list.some((m) => m.kind === 'text' && m.direction === 'outbound' && m.data?.text === text && Number(m.ts) >= sinceTs);
}

async function loadMessages(deviceId) {
  if (!deviceId) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceId)}/messages?limit=200`);
    store.setMessages(deviceId, data.messages || []);
    store.markRead(deviceId);
    messageLoadErrors.delete(deviceId);
  } catch (err) {
    messageLoadErrors.set(deviceId, classifyError(err).reason);
    console.warn('加载消息失败', err);
  }
}

// ---------------------------------------------------------------- 设备授权（Grant）UI
// 设计：docs/design/2026-12-08-设备授权-grant.md §8
// 三态胶囊（申请 / 待审批 / 已授权）+ 管理员授权管理面板 + 本机访问授权。

const GRANT_SCOPE_NAMES = { read: '读取', transfer: '传文件', exec: '执行' };
const grantScopeText = (scopes) =>
  (scopes || []).map((s) => GRANT_SCOPE_NAMES[s] || s).join(' · ') || '（无）';
const fmtGrantCode = (code) => String(code || '').replace(/(\d{3})(\d{3})/, '$1 $2');

function fmtGrantRemaining(sec) {
  const n = Number(sec) || 0;
  if (n <= 0) return '已到期';
  const days = Math.floor(n / 86400);
  const hours = Math.floor((n % 86400) / 3600);
  const mins = Math.floor((n % 3600) / 60);
  if (days > 0) return `${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
  if (hours > 0) return `${hours} 小时${mins > 0 ? ` ${mins} 分钟` : ''}`;
  return `${Math.max(1, mins)} 分钟`;
}

let grantSelf = null; // GET /api/grants/self 缓存（本机视角）
let grantRefreshTimer = null;
let grantReqTarget = null;
let grantRejectReq = null;
let grantManageData = null;
let grantFilter = 'active';

function myGrantDeviceId() {
  return store.state.me?.deviceId || null;
}

/** 拉取本机视角的授权列表；没有设备身份时清空 */
async function refreshGrants() {
  if (!myGrantDeviceId()) {
    grantSelf = null;
    renderGrantCapsule();
    renderGrantPendingBell();
    return;
  }
  try {
    const res = await api('/api/grants/self');
    grantSelf = res?.data || null;
  } catch {
    grantSelf = null;
  }
  renderGrantCapsule();
  renderGrantPendingBell();
}

/** 切设备/收到事件后合并刷新（400ms 防抖，避免连续点击打爆接口） */
function scheduleRefreshGrants() {
  clearTimeout(grantRefreshTimer);
  grantRefreshTimer = setTimeout(() => refreshGrants(), 400);
}

function grantStateFor(dev) {
  const me = store.state.me;
  if (!dev || !grantSelf || !me?.deviceId) return null;
  if ((grantSelf.enforce || 'auto') === 'off') return null; // 未启用校验：不展示任何授权 UI
  // 管理员本来就能操作任何设备（服务端 assertDeviceAccess 对 admin scope 直接放行），
  // 再让他「申请操作这台设备」是自相矛盾的。
  if (store.state.isAdmin || v2.isApprover()) return null;
  if (dev.deviceId === me.deviceId || dev.cached) return null;
  const pending = (grantSelf.pendingMine || []).find((r) => r.targetDeviceId === dev.deviceId) || null;
  const active =
    (grantSelf.outgoing || [])
      .filter((g) => g.targetDeviceId === dev.deviceId && g.active)
      .sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0))[0] || null;
  return { pending, active };
}

/** 设备详情页三态胶囊（§8.1）：三种状态互斥渲染，同一时刻只有一个节点 */
function renderGrantCapsule() {
  const wrap = $('grant-capsule');
  if (!wrap) return;
  const dev = store.selectedDevice();
  const st = grantStateFor(dev);
  wrap.innerHTML = '';
  wrap.classList.toggle('hidden', !st);
  if (!st) return;

  if (st.pending) {
    const until = fmtDateTime(st.pending.expiresAt);
    wrap.append(
      el('span', {
        class: 'tag tag-paused',
        text: '⏳ 等管理员审批',
        title: `已申请：${grantScopeText(st.pending.scopes)}；申请有效期至 ${until}。审批前不能重复申请。`,
      })
    );
    return;
  }
  if (st.active) {
    const days = Math.max(1, Math.ceil((st.active.remainingSec || 0) / 86400));
    wrap.append(
      el('span', {
        class: 'tag tag-exec',
        text: `🎫 剩余 ${days} 天`,
        title: `已授权：${grantScopeText(st.active.scopes)}；${fmtDateTime(st.active.expiresAt)} 到期`,
      }),
      el('button', {
        class: 'btn btn-secondary small',
        text: '续期',
        title: '重新发起一次申请（审批人每次都会看到）',
        onclick: () => openGrantRequest(dev),
      })
    );
    return;
  }
  wrap.append(
    el('button', {
      class: 'btn btn-secondary small',
      text: '🎫 申请操作这台设备',
      title: '跨设备读写/执行需要管理员审批的授权',
      onclick: () => openGrantRequest(dev),
    })
  );
}

/** 申请方待审批入口（§8.4）：顶栏 ⏳ 徽标，点击跳到目标设备 */
function renderGrantPendingBell() {
  const bell = $('grant-pending-bell');
  const badge = $('grant-pending-badge');
  if (!bell || !badge) return;
  const list = grantSelf?.pendingMine || [];
  bell.classList.toggle('hidden', !list.length);
  badge.classList.toggle('hidden', !list.length);
  if (list.length) badge.textContent = String(list.length);
}

// ---------------------------------------------------------------- 申请弹窗

function syncGrantDaysCustom() {
  const sel = $('gr-days');
  const custom = $('gr-days-custom');
  if (!sel || !custom) return;
  custom.classList.toggle('hidden', sel.value !== 'custom');
}

function openGrantRequest(dev) {
  if (!dev) return;
  grantReqTarget = dev;
  $('grant-req-target').textContent = `目标设备：${dev.label || dev.name || dev.deviceId}`;
  $('gr-scope-read').checked = true;
  $('gr-scope-transfer').checked = false;
  $('gr-scope-exec').checked = false;
  $('gr-days').value = '7';
  $('gr-days-custom').value = '1';
  $('gr-reason').value = '';
  syncGrantDaysCustom();
  const status = $('gr-status');
  status.classList.add('hidden');
  status.textContent = '';
  openOverlay('grant-request-overlay', { focus: '#gr-reason' });
}

async function submitGrantRequest() {
  const dev = grantReqTarget;
  if (!dev) return;
  const scopes = ['read', 'transfer', 'exec'].filter((s) => $(`gr-scope-${s}`)?.checked);
  const sel = $('gr-days');
  const days = sel.value === 'custom' ? Number($('gr-days-custom').value) : Number(sel.value);
  const reason = $('gr-reason').value.trim();
  const status = $('gr-status');
  const showErr = (msg) => {
    status.textContent = msg;
    status.classList.remove('hidden');
  };
  if (!scopes.length) return showErr('请至少勾选一种操作。');
  if (!Number.isFinite(days) || days < 1 || days > 90) return showErr('有效期必须是 1–90 天。');
  if (!reason) {
    showErr('请填写申请理由：审批人需要知道你要做什么。');
    $('gr-reason').focus();
    return;
  }
  const btn = $('btn-grant-req-send');
  btn.disabled = true;
  status.classList.add('hidden');
  try {
    const res = await api('/api/grants/request', {
      method: 'POST',
      body: JSON.stringify({ targetDeviceId: dev.deviceId, scopes, days, reason }),
    });
    const data = res?.data || {};
    closeOverlay('grant-request-overlay');
    const code = data?.code6 ? `（确认码 ${fmtGrantCode(data.code6)}，请与终端输出核对一致）` : '';
    toast(`申请已发送，等待管理员审批${code}`, 'info');
    await refreshGrants();
  } catch (err) {
    showErr(friendlyError('发送申请', err));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 管理员授权管理面板（§8.2）

async function openGrantManage() {
  openOverlay('grant-manage-overlay', { focus: '#btn-grant-manage-done' });
  await refreshGrantManage();
}

async function refreshGrantManage() {
  const overlay = $('grant-manage-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const pendingBox = $('grant-pending-list');
  try {
    const res = await api(`/api/grants?status=${encodeURIComponent(grantFilter)}`);
    grantManageData = res?.data || null;
  } catch (err) {
    grantManageData = null;
  }
  if (!grantManageData) {
    pendingBox.innerHTML = '';
    $('grant-pending-block').classList.add('hidden');
    $('grant-table-body').innerHTML = '';
    $('grant-empty-hint').classList.remove('hidden');
    $('grant-empty-hint').textContent = '加载授权列表失败：请确认当前是管理员后刷新。';
    return;
  }
  renderGrantManage();
}

function renderGrantManage() {
  const data = grantManageData;
  if (!data) return;
  const requests = data.requests || [];
  const pendingBox = $('grant-pending-list');
  pendingBox.innerHTML = '';
  $('grant-pending-block').classList.toggle('hidden', !requests.length);

  for (const req of requests) {
    const card = el('div', { class: 'grant-req-card' });
    const head = el('div', { class: 'grant-req-card-head' }, [
      el('div', { class: 'grant-req-card-title', text: `${req.granteeLabel} → ${req.targetLabel}` }),
      el('div', { class: 'grant-code6 mono-text', text: fmtGrantCode(req.code6), title: '6 位确认码：须与申请方终端打印的完全一致' }),
    ]);
    const meta = el('div', { class: 'grant-req-card-meta muted small-text' }, [
      `动作：${grantScopeText(req.scopes)}`,
      ` · 申请 ${req.days} 天`,
      req.reason ? ` · 理由：${req.reason}` : '',
    ]);
    const daysSel = el('select', { class: 'input grant-days-select', 'aria-label': '批准有效期（天）' });
    for (const d of Array.from(new Set([1, 3, 7, 30, Number(req.days) || 7])).sort((a, b) => a - b)) {
      const opt = el('option', { value: String(d), text: `${d} 天` });
      if (d === Number(req.days)) opt.selected = true;
      daysSel.append(opt);
    }
    const actions = el('div', { class: 'grant-req-card-actions' }, [
      el('span', { class: 'muted small-text', text: '批准后：' }),
      daysSel,
      el('span', { class: 'grow' }),
      el('button', {
        class: 'btn btn-danger-soft small',
        text: '❌ 拒绝',
        onclick: () => openGrantReject(req),
      }),
      el('button', {
        class: 'btn btn-success small',
        text: '✅ 批准',
        onclick: () => decideGrant(req, 'approve', Number(daysSel.value)),
      }),
    ]);
    card.append(head, meta, actions);
    pendingBox.append(card);
  }

  const body = $('grant-table-body');
  body.innerHTML = '';
  const items = data.items || [];
  const empty = $('grant-empty-hint');
  empty.classList.toggle('hidden', !!items.length);
  empty.textContent = '当前没有任何操作授权';
  for (const g of items) {
    const statusText =
      g.status === 'active'
        ? `剩余 ${fmtGrantRemaining(g.remainingSec)}`
        : g.status === 'expired'
          ? '已过期'
          : '已吊销';
    const revokeBtn = el('button', {
      class: 'btn btn-danger-soft small',
      text: '吊销',
      title: '吊销后对方下一次操作会立即被拒绝',
      onclick: () => revokeGrant(g, 'manage'),
    });
    if (g.status !== 'active') {
      revokeBtn.disabled = true;
      revokeBtn.classList.add('hidden');
    }
    body.append(
      el('tr', {}, [
        el('td', {}, el('span', { text: g.granteeLabel, title: g.granteeDeviceId })),
        el('td', {}, el('span', { text: g.targetLabel, title: g.targetDeviceId })),
        el('td', { text: grantScopeText(g.scopes) }),
        el('td', {}, el('span', { class: g.status === 'active' ? 'tag tag-exec' : 'tag tag-offline', text: statusText })),
        el('td', {}, revokeBtn),
      ])
    );
  }
}

async function decideGrant(req, action, days) {
  const body = action === 'approve' ? { action, days } : { action };
  try {
    await api(`/api/grants/${encodeURIComponent(req.requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    toast(`已批准「${req.granteeLabel} → ${req.targetLabel}」的授权（${fmtGrantRemaining(days * 86400)}）`, 'info');
    await Promise.allSettled([refreshGrantManage(), refreshGrants()]);
  } catch (err) {
    toast(friendlyError('批准授权', err), 'error');
    await refreshGrantManage();
  }
}

function openGrantReject(req) {
  grantRejectReq = req;
  $('grant-reject-info').textContent = `${req.granteeLabel} → ${req.targetLabel} · ${grantScopeText(req.scopes)} · 理由：${req.reason || '未填写'}`;
  $('grant-reject-note').value = '';
  openOverlay('grant-reject-overlay', { focus: '#grant-reject-note' });
}

async function submitGrantReject() {
  const req = grantRejectReq;
  if (!req) return;
  const note = $('grant-reject-note').value.trim();
  if (!note) {
    toast('拒绝时必须填写理由：申请方需要知道原因', 'error');
    $('grant-reject-note').focus();
    return;
  }
  try {
    await api(`/api/grants/${encodeURIComponent(req.requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action: 'reject', note }),
    });
    closeOverlay('grant-reject-overlay');
    toast(`已拒绝「${req.granteeLabel} → ${req.targetLabel}」的申请`, 'info');
    await Promise.allSettled([refreshGrantManage(), refreshGrants()]);
  } catch (err) {
    toast(friendlyError('拒绝授权', err), 'error');
  }
}

// ---------------------------------------------------------------- 本机访问授权（§8.3）

async function openGrantIncoming() {
  openOverlay('grant-incoming-overlay', { focus: '#btn-grant-incoming-done' });
  await refreshGrantIncoming();
}

async function refreshGrantIncoming() {
  const overlay = $('grant-incoming-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const box = $('grant-incoming-list');
  try {
    const res = await api('/api/grants/self');
    grantSelf = res?.data || null;
  } catch {
    grantSelf = null;
  }
  box.innerHTML = '';
  const incoming = (grantSelf?.incoming || []).filter((g) => g.active);
  if (!incoming.length) {
    box.append(el('div', { class: 'muted small-text pad', text: '目前没有任何设备被授权访问本机。' }));
    return;
  }
  for (const g of incoming) {
    box.append(
      el('div', { class: 'grant-req-card' }, [
        el('div', { class: 'grant-req-card-head' }, [
          el('div', { class: 'grant-req-card-title', text: g.granteeLabel }),
          el('span', { class: 'tag tag-exec', text: `剩余 ${fmtGrantRemaining(g.remainingSec)}` }),
        ]),
        el('div', { class: 'grant-req-card-meta muted small-text', text: `可做：${grantScopeText(g.scopes)}${g.reason ? ` · 理由：${g.reason}` : ''}` }),
        el('div', { class: 'grant-req-card-actions' }, [
          el('span', { class: 'grow' }),
          el('button', {
            class: 'btn btn-danger-soft small',
            text: '吊销',
            title: '吊销后对方下一次操作会立即被拒绝',
            onclick: () => revokeGrant({ ...g, targetLabel: '本机' }, 'incoming'),
          }),
        ]),
      ])
    );
  }
}

async function revokeGrant(g, fromView) {
  const ok = window.confirm(`确认吊销「${g.granteeLabel} → ${g.targetLabel}」的授权？\n对方下一次操作会立即被拒绝。`);
  if (!ok) return;
  try {
    await api(`/api/grants/${encodeURIComponent(g.grantId)}`, { method: 'DELETE' });
    toast('已吊销这条授权', 'info');
    await Promise.allSettled([
      refreshGrants(),
      fromView === 'manage' ? refreshGrantManage() : refreshGrantIncoming(),
    ]);
  } catch (err) {
    toast(friendlyError('吊销授权', err), 'error');
  }
}

// ---------------------------------------------------------------- 绑定

$('grant-pending-bell').onclick = () => {
  const first = (grantSelf?.pendingMine || [])[0];
  if (!first) return;
  store.selectDevice(first.targetDeviceId);
  // 必须给可见反馈：如果当前已经停在目标设备上，selectDevice 是静默 no-op，
  // 点了看起来就是「没反应」（2026-12-10 真实反馈）。顺带说清去哪等审批。
  toast(`对「${first.targetLabel}」的授权申请（${grantScopeText(first.scopes)}）仍在等管理员审批`, 'info');
};
$('btn-grant-manage').onclick = () => {
  closeSettingsMenu();
  openGrantManage();
};
$('v2-approval-bell')?.addEventListener('click', () => {
  closeSettingsMenu();
  v2.refreshPending?.();
  openGrantManage();
});
$('btn-grant-incoming').onclick = () => {
  closeSettingsMenu();
  openGrantIncoming();
};
for (const id of ['grant-request-overlay', 'grant-manage-overlay', 'grant-incoming-overlay', 'grant-reject-overlay']) {
  $(id)?.addEventListener('click', (ev) => {
    if (ev.target.id === id) closeOverlay(id);
  });
}
$('btn-grant-req-close').onclick = () => closeOverlay('grant-request-overlay');
$('btn-grant-req-cancel').onclick = () => closeOverlay('grant-request-overlay');
$('btn-grant-req-send').onclick = submitGrantRequest;
$('gr-days').onchange = syncGrantDaysCustom;
$('btn-grant-manage-close').onclick = () => closeOverlay('grant-manage-overlay');
$('btn-grant-manage-done').onclick = () => closeOverlay('grant-manage-overlay');
$('btn-grant-manage-refresh').onclick = () => refreshGrantManage();
$('grant-filter-tabs').addEventListener('click', (ev) => {
  const tab = ev.target.closest('[data-gfilter]');
  if (!tab) return;
  grantFilter = tab.dataset.gfilter;
  for (const b of $('grant-filter-tabs').querySelectorAll('[data-gfilter]')) b.classList.toggle('active', b === tab);
  refreshGrantManage();
});
$('btn-grant-incoming-close').onclick = () => closeOverlay('grant-incoming-overlay');
$('btn-grant-incoming-done').onclick = () => closeOverlay('grant-incoming-overlay');
$('btn-grant-incoming-refresh').onclick = () => refreshGrantIncoming();
$('btn-grant-rej-close').onclick = () => closeOverlay('grant-reject-overlay');
$('btn-grant-rej-cancel').onclick = () => closeOverlay('grant-reject-overlay');
$('btn-grant-rej-ok').onclick = submitGrantReject;

// ---------------------------------------------------------------- SSE

let es = null;
function connectSse() {
  if (es) es.close();
  es = new EventSource('/api/events');
  const setSse = (state, text) => {
    const node = $('sse-status');
    if (!node) return;
    // 顶栏只留一个状态点（原「实时连接」胶囊太占位）：文字进 title / aria-label
    const kind = state === true || state === 'online' ? 'online' : state === 'retrying' ? 'retrying' : 'offline';
    node.className = `sse-dot ${kind}`;
    node.title = text;
    node.setAttribute('aria-label', `连接状态：${text}`);
  };
  es.addEventListener('init', async (ev) => {
    const data = JSON.parse(ev.data);
    store.state.clientIp = data.clientIp || store.state.clientIp;
    store.setDevices(data.devices || []);
    store.setTransfers(data.transfers || []);
    setSse(true, '实时连接');
    const local = store.detectLocalDevice();
    if (local) store.selectDevice(local.deviceId);
    renderAll();
    for (const d of store.state.devices) await loadMessages(d.deviceId);
    renderTimeline();
  });
  // 个人公网模式：配对/唤醒事件转发给 v2（门禁审批条/接入弹窗/移动端审批 Tab）
  for (const evt of ['pair.request', 'pair.decided', 'device.wake', 'device.added']) {
    es.addEventListener(evt, (ev) => {
      try {
        v2.handleSseEvent(evt, JSON.parse(ev.data));
      } catch {
        // 忽略畸形事件
      }
    });
  }
  // 设备授权（Grant）实时事件：申请 / 审批结果 / 吊销（设计 §6）
  for (const evt of ['grant.request', 'grant.decided', 'grant.revoked']) {
    es.addEventListener(evt, (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data);
      } catch {}
      scheduleRefreshGrants();
      if (!$('grant-manage-overlay')?.classList.contains('hidden')) refreshGrantManage();
      if (!$('grant-incoming-overlay')?.classList.contains('hidden')) refreshGrantIncoming();
      // 转发给 v2（个人公网模式：移动端审批 Tab 徽标）
      document.dispatchEvent(new CustomEvent('locallink:grants', { detail: payload }));
      // 申请方视角的通知：只有结果事件对自己有意义
      const mine = payload.granteeDeviceId && payload.granteeDeviceId === myGrantDeviceId();
      if (evt === 'grant.decided' && mine) {
        if (payload.status === 'approved') toast('你的授权申请已批准', 'info');
        else if (payload.status === 'rejected') toast(`你的授权申请被拒绝${payload.note ? `：${payload.note}` : ''}`, 'error');
      }
      if (evt === 'grant.revoked' && payload.targetDeviceId === myGrantDeviceId()) {
        toast('一条允许操作本机的授权被吊销了', 'info');
      }
    });
  }
  // CLI/AI 凭证申请实时事件：申报 → 审批结果（2026-12-09）
  for (const evt of ['token.request', 'token.decided']) {
    es.addEventListener(evt, (ev) => {
      let payload = {};
      try {
        payload = JSON.parse(ev.data);
      } catch {}
      refreshAiPanel();
      // 管理员：待审批提示（普通设备不该收到别人的申请播报）
      if (evt === 'token.request' && store.state.canManageTokens) {
        toast(`🤖 ${payload.deviceLabel || '某设备'} 申请 AI/CLI 凭证（${payload.days} 天），待审批`, 'info');
      }
      // 申请方：获批 / 被拒
      const myId = store.state.me?.deviceId;
      if (evt === 'token.decided' && myId && payload.deviceId === myId) {
        if (payload.status === 'approved') {
          toast(`✅ 凭证已获批：${payload.tokenName || ''}，去 AI/CLI 抽屉安装`, 'info');
          store.setGuideOpen(true);
        } else if (payload.status === 'rejected') {
          toast(`凭证申请被拒${payload.note ? `：${payload.note}` : ''}`, 'error');
        }
      }
      // 转发给 v2（移动端审批 Tab 徽标）
      document.dispatchEvent(new CustomEvent('locallink:tokens', { detail: payload }));
    });
  }
  es.addEventListener('device.added', () => refreshDevices());
  es.addEventListener('device.wake', () => refreshDevices());
  es.addEventListener('device.online', (ev) => {
    const dev = JSON.parse(ev.data);
    store.upsertDevice(dev);
    toast(`${dev.label || dev.hostname} 已上线`, 'info');
    renderDevices();
  });
  es.addEventListener('device.presence', (ev) => {
    const data = JSON.parse(ev.data);
    const dev = store.deviceById(data.deviceId);
    if (dev) store.upsertDevice({ ...dev, presence: data.presence, presenceExpiresAt: data.expiresAt || 0 });
    if (data.deviceId === store.state.selectedDeviceId) {
      renderWorkspaceHead();
      renderComposerMode();
    }
    renderDevices();
  });
  es.addEventListener('device.execPolicy', (ev) => {
    const data = JSON.parse(ev.data);
    const dev = store.deviceById(data.deviceId);
    if (dev) store.upsertDevice({ ...dev, execPolicy: data.execPolicy === 'trust' ? 'trust' : 'safe' });
    if (data.deviceId === store.state.selectedDeviceId) {
      renderWorkspaceHead();
    }
  });
  es.addEventListener('device.label', (ev) => {
    const { deviceId, label } = JSON.parse(ev.data);
    applyDeviceLabel(deviceId, label);
  });
  es.addEventListener('device.avatar', (ev) => {
    const { deviceId, avatar } = JSON.parse(ev.data);
    const dev = store.deviceById(deviceId);
    if (dev) store.upsertDevice({ ...dev, avatar });
    // 改的是自己这台：同步会话快照，否则菜单里的头像会一直停在登录时的旧值
    if (store.state.me?.deviceId === deviceId) store.state.me = { ...store.state.me, avatar };
    renderDevices();
    renderWorkspaceHead();
    renderSettingsMenu();
    renderTimeline();
  });
  es.addEventListener('device.offline', (ev) => {
    const { deviceId } = JSON.parse(ev.data);
    const dev = store.deviceById(deviceId);
    if (dev) store.upsertDevice({ ...dev, online: false });
    renderDevices();
    renderWorkspaceHead();
  });
  es.addEventListener('device.message', (ev) => {
    const msg = JSON.parse(ev.data);
    participantStatsCache.delete(msg.deviceId);
    store.upsertMessage(msg);
    // 乐观回显的文本收到服务器确认：移除本地「发送中」气泡
    if (msg.kind === 'text' && msg.direction === 'outbound') consumeLocalText(msg.deviceId, msg.data?.text);
    if (msg.deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      scrollTimelineToBottom();
    }
    renderDevices();
    renderListView();
  });
  es.addEventListener('device.message.update', (ev) => {
    const msg = JSON.parse(ev.data);
    participantStatsCache.delete(msg.deviceId);
    store.upsertMessage(msg);
    if (msg.deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
  });
  es.addEventListener('device.message.deleted', (ev) => {
    const { deviceId, msgId } = JSON.parse(ev.data);
    participantStatsCache.delete(deviceId);
    store.removeMessage(deviceId, msgId);
    if (deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
  });
  es.addEventListener('device.messages.cleared', (ev) => {
    const { deviceId } = JSON.parse(ev.data);
    participantStatsCache.delete(deviceId);
    store.clearMessages(deviceId);
    if (deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
    scheduleDeviceStorageRefresh();
    refreshServerStorage();
  });
  es.addEventListener('transfer.update', (ev) => {
    store.upsertTransfer(JSON.parse(ev.data));
    renderListView();
  });
  es.addEventListener('apps.changed', (ev) => {
    const { deviceId } = JSON.parse(ev.data);
    onAppsChangedEvent(deviceId);
  });
  es.addEventListener('apps.request', (ev) => {
    const { deviceId } = JSON.parse(ev.data);
    onAppsChangedEvent(deviceId);
  });
  es.addEventListener('setup.progress', (ev) => {
    const { deviceId, step } = JSON.parse(ev.data);
    if (deviceId !== store.state.provision.deviceId) return;
    if (step === 'online') {
      toast('本机已上线，正在切换为设备身份…', 'info');
      setTimeout(() => location.reload(), 1500);
    }
  });
  es.onerror = () => setSse('retrying', '连接已断开，正在重连…');
}

// ---------------------------------------------------------------- 头像 / 名片

function avatarNode(avatar, { size = 'sm', clickable = false, sender = null } = {}) {
  const a = avatar || { emoji: '👤', bg: 'linear-gradient(135deg,#cbd5e1,#94a3b8)' };
  const node = el('span', {
    class: `avatar${size ? ` ${size}` : ''}${clickable ? ' clickable' : ''}`,
    text: a.emoji || '👤',
  });
  node.style.background = a.bg || '#e2e8f0';
  if (clickable && sender) {
    node.onclick = (ev) => {
      ev.stopPropagation();
      showNameCard(sender, ev);
    };
  }
  return node;
}

let nameCardNode = null;
function closeNameCard() {
  if (nameCardNode) {
    nameCardNode.remove();
    nameCardNode = null;
  }
}
document.addEventListener('click', (ev) => {
  if (nameCardNode && !nameCardNode.contains(ev.target)) closeNameCard();
});

/** 参与者真实统计缓存：deviceId -> { at, byId: Map<id, stats> } */
const participantStatsCache = new Map();
const PARTICIPANT_STATS_TTL = 8000;

async function fetchParticipantStats(deviceId) {
  if (!deviceId) return null;
  const hit = participantStatsCache.get(deviceId);
  if (hit && Date.now() - hit.at < PARTICIPANT_STATS_TTL) return hit.byId;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceId)}/participants`);
    const byId = new Map((data.participants || []).map((p) => [p.id, p]));
    participantStatsCache.set(deviceId, { at: Date.now(), byId });
    return byId;
  } catch {
    // 拉不到就退到「—」，不伪造成绩单
    return hit ? hit.byId : null;
  }
}

const fmtTs = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—');

/** 名片统计异步填充：真实首次出现/最近活跃/消息数与消息构成 */
async function hydrateNameCardStats(sender, rowEls) {
  const deviceId = store.state.selectedDeviceId;
  const my = mySenderId();
  const byId = await fetchParticipantStats(deviceId);
  const s = (byId && byId.get(sender.id)) || null;
  if (!s) {
    // 本人尚未发言或无任何记录：真实值为空，不编造
    for (let i = 1; i < rowEls.length; i++) rowEls[i].textContent = '—';
    if (sender.id === my) rowEls[3].textContent = '0（还没发过消息）';
    return;
  }
  rowEls[1].textContent = fmtTs(s.firstSeenAt);
  rowEls[2].textContent = fmtTs(s.lastActiveAt);
  rowEls[3].textContent = `${s.sentCount} 条`;
  rowEls[4].textContent = `文本 ${s.textCount} · 文件 ${s.fileCount} · 命令 ${s.execCount}`;
}

function showNameCard(sender, ev) {
  closeNameCard();
  const card = el('div', { class: 'name-card' });
  const isGuest = sender.trust === 'guest';
  const head = el('div', { class: 'name-card-head' });
  head.append(
    avatarNode(sender.avatar, { size: 'lg' }),
    el('div', {}, [
      el('div', { class: 'name-card-title', text: sender.name || sender.id }),
      el('span', {
        class: `trust-badge ${sender.trust || ''}`,
        text: isGuest
          ? '未验证访客'
          : sender.trust === 'device'
            ? '设备'
            : sender.trust === 'verified'
              ? '已验证'
              : sender.trust === 'token'
                ? 'CLI Token'
                : '系统',
      }),
    ])
  );
  card.appendChild(head);
  const rows = [
    ['身份', sender.id],
    ['首次出现', '…'],
    ['最近活跃', '…'],
    ['消息数', '…'],
    ['文本·文件·命令', '…'],
  ];
  const rowEls = [];
  for (const [k, v] of rows) {
    const vEl = el('span', { text: v });
    rowEls.push(vEl);
    card.appendChild(el('div', { class: 'name-card-row' }, [el('span', { text: k }), vEl]));
  }
  hydrateNameCardStats(sender, rowEls);
  if (isGuest && store.state.isAdmin) {
    const actions = el('div', { class: 'name-card-actions' });
    const block = el('button', { class: 'btn-danger small', type: 'button', text: '阻止此人' });
    block.onclick = async () => {
      const dev = store.selectedDevice();
      if (!dev) return;
      try {
        await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/guests/block`, {
          method: 'POST',
          body: JSON.stringify({ guestId: sender.id.replace('guest:', ''), blocked: true }),
        });
        toast('已阻止该访客', 'info');
        closeNameCard();
      } catch (err) {
        toast(friendlyError('阻止该访客', err), 'error');
      }
    };
    actions.appendChild(block);
    card.appendChild(actions);
  }
  document.body.appendChild(card);
  const rect = ev.target.getBoundingClientRect();
  card.style.left = `${Math.min(rect.left, window.innerWidth - 300)}px`;
  card.style.top = `${rect.bottom + 8}px`;
  nameCardNode = card;
}

/** 老消息没有 sender 时按 actor 兜底 */
/** 我自己的参与者 id：guest:<id> / device:<id> / user:<name> */
/** 气泡脚注显示名：解析不出人话名字（uuid/匿名串）时退回当前会话设备名 */
function displaySenderName(sender, dev) {
  const name = String(sender?.name || '').trim();
  if (name && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) && !/^g-/.test(name)) return name;
  return (dev && (dev.label || dev.name)) || '对方';
}

function mySenderId() {
  const me = store.state.me;
  if (!me) return '';
  if (me.actorKind === 'guest' && me.guestId) return `guest:${me.guestId}`;
  if (me.loginMode === 'device' && me.deviceId) return `device:${me.deviceId}`;
  if (me.username && !String(me.username).includes(':')) return `user:${me.username}`;
  return String(me.actor || '');
}

function senderOf(msg) {
  if (msg.sender) {
    const s = msg.sender;
    // 设备发送者：名字/头像以设备列表为准（唯一真源），设备改名后历史消息自动跟随
    if (typeof s.id === 'string' && s.id.startsWith('device:')) {
      const dev = (store.state.devices || []).find((x) => x.deviceId === s.id.slice('device:'.length));
      if (dev) return { ...s, name: dev.name || s.name, avatar: dev.avatar || s.avatar };
    }
    return s;
  }
  const actor = String(msg.actor || 'system');
  return { id: actor, kind: actor.startsWith('device:') ? 'device' : 'user', name: actor.replace(/^[a-z]+:/, ''), avatar: null, trust: 'verified' };
}

// ---------------------------------------------------------------- 设备列表

function renderDevices() {
  const list = $('device-list');
  list.innerHTML = '';
  const allDevices = store.state.devices;
  // 用户可手动在左侧列表隐藏「本机」（不影响功能，只影响列表展示）
  const devices = store.state.hideSelf ? allDevices.filter((d) => !store.isSelfDevice(d)) : allDevices;
  const onlineCount = devices.filter((d) => d.online).length;
  // 侧栏计数只报「几台在线」，不报分数（分数是运维视角，用户只关心现在谁能收）
  if ($('device-count')) {
    $('device-count').textContent = onlineCount === devices.length
      ? `${devices.length} 台在线`
      : `${onlineCount}/${devices.length} 台在线`;
  }
  if (!devices.length) {
    // 空态只给一个动作：能接入就接入，不能就告诉用户下一步去哪（不再堆解释文字）
    const empty = el('div', { class: 'muted small-text pad' }, [el('div', { text: '还没有设备' })]);
    const cta = el('button', { class: 'btn btn-primary small guest-join-cta', type: 'button', text: '➕ 添加设备' });
    cta.onclick = () => {
      const addBtn = $('v2-sidebar-add');
      const joinBtn = $('btn-guest-join');
      const selfBtn = $('btn-add-self');
      if (addBtn && !addBtn.classList.contains('hidden')) addBtn.click();
      else if (joinBtn && !joinBtn.classList.contains('hidden')) joinBtn.click();
      else if (selfBtn && !selfBtn.classList.contains('hidden')) selfBtn.click();
      else toast('设备列表为空：让要接入的电脑打开这个网页，或把一键安装包发给它', 'info');
    };
    empty.appendChild(cta);
    list.appendChild(empty);
    return;
  }
  for (const dev of devices) {
    // 「本机」两种证据（见 store.isSelfDevice）：
    //   强：同机 Agent 通过 127.0.0.1 自证（能收发）
    //   弱：当前会话就绑在这台设备上，但 Agent 没自证（典型=装过但没跑，所以显示离线）
    // 强证据：本机 Agent 自证；或者「会话就绑在这台设备上」且它此刻在线（Agent 正连着，
    // 只是浏览器读不到 127.0.0.1 自证——见 server 的 /api/auth/ip-claim 注释）
    const isLocalStrong = store.isLocalDevice(dev) || (store.isSessionDevice(dev) && !!dev.online);
    const isLocal = isLocalStrong || store.isSessionDevice(dev);
    const unread = store.unreadCount(dev.deviceId);
    const latest = store.latestMessage(dev.deviceId);
    const node = el('div', {
      class: `device-item${dev.deviceId === store.state.selectedDeviceId ? ' active' : ''}${dev.online ? '' : ' offline'}`,
      'data-id': dev.deviceId,
      title: dev.hostname
        ? `主机 ${dev.hostname}${dev.remoteIp ? ` · 出口 IP ${dev.remoteIp}` : ''}${isLocal ? ' · 本机' : ''}`
        : '',
    });
    // 头像 + 在线状态圆点（原型 .avatar / .avatar-dot）
    const avatar = avatarNode(dev.avatar, { size: '' });
    avatar.appendChild(el('span', { class: `avatar-dot ${dev.online ? '' : 'offline'}` }));
    // 管理员身份在「自己这台」的头像上也标出来（左栏第一眼就能看到）
    markAdminAvatar(avatar, store.state.isAdmin && isSelf(dev));
    node.appendChild(avatar);

    const info = el('div', { class: 'device-info' });
    const top = el('div', { class: 'device-top' });
    top.append(el('span', { class: 'device-name', text: dev.label || dev.name || dev.deviceId }));
    if (isLocal) {
      top.append(
        el('span', {
          class: `tag tag-self${isLocalStrong ? '' : ' tag-self-session'}`,
          text: '本机',
          title: isLocalStrong
            ? '就是这台电脑（本机组件已自证）'
            : '就是这台电脑（当前页面以它的身份登录），但没检测到本机组件在运行，所以显示离线',
        })
      );
    }
    // 无代理身份（CI / 外部项目）：它永远不会上线，不要让人误以为掉线了
    if (dev.agentless) {
      top.append(el('span', { class: 'tag tag-agentless', text: '🤖 无代理身份', title: '只作为申请方存在，不收发内容、不能被远程操作' }));
    }
    // 平台微标 + 💤 休眠可唤醒 / 📱 手机·仅收发（设计 09 §4.1）
    v2.decorateDeviceRow(dev, top);
    if (dev.online && (dev.presence || 'receive-only') === 'available') {
      top.append(el('span', { class: 'tag tag-exec', text: presenceLabel('available') }));
    } else if (dev.online && dev.presence === 'paused') {
      top.append(el('span', { class: 'tag tag-paused', text: presenceLabel('paused') }));
    }
    if (unread) top.append(el('span', { class: 'unread-badge', text: String(unread) }));
    info.appendChild(top);

    const sub = el('div', { class: 'device-preview' });
    // 副标题不与上方的接单标签（⚙ 允许远程 / 仅发送）说同一句话：
    // 已有标签时改显示主机名；没有标签（即默认「可收发」）时才用文字补一句能力。
    const hasPresenceTag = dev.online && ['available', 'paused'].includes(dev.presence || '');
    if (latest) {
      sub.textContent = summarize(latest);
    } else if (dev.cached) {
      // 缓存快照：不写「离线」，说明它只是不在当前设备网的快照
      sub.textContent = '快照 · 当前不在这个网';
    } else if (dev.online) {
      sub.textContent = hasPresenceTag ? (dev.hostname ? `主机 ${dev.hostname}` : '在线 · 暂无消息') : presenceSummary(dev);
    } else {
      sub.textContent = '离线';
    }
    info.appendChild(sub);
    node.appendChild(info);
    const selectDeviceRow = () => {
      // 换设备即清除参与者筛选，避免带着上一个会话的过滤进来
      if (dev.deviceId !== store.state.selectedDeviceId) timelineFilter = null;
      store.selectDevice(dev.deviceId);
      loadMessages(dev.deviceId);
      renderAll();
    };
    node.onclick = selectDeviceRow;
    // R8 键盘可达（ux #15）：Tab 可达、Enter/Space 选中、aria-current 标记当前会话
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-current', dev.deviceId === store.state.selectedDeviceId ? 'true' : 'false');
    node.setAttribute('aria-label', `${dev.label || dev.name || dev.deviceId}，${dev.cached ? '缓存快照' : dev.online ? '在线' : '离线'}${isLocal ? '，本机' : ''}`);
    node.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && !ev.repeat) {
        ev.preventDefault();
        selectDeviceRow();
      }
    });
    list.appendChild(node);
  }
}


/** 设备行副标题：接单状态的人话版（与三态开关同名，不另造词） */
function presenceSummary(dev) {
  if (dev.status === 'sleep-wakeable') return '休眠 · 可唤醒';
  const p = dev.presence || 'receive-only';
  if (p === 'paused') return `${PRESENCE_NAMES.paused} · 不收内容`;
  if (p === 'available') return `${PRESENCE_NAMES['receive-only']} · 可执行`;
  return PRESENCE_NAMES['receive-only'];
}

function summarize(msg) {
  const d = msg.data || {};
  if (msg.kind === 'text') return `💬 ${String(d.text || '').replace(/\s+/g, ' ').slice(0, 28)}`;
  if (msg.kind === 'file') return `📄 ${d.filename || ''} ${d.transferStatus === 'completed' ? '' : `(${d.transferStatus || ''})`}`;
  if (msg.kind === 'exec') {
    const icon = msg.status === 'running' ? '⏳' : msg.status === 'done' ? '✅' : '❌';
    return `${icon} ${String(d.script || '').replace(/\s+/g, ' ').slice(0, 24)}`;
  }
  return msg.kind;
}

// ---------------------------------------------------------------- 工作区

let viewSwitchEl = null;
let viewSwitchGuest = null;
let modeSwitchEl = null;
let modeSwitchGuest = null;
let presenceSwitchEl = null;
let trustSwitchEl = null;

// ---------------------------------------------------------------- 本机脚本安全模式（服务端持久化，仅本机可切）
//
// 目的：由「被控机自己」决定允许远程执行什么程度的脚本（铁律 3 延伸）：
//   safe （默认）：放行常规脚本，服务端拦截删除/关机/杀进程等破坏性命令（Web/CLI/AI 统一生效）
//   trust（全信任）：放行全部脚本，只能在本机页面自己开启；他人看这台设备时不显示此开关，只看只读徽标
function getDeviceExecPolicy(dev) {
  return dev && dev.execPolicy === 'trust' ? 'trust' : 'safe';
}
function isTrusted(devOrId) {
  const dev = typeof devOrId === 'string'
    ? store.deviceById(devOrId)
    : devOrId;
  return getDeviceExecPolicy(dev) === 'trust';
}

/** 输入模式：访客只有文本；设备主人/管理员可选文本 / PowerShell / CMD */
function buildModeSwitch() {
  const isGuest = store.state.me?.actorKind === 'guest';
  if (modeSwitchEl) modeSwitchEl.remove();
  // 输入区 = 「我要发什么」：文本 / 文件（访客只有这两种）；PS / CMD 按对方权限动态显隐
  const items = [
    { value: 'text', label: '💬 文本' },
    { value: 'file', label: '📎 文件' },
  ];
  if (!isGuest) {
    items.push({ value: 'powershell', label: '⚡ PS' }, { value: 'cmd', label: '💻 CMD' });
  }
  modeSwitchEl = segmentedTabs(
    items,
    store.state.execMode,
    (v) => {
      // store.setComposerMode 在非 file 模式会清空待发列表（历史行为）；
      // 附件区现在跨模式常驻，这里保住用户已选的文件不被静默丢弃
      const keep = [...(store.state.pendingFiles || [])];
      store.setComposerMode(v);
      if (v !== 'file') store.state.pendingFiles = keep;
      renderPendingFiles();
      renderComposerMode();
    },
    'segmented small'
  );
  modeSwitchGuest = isGuest;
  $('mode-switch').appendChild(modeSwitchEl);
  renderComposerMode();
}

/** 视图切换：访客隐藏「文件列表」Tab（铁律：访客不可读设备内容） */
function buildViewSwitch() {
  const isGuest = store.state.me?.actorKind === 'guest';
  const items = isGuest
    ? [{ value: 'chat', label: '💬 聊天' }]
    : [
        { value: 'chat', label: '💬 聊天' },
        { value: 'list', label: '📁 列表' },
        { value: 'apps', label: '🧩 小程序' },
      ];
  if (isGuest && (store.state.viewMode === 'list' || store.state.viewMode === 'apps')) store.setViewMode('chat');
  if (viewSwitchEl) viewSwitchEl.remove();
  viewSwitchEl = segmentedTabs(items, store.state.viewMode, (v) => {
    store.setViewMode(v);
    renderViewSwitch();
  });
  viewSwitchGuest = isGuest;
  $('view-switch').appendChild(viewSwitchEl);
}

function renderWorkspaceHead() {
  const dev = store.selectedDevice();
  $('no-device-hint').classList.toggle('hidden', !!dev);
  $('device-view').classList.toggle('hidden', !dev);
  if (!dev) return;

  const nameEl = $('cur-device-name');
  const displayName = dev.label || dev.name || dev.deviceId;
  nameEl.textContent = displayName;
  nameEl.title = `点击复制设备名称「${displayName}」`;
  nameEl.setAttribute('aria-label', `点击复制设备名称 ${displayName}`);
  const headAvatar = $('cur-device-avatar');
  if (headAvatar) {
    const a = dev.avatar || { emoji: '💻', bg: '#e2e8f0' };
    headAvatar.textContent = a.emoji || '💻';
    headAvatar.style.background = a.bg || '#e2e8f0';
    // 管理员身份在头像上也要看得出来（只标「他自己的设备 / 本机」那一台）
    markAdminAvatar(headAvatar, store.state.isAdmin && (isSelf(dev) || store.state.me?.loginMode === 'admin'));
  }
  const badge = $('cur-device-badge');
  if (dev.cached) {
    badge.textContent = '📴 缓存快照';
    badge.className = 'tag tag-paused';
  } else if (dev.deviceKind === 'mobile') {
    badge.textContent = dev.online ? '📱 在线' : '📱 待机 · 消息已暂存';
    badge.className = `tag ${dev.online ? 'tag-online' : 'tag-offline'}`;
  } else if (dev.status === 'sleep-wakeable') {
    badge.textContent = '💤 休眠中（可唤醒）';
    badge.className = 'tag tag-exec';
  } else {
    badge.textContent = dev.online ? '在线' : '离线';
    badge.className = `tag ${dev.online ? 'tag-online' : 'tag-offline'}`;
  }
  // ⚡ 一键唤醒（同局域网在线节点广播 WoL 魔术包）
  const wakeBtn = $('v2-wake-btn');
  if (wakeBtn) {
    wakeBtn.classList.toggle('hidden', !v2.showWakeButton(dev));
    wakeBtn.onclick = () => v2.wakeDevice(dev.deviceId);
  }

  // 自动识别本机（loopback 自证 / 当前会话绑定的身份）
  const isLocal = isSelf(dev);
  $('badge-local').classList.toggle('hidden', !isLocal);
  if (isLocal) {
    $('badge-local').title = store.isLocalDevice(dev)
      ? '就是这台电脑（本机组件已自证）'
      : '就是这台电脑（当前页面以它的身份登录），但没检测到本机组件在运行';
  }
  if ($('drag-target-name')) $('drag-target-name').textContent = dev.label || dev.name || dev.deviceId;

  // 接单状态三态分段开关（只建一次；显示与否由下方本机判定控制）
  // 顺序按「入向暴露程度」递增：📤 仅发送 → 🛡️ 可收发 → ⚡ 允许远程
  if (!presenceSwitchEl) {
    presenceSwitchEl = segmentedTabs(
      [
        { value: 'paused', label: presenceLabel('paused') },
        { value: 'receive-only', label: presenceLabel('receive-only') },
        { value: 'available', label: presenceLabel('available') },
      ],
      'receive-only',
      (v) => setPresence(v),
      'segmented small presence-toggle'
    );
    const titles = {
      paused: `${PRESENCE_NAMES.paused}：不收别人发来的文本/文件/命令，自己仍可继续向外发`,
      'receive-only': `${PRESENCE_NAMES['receive-only']}：收别人发的文本/文件，不执行远程命令`,
      available: `${PRESENCE_NAMES.available}：收文本/文件，并允许执行远程命令（仅本机能开）`,
    };
    for (const btn of presenceSwitchEl.children) btn.title = titles[btn.dataset.value] || '';
    $('presence-switch').appendChild(presenceSwitchEl);
  }

  // 头部副标题只放主机名（IP/agent 版本属工程信息，收进 ⚙️ 菜单，不再怼脸）
  const meta = [dev.hostname ? `主机 ${dev.hostname}` : ''].filter(Boolean);
  $('cur-device-meta').textContent = meta.join(' · ');

  // 接单状态徽标
  const presenceBadge = $('cur-presence-badge');
  const presence = dev.online ? dev.presence || 'receive-only' : 'offline';
  presenceBadge.classList.remove('hidden');
  if (dev.cached) {
    // 缓存快照环境：不显示实时接单状态，避免与「本机」标签自相矛盾（G8）
    presenceBadge.classList.add('hidden');
  } else if (presence === 'available') {
    const policyTag = getDeviceExecPolicy(dev) === 'trust' ? ' · ⚡ 全信任' : ' · 🛡️ 安全';
    presenceBadge.textContent = `${presenceLabel('available')}${policyTag}`;
    presenceBadge.className = 'tag tag-exec';
  } else if (presence === 'paused') {
    presenceBadge.textContent = presenceLabel('paused');
    presenceBadge.className = 'tag tag-paused';
  } else if (presence === 'offline') {
    // 离线时不再重复显示「离线」——上方状态徽标已经表达过
    presenceBadge.classList.add('hidden');
  } else {
    presenceBadge.textContent = presenceLabel('receive-only');
    presenceBadge.className = 'tag tag-safe';
  }

  // 铁律 3（设计 07）：本机随时自选接单状态（三态）
  // - 本机在线且是本机自己的会话：显示三选一分段开关（切换持久生效，随时可切回）
  // - 他人设备：只显示状态徽标；开着「允许远程」时管理员可点「关闭执行」（安全阀，绝不显示替对方开启）
  const isOwnDeviceSession = store.state.me?.loginMode === 'device' && store.state.me?.deviceId === dev.deviceId;
  const presenceBtnOff = $('btn-presence-off');
  if (dev.online && isLocal && isOwnDeviceSession) {
    presenceBadge.classList.add('hidden');
    $('presence-switch').classList.remove('hidden');
    for (const btn of presenceSwitchEl.children) {
      btn.classList.toggle('active', btn.dataset.value === presence);
    }
    presenceBtnOff.classList.add('hidden');
  } else {
    $('presence-switch').classList.add('hidden');
    // 权限：只有管理员能替别人关；本机自己的开关在上面那个分支
    gateRender(presenceBtnOff, store.state.isAdmin && !isOwnDeviceSession);
    // 状态：对方开着「允许远程」才有「关闭」的意义
    const canForceOff = dev.online && presence === 'available';
    gateState(
      presenceBtnOff,
      canForceOff,
      canForceOff
        ? '替它切回「可收发」（安全阀：不能替对方开启执行）'
        : dev.online
          ? '对方当前不是「允许远程」，无需关闭执行'
          : '设备离线，无需关闭执行'
    );
  }

  // 移除设备：权限决定渲染（仅管理员），状态决定禁用（在线设备不能移除）
  // 服务端 DELETE /api/devices/:id 也要求 admin，这里必须提前对齐，否则点了才 403
  const rm = $('btn-remove-device');
  gateRender(rm, store.state.isAdmin);
  gateState(
    rm,
    !dev.online,
    dev.online ? '设备在线，不能移除。请先停止它的被控端。' : '删除这台设备的登记记录（不影响本机文件）'
  );

  // 本机脚本安全模式开关（🛡️ 安全 / ⚡ 全信任）：
  // 铁律 3 延伸——这是「本机允许被如何执行脚本」的策略，**只能在本机自己页面显示并切换**；
  // 看他人设备时（哪怕是管理员）一律隐藏，只通过上方只读状态徽标展示对方的安全模式。
  const trustWrap = $('trust-switch');
  const canToggleOwnTrust = dev.online && !dev.cached && isLocal && isOwnDeviceSession;
  const canExecNow = dev.online && !dev.cached && (dev.presence || '') === 'available' && (dev.capabilities || []).includes('exec');
  if (!trustSwitchEl) {
    trustSwitchEl = segmentedTabs(
      [
        { value: 'safe', label: '🛡️ 安全' },
        { value: 'trust', label: '⚡ 全信任' },
      ],
      'safe',
      (v) => setTrust(v),
      'segmented small trust-toggle'
    );
    trustSwitchEl.children[0].title = '安全（默认）：放行常规脚本，服务端拦截删除/关机/杀进程等破坏性命令（Web/CLI/AI 统一生效）';
    trustSwitchEl.children[1].title = '全信任：本机放行全部远程脚本（含清理/重启等高危命令，仅本机可开启）';
    trustWrap.appendChild(trustSwitchEl);
  }
  if (trustWrap) {
    gateRender(trustWrap, canToggleOwnTrust);
    if (canToggleOwnTrust) {
      gateStateGroup(
        trustWrap,
        canExecNow,
        canExecNow
          ? '选择本机允许远程执行的脚本安全级别（Web / CLI / AI 统一生效）'
          : '请先切到「⚡ 允许远程」再设置本机脚本安全级别'
      );
      const trusted = isTrusted(dev);
      for (const btn of trustSwitchEl.children) {
        btn.classList.toggle('active', (btn.dataset.value === 'trust') === trusted);
      }
      trustWrap.classList.toggle('is-trusted', trusted);
    }
  }

  // 视图切换：访客只保留聊天 Tab（文件列表对访客隐藏）
  if (!viewSwitchEl || viewSwitchGuest !== (store.state.me?.actorKind === 'guest')) buildViewSwitch();
  if (!modeSwitchEl || modeSwitchGuest !== (store.state.me?.actorKind === 'guest')) buildModeSwitch();

  // 双端占用胶囊（防抖拉取，访客自动隐藏）
  scheduleDeviceStorageRefresh();
  // 设备授权胶囊：无授权 / 待审批 / 已授权三态（§8.1）
  renderGrantCapsule();
  // 换名项依赖当前选中设备，切换设备时同步刷新 ⚙️ 菜单
  renderSettingsMenu();
}

/** 接单状态三态：全库唯一名字来源（仅发送 / 可收发 / 允许远程），任何文案不得另造叫法 */
const PRESENCE_NAMES = {
  paused: '仅发送',
  'receive-only': '可收发',
  available: '允许远程',
};
const PRESENCE_EMOJI = { paused: '📤', 'receive-only': '🛡️', available: '⚡' };
const presenceLabel = (mode) => `${PRESENCE_EMOJI[mode] || ''} ${PRESENCE_NAMES[mode] || mode}`;

/** 切换后的说明（不重复引用名字以外的叫法） */
const PRESENCE_DETAIL = {
  paused: '不收别人发来的内容，自己仍可向外发',
  'receive-only': '收文本/文件，不执行远程命令',
  available: '可执行远程命令，随时可切回',
};
const presenceDoneText = (mode) => `已切换为「${PRESENCE_NAMES[mode] || mode}」：${PRESENCE_DETAIL[mode] || ''}`;

/** 本机脚本安全策略切换：写回服务端并由 SSE 同步给所有页面（仅本机自己可切） */
async function setTrust(value) {
  const dev = store.selectedDevice();
  if (!dev) return;
  const policy = value === 'trust' ? 'trust' : 'safe';
  if (getDeviceExecPolicy(dev) === policy) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/exec-policy`, {
      method: 'POST',
      body: JSON.stringify({ policy }),
    });
    const finalPolicy = data.execPolicy === 'trust' ? 'trust' : 'safe';
    store.upsertDevice({ ...dev, execPolicy: finalPolicy });
    renderWorkspaceHead();
    toast(
      finalPolicy === 'trust'
        ? '本机已切为「⚡ 全信任」：放行全部远程脚本（Web/CLI/AI 均生效）'
        : '本机已切回「🛡️ 安全模式」：将拦截破坏性命令（Web/CLI/AI 均生效）',
      'info'
    );
  } catch (err) {
    toast(friendlyError('切换本机脚本安全模式', err), 'error');
  }
}

async function setPresence(mode) {
  const dev = store.selectedDevice();
  if (!dev || !PRESENCE_NAMES[mode]) return;
  if ((dev.presence || 'receive-only') === mode) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/presence`, {
      method: 'POST',
      body: JSON.stringify({ mode, ttlMinutes: 0 }),
    });
    store.upsertDevice({ ...dev, presence: data.presence, presenceExpiresAt: data.expiresAt });
    renderWorkspaceHead();
    renderDevices();
    renderComposerMode();
    toast(presenceDoneText(data.presence || mode), 'info');
  } catch (err) {
    toast(friendlyError('切换接单状态', err), 'error');
    renderWorkspaceHead();
  }
}

/** 左侧列表动作：＋「让这台电脑能被发内容」、🙈 手动隐藏/显示本机 */
function renderSidebarActions() {
  const addBtn = $('btn-add-self'); // R4 侧栏入口合并后可能已删除：null 安全
  const toggleBtn = $('btn-toggle-self-visible');
  if (!toggleBtn) return;
  const selfDev = store.state.loopbackDeviceId ? store.deviceById(store.state.loopbackDeviceId) : null;
  // 本机还没有身份（访客，或装了组件但服务端没记录）时，「让这台电脑加入」入口出现
  const needSelf = !store.state.loopbackDeviceId;
  // ＋：R4 侧栏入口合并后可能已删除（null 安全）
  if (addBtn) {
    addBtn.classList.toggle('hidden', !needSelf);
    addBtn.title = needsSelfRegister() ? '重新登记本机（服务端没有这台设备的记录）' : '让这台电脑也能被发内容（一次性安装本机组件）';
  }
  // 🙈：本机已有身份时，用户可手动在列表里隐藏/显示它
  toggleBtn.classList.toggle('hidden', !selfDev);
  toggleBtn.textContent = store.state.hideSelf ? '👁️' : '🙈';
  toggleBtn.title = store.state.hideSelf ? '在设备列表显示本机' : '在设备列表隐藏本机';
  // 访客入口（显式文字按钮，比侧栏头的小 ＋ 更可发现）：本机还没在这台服务器登记时显示
  const joinBtn = $('btn-guest-join');
  if (joinBtn) {
    joinBtn.classList.toggle('hidden', !needSelf);
    joinBtn.title = needsSelfRegister()
      ? '重新登记本机（服务端没有这台设备的记录）'
      : '一次性安装本机组件，之后这台电脑能出现在设备列表里，也能接收文本/文件/远程命令';
  }
}

// ---------------------------------------------------------------- 文件模式（待发列表）

function renderPendingFiles() {
  const box = $('pending-file-list');
  const sendBtn = $('btn-send-files');
  if (!box) return;
  const files = store.state.pendingFiles || [];
  box.innerHTML = '';
  if (!files.length) {
    box.appendChild(el('div', { class: 'muted small-text pad', text: '这里先列出待发送的文件，确认后再一起发出；还没有选择：点「📎 添加文件」、拖入或 Ctrl+V 粘贴' }));
  } else {
    files.forEach((f) => {
      const state = pendingFileStates.get(f);
      const row = el('div', { class: 'pending-file-item' });
      row.append(
        el('span', { class: 'file-icon', text: '📎' }),
        el('span', { class: 'file-name', text: f.name, title: f.name }),
        el('span', { class: 'muted small-text', text: fmtBytes(f.size) })
      );
      const removeFromList = () => {
        pendingFileStates.delete(f);
        const list = store.state.pendingFiles || [];
        const i = list.indexOf(f);
        if (i >= 0) list.splice(i, 1);
        store.state.pendingFiles = [...list];
        renderPendingFiles();
        renderComposerMode();
      };
      const delBtn = () => {
        const del = el('button', { class: 'icon-btn tiny', type: 'button', title: '移出待发列表', 'aria-label': '移出待发列表', text: '✕' });
        del.onclick = removeFromList;
        return del;
      };
      // 内联状态机：上传中 ⏳%+取消 / 失败 ⚠原因+重试+移除 / 待发 移除
      if (state?.status === 'uploading') {
        row.append(el('span', { class: 'msg-status pending', text: `⏳ ${state.pct}%` }));
        const cancel = el('button', { class: 'icon-btn tiny', type: 'button', title: '取消上传', 'aria-label': '取消上传', text: '⏹' });
        cancel.onclick = () => {
          const xhr = activeUploads.get(f);
          if (xhr) xhr.abort();
        };
        row.appendChild(cancel);
      } else if (state?.status === 'failed') {
        row.append(
          el('span', { class: 'msg-status failed', text: `⚠ ${state.reason || '发送失败'}` }),
          el('span', { class: 'grow' })
        );
        const retry = el('button', { class: 'retry-btn', type: 'button', text: '重试' });
        retry.onclick = async () => {
          const dev = store.selectedDevice();
          if (!dev) return toast(COPY.pickDevice, 'error');
          const ok = await uploadOne(dev, f);
          if (ok === true) removeFromList();
          renderPendingFiles();
        };
        row.appendChild(retry);
        row.appendChild(delBtn());
      } else {
        row.append(el('span', { class: 'grow' }), delBtn());
      }
      box.appendChild(row);
    });
  }
  if (sendBtn) {
    const anyUp = (store.state.pendingFiles || []).some((f) => pendingFileStates.get(f)?.status === 'uploading');
    sendBtn.disabled = anyUp || files.length === 0;
    sendBtn.textContent = anyUp ? '发送中…' : files.length ? `发送 ${files.length} 个文件` : '发送';
  }
}

function addPendingFiles(list) {
  const files = Array.from(list || []);
  if (!files.length) return;
  store.state.pendingFiles = [...(store.state.pendingFiles || []), ...files];
  if (store.state.execMode !== 'file') store.setComposerMode('file');
  renderPendingFiles();
  // 已在「文件」方式时 setComposerMode 不会触发事件：必须自己重算一次，
  // 否则待发区停在 hidden，用户看不到刚加的文件，也找不到「发送」按钮。
  renderComposerMode();
  toast(`已加入待发列表 ${files.length} 个文件`, 'info');
}

async function sendPendingFiles() {
  const dev = store.selectedDevice();
  if (!dev) return toast(COPY.pickDevice, 'error');
  const files = [...(store.state.pendingFiles || [])];
  if (!files.length) return;
  if (store.state.readonly) return toast(COPY.readonlySend, 'error');
  // 逐个上传：失败/取消的留在待发列表（带原因），绝不静默丢选择；成功的立即从列表移除
  const remaining = [];
  let failedCount = 0;
  for (const file of files) {
    const outcome = await uploadOne(dev, file);
    if (outcome === true) continue;
    if (outcome === false) failedCount++;
    remaining.push(file);
  }
  store.state.pendingFiles = remaining;
  renderPendingFiles();
  if (failedCount) toast(`${failedCount} 个文件没发出去：列表里已标出原因，可重试`, 'error');
  renderComposerMode();
}

/** 上传单个待发文件：返回 true 成功 / false 失败 / 'aborted' 取消 */
async function uploadOne(dev, file) {
  const dest = store.state.composerSettings.destPath
    ? joinRemote(store.state.composerSettings.destPath, file.name)
    : file.name;
  pendingFileStates.set(file, { status: 'uploading', pct: 0 });
  renderPendingFiles();
  try {
    await uploadFile(file, dest, {
      onProgress: (loaded, total) => {
        const pct = total ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
        pendingFileStates.set(file, { status: 'uploading', pct });
        renderPendingFiles();
      },
    });
    pendingFileStates.delete(file);
    renderPendingFiles();
    return true;
  } catch (err) {
    if (err.name === 'AbortError') {
      pendingFileStates.delete(file);
      renderPendingFiles();
      toast(`已取消上传「${file.name}」，文件仍在待发列表`, 'info');
      return 'aborted';
    }
    pendingFileStates.set(file, { status: 'failed', reason: err.message || '未知错误' });
    renderPendingFiles();
    return false;
  }
}

function renderViewSwitch() {
  if (!viewSwitchEl) return;
  for (const btn of viewSwitchEl.children) {
    btn.classList.toggle('active', btn.dataset.value === store.state.viewMode);
  }
  const mode = store.state.viewMode;
  const chat = mode === 'chat';
  const list = mode === 'list';
  const apps = mode === 'apps';
  $('chat-view').classList.toggle('hidden', !chat);
  $('list-view').classList.toggle('hidden', !list);
  $('apps-view').classList.toggle('hidden', !apps);
  if (list) renderListView();
  if (apps) renderAppsView();
}

function renderComposerMode() {
  if (!modeSwitchEl) return;
  const isGuest = store.state.me?.actorKind === 'guest';
  const dev = store.selectedDevice();
  const isMobileDev = !!dev && dev.deviceKind === 'mobile';
  const devOnline = !!dev && !!dev.online;
  const devPresence = (dev && dev.presence) || 'receive-only';
  // PS / CMD 只有「对方自己开了允许远程」时才出现；手机设备协议层永久禁止执行
  const canExec = !isGuest && !isMobileDev && devOnline && devPresence === 'available';
  if (!canExec && (store.state.execMode === 'powershell' || store.state.execMode === 'cmd')) {
    store.state.execMode = 'text';
  }
  const mode = store.state.execMode;
  // 文本/文件通道对所有人常驻；只有 PS/CMD 这批依赖「允许远程」的 Tab 才按 canExec 隐藏
  for (const btn of modeSwitchEl.children) {
    const v = btn.dataset.value;
    const execTab = v === 'powershell' || v === 'cmd';
    btn.classList.toggle('hidden', execTab && !canExec);
    btn.classList.toggle('active', v === mode);
  }
  const wrap = $('mode-switch');
  if (wrap) {
    const visibleCount = [...modeSwitchEl.children].filter((b) => !b.classList.contains('hidden')).length;
    wrap.classList.toggle('hidden', visibleCount === 0);
  }

  const isExec = mode === 'powershell' || mode === 'cmd';
  const blockedByPaused = devOnline && devPresence === 'paused';
  const hasAttachments = (store.state.pendingFiles || []).length > 0;

  // 附件区：有附件就显示，不需要用户先切"文件模式"
  $('composer-file-zone')?.classList.toggle('hidden', !hasAttachments);
  // 待发区已打开时，隐藏工具栏同名入口（同一动作只留一个可见入口，design R9-#5）
  $('btn-composer-file')?.classList.toggle('hidden', hasAttachments);
  $('btn-composer-image')?.classList.toggle('hidden', hasAttachments);
  if (hasAttachments && !isExec) renderPendingFiles();
  const box = document.querySelector('.composer-box');
  if (box) box.classList.remove('hidden');

  $('btn-composer-send').disabled = blockedByPaused || store.state.readonly;
  $('timeout-row')?.classList.toggle('hidden', !isExec);

  const warn = $('cmd-warn');
  if (warn) {
    warn.classList.toggle('show', blockedByPaused);
    // 三段式：发生了什么 + 为什么 + 怎么办（名字统一取自 PRESENCE_NAMES）
    if (blockedByPaused) {
      warn.textContent = `这台设备是「${PRESENCE_NAMES.paused}」状态，收不到你发的内容；要发的话，需在它自己的页面上切到「${PRESENCE_NAMES['receive-only']}」`;
    }
  }
  $('btn-quick-enable-exec')?.classList.add('hidden');

  // 输入区提示按端适配（R5）：触屏不用键盘话术，桌面保留 Enter/Shift 快捷键提示
  const touch = v2.isMobileViewport();
  $('composer-hint').textContent = store.state.readonly
    ? '📴 当前查看的是缓存快照，只能看历史；切回实时后才能发送'
    : isMobileDev
    ? '📱 手机端仅支持收发文本与文件，不支持远程执行命令'
    : blockedByPaused
      ? `这台设备是「${PRESENCE_NAMES.paused}」状态，收不到内容；需在它自己的页面上切到「${PRESENCE_NAMES['receive-only']}」`
      : isExec
        ? (touch ? '命令会在这台设备上执行 · 点「执行」运行' : '命令会在这台设备上执行 · Enter 执行 · Shift+Enter 换行')
        : hasAttachments
          ? (touch ? '点发送（文字和附件一起发）· 可继续添加文件' : 'Enter 发送（文字和附件一起发）· 继续拖入或粘贴可添加文件')
          : (touch ? '点「发送」即可 · 支持粘贴图片' : 'Enter 发送 · Shift+Enter 换行 · 直接拖入文件 / 粘贴图片即可发送');
  $('composer-text').placeholder = isExec
    ? mode === 'cmd'
      ? '输入 cmd 命令，例如 hostname & whoami'
      : '输入 PowerShell 脚本，例如 Get-Service AnyDoorAgent'
    : (touch ? '输入文字，或粘贴文件与图片…' : '输入文字，或直接拖入 / 粘贴文件与图片…');
  $('btn-composer-send').textContent = isExec ? '执行' : '发送';
  renderSidebarActions();
}


// ---------------------------------------------------------------- 图片预览（不用先下载）

const previewCache = new Map(); // msgId -> objectURL
const previewPending = new Map();

/** 取某条图片消息的预览地址：手机暂存直取，设备文件走 transfer 暂存 */
async function getPreviewUrl(msg) {
  if (!msg || msg.kind !== 'file') return null;
  const d = msg.data || {};
  if (previewCache.has(msg.msgId)) return previewCache.get(msg.msgId);
  if (previewPending.has(msg.msgId)) return previewPending.get(msg.msgId);

  const task = (async () => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      // ① 手机端 / 服务端暂存：直接可取
      if (d.mobileStaged) {
        const res = await fetch(`/api/devices/${encodeURIComponent(msg.deviceId)}/messages/${encodeURIComponent(msg.msgId)}/file`, {
          credentials: 'same-origin',
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          previewCache.set(msg.msgId, url);
          return url;
        }
      }
      // ② 普通文件：服务端暂存（上传完成 / 下载就绪）
      if (d.transferId) {
        const res = await fetch(`/api/transfers/${encodeURIComponent(d.transferId)}/file?inline=1`, {
          credentials: 'same-origin',
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          previewCache.set(msg.msgId, url);
          return url;
        }
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    return null;
  })().finally(() => previewPending.delete(msg.msgId));

  previewPending.set(msg.msgId, task);
  return task;
}

// ---------------------------------------------------------------- 聊天时间线

/** 点击参与者筛选：{ deviceId, senderId }；null = 看全部 */
let timelineFilter = null;

function renderParticipants(dev, messages) {
  const bar = $('participants');
  if (!bar) return;
  bar.innerHTML = '';
  const seen = new Map();
  for (const m of messages) {
    const s = senderOf(m);
    if (!s || !s.id || seen.has(s.id)) continue;
    seen.set(s.id, s);
  }
  // 当前会话本人也列入（尚未发言也算参与者），我的 chip 标「我」
  const my = mySenderId();
  const me = store.state.me || {};
  if (my && !seen.has(my)) {
    seen.set(my, { id: my, name: me.deviceLabel || me.displayName || '我', avatar: me.avatar || null, trust: me.actorKind || 'device' });
  }
  // 单成员（只有我自己）时整行隐藏：「参与者」暗示群聊，1:1 会话不需要它
  if (seen.size <= 1) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.appendChild(el('span', { class: 'muted', text: '参与者' }));
  const activeId = timelineFilter && timelineFilter.deviceId === dev.deviceId ? timelineFilter.senderId : null;
  const list = [...seen.values()].sort((a, b) => (a.id === my ? -1 : b.id === my ? 1 : 0));
  for (const s of list.slice(0, 12)) {
    const isMe = s.id === my;
    const active = s.id === activeId;
    const roleTag = !isMe ? senderRoleTag(s) : '';
    const showRole = !isMe && (isCliSender(s) || roleTag === '访客' || (s.id === `device:${dev.deviceId}` && !isSelf(dev)));
    const roleText = isCliSender(s) ? 'CLI' : roleTag === '访客' ? '访客' : '设备';
    const name = isMe ? '我' : s.name || s.id;
    const titleRole = isMe ? '当前网页身份' : isCliSender(s) ? 'CLI / AI 工具' : roleTag;
    const chip = el('button', {
      class: `participant-chip${isMe ? ' me' : ''}${active ? ' active' : ''}`,
      type: 'button',
      title: active ? `取消筛选，看全部消息` : `只看 ${name}（${titleRole}）的消息`,
      'aria-pressed': active ? 'true' : 'false',
    });
    // 头像仍可点开名片（stopPropagation，不触发筛选）
    chip.append(avatarNode(s.avatar, { clickable: true, sender: s }));
    // 我的 chip：只标「我」，不再重复显示自己的设备名；他人按需带短角色微标（CLI / 访客 / 设备）
    if (isMe) chip.append(el('span', { class: 'me-tag', text: '我' }));
    else {
      chip.append(el('span', { class: 'muted small-text', text: s.name || s.id }));
      if (showRole) chip.append(el('span', { class: 'participant-role', text: roleText }));
    }
    chip.onclick = () => {
      timelineFilter = active ? null : { deviceId: dev.deviceId, senderId: s.id };
      renderTimeline();
    };
    bar.appendChild(chip);
  }
  if (activeId) {
    const clear = el('button', { class: 'participant-chip clear', type: 'button', title: '显示全部消息', text: '× 取消筛选' });
    clear.onclick = () => {
      timelineFilter = null;
      renderTimeline();
    };
    bar.appendChild(clear);
  }
}

function renderTimeline() {
  const dev = store.selectedDevice();
  const box = $('timeline');
  if (!dev) return;
  const allMessages = store.state.messages.get(dev.deviceId) || [];
  renderParticipants(dev, allMessages);
  // 参与者筛选：只影响聊天时间线，不影响列表/文件视图
  const filteredBy = timelineFilter && timelineFilter.deviceId === dev.deviceId ? timelineFilter : null;
  const filtering = !!filteredBy;
  const messages = filtering ? allMessages.filter((m) => senderOf(m).id === filteredBy.senderId) : allMessages;
  box.innerHTML = '';
  if (filtering && !messages.length) {
    box.appendChild(
      el('div', { class: 'timeline-empty muted small-text' }, [
        el('div', { text: 'TA 在现有记录里还没有消息' }),
        el('div', { text: '取消筛选可看全部往来记录。' }),
      ])
    );
    return;
  }
  if (!messages.length) {
    const loadErr = messageLoadErrors.get(dev.deviceId);
    if (loadErr) {
      // 弱网/失败：明确说「没加载出来」并给重试，绝不伪装成「没有记录」
      const retry = el('button', { class: 'btn btn-secondary small', type: 'button', text: '重试' });
      retry.onclick = async () => {
        await loadMessages(dev.deviceId);
        renderTimeline();
      };
      box.appendChild(
        el('div', { class: 'timeline-empty muted small-text' }, [
          el('div', { text: '聊天记录加载失败' }),
          el('div', { text: typeof loadErr === 'string' ? `原因：${loadErr}` : `原因：${loadErr.reason}。${loadErr.next}` }),
          retry,
        ])
      );
      return;
    }
    box.appendChild(
      el('div', { class: 'timeline-empty muted small-text' }, [
        el('div', { text: '还没有往来记录' }),
        el('div', { text: '和这台设备互发的文本、文件、命令都会记录在这里；先发一条试试。' }),
      ])
    );
    return;
  }
  if (store.state.groupMessages) {
    // 批量消息聚合：小间隔连续命令/文件折叠成组，其余单项走原渲染（设计 2026-12-10）
    const items = groupTimeline(messages, { gapMs: GROUP_GAP_MS, senderKey: (m) => senderOf(m).id });
    for (const item of items) box.appendChild(item.type === 'group' ? renderGroupRow(item) : renderMessage(item.msg));
  } else {
    for (const msg of messages) box.appendChild(renderMessage(msg));
  }
  // 本地乐观回显（发送中/失败）追加末尾：服务器已有记录时自愈移除，绝不重复渲染
  // 筛选他人时不展示自己的本地回显
  const locals = (!filtering || filteredBy.senderId === mySenderId() ? localTextSends.get(dev.deviceId) || [] : []).filter((e) => {
    if (e.status === 'failed') return true;
    if (hasServerTextSince(dev.deviceId, e.text, e.ts - 5000)) {
      removeLocalText(dev.deviceId, e.tempId);
      return false;
    }
    return true;
  });
  for (const e of locals) box.appendChild(renderLocalTextBubble(dev, e));
}

/** 是否有权删除这条消息：管理员任意；其他会话仅限自己发出的 */
function canDeleteMessage(msg) {
  if (store.state.isAdmin) return true;
  const my = mySenderId();
  return !!(my && msg.sender && msg.sender.id === my);
}

/** 删除单条消息（文本/命令直接删，文件走确认弹窗） */
async function deleteMessageRecord(msg, { deleteStaging = true, deleteLocal = false } = {}) {
  const qs = new URLSearchParams();
  qs.set('deleteStaging', deleteStaging ? '1' : '0');
  qs.set('deleteLocal', deleteLocal ? '1' : '0');
  try {
    await api(
      `/api/devices/${encodeURIComponent(msg.deviceId)}/messages/${encodeURIComponent(msg.msgId)}?${qs.toString()}`,
      { method: 'DELETE' }
    );
    store.removeMessage(msg.deviceId, msg.msgId);
    if (msg.deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
    toast('已删除', 'info');
    scheduleDeviceStorageRefresh();
    refreshServerStorage();
  } catch (err) {
    toast(friendlyError('删除记录', err), 'error');
  }
}

/** 当前聊天室的观看者视角上下文（与 perspective.js 共享唯一真源） */
function viewerContext(dev = store.selectedDevice()) {
  const target = dev || store.selectedDevice();
  return {
    myId: mySenderId(),
    deviceId: target?.deviceId || '',
    deviceName: target ? target.label || target.name || target.deviceId : '',
    isSelfRoom: Boolean(target && isSelf(target)),
    isGuest: store.state.me?.actorKind === 'guest',
  };
}

/** 统一的左右排布判定：单卡渲染与分组渲染共用，避免两处逻辑漂移（规则 1A + 2A） */
function isOutboundMsg(msg, sender, dev = store.selectedDevice()) {
  return messageSide(msg, sender, viewerContext(dev)) === 'right';
}

/** exec 单卡的回调选项（renderMessage 与分组展开区共用同一套） */
function execCardOptions(msg, dev = store.selectedDevice()) {
  const deletable = canDeleteMessage(msg);
  return {
    onRerun: (p) => runExec(p.script, p.shell, p.timeoutMs, p.workDir),
    onDelete: deletable
      ? (m) => {
          if (window.confirm('删除这条命令记录？')) deleteMessageRecord(m);
        }
      : null,
    sender: senderOf(msg),
    perspectiveCtx: viewerContext(dev),
  };
}

/** file 单卡的回调选项（同上，与单条渲染共用） */
function fileCardOptions(msg, dev = store.selectedDevice()) {
  const deletable = canDeleteMessage(msg);
  return {
    onSave: (d, m, action) => handleFileSave(d, m || msg, action),
    onDelete: deletable ? (m) => openFileDeleteModal(m) : null,
    getPreviewUrl,
    myId: mySenderId(),
    sender: senderOf(msg),
    perspectiveCtx: viewerContext(dev),
  };
}

function renderMessage(msg) {
  const dev = store.selectedDevice();
  const ctx = viewerContext(dev);
  const deletable = canDeleteMessage(msg);
  if (msg.kind === 'exec') {
    // 发起人视角（1A）：仅我发起的命令居右，他人/CLI 发起的居左，头部与脚注称谓完全一致。
    const sender = senderOf(msg);
    const ev = describeExecPerspective(msg, sender, ctx);
    const wrap = el('div', { class: `tl-row exec-row ${ev.side}` });
    const head = el('div', { class: 'exec-owner' });
    head.append(
      avatarNode(sender.avatar, { size: 'sm', clickable: true, sender }),
      el('span', { class: 'muted small-text', text: ev.ownerText })
    );
    if (!ev.mine && isCliSender(sender)) {
      head.append(el('span', { class: 'exec-role-pill', text: 'CLI' }));
    }
    wrap.appendChild(head);
    wrap.appendChild(renderExecCard(msg, execCardOptions(msg, dev)));
    return wrap;
  }
  if (msg.kind === 'file') {
    const sender = senderOf(msg);
    const side = messageSide(msg, sender, ctx);
    const wrap = el('div', { class: `tl-row ${side}` });
    const holder = el('div', { class: 'bubble-wrap' });
    holder.appendChild(avatarNode(sender.avatar, { clickable: true, sender }));
    holder.appendChild(renderFileCard(msg, fileCardOptions(msg, dev)));
    wrap.appendChild(holder);
    return wrap;
  }
  // text（1A）：严格按发送者身份决定左右——右侧＝我发的，左侧＝他人/CLI/访客/设备发来的
  const sender = senderOf(msg);
  const mine = isMineSender(sender, ctx.myId);
  const side = messageSide(msg, sender, ctx);
  const outbound = side === 'right';
  const actorName = senderDisplayLabel(sender, ctx);
  const wrap = el('div', { class: `tl-row ${side}` });
  const holder = el('div', { class: 'bubble-wrap' });
  holder.appendChild(avatarNode(sender.avatar, { clickable: true, sender }));
  const bubble = el('div', { class: `bubble ${outbound ? 'out' : 'in'}` });
  const sname = el('div', { class: 'bubble-sender' });
  sname.append(el('span', { class: 'name', text: actorName }));
  if (!mine) {
    sname.append(el('span', { text: senderRoleTag(sender) }));
  }
  bubble.appendChild(sname);
  bubble.appendChild(el('div', { class: 'bubble-text', text: msg.data?.text || '' }));
  const foot = el('div', { class: 'bubble-foot muted small-text' });
  const who = mine ? '我' : isCliSender(sender) ? `${actorName} (CLI)` : actorName;
  foot.append(el('span', { text: fmtTime(msg.ts) }), el('span', { text: who, title: msg.actor || '' }));
  // 离线手机的文本会先暂存：诚实标注「已暂存」，不伪装成已送达
  if (msg.data?.mobileStaged) foot.append(el('span', { class: 'delivery-queued', text: '🕘 已暂存，待手机查看' }));
  const copy = el('button', { class: 'icon-btn tiny', type: 'button', title: '复制文本', 'aria-label': '复制文本', text: '⧉' });
  copy.onclick = async () => {
    const ok = await copyText(msg.data?.text || '');
    toast(ok ? COPY.copyOk() : COPY.copyFailed, ok ? 'info' : 'error');
  };
  foot.appendChild(copy);
  if (deletable) {
    const del = el('button', { class: 'icon-btn tiny', type: 'button', title: '删除这条消息', 'aria-label': '删除这条消息', text: '🗑' });
    del.onclick = () => { if (window.confirm('删除这条消息？')) deleteMessageRecord(msg); };
    foot.appendChild(del);
  }
  bubble.appendChild(foot);
  holder.appendChild(bubble);
  wrap.appendChild(holder);
  void dev;
  return wrap;
}

// ---------------------------------------------------------------- 消息聚合组（任务 12-10-ui-batch-groups）

/** 折叠记忆：`deviceId:组首 msgId` -> true=展开。会话内记忆，不落盘；
 *  组首被删后 key 变化 → 记忆自然失效重置为折叠，宁可重置也不错认到别的组 */
const groupCollapseMemory = new Map();
const groupItemKey = (item) => `${item.msgs[0].deviceId}:${item.msgs[0].msgId}`;

/** 组内单卡：复用单条渲染的同一套 options（重跑/删除/保存等操作不因分组丢失） */
function renderGroupChildCard(msg) {
  if (msg.kind === 'exec') return renderExecCard(msg, execCardOptions(msg));
  if (msg.kind === 'file') return renderFileCard(msg, fileCardOptions(msg));
  return renderMessage(msg); // 防御：分组算法只会产出 exec/file/image
}

/** 组的整行包装：对齐单卡的左右布局与发件人视角（规则 1A + 2A） */
function renderGroupRow(item) {
  const dev = store.selectedDevice();
  const ctx = viewerContext(dev);
  const sender = senderOf(item.msgs[0]);
  const side = messageSide(item.msgs[0], sender, ctx);
  const wrap = el('div', { class: `tl-row exec-row ${side}` });
  const key = groupItemKey(item);
  const collapsed = !(store.state.groupAlwaysExpand || groupCollapseMemory.get(key));
  wrap.appendChild(
    renderMessageGroup(item, {
      renderChild: renderGroupChildCard,
      collapsed,
      onToggle: () => {
        if (collapsed) groupCollapseMemory.set(key, true);
        else groupCollapseMemory.delete(key);
        renderTimeline();
      },
      senderLabel: describeGroupSender(item, sender, ctx),
      getPreviewUrl,
    })
  );
  return wrap;
}

/** 本地乐观回显气泡：发送中 ⏳ / 失败 ⚠ + 原因 + 重发（失败落到消息本体，不只 toast） */
function renderLocalTextBubble(dev, entry) {
  const wrap = el('div', { class: 'tl-row right' });
  const holder = el('div', { class: 'bubble-wrap' });
  const bubble = el('div', { class: `bubble out ${entry.status === 'pending' ? 'pending' : 'failed'}` });
  const sname = el('div', { class: 'bubble-sender' });
  sname.append(el('span', { class: 'name', text: '我' }));
  bubble.appendChild(sname);
  bubble.appendChild(el('div', { class: 'bubble-text', text: entry.text }));
  const foot = el('div', { class: 'bubble-foot muted small-text' });
  foot.append(el('span', { text: fmtTime(entry.ts) }));
  if (entry.status === 'pending') {
    foot.append(el('span', { class: 'msg-status pending', text: '⏳ 发送中' }));
  } else {
    foot.append(el('span', { class: 'msg-status failed', text: `⚠ ${entry.reason || '发送失败'}` }));
    const retry = el('button', { class: 'resend-btn', type: 'button', text: '重发' });
    retry.onclick = () => resendLocalText(dev.deviceId, entry.tempId);
    foot.appendChild(retry);
  }
  bubble.appendChild(foot);
  holder.appendChild(bubble);
  wrap.appendChild(holder);
  return wrap;
}

/** 重发失败的文本：走同一接口，成功后等 SSE 确认（或历史自愈） */
async function resendLocalText(deviceId, tempId) {
  const entry = (localTextSends.get(deviceId) || []).find((e) => e.tempId === tempId);
  if (!entry) return;
  entry.status = 'pending';
  entry.reason = '';
  if (deviceId === store.state.selectedDeviceId) renderTimeline();
  try {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/text`, {
      method: 'POST',
      body: JSON.stringify({ text: entry.text, target: entry.target || 'inbox' }),
    });
    scheduleLocalTextReconcile(deviceId, tempId);
  } catch (err) {
    entry.status = 'failed';
    entry.reason = friendlyError('发送', err);
    if (deviceId === store.state.selectedDeviceId) renderTimeline();
  }
}

/**
 * 发送后的兜底对账：SSE 正常时由 device.message 替换；
 * 5 秒后仍未确认 → 主动拉一次历史自愈；SSE 在线却仍无记录 → 诚实标失败（绝不卡在「发送中」）。
 */
function scheduleLocalTextReconcile(deviceId, tempId) {
  setTimeout(async () => {
    const entries = localTextSends.get(deviceId) || [];
    const entry = entries.find((e) => e.tempId === tempId && e.status === 'pending');
    if (!entry) return;
    try {
      await loadMessages(deviceId);
    } catch {}
    if (deviceId === store.state.selectedDeviceId) renderTimeline();
    const still = (localTextSends.get(deviceId) || []).find((e) => e.tempId === tempId && e.status === 'pending');
    if (still && es && es.readyState === 1) {
      still.status = 'failed';
      still.reason = '没等到服务器确认，可能未送达';
      if (deviceId === store.state.selectedDeviceId) renderTimeline();
    }
  }, 5000);
}

function scrollTimelineToBottom() {
  const box = $('timeline');
  if (box) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------- 发送

async function sendComposer() {
  const dev = store.selectedDevice();
  if (!dev) return toast(COPY.pickDevice, 'error');
  // 守卫前置：只读快照 / 对方「仅发送」时，Enter 与按钮同样禁止（不再等后端报错）
  if (store.state.readonly) {
    return toast(COPY.readonlySend, 'error');
  }
  const devPresence = dev.presence || 'receive-only';
  if (dev.online && devPresence === 'paused') {
    return toast(`这台设备是「${PRESENCE_NAMES.paused}」状态，收不到内容：等它切到「${PRESENCE_NAMES['receive-only']}」再发`, 'error');
  }
  const isExec = store.state.execMode === 'powershell' || store.state.execMode === 'cmd';
  const text = $('composer-text').value;
  const files = store.state.pendingFiles || [];

  if (isExec) {
    if (!text.trim()) return;
    const ok = await runExec(text, store.state.execMode, Number($('composer-timeout')?.value) || 30000, store.state.composerSettings.workDir);
    // 只有执行成功才清空输入：失败保留命令，方便改完重试（不再二次惩罚）
    if (ok) {
      $('composer-text').value = '';
      autoGrow();
    }
    return;
  }

  if (!text.trim() && !files.length) return;

  // 先发文字（若有），再发附件（若有）——一次点击把两件事都做完
  if (text.trim()) {
    // 乐观回显：立即清空输入并插入「发送中」气泡；失败转 ⚠+重发，文本不丢
    const entry = addLocalText(dev.deviceId, text, 'inbox');
    $('composer-text').value = '';
    autoGrow();
    renderTimeline();
    scrollTimelineToBottom();
    try {
      await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/text`, {
        method: 'POST',
        body: JSON.stringify({ text, target: 'inbox' }),
      });
      scheduleLocalTextReconcile(dev.deviceId, entry.tempId);
    } catch (err) {
      entry.status = 'failed';
      entry.reason = friendlyError('发送', err);
      renderTimeline();
      return;
    }
  }
  if (files.length) await sendPendingFiles();
  renderComposerMode();
}

/**
 * exec 确认策略（2026-12-08 按产品意图调整）：
 * **设备网内默认直接执行** —— 只要目标设备自己开了「允许远程」，执行就是它默认支持的能力，
 * 不该每次弹窗确认（R6 加的每次确认已确认为多余）。
 * 只保留一条安全阀：命中破坏性命令（删文件/关机/杀进程等）时才弹一次，其余零打扰。
 * CONFIRM_RISKY_ONLY=false 则完全不弹。
 */
const CONFIRM_RISKY_ONLY = true;
const EXEC_RISK_RE = /(^|[\s;&|])\b(rm|del|erase|format|shutdown|reboot|kill|taskkill|mkfs|dd|reg add|remove-item|stop-computer)\b/i;
const execConfirmMemory = new Map(); // `${deviceId}\n${script}` -> 过期时间戳

function execConfirmOpen(dev, script) {
  const overlay = $('exec-confirm-overlay');
  if (!overlay) return Promise.resolve(true); // DOM 未就绪时不阻塞（宁可用）
  return new Promise((resolve) => {
    $('exec-confirm-device').textContent = dev.label || dev.name || dev.deviceId;
    $('exec-confirm-cmd').textContent = script || '';
    const risky = EXEC_RISK_RE.test(script || '');
    $('exec-confirm-risk').classList.toggle('hidden', !risky);
    const remember = $('exec-confirm-remember');
    if (remember) remember.checked = false;
    overlay.classList.remove('hidden');
    // 防连点：打开后 800ms 内「执行」禁用；高危命令强制 1500ms
    const go = $('exec-confirm-go');
    // 高危：主按钮同步红色实心（破坏性语义一致，不再最高危反而最温和）
    go.classList.toggle('btn-danger-solid', risky);
    go.classList.toggle('btn-primary', !risky);
    const armAt = Date.now() + (risky ? 1500 : 800);
    go.disabled = true;
    const armTimer = setTimeout(() => { go.disabled = false; }, Math.max(0, armAt - Date.now()));
    const cancelBtn = $('exec-confirm-cancel');
    cancelBtn.focus();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(armTimer);
      document.removeEventListener('keydown', onKey);
      go.onclick = null;
      cancelBtn.onclick = null;
      const closeBtn = $('exec-confirm-close');
      if (closeBtn) closeBtn.onclick = null;
      overlay.classList.add('hidden');
      if (ok && remember?.checked) {
        execConfirmMemory.set(`${dev.deviceId}\n${script}`, Date.now() + 5 * 60 * 1000);
      }
      resolve(ok);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') finish(false); };
    document.addEventListener('keydown', onKey);
    go.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    const closeBtn = $('exec-confirm-close');
    if (closeBtn) closeBtn.onclick = () => finish(false);
  });
}

async function runExec(script, shell = 'cmd', timeoutMs = 30000, workDir = '') {
  // 目标设备处于「安全模式」时，高危破坏性命令会由服务端统一拦截（Web/CLI/AI 一致）；
  // 目标设备处于「全信任」时，直接执行，不弹多余确认框。
  return runExecDirect(script, shell, timeoutMs, workDir);
}

async function runExecDirect(script, shell = 'cmd', timeoutMs = 30000, workDir = '') {
  const dev = store.selectedDevice();
  if (!dev) {
    toast(COPY.pickDevice, 'error');
    return false;
  }
  if (!(dev.capabilities || []).includes('exec')) {
    toast('执行失败：这台设备安装时没有勾选执行器。重新安装并勾选「允许远程执行」后才能用', 'error');
    return false;
  }
  if (!script.trim()) return false;
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/exec`, {
      method: 'POST',
      body: JSON.stringify({ shell, script, timeoutMs, workDir }),
    });
    return true;
  } catch (err) {
    toast(friendlyError('执行命令', err), 'error');
    return false;
  }
}

function autoGrow() {
  const ta = $('composer-text');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
}

/** 上传文件（两段进度：→ 服务端暂存，→ 被控端拉取；进度由 SSE transfer.update 驱动）
 *  R3：浏览器→服务端段补 XHR 上传进度；支持「取消」（activeUploads + abort）。
 */
function uploadFile(file, destPath, { onProgress } = {}) {
  const dev = store.selectedDevice();
  if (!dev) return Promise.reject(new Error(COPY.pickDevice));
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    activeUploads.set(file, xhr);
    const release = () => {
      if (activeUploads.get(file) === xhr) activeUploads.delete(file);
    };
    xhr.open('POST', `/api/devices/${encodeURIComponent(dev.deviceId)}/upload`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Dest-Path', encodeURIComponent(destPath || file.name));
    xhr.setRequestHeader('X-Conflict', store.state.composerSettings.conflict);
    if (onProgress && xhr.upload) {
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      });
    }
    xhr.onload = () => {
      release();
      let json = null;
      try {
        json = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && json?.ok) resolve(json);
      else reject(new Error(json?.msg || `上传失败 HTTP ${xhr.status}`));
    };
    xhr.onerror = () => {
      release();
      reject(new Error('上传失败（网络错误）'));
    };
    xhr.onabort = () => {
      release();
      const err = new Error('已取消上传');
      err.name = 'AbortError';
      reject(err);
    };
    xhr.send(file);
  });
}

async function sendFiles(files, destDir = '') {
  const dev = store.selectedDevice();
  if (!dev) return toast(COPY.pickDevice, 'error');
  for (const file of files) {
    const dest = destDir ? joinRemote(destDir, file.name) : file.name;
    try {
      await uploadFile(file, dest);
    } catch (err) {
      toast(friendlyError(`发送「${file.name}」`, err), 'error');
    }
  }
}

function joinRemote(dir, name) {
  if (!dir) return name;
  const sep = dir.includes('\\') || /^[A-Za-z]:/.test(dir) ? '\\' : '/';
  return dir.endsWith('\\') || dir.endsWith('/') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename || 'download.bin' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function saveInboundFile(d) {
  try {
    const res = await fetch(`/api/transfers/${encodeURIComponent(d.transferId)}/file`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    triggerBlobDownload(blob, d.filename || 'download.bin');
  } catch (err) {
    toast(friendlyError('保存文件', err), 'error');
  }
}

/** 统一文件保存入口：兼容 transfer 暂存、手机暂存（mobileStaged）、设备 inbox 远端拉取（inbound-local） */
async function handleFileSave(d, msg, action) {
  const type = action?.type || (d?.mobileStaged && !d?.transferId ? 'mobile' : 'transfer');
  if (type === 'mobile') {
    try {
      const devId = msg?.deviceId || store.state.selectedDeviceId;
      const res = await fetch(
        `/api/devices/${encodeURIComponent(devId)}/messages/${encodeURIComponent(msg.msgId)}/file`,
        { credentials: 'same-origin' }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      triggerBlobDownload(blob, d?.filename || 'download.bin');
    } catch (err) {
      toast(friendlyError('保存暂存文件', err), 'error');
    }
    return;
  }
  if (type === 'pull-remote') {
    const devId = msg?.deviceId || store.state.selectedDeviceId;
    const srcPath = d?.filename || d?.finalPath || '';
    if (!devId || !srcPath) return;
    try {
      toast(`正在从对方设备拉取「${d.filename || srcPath}」…`, 'info');
      const res = await api(`/api/devices/${encodeURIComponent(devId)}/download`, {
        method: 'POST',
        body: JSON.stringify({ srcPath }),
      });
      const transferId = res?.transfer?.transferId;
      if (!transferId) return;
      // 最多等 20 秒自动触发浏览器下载；大文件若尚未就绪则提示到时间线/传输记录点击保存
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const probe = await fetch(`/api/transfers/${encodeURIComponent(transferId)}/file`, { credentials: 'same-origin' });
        if (probe.ok) {
          const blob = await probe.blob();
          triggerBlobDownload(blob, d.filename || 'download.bin');
          return;
        }
        if (probe.status !== 404) break;
        await new Promise((r) => setTimeout(r, 600));
      }
      toast('文件较大仍在拉取中，就绪后可在新出现的下载卡片里点「保存到本机」', 'info');
    } catch (err) {
      toast(friendlyError('拉取文件', err), 'error');
    }
    return;
  }
  await saveInboundFile(d);
}

async function saveTransfer(t) {
  await saveInboundFile({ transferId: t.transferId, filename: t.filename });
}

// ---------------------------------------------------------------- 列表视图

// 浏览路径是「每台设备各自的」：在 Windows 机上进了 C:\...\inbox，切到 Linux 机
// 还带着这条路径去请求就是 400。切换设备时清掉路径与搜索状态。
let lastBrowseDeviceId = '';

// ---------------------------------------------------------------- 浏览位置（file-roots）
// 设备路径浏览（12-12-device-path-browse）：起点列表来自 GET /api/devices/:id/file-roots。
// 按 deviceId 缓存 60s（设计 §6.2）；收件箱在响应里是 path:''，与 file.list 空 path 语义一致。
const browseRootsCache = new Map(); // deviceId -> { at, roots }
let inboxResolvedPath = ''; // browse('') 返回的收件箱绝对路径，用于位置高亮
let locationsOpen = false;

/** 归一化路径用于前缀比对：统一小写、去尾部分隔符 */
function normRemotePath(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

/** 当前 browsePath 是否落在某个起点之下（含起点自身） */
function isCurrentRoot(root) {
  const cur = normRemotePath(store.state.browsePath);
  if (!root.path) {
    // 收件箱：初始态为空，或等于/位于 browse('') 解析出的收件箱绝对路径之内
    if (!cur) return true;
    const inb = normRemotePath(inboxResolvedPath);
    if (!inb) return false;
    return cur === inb || cur.startsWith(inb + '\\') || cur.startsWith(inb + '/');
  }
  const rp = normRemotePath(root.path);
  return cur === rp || cur.startsWith(rp + '\\') || cur.startsWith(rp + '/');
}

/** 计算父路径：兼容 Windows \\ 与 Unix /；盘符根（C:\）与 / 没有上一级，返回自身 */
function parentOf(p) {
  const s = String(p || '');
  if (!s) return '';
  if (/^[a-zA-Z]:[\\/]?$/.test(s) || s === '/' || s === '\\') return s;
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (idx < 0) return s;
  if (idx === 0) return s[0] === '/' ? '/' : s;
  let parent = s.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) parent += '\\'; // C: → C:\
  return parent || s;
}

function closeLocations() {
  const pop = $('browse-locations');
  const btn = $('btn-locations');
  pop?.classList.add('hidden');
  btn?.setAttribute('aria-expanded', 'false');
  locationsOpen = false;
}

function renderLocationList(roots, emptyMsg) {
  const pop = $('browse-locations');
  if (!pop) return;
  pop.innerHTML = '';
  if (!Array.isArray(roots) || !roots.length) {
    pop.appendChild(el('div', { class: 'popover-empty muted small-text', text: emptyMsg || '没有可用的浏览位置' }));
    return;
  }
  for (const r of roots) {
    const btn = el('button', {
      class: `picker-dir-item${isCurrentRoot(r) ? ' on' : ''}`,
      type: 'button',
      role: 'menuitem',
      title: r.path || '收件箱',
      onclick: () => {
        closeLocations();
        browse(r.path || '', '').catch(() => {});
      },
    });
    btn.append(
      el('span', { text: '📁' }),
      el('span', { class: 'picker-dir-name', text: r.name }),
      el('span', { class: 'picker-dir-path mono-text', text: r.path })
    );
    pop.appendChild(btn);
  }
}

function openLocations() {
  const pop = $('browse-locations');
  const btn = $('btn-locations');
  if (!pop || !btn || locationsOpen) return;
  locationsOpen = true;
  pop.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  const dev = store.selectedDevice();
  if (!dev) {
    renderLocationList(null, COPY.pickDevice);
    return;
  }
  // 访客/离线/缓存快照：与 browse() 同口径，直接渲染空态，不发请求
  if (store.state.me?.actorKind === 'guest') {
    renderLocationList(null, '访客不能浏览设备上的文件列表（可以发送文件，但不能读取对方磁盘）。');
    return;
  }
  if (!dev.online) {
    renderLocationList(null, dev.cached ? '这是本机缓存快照，看不到对方的文件列表。' : '设备离线，连上后才能浏览文件。');
    return;
  }
  const hit = browseRootsCache.get(dev.deviceId);
  if (hit && Date.now() - hit.at < 60_000) {
    renderLocationList(hit.roots);
    return;
  }
  renderLocationList(null, '读取位置中…');
  api(`/api/devices/${encodeURIComponent(dev.deviceId)}/file-roots`)
    .then((data) => {
      const roots = Array.isArray(data?.data?.roots) ? data.data.roots : [];
      browseRootsCache.set(dev.deviceId, { at: Date.now(), roots });
      if (locationsOpen) renderLocationList(roots);
    })
    .catch((err) => {
      if (locationsOpen) renderLocationList(null, friendlyError('读取位置', err));
    });
}

function renderListView() {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (dev.deviceId !== lastBrowseDeviceId) {
    lastBrowseDeviceId = dev.deviceId;
    store.state.browsePath = '';
    store.state.browsePattern = '';
    store.state.files = [];
    dbSearch = '';
    // 切设备：收起位置下拉、丢弃旧的收件箱解析路径（roots 缓存本来就按 deviceId 分键）
    closeLocations();
    inboxResolvedPath = '';
  }
  renderExecHistory(dev);
  renderTransferList(dev);
  renderDbTable();
  // 「全部文件」是设备实时文件系统，不随 SSE 推送；首次进入列表视图/切换到文件 Tab 时
  // 自动拉一次，避免计数永远是 0（以前必须手动点刷新才看得到）
  if (dbTab === 'files' && !store.state.files?.length && !browseLoading) {
    browse(store.state.browsePath || '').catch(() => {});
  }
  scheduleGuestIsolationRefresh();
}

/** 搜索 + 类型过滤（文件 Tab 用） */
function dbMatch(name) {
  const n = String(name || '').toLowerCase();
  const s = dbSearch.toLowerCase();
  if (s && !n.includes(s)) return false;
  if (dbType === 'all') return true;
  if (dbType === 'folder') return false; // 文件夹在渲染时单独保留
  if (dbType === 'image') return /\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i.test(n);
  if (dbType === 'archive') return /\.(zip|rar|7z|tar|gz|tgz)$/i.test(n);
  if (dbType === 'doc') return /\.(xlsx?|csv|docx?|pdf|md|txt)$/i.test(n);
  if (dbType === 'config') return /\.(js|mjs|ts|json|ya?ml|conf|log|sh|ps1|py|ini|toml|xml)$/i.test(n);
  return true;
}

/** Notion 数据库视图：三个 Tab 共用一张表 */
function renderDbTable() {
  const dev = store.selectedDevice();
  const tbody = $('file-list-body');
  if (!tbody) return;
  if (!dev) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted center small-text">${COPY.pickDevice}</td></tr>`;
    return;
  }
  const execCount = (store.state.messages.get(dev.deviceId) || []).filter((m) => m.kind === 'exec').length;
  const transferCount = [...store.state.transfers.values()].filter((t) => !t.deviceId || t.deviceId === dev.deviceId).length;
  const fileCount = (store.state.files || []).length;
  if ($('v2-cnt-files')) $('v2-cnt-files').textContent = String(fileCount);
  if ($('v2-cnt-transfers')) $('v2-cnt-transfers').textContent = String(transferCount);
  if ($('v2-cnt-commands')) $('v2-cnt-commands').textContent = String(execCount);

  const titles = { files: '📁 远程文件', transfers: '⇄ 传输记录', commands: '⚡ 命令历史' };
  const descs = {
    files: '点文件夹进入下一级；支持搜索、类型筛选与多选批量下载。',
    transfers: '这台设备的全部传输历史，含大小、状态与时间。',
    commands: '在这台设备上执行过的命令，可一键重跑。',
  };
  if ($('v2-notion-title')) $('v2-notion-title').textContent = titles[dbTab] || titles.files;
  if ($('v2-notion-desc')) $('v2-notion-desc').textContent = descs[dbTab] || descs.files;

  if (dbTab === 'files') {
    renderBrowse();
    return;
  }

  tbody.innerHTML = '';
  if (dbTab === 'transfers') {
    const rows = [...store.state.transfers.values()]
      .filter((t) => !t.deviceId || t.deviceId === dev.deviceId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 100);
    if ($('v2-table-foot')) $('v2-table-foot').textContent = '共 ' + rows.length + ' 项';
    if (!rows.length) {
      tbody.appendChild(el('tr', {}, el('td', { colspan: '7', class: 'muted center small-text', text: COPY.emptyTransfers })));
      return;
    }
    const stMap = {
      completed: ['p-green', '已完成'],
      ready: ['p-amber', '待下载'],
      failed: ['p-rose', '失败'],
      canceled: ['p-stone', '已取消'],
      transferring: ['p-blue', '传输中'],
      staging: ['p-blue', '暂存中'],
    };
    for (const t of rows) {
      const tr = el('tr');
      tr.appendChild(el('td', { class: 'col-check' }));
      const nameCell = el('div', { class: 'name-cell' });
      nameCell.append(el('span', { text: t.direction === 'download' ? '⬇' : '⬆' }), el('span', { class: 'name-text', text: t.filename || '(未命名)' }));
      tr.appendChild(el('td', {}, nameCell));
      tr.appendChild(el('td', {}, el('span', { class: 'n-pill p-blue', text: t.direction === 'download' ? '下载' : '发送' })));
      tr.appendChild(el('td', { class: 'muted small-text', text: fmtBytes(t.size || 0) }));
      tr.appendChild(el('td', { class: 'muted small-text', text: fmtDateTime(t.createdAt) }));
      const st = stMap[t.status] || ['p-stone', t.status || '-'];
      tr.appendChild(el('td', {}, el('span', { class: 'n-pill ' + st[0], text: st[1] })));
      const act = el('td');
      if (t.direction === 'download' && t.status === 'ready') {
        const btn = el('button', { class: 'act-btn', type: 'button', text: '保存' });
        btn.onclick = () => saveTransfer(t);
        act.appendChild(btn);
      }
      tr.appendChild(act);
      tbody.appendChild(tr);
    }
    return;
  }

  const msgs = (store.state.messages.get(dev.deviceId) || []).filter((m) => m.kind === 'exec').slice(-100).reverse();
  if ($('v2-table-foot')) $('v2-table-foot').textContent = '共 ' + msgs.length + ' 项';
  if (!msgs.length) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '7', class: 'muted center small-text', text: '还没有执行过命令：切到 PS/CMD 发第一条，结果会出现在这里' })));
    return;
  }
  for (const m of msgs) {
    const d = m.data || {};
    const tr = el('tr');
    tr.appendChild(el('td', { class: 'col-check' }));
    const nameCell = el('div', { class: 'name-cell' });
    nameCell.append(
      el('span', { text: '⚡' }),
      el('span', { class: 'name-text', text: '$ ' + String(d.script || '').replace(/\s+/g, ' ').slice(0, 70) })
    );
    tr.appendChild(el('td', {}, nameCell));
    tr.appendChild(el('td', {}, el('span', { class: 'n-pill p-purple', text: d.shell || 'shell' })));
    tr.appendChild(el('td', { class: 'muted small-text', text: (d.durationMs || 0) + ' ms' }));
    const execSender = m.sender ? ' · ' + (displaySenderName(m.sender, dev) || '') : '';
    tr.appendChild(el('td', { class: 'muted small-text', text: fmtDateTime(m.ts) + execSender, title: '发起时间与发起人' }));
    const ok = m.status === 'done';
    const label = ok ? '退出码 ' + (d.exitCode ?? 0) : m.status === 'running' ? '运行中' : '失败 ' + (d.exitCode ?? '-');
    tr.appendChild(el('td', {}, el('span', { class: 'n-pill ' + (ok ? 'p-green' : m.status === 'running' ? 'p-blue' : 'p-rose'), text: label })));
    const act = el('td');
    const rerun = el('button', { class: 'act-btn', type: 'button', text: '重跑' });
    rerun.onclick = () => runExec(d.script || '', d.shell || 'cmd', d.timeoutMs || 30000, d.workDir || '');
    act.appendChild(rerun);
    tr.appendChild(act);
    tbody.appendChild(tr);
  }
}

function renderExecHistory(dev) {
  const box = $('exec-history');
  if (!box) return;
  const messages = (store.state.messages.get(dev.deviceId) || []).filter((m) => m.kind === 'exec');
  box.innerHTML = '';
  $('exec-count').textContent = messages.length ? `${messages.length} 条` : '';
  if (!messages.length) {
    box.appendChild(el('div', { class: 'muted small-text', text: '还没有命令记录：执行过的命令会留在这里，方便重跑' }));
    return;
  }
  for (const msg of [...messages].reverse()) {
    box.appendChild(
      renderExecCard(msg, {
        onRerun: (p) => runExec(p.script, p.shell, p.timeoutMs, p.workDir),
        compact: true,
        sender: senderOf(msg),
        perspectiveCtx: viewerContext(dev),
      })
    );
  }
}

function renderTransferList(dev) {
  const box = $('transfer-list');
  if (!box) return;
  const rows = [...store.state.transfers.values()]
    .filter((t) => !t.deviceId || t.deviceId === dev.deviceId)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 40);
  box.innerHTML = '';
  $('transfer-count').textContent = rows.length ? `${rows.length} 条` : '';
  if (!rows.length) {
    box.appendChild(el('div', { class: 'muted small-text', text: COPY.emptyTransfers }));
    return;
  }
  for (const t of rows) {
    box.appendChild(
      renderTransferRow(t, {
        onSave: saveTransfer,
        onCancel: async (tr) => {
          try {
            await api(`/api/transfers/${encodeURIComponent(tr.transferId)}/cancel`, { method: 'POST' });
            return true;
          } catch {
            return false;
          }
        },
      })
    );
  }
}

async function browse(path, pattern) {
  const dev = store.selectedDevice();
  if (!dev) return;
  // 访客读不了设备文件系统（服务端红线：403「访客不能读取设备内容」）。
  // 以前这里照样发请求，于是访客每次进列表都弹「加载文件列表失败」，看起来像坏了。
  // 现在直接渲染空态并说明原因，一次网络请求都不发。
  if (store.state.me?.actorKind === 'guest') {
    store.state.files = [];
    store.state.browsePath = '';
    renderBrowse();
    const body = $('file-list-body');
    if (body && !body.children.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'muted small-text';
      td.style.padding = '18px 10px';
      td.textContent = '访客不能浏览设备上的文件列表（可以发送文件，但不能读取对方磁盘）。装完本机组件并加入后即可浏览。';
      tr.append(td);
      body.append(tr);
    }
    return;
  }
  // 离线/缓存快照的设备根本没法列目录：以前照样发请求 → 503 弹红 toast，
  // 用户以为「点一下设备就坏了」。这里直接渲染空态说明原因，一次请求都不发。
  if (!dev.online) {
    store.state.files = [];
    renderBrowse();
    // renderBrowse 会画自己的「空目录」行；这里替换成更准确的原因，避免误导
    const body = $('file-list-body');
    if (body) {
      body.innerHTML = '';
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'muted small-text';
      td.style.padding = '18px 10px';
      td.textContent = dev.cached
        ? '这是本机缓存快照，看不到对方的文件列表。'
        : '设备离线，连上后才能浏览文件（在线后自动可看）。';
      tr.append(td);
      body.append(tr);
    }
    return;
  }
  if (browseLoading) return;
  browseLoading = true;
  const qs = new URLSearchParams();
  if (path) qs.set('path', path);
  if (pattern) qs.set('pattern', pattern);
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/files?${qs.toString()}`);
    store.state.browsePath = data.data?.resolvedPath || path || '';
    store.state.browsePattern = pattern || '';
    store.state.files = data.data?.entries || [];
    // 空 path 即收件箱：记下解析后的绝对路径，位置下拉里的「收件箱」高亮靠它对上
    if (!path) inboxResolvedPath = store.state.browsePath;
    renderBrowse();
  } catch (err) {
    // 没有操作授权不是「坏了」：渲染空态并指路到设备头部的申请入口，不再弹红色 toast 吓人
    if (['E_NO_GRANT', 'E_EXPIRED', 'E_REVOKED'].includes(err.code)) {
      store.state.files = [];
      renderBrowse();
      const body = $('file-list-body');
      if (body && !body.children.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 6;
        td.className = 'muted small-text';
        td.style.padding = '18px 10px';
        td.textContent =
          err.code === 'E_EXPIRED'
            ? '你对这台设备的授权已到期：点设备头部的「🎫 申请操作这台设备」重新申请。'
            : err.code === 'E_REVOKED'
              ? '你对这台设备的授权已被吊销：如仍需要，点设备头部重新申请或联系管理员。'
              : '还没有操作这台设备的授权：点设备头部的「🎫 申请操作这台设备」向管理员申请。';
        tr.append(td);
        body.append(tr);
      }
      return;
    }
    toast(friendlyError('加载文件列表', err), 'error');
  } finally {
    browseLoading = false;
  }
}

// Notion 风格文件表格：排序 / 类型胶囊 / 多选批量操作（设计 09 §9.4）
let browseSort = { key: 'name', dir: 'asc' };
let dbTab = 'files';
let browseLoading = false;
let dbSearch = '';
let dbType = 'all';
const browseSelected = new Set();

function fileTypeMeta(f) {
  if (f.isDir) return { label: '文件夹', pill: 'p-stone', icon: '📁' };
  const ext = String(f.name || '').split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic'].includes(ext)) return { label: '图片', pill: 'p-amber', icon: '🖼️' };
  if (['zip', 'tar', 'gz', '7z', 'rar', 'tgz'].includes(ext)) return { label: '压缩包', pill: 'p-rose', icon: '📦' };
  if (['xlsx', 'xls', 'csv', 'doc', 'docx', 'pdf', 'md', 'txt'].includes(ext)) return { label: '文档', pill: 'p-green', icon: '📄' };
  if (['js', 'mjs', 'ts', 'json', 'yml', 'yaml', 'conf', 'log', 'sh', 'ps1', 'py', 'ini', 'toml', 'xml'].includes(ext)) {
    return { label: '配置 / 代码', pill: 'p-purple', icon: '⚙️' };
  }
  return { label: '文件', pill: 'p-blue', icon: '📄' };
}

function sortedFiles(files) {
  const list = [...files];
  const dirFactor = browseSort.dir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1; // 文件夹永远置顶
    if (browseSort.key === 'size') return ((a.size || 0) - (b.size || 0)) * dirFactor;
    if (browseSort.key === 'mtime') return ((a.mtime || 0) - (b.mtime || 0)) * dirFactor;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN') * dirFactor;
  });
  return list;
}

function renderBulkBar() {
  const bar = $('v2-bulk-bar');
  if (!bar) return;
  const n = browseSelected.size;
  bar.classList.toggle('visible', n > 0);
  $('v2-bulk-count').textContent = `已选 ${n} 项`;
}

function bindNotionTable() {
  const table = $('v2-file-table');
  if (!table || table.dataset.bound === '1') return;
  table.dataset.bound = '1';
  table.querySelectorAll('th.sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (browseSort.key === key) browseSort.dir = browseSort.dir === 'asc' ? 'desc' : 'asc';
      else browseSort = { key, dir: 'asc' };
      renderBrowse();
    });
  });
  $('v2-cb-all')?.addEventListener('change', (e) => {
    browseSelected.clear();
    if (e.target.checked) {
      for (const f of store.state.files || []) browseSelected.add(f.name);
    }
    renderBrowse();
  });
  $('v2-bulk-clear')?.addEventListener('click', () => {
    browseSelected.clear();
    renderBrowse();
  });
  $('v2-bulk-copy')?.addEventListener('click', () => {
    const dev = store.selectedDevice();
    const paths = [...browseSelected].map((n) => joinRemote(store.state.browsePath, n));
    copyText(paths.join(String.fromCharCode(10)))
      .then((ok) => toast(ok ? COPY.copyOk(`${paths.length} 个路径`) : COPY.copyFailed, ok ? 'info' : 'error'))
      .catch(() => {});
    void dev;
  });
  $('v2-bulk-download')?.addEventListener('click', async () => {
    const dev = store.selectedDevice();
    if (!dev) return;
    let ok = 0;
    for (const name of browseSelected) {
      const f = (store.state.files || []).find((x) => x.name === name);
      if (!f || f.isDir) continue;
      try {
        await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/download`, {
          method: 'POST',
          body: JSON.stringify({ srcPath: joinRemote(store.state.browsePath, name) }),
        });
        ok += 1;
      } catch (err) {
        toast(friendlyError(`下载「${name}」`, err), 'error');
      }
    }
    if (ok) toast(`已开始下载 ${ok} 个文件，完成后在「传输记录」保存`, 'info');
    browseSelected.clear();
    renderBrowse();
  });
}

function renderBrowse() {
  const tbody = $('file-list-body');
  const crumbs = $('browse-crumbs');
  if (!tbody) return;
  bindNotionTable();
  const path = store.state.browsePath;
  crumbs.innerHTML = '';
  // 「收件箱」根 crumb 已由「📁 位置」下拉承担（12-12-device-path-browse），
  // 这里只显示当前路径文本 + 刷新，避免两层入口指向同一件事
  crumbs.append(
    el('span', {
      class: path ? 'mono-text muted small-text' : 'muted small-text',
      text: path || '收件箱',
    })
  );
  const refresh = el('button', { class: 'crumb ghost', type: 'button', text: '↻' });
  refresh.onclick = () => browse(path, store.state.browsePattern);
  crumbs.append(refresh);
  crumbs.append(el('span', { class: 'muted small-text', text: '拖入文件可上传到当前目录' }));
  // 「⬆ 上一级」：只在非收件箱路径出现；已到盘符根/根目录时禁用
  const upBtn = $('btn-browse-up');
  if (upBtn) {
    upBtn.classList.toggle('hidden', !path);
    if (path) gateState(upBtn, parentOf(path) !== path, '已到根目录');
  }

  // 表头排序指示
  const table = $('v2-file-table');
  table?.querySelectorAll('th.sortable').forEach((th) => {
    th.textContent = th.dataset.sort === 'name' ? '名称' : th.dataset.sort === 'size' ? '大小' : '修改时间';
    if (browseSort.key === th.dataset.sort) th.textContent += browseSort.dir === 'asc' ? ' ↑' : ' ↓';
  });

  tbody.innerHTML = '';
  const files = sortedFiles(store.state.files || []);
  if (!files.length) {
    const tr = el('tr');
    tr.appendChild(el('td', { colspan: '7', class: 'muted center small-text', text: '这个目录是空的（可直接把文件拖进来上传）' }));
    tbody.appendChild(tr);
    renderBulkBar();
    return;
  }
  for (const f of files) {
    const meta = fileTypeMeta(f);
    const tr = el('tr', { class: browseSelected.has(f.name) ? 'selected' : '' });
    // 多选
    const cbTd = el('td', { class: 'col-check' });
    const cb = el('input', { type: 'checkbox', class: 'row-cb' });
    cb.checked = browseSelected.has(f.name);
    cb.addEventListener('change', () => {
      if (cb.checked) browseSelected.add(f.name);
      else browseSelected.delete(f.name);
      tr.classList.toggle('selected', cb.checked);
      renderBulkBar();
    });
    cbTd.appendChild(cb);
    tr.appendChild(cbTd);
    // 名称
    const nameTd = el('td');
    const nameCell = el('div', { class: 'name-cell' });
    nameCell.append(el('span', { text: meta.icon }), el('span', { class: 'name-text', text: f.name }));
    nameTd.appendChild(nameCell);
    if (f.isDir) {
      nameTd.style.cursor = 'pointer';
      nameTd.onclick = () => browse(joinRemote(path, f.name), store.state.browsePattern);
    }
    tr.appendChild(nameTd);
    // 类型胶囊
    const typeTd = el('td');
    typeTd.appendChild(el('span', { class: `n-pill ${meta.pill}`, text: meta.label }));
    tr.appendChild(typeTd);
    tr.appendChild(el('td', { class: 'muted small-text', text: f.isDir ? '<DIR>' : fmtBytes(f.size) }));
    tr.appendChild(el('td', { class: 'muted small-text', text: new Date(f.mtime || f.modifiedAt || Date.now()).toLocaleString('zh-CN', { hour12: false }) }));
    // 行内操作
    const td = el('td');
    const actions = el('div', { class: 'row-actions' });
    if (f.isDir) {
      const open = el('button', { class: 'act-btn', type: 'button', text: '打开' });
      open.onclick = () => browse(joinRemote(path, f.name), store.state.browsePattern);
      actions.appendChild(open);
    } else {
      const dl = el('button', { class: 'act-btn', type: 'button', text: '下载' });
      dl.onclick = async () => {
        try {
          await api(`/api/devices/${encodeURIComponent(store.selectedDevice().deviceId)}/download`, {
            method: 'POST',
            body: JSON.stringify({ srcPath: joinRemote(path, f.name) }),
          });
          toast('已开始下载，完成后在「传输记录」保存', 'info');
        } catch (err) {
          toast(friendlyError('下载', err), 'error');
        }
      };
      actions.appendChild(dl);
    }
    td.appendChild(actions);
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  renderBulkBar();
}

// ---------------------------------------------------------------- 访客隔离区（接受 / 拒绝）

let guestIsolationTimer = null;
function scheduleGuestIsolationRefresh() {
  clearTimeout(guestIsolationTimer);
  guestIsolationTimer = setTimeout(() => {
    if (store.state.viewMode === 'list') refreshGuestIsolation();
  }, 800);
}

/** 列出 guests/<guestId>/ 下的待处理文件，供本机管理员逐条「接受/拒绝」 */
async function refreshGuestIsolation() {
  const panel = $('guest-isolation');
  if (!panel) return;
  const dev = store.selectedDevice();
  const isGuest = store.state.me?.actorKind === 'guest';
  // 权限决定是否渲染（访客与非管理员永远看不到隔离区）；没选中设备只是暂时状态
  gateRender(panel, !!dev && store.state.isAdmin && !isGuest);
  if (!dev || !store.state.isAdmin || isGuest) return;
  const body = $('guest-isolation-body');
  // 状态：设备离线时保留面板并说明原因，不要整块消失（否则用户以为功能没了）
  if (!dev.online) {
    body.innerHTML = '';
    body.appendChild(
      el('div', { class: 'isolation-empty', text: '设备离线，暂时无法读取访客隔离区。等它上线后点「刷新」。' })
    );
    return;
  }
  body.textContent = '加载中…';
  try {
    // 先问服务端「这台设备有没有来访者」：访客名录为空时根本不用去列 guests 目录
    // （那目录不存在，agent 会回 400，控制台一片红，纯噪音）
    const known = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/guests`).catch(() => null);
    if (known && Array.isArray(known.guests) && known.guests.length === 0) {
      panel.classList.add('hidden');
      return;
    }
    const top = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/files?path=guests`);
    const dirs = (top.data?.entries || []).filter((e) => e.isDir);
    const rows = [];
    for (const gd of dirs) {
      let files = [];
      try {
        const sub = await api(
          `/api/devices/${encodeURIComponent(dev.deviceId)}/files?path=${encodeURIComponent(`guests\\${gd.name}`)}`
        );
        files = (sub.data?.entries || []).filter((e) => !e.isDir);
      } catch {
        // 单个访客目录拉取失败不阻塞整面板
      }
      for (const f of files) rows.push({ guestId: gd.name, filename: f.name, size: f.size, mtime: f.mtime || f.modifiedAt });
    }
    body.innerHTML = '';
    if (!rows.length) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    for (const r of rows) {
      const row = el('div', { class: 'isolation-row' });
      row.append(el('span', { class: 'isolation-icon', text: '📦' }));
      const info = el('div', { class: 'isolation-info' });
      info.append(
        el('div', { class: 'isolation-file', text: r.filename, title: `guests\\${r.guestId}\\${r.filename}` }),
        el('div', {
          class: 'isolation-sub',
          text: `访客 ${r.guestId} · ${fmtBytes(r.size || 0)}${r.mtime ? ` · ${fmtDateTime(r.mtime)}` : ''}`,
        })
      );
      row.appendChild(info);
      const actions = el('div', { class: 'isolation-actions' });
      const accept = el('button', { class: 'btn btn-primary small', type: 'button', text: '接受' });
      accept.onclick = () => guestFileAction(r, 'accept');
      const reject = el('button', { class: 'btn btn-ghost small', type: 'button', text: '拒绝' });
      reject.onclick = () => guestFileAction(r, 'reject');
      actions.append(accept, reject);
      row.appendChild(actions);
      body.appendChild(row);
    }
  } catch {
    panel.classList.add('hidden');
  }
}

async function guestFileAction(r, action) {
  const dev = store.selectedDevice();
  if (!dev) return;
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/guests/accept`, {
      method: 'POST',
      body: JSON.stringify({ guestId: r.guestId, filename: r.filename, action }),
    });
    toast(action === 'accept' ? `已接受 ${r.filename}（移入收件箱）` : `已拒绝并删除 ${r.filename}`, 'info');
    refreshGuestIsolation();
    scheduleDeviceStorageRefresh();
    refreshServerStorage();
  } catch (err) {
    toast(friendlyError('处理访客文件', err), 'error');
  }
}

$('btn-guest-refresh').onclick = () => refreshGuestIsolation();

// ---------------------------------------------------------------- 双端交互数据占用与清理

/** 防抖：工作区/设备状态频繁重绘时不轰炸 storage.stat RPC */
let deviceStorageTimer = null;
function scheduleDeviceStorageRefresh() {
  clearTimeout(deviceStorageTimer);
  deviceStorageTimer = setTimeout(() => refreshDeviceStorage(), 1200);
}

function storageRows(pairs) {
  const box = el('div', { class: 'storage-rows' });
  for (const [k, v] of pairs) {
    box.appendChild(
      el('div', { class: 'storage-row' }, [
        el('span', { class: 'muted small-text', text: k }),
        el('span', { class: 'small-text', text: v }),
      ])
    );
  }
  return box;
}

function diskBar(label, used, total) {
  const wrap = el('div', { class: 'disk-bar-wrap' });
  wrap.appendChild(el('div', { class: 'muted small-text', text: label }));
  const track = el('div', { class: 'progress-track' });
  const fill = el('div', { class: 'progress-fill' });
  fill.style.width = total > 0 ? `${Math.min(100, Math.round((used / total) * 100))}%` : '0%';
  track.appendChild(fill);
  wrap.appendChild(track);
  return wrap;
}

function renderDeviceStorageModal(data) {
  const agentBox = $('ds-agent-block');
  const serverBox = $('ds-server-block');
  if (!agentBox || !data) return;
  agentBox.innerHTML = '';
  const a = data.agent || {};
  if (a.available) {
    agentBox.appendChild(
      storageRows([
        ['inbox 收件', `${fmtBytes(a.inbox?.bytes)} · ${a.inbox?.files || 0} 个文件`],
        ['guests 隔离', `${fmtBytes(a.guests?.bytes)} · ${a.guests?.files || 0} 个文件`],
        ['logs 日志', `${fmtBytes(a.logs?.bytes)} · ${a.logs?.files || 0} 个文件`],
        ['本机合计', fmtBytes(a.totalBytes)],
      ])
    );
    if (a.driveTotalBytes) {
      const used = Math.max(0, a.driveTotalBytes - a.driveFreeBytes);
      agentBox.appendChild(
        diskBar(`磁盘 ${fmtBytes(used)} / ${fmtBytes(a.driveTotalBytes)} · 余 ${fmtBytes(a.driveFreeBytes)}`, used, a.driveTotalBytes)
      );
    }
  } else {
    const reason =
      a.reason === 'unsupported'
        ? '本机组件版本较旧，暂不支持统计（升级 Agent 后可用）'
        : a.reason === 'timeout'
          ? '本机组件响应超时'
          : '本机离线，暂无法统计';
    agentBox.appendChild(el('div', { class: 'muted small-text', text: `（${reason}）` }));
  }
  serverBox.innerHTML = '';
  const s = data.server || {};
  serverBox.appendChild(
    storageRows([
      ['聊天消息', `${s.messageCount || 0} 条 · 约 ${fmtBytes(s.messageBytes || 0)}`],
      ['服务端暂存', `${fmtBytes(s.stagingBytes || 0)} · ${s.stagingFileCount || 0} 个文件`],
      ['其中可释放', fmtBytes(s.stagingReclaimableBytes || 0)],
    ])
  );
}

async function refreshDeviceStorage({ force = false } = {}) {
  // 存储占用入口已收进 ⚙️ 菜单（R4：删除了设备头下方的独立横条），胶囊可能不存在
  const pillBtn = $('btn-device-storage');
  const menuBtn = $('btn-device-storage-menu');
  const clearBtn = $('btn-clear-device');
  const dev = store.selectedDevice();
  const isGuest = store.state.me?.actorKind === 'guest';
  const anyEntry = pillBtn || menuBtn;
  if (!dev || isGuest || !anyEntry) {
    if (pillBtn) pillBtn.classList.add('hidden');
    if (menuBtn) menuBtn.classList.add('hidden');
    if (clearBtn) clearBtn.classList.add('hidden');
    return;
  }
  if (menuBtn) menuBtn.classList.remove('hidden');
  if (pillBtn) pillBtn.classList.remove('hidden');
  if (clearBtn) clearBtn.classList.toggle('hidden', !store.state.isAdmin);
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/storage`);
    store.state.deviceStorage = { deviceId: dev.deviceId, ...data };
    const s = data.server || {};
    const serverBytes = (s.messageBytes || 0) + (s.stagingBytes || 0);
    const a = data.agent || {};
    // 菜单入口的按钮文案即占用摘要；旧胶囊（若保留）同步
    const summary = a.available
      ? `本机 ${fmtBytes(a.totalBytes || 0)} · 服务端 ${fmtBytes(serverBytes)}`
      : `服务端 ${fmtBytes(serverBytes)}（本机离线）`;
    if (pillBtn) pillBtn.textContent = `💾 ${summary}`;
    if (menuBtn) {
      const sub = menuBtn.querySelector('.settings-item-sub');
      if (sub) sub.textContent = summary;
    }
    renderDeviceStorageModal(store.state.deviceStorage);
  } catch {
    if (pillBtn) pillBtn.textContent = '💾 占用未知';
  }
}

function renderServerStorageModal(data) {
  const box = $('ss-stats-block');
  if (!box || !data) return;
  box.innerHTML = '';
  const st = data.staging || {};
  const msg = data.messages || {};
  box.appendChild(
    storageRows([
      ['中转暂存（可释放）', `${fmtBytes(st.reclaimableBytes || 0)} · ${st.reclaimableCount || 0} 个文件`],
      ['中转暂存（活跃中）', `${fmtBytes(st.activeBytes || 0)} · ${st.activeCount || 0} 个文件（传输中，不可清理）`],
      ['中转暂存合计', `${fmtBytes(st.totalBytes || 0)} · ${st.fileCount || 0} 个文件`],
      ['聊天消息库', `${fmtBytes(msg.fileBytes || 0)} · 有效 ${msg.totalCount || 0} 条 · 可压缩 ${fmtBytes(msg.reclaimableBytes || 0)}`],
      ['传输历史', fmtBytes(data.transfersHistory?.bytes || 0)],
      ['审计日志（只读合规保留）', `${fmtBytes(data.auditLogs?.bytes || 0)} · ${data.auditLogs?.files || 0} 个文件`],
      ['交互数据合计', fmtBytes(data.totalInteractiveBytes || 0)],
    ])
  );
  const disk = data.disk || {};
  if (disk.totalBytes) {
    box.appendChild(
      diskBar(`磁盘 ${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)} · 余 ${fmtBytes(disk.freeBytes)}`, disk.usedBytes, disk.totalBytes)
    );
  }
}

async function refreshServerStorage({ force = false } = {}) {
  const bar = $('server-storage-bar');
  if (!bar) return;
  if (!store.state.isAdmin) {
    bar.classList.add('hidden');
    return;
  }
  try {
    const data = await api(`/api/storage/stats${force ? '?refresh=1' : ''}`);
    store.state.serverStorage = data;
    bar.classList.remove('hidden');
    // 用进度条展示磁盘占用（已用 / 总量），比纯文字直观
    const used = Number(data.disk?.usedBytes || 0);
    const total = Number(data.disk?.totalBytes || 0);
    const free = Number(data.disk?.freeBytes || 0);
    const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
    const level = pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : '';
    bar.innerHTML = '';
    const track = el('span', { class: 'storage-bar-track' });
    const fill = el('span', { class: 'storage-bar-fill ' + level });
    fill.style.width = pct + '%';
    track.appendChild(fill);
    bar.append(
      el('span', { class: 'storage-bar-label', text: '💽' }),
      track,
      el('span', { class: 'storage-bar-text', text: pct + '% · 余 ' + fmtBytes(free) }),
      el('span', { class: 'storage-bar-sub muted small-text', text: '交互 ' + fmtBytes(data.totalInteractiveBytes || 0) })
    );
    bar.title =
      '服务端磁盘：已用 ' + fmtBytes(used) + ' / ' + fmtBytes(total) + '（' + pct + '%），剩余 ' + fmtBytes(free) +
      '\n交互数据（暂存 + 消息 + 传输历史）：' + fmtBytes(data.totalInteractiveBytes || 0) + '，点开可清理';
    bar.textContent = `🖥️ 服务端占用 ${fmtBytes(data.totalInteractiveBytes || 0)} · 余 ${fmtBytes(data.disk?.freeBytes || 0)}`;
    renderServerStorageModal(data);
  } catch {
    bar.classList.add('hidden');
  }
}

// —— 本设备存储（R4 入口收进 ⚙️ 菜单；旧胶囊按钮若仍在也保留绑定）——
const openDeviceStorage = async () => {
  openOverlay('device-storage-overlay');
  await refreshDeviceStorage({ force: true });
};
$('btn-device-storage')?.addEventListener('click', openDeviceStorage);
$('btn-device-storage-menu')?.addEventListener('click', openDeviceStorage);
$('btn-device-storage-close')?.addEventListener('click', () => closeOverlay('device-storage-overlay'));
$('btn-device-storage-refresh')?.addEventListener('click', () => refreshDeviceStorage({ force: true }));

// 消息聚合组开关（12-10-ui-batch-groups）：只影响渲染层，时间线重画即生效
$('btn-group-msgs').onclick = () => {
  store.setGroupMessages(!store.state.groupMessages);
  renderSettingsMenu();
  toast(store.state.groupMessages ? '已开启：连续命令/文件折叠成组' : '已关闭：逐条显示命令与文件', 'info');
};
$('btn-group-expand').onclick = () => {
  store.setGroupAlwaysExpand(!store.state.groupAlwaysExpand);
  renderSettingsMenu();
};

// 快捷「清空」：清空聊天记录 + 释放服务端暂存（不动被控机本地文件）
$('btn-clear-device').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (!window.confirm(`清空「${dev.label || dev.name}」的聊天记录并释放服务端暂存？\n（不影响被控机本地已落盘的文件）`)) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/messages`, {
      method: 'DELETE',
      body: JSON.stringify({ deleteStaging: true }),
    });
    store.clearMessages(dev.deviceId);
    renderTimeline();
    renderListView();
    renderDevices();
    const freed = (data.freedStagingBytes || 0) + (data.compactedSavedBytes || 0);
    toast(`已清空 ${data.deletedMessages} 条${freed ? ` · 释放 ${fmtBytes(freed)}` : ''}`, 'info');
    for (const w of data.warnings || []) toast(w, 'error');
    refreshDeviceStorage({ force: true });
    refreshServerStorage({ force: true });
  } catch (err) {
    toast(friendlyError('清空聊天记录', err), 'error');
  }
};

// 「执行清理」：清空聊天记录 / 释放暂存 / 清理 guests / 清空 inbox（分步组合）
$('btn-device-storage-clean')?.addEventListener('click', async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  const clearMsgs = $('ds-clean-messages').checked;
  const clearStaging = $('ds-clean-staging').checked;
  const cleanGuests = $('ds-clean-guests').checked;
  const cleanInbox = $('ds-clean-inbox').checked;
  if (!clearMsgs && !cleanGuests && !cleanInbox) {
    return toast('请先勾选至少一项清理内容', 'error');
  }
  if (!clearMsgs && clearStaging) {
    return toast('释放服务端暂存需要勾选「清空聊天记录」（二者一并清除）', 'error');
  }
  const summary = [];
  try {
    if (clearMsgs) {
      const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/messages`, {
        method: 'DELETE',
        body: JSON.stringify({
          deleteStaging: clearStaging,
          deleteGuestFiles: cleanGuests,
          deleteInboxFiles: cleanInbox,
        }),
      });
      store.clearMessages(dev.deviceId);
      summary.push(`消息 ${data.deletedMessages} 条`);
      if (data.freedStagingBytes) summary.push(`暂存 ${fmtBytes(data.freedStagingBytes)}`);
      if (data.compactedSavedBytes) summary.push(`压缩 ${fmtBytes(data.compactedSavedBytes)}`);
      if (data.localCleaned && (data.localCleaned.deletedFiles || data.localCleaned.freedBytes)) {
        summary.push(`本机 ${data.localCleaned.deletedFiles} 文件 ${fmtBytes(data.localCleaned.freedBytes)}`);
      }
      for (const w of data.warnings || []) toast(w, 'error');
    } else {
      for (const scope of ['guests', 'inbox'].filter((s) => (s === 'guests' ? cleanGuests : cleanInbox))) {
        if (scope === 'inbox' && !window.confirm('清空本机 inbox 全部收件文件？此操作不可恢复。')) return;
        const r = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/storage/clean`, {
          method: 'POST',
          body: JSON.stringify({ scope }),
        });
        summary.push(`${scope} ${r.result?.deletedFiles || 0} 文件 ${fmtBytes(r.result?.freedBytes || 0)}`);
      }
    }
    renderTimeline();
    renderListView();
    renderDevices();
    toast(`清理完成：${summary.join(' · ')}`, 'info');
    refreshDeviceStorage({ force: true });
    refreshServerStorage({ force: true });
  } catch (err) {
    toast(friendlyError('清理数据', err), 'error');
  }
});

// —— 服务端全局占用指示条 / 概览弹窗 ——
$('server-storage-bar').onclick = async () => {
  openOverlay('server-storage-overlay');
  await refreshServerStorage({ force: true });
};
$('btn-server-storage-close').onclick = () => closeOverlay('server-storage-overlay');
$('btn-server-storage-refresh').onclick = () => refreshServerStorage({ force: true });

const serverCleanup = async (body, label) => {
  try {
    const data = await api('/api/storage/cleanup', { method: 'POST', body: JSON.stringify(body) });
    toast(`${label}：释放 ${fmtBytes(data.freedBytes || 0)}`, 'info');
    store.state.serverStorage = data.stats;
    renderServerStorageModal(data.stats);
    const bar = $('server-storage-bar');
    if (bar && data.stats) {
      bar.textContent = `🖥️ 服务端占用 ${fmtBytes(data.stats.totalInteractiveBytes || 0)} · 余 ${fmtBytes(data.stats.disk?.freeBytes || 0)}`;
    }
    refreshDeviceStorage({ force: true });
  } catch (err) {
    toast(friendlyError('刷新服务端占用', err), 'error');
  }
};
$('btn-purge-staging').onclick = () => serverCleanup({ purgeIdleStaging: true, compactMessages: false }, '已释放空闲暂存');
$('btn-compact-messages').onclick = () => serverCleanup({ purgeIdleStaging: false, compactMessages: true }, '已压缩消息库');

// —— 单条文件消息删除确认弹窗（默认仅删记录+释放暂存，本机文件默认不勾） ——
let fdTargetMsg = null;
function openFileDeleteModal(msg) {
  fdTargetMsg = msg;
  const d = msg.data || {};
  const info = $('fd-info');
  info.innerHTML = '';
  info.appendChild(
    storageRows([
      ['文件', d.filename || '(未命名)'],
      ['大小', fmtBytes(d.size || 0)],
      ['落盘路径', d.finalPath || d.savedPath || d.destPath || d.srcPath || '—'],
    ])
  );
  $('fd-del-staging').checked = true;
  const dev = store.deviceById(msg.deviceId);
  const canLocal = store.state.isAdmin && dev && dev.online && !!(d.finalPath || d.savedPath);
  const localBox = $('fd-del-local');
  localBox.checked = false;
  localBox.disabled = !canLocal;
  $('fd-del-local-label').textContent = canLocal
    ? '同时删除被控机本地文件'
    : store.state.isAdmin
      ? '同时删除被控机本地文件（设备离线或无落盘路径，暂不可用）'
      : '同时删除被控机本地文件（仅管理员可用）';
  // R8：走统一助手（Esc 关闭 + 焦点管理；删除类弹窗聚焦「取消」防误确认）
  openOverlay('file-delete-overlay', { focus: '#btn-file-del-cancel' });
}
const closeFileDeleteModal = () => {
  closeOverlay('file-delete-overlay');
  fdTargetMsg = null;
};
$('btn-file-del-close').onclick = closeFileDeleteModal;
$('btn-file-del-cancel').onclick = closeFileDeleteModal;
$('btn-file-del-ok').onclick = async () => {
  const msg = fdTargetMsg;
  if (!msg) return;
  const deleteStaging = $('fd-del-staging').checked;
  const deleteLocal = $('fd-del-local').checked && !$('fd-del-local').disabled;
  closeFileDeleteModal();
  await deleteMessageRecord(msg, { deleteStaging, deleteLocal });
  refreshDeviceStorage({ force: true });
};

// ---------------------------------------------------------------- 新增设备弹窗

// ---------------------------------------------------------------- 让这台电脑能收发（按需触发，无横幅）

/** 本机已装组件但服务端没有这台设备的记录（被移除/换了服务器） */
function needsSelfRegister() {
  return !!store.state.agentPresent && !store.state.loopbackDeviceId;
}

let enableReceiveTimer = null;

// ---------------------------------------------------------------- 本机组件安装目录（可自选，记在本机）

const LS_INSTALL_DIR = 'locallink_install_dir';

/** 当前浏览器所在平台：决定网页「加入」生成 PowerShell 还是 shell 命令 */
function detectClientPlatform() {
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod|Android/i.test(ua)) return 'mobile';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macos';
  if (/Linux|X11/i.test(ua)) return 'linux';
  return 'windows';
}

const IS_UNIX_CLIENT = ['macos', 'linux'].includes(detectClientPlatform());
const DEFAULT_INSTALL_DIR = '%LOCALAPPDATA%\\AnyDoor';
const WIN_ENV_DIR_RE = /^%(LOCALAPPDATA|APPDATA|USERPROFILE|PROGRAMDATA)%\\([^\\].*)$/i;

/** 上次选过的安装目录（没有就给默认值 %LOCALAPPDATA%\AnyDoor） */
function getInstallDir() {
  try {
    const v = localStorage.getItem(LS_INSTALL_DIR);
    if (v) return v;
  } catch {
    // ignore
  }
  return DEFAULT_INSTALL_DIR;
}

/** 校验并记住安装目录（与服务端 normalizeInstallDir 同口径，先本地挡一道） */
function saveInstallDir(input) {
  const raw = String(input == null ? '' : input)
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/\/+$/, '');
  if (!raw) return getInstallDir();
  const winSlash = raw.replace(/\//g, '\\').replace(/\\+$/, '');
  const envMatch = winSlash.match(WIN_ENV_DIR_RE);
  const p = envMatch ? `%${envMatch[1].toUpperCase()}%\\${envMatch[2]}` : winSlash;
  if (!envMatch && !/^[A-Za-z]:\\[^\\]/i.test(p)) {
    throw new Error('请填 Windows 绝对路径（如 %LOCALAPPDATA%\\AnyDoor 或 D:\\AnyDoor）');
  }
  if (!envMatch && p.includes('%')) {
    throw new Error('仅支持 %LOCALAPPDATA%、%APPDATA%、%USERPROFILE%、%PROGRAMDATA% 前缀');
  }
  if (/["'`$;&|<>*?]/.test(p)) throw new Error('目录名不能包含引号、$、* ? 等特殊字符');
  if (/\.\.(\\|$)/.test(p)) throw new Error('目录名不能包含 ..');
  try {
    localStorage.setItem(LS_INSTALL_DIR, p);
  } catch {
    // ignore
  }
  const sub = $('settings-install-dir');
  if (sub) sub.textContent = p;
  return p;
}

/**
 * 按浏览器平台切换「加入本机组件」面板：
 *  - Windows：目录输入 + 快捷 chips + 弹窗选择（PowerShell 安装）
 *  - macOS/Linux：隐藏 Windows 目录控件，显示 shell 一行命令（安装到 ~/.anydoor）
 *  - 手机：提示无法安装组件，只能收发消息与文件
 */
function applyPlatformLayout() {
  const platform = detectClientPlatform();
  const isUnix = platform === 'macos' || platform === 'linux';
  const isMobile = platform === 'mobile';
  // 安装位置现在是只读展示（Windows %LOCALAPPDATA%\AnyDoor / macOS·Linux ~/.anydoor），
  // 任何平台都显示，只是文案不同；不再有需要隐藏的 Windows 专属输入控件。
  const hideWin = isUnix || isMobile;
  const hint = $('enable-platform-hint');
  if (hint) {
    hint.classList.toggle('hidden', !hideWin);
    hint.textContent = isMobile
      ? '手机浏览器无法安装本机组件；手机用网页即可收发文字与文件（关页面后收到的内容会暂存在服务端，下次打开取）。'
      : '这台是 macOS / Linux：生成的是终端一行命令，默认装到 ~/.anydoor，无需填 Windows 路径。';
  }
  // 命令说明文案：PowerShell 还是终端
  const cmdHint = $('enable-cmd-hint');
  if (cmdHint) {
    cmdHint.innerHTML = isUnix
      ? '把这行命令粘贴到<strong>终端</strong>里回车即可（自动下载并装到 ~/.anydoor）：'
      : '把这行命令粘贴到目标电脑的 <strong>PowerShell</strong> 里回车即可（不会下载任何脚本文件）：';
  }
}

function openEnableReceive() {
  const overlay = $('enable-receive-overlay');
  if (!overlay) return;
  openOverlay('enable-receive-overlay');
  $('enable-receive-status').classList.add('hidden');
  // 安装位置固定为各平台默认目录（Windows %LOCALAPPDATA%\AnyDoor / macOS·Linux ~/.anydoor），
  // 弹窗里不再啰嗦这件事；装好上线后到 ⚙️「安装目录与文件位置」改实际收文件位置。
  applyPlatformLayout();
  $('enable-receive-desc').textContent = needsSelfRegister()
    ? '本机组件连着别的服务器（或已被移除）。生成一条加入命令重跑一次即可恢复。'
    : '这台电脑现在只能发、不能收。生成一条命令粘进 PowerShell 回车就能接收文本、文件与远程命令。';
  // 主路径是「生成可复制的命令」，不是「下载 .cmd 再双击」
  $('btn-enable-download').textContent = needsSelfRegister() ? '📋 重新生成加入命令' : '📋 生成加入命令';
  // 重新打开时把上一次生成的命令收起来，避免误用已过期的 15 分钟短链
  $('enable-cmd-wrap')?.classList.add('hidden');
  // 组件装完会自动上线：轻量轮询，命中即静默刷新
  clearInterval(enableReceiveTimer);
  enableReceiveTimer = setInterval(() => {
    if (overlay.classList.contains('hidden')) {
      clearInterval(enableReceiveTimer);
      return;
    }
    detectAgent().then((ids) => {
      if (!ids.length) return;
      clearInterval(enableReceiveTimer);
      const st = $('enable-receive-status');
      st.className = 'ssh-status done';
      st.classList.remove('hidden');
      st.textContent = '✅ 本机组件已上线，正在切到你的身份…';
      setTimeout(() => location.reload(), 1200);
    });
  }, 4000);
}

function closeEnableReceive() {
  clearInterval(enableReceiveTimer);
  closeOverlay('enable-receive-overlay');
}

$('btn-enable-close').onclick = closeEnableReceive;

$('btn-enable-later').onclick = () => {
  closeEnableReceive();
  toast('已保留「仅发送」；想收文件时再点「🛡️ 可收发」', 'info');
};
$('enable-receive-overlay').addEventListener('click', (ev) => {
  if (ev.target.id === 'enable-receive-overlay') closeEnableReceive();
});

$('btn-enable-download').onclick = async () => {
  const btn = $('btn-enable-download');
  const status = $('enable-receive-status');
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = COPY.generating;
  try {
    // 2026-12-08 简化：不再让用户选安装路径，服务端一律用各平台默认目录
    // （Windows %LOCALAPPDATA%\AnyDoor / macOS·Linux ~/.anydoor）。
    // 装好上线后再到 ⚙️「安装目录与文件位置」改实际收文件目录。
    const identities = await probeLocalAgents();
    const proof = identities.length ? { deviceId: identities[0].deviceId, key: identities[0].webLoginKey } : {};
    const platform = detectClientPlatform();
    const data = await api('/api/devices/self-enroll', {
      method: 'POST',
      body: JSON.stringify({ ...proof, platform }),
    });
    store.state.provision = { deviceId: data.deviceId, label: data.label };
    // 首选路径：复制一行命令（不落地任何脚本文件，也不在目标机器留垃圾）
    // macOS/Linux 返回 installShCmd（curl | sh），Windows 返回 PowerShell 一行命令
    const cmd = data.installShCmd || data.psOneLiner || '';
    const wrap = $('enable-cmd-wrap');
    const pre = $('enable-cmd');
    if (cmd && wrap && pre) {
      pre.textContent = cmd;
      wrap.classList.remove('hidden');
      try {
        await navigator.clipboard.writeText(cmd);
        status.className = 'ssh-status done';
        status.classList.remove('hidden');
        status.textContent = `已复制「${data.label}」的加入命令 · 粘进 PowerShell 回车即可（会弹一次 UAC）`;
        toast('加入命令已复制，粘贴到目标电脑的 PowerShell 回车即可', 'info');
      } catch {
        status.className = 'ssh-status';
        status.classList.remove('hidden');
        status.textContent = `命令已生成（自动复制被浏览器拦住）· 点下方「复制命令」复制「${data.label}」`;
      }
    } else {
      // 兼容旧服务端：退回下载 .cmd
      const link = document.createElement('a');
      link.href = data.cmdDownloadUrl;
      link.download = '';
      document.body.appendChild(link);
      link.click();
      link.remove();
      status.className = 'ssh-status';
      status.classList.remove('hidden');
      status.textContent = `已下载安装包「${data.label}」· 双击运行（会弹一次 UAC），完成后本页自动刷新`;
    }
  } catch (err) {
    status.className = 'ssh-status error';
    status.classList.remove('hidden');
    status.textContent = friendlyError('生成加入命令', err);
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
};

// 复制 / 重新生成加入命令（同一个自接入会话，重新点只是再生成一条短链）
$('btn-enable-copy')?.addEventListener('click', async () => {
  const text = $('enable-cmd')?.textContent || '';
  if (!text || text === '生成中…') return toast('先点「生成加入命令」', 'error');
  try {
    await navigator.clipboard.writeText(text);
    toast('命令已复制', 'info');
  } catch {
    toast('复制失败，请手动选中命令复制', 'error');
  }
});
$('btn-enable-regen')?.addEventListener('click', () => $('btn-enable-download').click());

// ---------------------------------------------------------------- 目录与本地文件位置中心弹窗

async function pasteIntoInput(input, label = '路径') {
  if (!input) return '';
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) {
      toast('剪贴板为空，请先复制路径再粘贴', 'info');
      input.focus();
      return '';
    }
    input.value = text;
    input.focus();
    input.select?.();
    toast(`已粘贴${label}`, 'info');
    return text;
  } catch {
    input.focus();
    input.select?.();
    toast('浏览器拦截了自动读取剪贴板，请直接按 Ctrl+V / Cmd+V 粘贴', 'info');
    return '';
  }
}

function getPreferredLocalAgent() {
  const targetId = store.state.loopbackDeviceId || store.state.me?.deviceId;
  if (targetId) {
    const exact = localAgentIdentities.find((id) => id.deviceId === targetId && id.identityPort && id.webLoginKey);
    if (exact) return exact;
  }
  return (
    (store.state.agentIdentity?.identityPort && store.state.agentIdentity?.webLoginKey ? store.state.agentIdentity : null) ||
    localAgentIdentities.find((id) => id.identityPort && id.webLoginKey) ||
    null
  );
}

// ---------------------------------------------------------------- 本机组件档案（版本 + 安装位置）

/** 探测到的本机组件展示档案；⚙️ 菜单行 / 页脚 / 目录弹窗三处共用 */
let agentMeta = null;

/**
 * 由 identity（/identity，含 agentVer）+ /local/config（含 installDir/configPath）拼展示信息。
 * 两种被控端字段同名同义：C# 版 platform=windows；agent-node 额外带 profile 字段。
 */
function agentMetaFrom(identity, cfg) {
  if (!identity || !cfg) return null;
  const ver = String(identity.agentVer || '').trim();
  const platform = String(cfg.platform || identity.platform || '').toLowerCase();
  const isNode = !!cfg.profile || (platform && platform !== 'windows');
  const name = isNode ? 'AnyDoorAgent (node)' : 'AnyDoorAgent';
  return {
    name,
    ver,
    title: `${name} v${ver || '?'}`,
    location: String(cfg.installDir || '').trim() || String(cfg.configPath || '').trim(),
    configPath: String(cfg.configPath || '').trim(),
    platform,
    profile: String(cfg.profile || '').trim(),
  };
}

/** 页面加载后拉一次（仅本机 127.0.0.1，开销可忽略）；目录弹窗打开时也会自行刷新 */
async function loadAgentMeta(identity = getPreferredLocalAgent()) {
  agentMeta = null;
  if (identity) {
    try {
      agentMeta = agentMetaFrom(identity, await callLocalAgent(identity, '/local/config'));
    } catch {
      agentMeta = null;
    }
  }
  store.state.agentMeta = agentMeta;
  renderAgentMetaSurfaces();
  return agentMeta;
}

/** 组件档案变更后同步三个展示点（菜单行 / 页脚 / 目录弹窗） */
function renderAgentMetaSurfaces() {
  const dirSub = $('settings-install-dir');
  if (dirSub) {
    dirSub.textContent = agentMeta
      ? `${agentMeta.title}${agentMeta.location ? ` · ${agentMeta.location}` : ''}`
      : getInstallDir();
  }
  const me = store.state.me;
  if (me) {
    $('settings-foot').textContent = [
      me.clientIp ? `出口 IP: ${me.clientIp}` : '',
      me.deviceId
        ? `本机组件已装${agentMeta?.ver ? ` v${agentMeta.ver}` : ''}（可收发）`
        : '本机未装组件（仅发送）',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if ($('dir-agent-meta')) renderDirAgentMeta();
}

async function callLocalAgent(identity, path, { method = 'GET', body = null } = {}) {
  const port = Number(identity?.identityPort || 0);
  if (!port || !identity?.webLoginKey) {
    throw new Error('未检测到运行中的本机 Agent');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      cache: 'no-store',
      signal: ctrl.signal,
      headers: {
        'X-Web-Login-Key': identity.webLoginKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.msg || `本机接口请求失败 (HTTP ${res.status})`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

const dirModalState = {
  identity: null,
  roots: [],
  dataDir: '',
  logsDir: '',
  inboxDir: '',
};

function setDirAgentStatus(msg, cls = '') {
  const st = $('dir-agent-status');
  if (!st) return;
  if (!msg) {
    st.className = 'ssh-status hidden';
    st.textContent = '';
    return;
  }
  st.className = `ssh-status ${cls}`.trim();
  st.textContent = msg;
}

function renderDirRootsList() {
  // 界面已不再提供「允许浏览的目录」设置（本机 Agent 默认不限目录），保留空实现兼容旧调用
  const list = $('dir-modal-roots-list');
  if (!list) return;
  list.innerHTML = '';
  const curInbox = String($('dir-modal-inbox-input')?.value || dirModalState.inboxDir || '').trim().toLowerCase();
  const logsDir = String(dirModalState.logsDir || '').trim().toLowerCase();
  if (!dirModalState.roots.length) {
    list.appendChild(el('div', { class: 'muted small-text', text: '暂未配置额外共享目录（默认会包含接收目录）。' }));
    return;
  }
  dirModalState.roots.forEach((rootPath, idx) => {
    const row = el('div', { class: 'dir-root-item' });
    const pathEl = el('span', { class: 'dir-root-path mono-text', text: rootPath, title: rootPath });
    const actions = el('div', { class: 'dir-root-actions' });
    const lower = rootPath.toLowerCase();
    if (lower === curInbox) actions.appendChild(el('span', { class: 'tag tag-self', text: '接收目录' }));
    else if (logsDir && lower === logsDir) actions.appendChild(el('span', { class: 'tag tag-safe', text: '日志' }));

    const copyBtn = el('button', {
      class: 'btn btn-ghost small',
      type: 'button',
      text: '📋 复制',
      title: '复制该目录路径',
      onclick: async () => {
        toast((await copyText(rootPath)) ? COPY.copyOk('目录路径') : COPY.copyFailed, 'info');
      },
    });
    actions.appendChild(copyBtn);

    const locked = lower === curInbox || (logsDir && lower === logsDir);
    if (!locked) {
      const rmBtn = el('button', {
        class: 'btn btn-ghost small',
        type: 'button',
        text: '✕',
        title: '从共享列表移除',
        onclick: () => {
          dirModalState.roots.splice(idx, 1);
          renderDirRootsList();
        },
      });
      actions.appendChild(rmBtn);
    }
    row.append(pathEl, actions);
    list.appendChild(row);
  });
}

function addRootToModal(rawPath) {
  const p = String(rawPath || '').trim().replace(/^["']+|["']+$/g, '');
  if (!p) return toast('先输入或选择一个目录路径', 'error');
  const norm = p.toLowerCase();
  if (dirModalState.roots.some((r) => r.toLowerCase() === norm)) {
    return toast('该目录已在共享列表中', 'info');
  }
  dirModalState.roots.push(p);
  renderDirRootsList();
  return true;
}

/** 一句话说清「这个目录是干什么的」，不重复输入框里已经显示的路径 */
function renderDirAgentMeta() {
  const hint = $('dir-modal-data-hint');
  if (hint) hint.textContent = '收到的文件会存在这里的 inbox 子目录';
  // 本机组件档案：版本 + 安装位置 + 配置文件（identity 的 agentVer + /local/config 的路径）
  const box = $('dir-agent-meta');
  if (!box) return;
  const meta = agentMetaFrom(dirModalState.identity, dirModalState.cfg);
  if (!meta) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const verEl = $('dir-agent-meta-ver');
  if (verEl) {
    verEl.textContent = `${meta.title}${meta.platform ? ` · ${meta.platform}` : ''}${meta.profile ? ` · ${meta.profile}` : ''}`;
  }
  const dirEl = $('dir-agent-meta-dir');
  if (dirEl) {
    dirEl.textContent = meta.location || '（未知，旧版组件可升级后查看）';
    dirEl.title = meta.location || '';
  }
  const cfgEl = $('dir-agent-meta-config');
  if (cfgEl) {
    cfgEl.textContent = meta.configPath || '';
    cfgEl.parentElement?.classList.toggle('hidden', !meta.configPath);
    cfgEl.title = meta.configPath || '';
  }
}

async function openDirSettingsModal() {
  closeSettingsMenu();
  const overlay = $('dir-settings-overlay');
  if (!overlay) return;
  openOverlay('dir-settings-overlay', { focus: '#dir-modal-inbox-input' });

  const offlineHint = $('dir-agent-offline-hint');
  const onlinePanel = $('dir-agent-online-panel');
  const saveAgentBtn = $('btn-dir-agent-save');
  setDirAgentStatus('');

  offlineHint.textContent = '正在检测本机组件…';
  offlineHint.classList.remove('hidden');
  onlinePanel.classList.add('hidden');
  saveAgentBtn.classList.add('hidden');

  await detectAgent();
  const identity = getPreferredLocalAgent();
  dirModalState.identity = identity;
  if (!identity) {
    offlineHint.textContent = '本机还没装组件。装好后这里就能打开/切换数据目录。';
    const box = $('dir-agent-meta');
    box?.classList.add('hidden');
    return;
  }

  try {
    const cfg = await callLocalAgent(identity, '/local/config');
    dirModalState.inboxDir = cfg.inboxDir || '';
    dirModalState.logsDir = cfg.logsDir || '';
    dirModalState.roots = Array.isArray(cfg.allowedRoots) ? [...cfg.allowedRoots] : [];
    dirModalState.cfg = cfg;
    // 同步全局组件档案（⚙️ 菜单行 / 页脚跟着更新）
    agentMeta = agentMetaFrom(identity, cfg);
    store.state.agentMeta = agentMeta;

    offlineHint.classList.add('hidden');
    onlinePanel.classList.remove('hidden');
    saveAgentBtn.classList.remove('hidden');

    dirModalState.dataDir = cfg.dataDir || String(dirModalState.inboxDir || '').replace(/[\/]inbox[\/]?$/i, '');
    renderDirAgentMeta();
    if ($('dir-modal-inbox-input')) $('dir-modal-inbox-input').value = dirModalState.dataDir || dirModalState.inboxDir;
    renderDirRootsList();
  } catch (err) {
    offlineHint.textContent = `读取本机目录失败（${err.message}），更新本机组件后再试。`;
    offlineHint.classList.remove('hidden');
  }
}

function closeDirSettingsModal() {
  closeOverlay('dir-settings-overlay');
}

// ---------------------------------------------------------------- 本机目录浏览器弹窗

const pickerState = {
  identity: null,
  current: '',
  parent: '',
  onPick: null,
};

function setPickerStatus(msg, cls = '') {
  const st = $('picker-status');
  if (!st) return;
  if (!msg) {
    st.className = 'ssh-status hidden';
    st.textContent = '';
    return;
  }
  st.className = `ssh-status ${cls}`.trim();
  st.textContent = msg;
}

async function loadPickerDirs(dirPath = '') {
  if (!pickerState.identity) return;
  setPickerStatus('');
  $('picker-mkdir-row')?.classList.add('hidden');
  const list = $('picker-dir-list');
  const selectBtn = $('btn-picker-select');
  const upBtn = $('btn-picker-up');
  const pathInput = $('picker-path-input');
  if (list) list.innerHTML = '<div class="muted small-text pad">读取目录中…</div>';
  try {
    const data = await callLocalAgent(pickerState.identity, '/local/list-dirs', {
      method: 'POST',
      body: { path: dirPath },
    });
    pickerState.current = data.current || '';
    pickerState.parent = data.parent || '';
    if (pathInput) pathInput.value = pickerState.current;
    if (selectBtn) selectBtn.disabled = !pickerState.current;
    if (upBtn) upBtn.disabled = !pickerState.current;

    list.innerHTML = '';
    const dirs = data.dirs || [];
    if (!dirs.length) {
      list.appendChild(el('div', { class: 'muted small-text pad', text: pickerState.current ? '这个文件夹下没有子目录，可直接点右下角「选择当前目录」。' : '没有可用的起始目录' }));
      return;
    }
    for (const d of dirs) {
      const btn = el('button', {
        class: 'picker-dir-item',
        type: 'button',
        title: d.path,
        onclick: () => loadPickerDirs(d.path),
      });
      btn.append(
        el('span', { text: '📁' }),
        el('span', { class: 'picker-dir-name', text: d.name }),
        el('span', { class: 'picker-dir-path mono-text', text: d.path })
      );
      list.appendChild(btn);
    }
  } catch (err) {
    setPickerStatus(err.message || '读取目录失败', 'error');
    if (list) list.innerHTML = '';
  }
}

function openLocalDirPicker({ title = '📂 选择本机目录', initialPath = '', onPick }) {
  const identity = dirModalState.identity || getPreferredLocalAgent();
  if (!identity) return toast('未检测到本机 Agent', 'error');
  pickerState.identity = identity;
  pickerState.onPick = onPick;
  if ($('local-dir-picker-title')) $('local-dir-picker-title').textContent = title;
  openOverlay('local-dir-picker-overlay', { focus: '#picker-path-input' });
  loadPickerDirs(initialPath || '');
}

$('btn-picker-close')?.addEventListener('click', () => closeOverlay('local-dir-picker-overlay'));
$('btn-picker-cancel')?.addEventListener('click', () => closeOverlay('local-dir-picker-overlay'));
$('local-dir-picker-overlay')?.addEventListener('click', (ev) => {
  if (ev.target.id === 'local-dir-picker-overlay') closeOverlay('local-dir-picker-overlay');
});
$('btn-picker-home')?.addEventListener('click', () => loadPickerDirs(''));
$('btn-picker-up')?.addEventListener('click', () => loadPickerDirs(pickerState.parent || ''));
$('btn-picker-go')?.addEventListener('click', () => loadPickerDirs($('picker-path-input')?.value?.trim() || ''));
$('picker-path-input')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    loadPickerDirs($('picker-path-input')?.value?.trim() || '');
  }
});
$('btn-picker-copy')?.addEventListener('click', async () => {
  const val = $('picker-path-input')?.value?.trim() || pickerState.current;
  if (!val) return toast('当前在常用位置列表，请先进入具体文件夹', 'info');
  toast((await copyText(val)) ? COPY.copyOk('目录路径') : COPY.copyFailed, 'info');
});
$('btn-picker-mkdir')?.addEventListener('click', () => {
  const base = pickerState.current;
  if (!base) return toast('请先进入一个父目录再新建文件夹', 'info');
  const row = $('picker-mkdir-row');
  const input = $('picker-mkdir-input');
  if (!row || !input) return;
  row.classList.remove('hidden');
  input.value = 'AnyDoor';
  input.focus();
  input.select?.();
});
$('btn-picker-mkdir-cancel')?.addEventListener('click', () => {
  $('picker-mkdir-row')?.classList.add('hidden');
});
$('btn-picker-mkdir-ok')?.addEventListener('click', async () => {
  const base = pickerState.current;
  const name = $('picker-mkdir-input')?.value?.trim();
  if (!base || !name) return setPickerStatus('请填写文件夹名称', 'error');
  const sep = base.includes('\\') ? '\\' : '/';
  const target = `${base.replace(/[\\/]+$/, '')}${sep}${name}`;
  try {
    await callLocalAgent(pickerState.identity, '/local/mkdir', { method: 'POST', body: { path: target } });
    $('picker-mkdir-row')?.classList.add('hidden');
    toast(`已创建：${target}`, 'info');
    loadPickerDirs(target);
  } catch (err) {
    setPickerStatus(err.message || '创建文件夹失败', 'error');
  }
});
$('picker-mkdir-input')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    $('btn-picker-mkdir-ok')?.click();
  }
});
$('btn-picker-select')?.addEventListener('click', () => {
  const chosen = pickerState.current || $('picker-path-input')?.value?.trim();
  if (!chosen) return;
  const cb = pickerState.onPick;
  closeOverlay('local-dir-picker-overlay');
  cb?.(chosen);
});

// 目录设置弹窗事件绑定
$('btn-dir-settings-close')?.addEventListener('click', closeDirSettingsModal);
$('btn-dir-settings-cancel')?.addEventListener('click', closeDirSettingsModal);
// 复制本机组件安装位置（组件档案区的 📋）
$('btn-dir-meta-copy')?.addEventListener('click', async () => {
  const val = $('dir-agent-meta-dir')?.textContent?.trim();
  if (!val) return toast('没有可复制的安装位置', 'error');
  toast((await copyText(val)) ? COPY.copyOk('安装位置') : COPY.copyFailed, 'info');
});
$('dir-settings-overlay')?.addEventListener('click', (ev) => {
  if (ev.target.id === 'dir-settings-overlay') closeDirSettingsModal();
});
$('btn-dir-inbox-copy')?.addEventListener('click', async () => {
  const val = $('dir-modal-inbox-input')?.value?.trim();
  if (!val) return toast('数据目录为空', 'error');
  toast((await copyText(val)) ? COPY.copyOk('数据目录') : COPY.copyFailed, 'info');
});
$('btn-dir-inbox-open')?.addEventListener('click', async () => {
  const val = $('dir-modal-inbox-input')?.value?.trim();
  if (!val) return toast('数据目录为空', 'error');
  try {
    await callLocalAgent(dirModalState.identity, '/local/open-dir', { method: 'POST', body: { path: val } });
  } catch (err) {
    toast(friendlyError('打开数据目录', err), 'error');
  }
});
$('btn-dir-inbox-browse')?.addEventListener('click', () => {
  openLocalDirPicker({
    title: '📂 选择数据目录',
    initialPath: $('dir-modal-inbox-input')?.value?.trim() || dirModalState.dataDir || dirModalState.inboxDir,
    onPick: (chosen) => {
      if ($('dir-modal-inbox-input')) $('dir-modal-inbox-input').value = chosen;
      renderDirRootsList();
    },
  });
});

$('btn-dir-root-paste')?.addEventListener('click', () => pasteIntoInput($('dir-modal-root-input'), '共享目录'));
$('btn-dir-root-browse')?.addEventListener('click', () => {
  openLocalDirPicker({
    title: '📂 选择要添加到共享列表的本地目录',
    initialPath: $('dir-modal-root-input')?.value?.trim() || '',
    onPick: (chosen) => {
      if ($('dir-modal-root-input')) $('dir-modal-root-input').value = chosen;
      if (addRootToModal(chosen)) $('dir-modal-root-input').value = '';
    },
  });
});
$('btn-dir-root-add')?.addEventListener('click', () => {
  const input = $('dir-modal-root-input');
  if (addRootToModal(input?.value)) input.value = '';
});
$('dir-modal-root-input')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    $('btn-dir-root-add')?.click();
  }
});

$('btn-dir-agent-save')?.addEventListener('click', async () => {
  const identity = dirModalState.identity;
  if (!identity) return toast('未检测到运行中的本机 Agent', 'error');
  const isNodeAgent =
    !!dirModalState.cfg?.profile || String(dirModalState.cfg?.platform || '').toLowerCase() !== 'windows';
  // 用户改的是「数据目录」：C# 组件收到的文件固定落在 <数据目录>\inbox，
  // 若用户直接把 ...\inbox 粘进来，这里自动剥掉，避免出现 inbox\inbox；
  // agent-node 没有「数据目录」概念（收件目录即数据目录），不做 inbox 剥离。
  let dataDir = $('dir-modal-inbox-input')?.value?.trim();
  if (!dataDir) return toast('数据目录不能为空', 'error');
  dataDir = dataDir.replace(/[\/]+$/, '');
  if (!isNodeAgent && /[\/]inbox$/i.test(dataDir)) dataDir = dataDir.replace(/[\/]inbox$/i, '');
  const btn = $('btn-dir-agent-save');
  btn.disabled = true;
  setDirAgentStatus('正在保存并热更新本机数据目录…');
  try {
    const res = await callLocalAgent(identity, '/local/config', {
      method: 'POST',
      // C# 组件只认 dataDir；agent-node 只认 inboxDir（与 CLI `local set-dir` 同口径）。
      // 不再传 allowedRoots：本机 Agent 现在「不限目录」，传任何值都只会把范围改小
      body: isNodeAgent ? { inboxDir: dataDir } : { dataDir },
    });
    dirModalState.inboxDir = res.inboxDir;
    dirModalState.logsDir = res.logsDir || dirModalState.logsDir;
    dirModalState.dataDir = res.dataDir || dataDir;
    if ($('dir-modal-inbox-input')) $('dir-modal-inbox-input').value = dirModalState.dataDir;
    renderDirAgentMeta();
    setDirAgentStatus('✅ 已保存', 'done');
    toast('数据目录已更新', 'info');
  } catch (err) {
    setDirAgentStatus(err.message || '保存失败', 'error');
    toast(err.message || '保存数据目录失败', 'error');
  } finally {
    btn.disabled = false;
  }
});

$('btn-install-dir').onclick = () => {
  openDirSettingsModal();
};

// 内部 CA 信任（PRD 12-12-ca-install-ai-handoff / Step 4）：
// 弹窗代码单独一个模块，动态 import——这块只在用户点进来时才会用到，
// 不该让主包为它变大。baseUrl 优先用服务端公布的 publicBaseUrl（VPS 上比 location.origin 准）。
// 旧 index.html 可能被浏览器缓存（没有这个按钮）：用可选链绑定，不能因为少一个按钮炸整页。
$('btn-ca-trust')?.addEventListener('click', async () => {
  closeSettingsMenu();
  const baseUrl = String(store.state.serverInfo?.publicBaseUrl || location.origin || '').replace(/\/+$/, '');
  try {
    const mod = await import('./caTrust.js');
    await mod.openCaTrustDialog({ baseUrl, onOpen: openOverlay, onClose: closeOverlay });
  } catch (err) {
    toast(friendlyError('打开证书安装指引', err), 'error');
  }
});

// 建议与反馈弹窗（懒加载 web/feedback.js：支持拖拽与 Ctrl+V 粘贴图片/文件）
async function triggerFeedbackModal() {
  closeSettingsMenu();
  try {
    const mod = await import('./feedback.js');
    await mod.openFeedbackDialog({
      apiFetch: api,
      me: store.state.me,
      onOpen: openOverlay,
      onClose: closeOverlay,
    });
  } catch (err) {
    toast(friendlyError('打开建议反馈', err), 'error');
  }
}
$('btn-feedback')?.addEventListener('click', triggerFeedbackModal);
$('btn-feedback-menu')?.addEventListener('click', triggerFeedbackModal);

$('btn-remove-self').onclick = async () => {
  const deviceId = store.state.loopbackDeviceId || store.state.me?.deviceId;
  if (!deviceId) return;
  closeSettingsMenu();
  if (!window.confirm('移除本机组件？将停止服务并删除安装目录，需要一次 UAC 确认。')) return;
  try {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/lifecycle`, {
      method: 'POST',
      body: JSON.stringify({ action: 'uninstall', keepLogs: true }),
    });
    toast('已发起移除，3 秒后停止服务并删除目录', 'info');
    store.state.agentPresent = false;
    store.state.loopbackDeviceId = '';
    setTimeout(() => location.reload(), 4000);
  } catch (err) {
    toast(friendlyError('移除本机组件', err), 'error');
  }
};

// ---------------------------------------------------------------- 侧栏 Skill 引导

const guideBody = createInstallGuide({ api, toast, refreshTokens, refreshMyTokens, refreshAiPanel });
$('install-guide').appendChild(guideBody);

function renderGuideState() {
  const me = store.state.me;
  // 主体闸门：任何「有设备身份」的会话都可用 AI/CLI（申请→审批）；主人额外看到待审批与台账。
  // 访客（无设备身份、非主人）没有可申请的主体，不展示。
  const canUse = !!(store.state.isOwner || me?.deviceId);
  const open = store.state.guideOpen && canUse;
  $('layout').classList.toggle('guide-collapsed', !open);
  $('guide-sidebar').classList.toggle('hidden', !canUse);
  $('btn-toggle-guide').classList.toggle('hidden', !canUse);
  $('btn-toggle-guide').classList.toggle('active', open);
}
$('btn-toggle-guide').onclick = () => store.setGuideOpen(!store.state.guideOpen);
$('btn-guide-collapse').onclick = () => store.setGuideOpen(false);
store.on('guide', renderGuideState);

// ---------------------------------------------------------------- 交互绑定

$('btn-refresh-devices').onclick = () => refreshDevices().then(renderDevices).catch((e) => toast(friendlyError('刷新设备列表', e), 'error'));

// 他人设备开着「允许远程命令」时：管理员只能替它关闭（安全阀），绝不能替对方开启
$('btn-presence-off').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/presence`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
    });
    store.upsertDevice({ ...dev, presence: data.presence, presenceExpiresAt: data.expiresAt });
    renderWorkspaceHead();
    renderDevices();
    toast(`已替 ${dev.label || dev.deviceId} 切回「可收发」`, 'info');
  } catch (err) {
    toast(friendlyError('切换接单状态', err), 'error');
  }
};

$('btn-rename-device').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  closeSettingsMenu();
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/label`, {
      method: 'POST',
      body: JSON.stringify({ action: 'random' }),
    });
    applyDeviceLabel(dev.deviceId, data.label);
    toast(`已改名为「${data.label}」`, 'info');
  } catch (err) {
    toast(friendlyError('改名', err), 'error');
  }
};

$('btn-remove-device').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (!window.confirm(`移除设备「${dev.label}」的记录？`)) return;
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceId)}`, { method: 'DELETE' });
    store.removeDevice(dev.deviceId);
    renderAll();
  } catch (err) {
    toast(friendlyError('移除设备', err), 'error');
  }
};

// 点击工作区头像：随机换一个 Emoji 头像（本机主人或管理员可用）
$('cur-device-avatar').style.cursor = 'pointer';
$('cur-device-avatar').title = '点击随机换一个 Emoji 头像';
$('cur-device-avatar').onclick = () => randomizeAvatar();

// 快捷开启：仅收发模式下（本机自己）一键切到「允许远程命令」（与分段开关同一接口）
$('btn-quick-enable-exec').onclick = () => setPresence('available');

// 自定义改名（随机换名见 btn-rename-device）—— 与随机头像同组，收在 ⚙️ 二级菜单
$('btn-rename-custom').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  closeSettingsMenu();
  const name = window.prompt('自定义设备名称（1-40 字）：', dev.label || dev.name || '');
  if (name === null) return;
  const label = name.trim();
  if (!label) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/label`, {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
    applyDeviceLabel(dev.deviceId, data.label);
    toast(`已改名为「${data.label}」`, 'info');
  } catch (err) {
    toast(friendlyError('改名', err), 'error');
  }
};

// 名字历史（只读）：拉最近 5 条旧名 → 新名。列表用 alert 展示（toast 会截断多行）
const fmtRenameTs = (ts) => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
$('btn-rename-history').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  closeSettingsMenu();
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/label-history?limit=5`);
    const history = Array.isArray(data.history) ? data.history : [];
    if (!history.length) {
      window.alert('这台设备还没有改过名');
      return;
    }
    const lines = history.map(
      (h) => `${fmtRenameTs(h.ts)}  「${h.from || '（无名）'}」→「${h.to}」${h.actor ? `  (${h.actor})` : ''}`
    );
    window.alert(`🕘 ${dev.label || dev.deviceId} 的名字历史（最近 ${history.length} 次）\n\n${lines.join('\n')}`);
  } catch (err) {
    toast(friendlyError('读取名字历史', err), 'error');
  }
};

// 弹窗点遮罩关闭（与原型 backdropClose 一致）
for (const id of ['device-storage-overlay', 'server-storage-overlay', 'file-delete-overlay', 'ca-trust-overlay', 'feedback-overlay']) {
  $(id).addEventListener('click', (ev) => {
    // 点遮罩关闭也走统一助手：保证 Esc 监听被移除、焦点归还
    if (ev.target.id === id) closeOverlay(id);
  });
}

$('btn-composer-send').onclick = sendComposer;

// 点击工作区顶部设备名称直接复制（支持键盘 Enter / Space）
(() => {
  const nameEl = $('cur-device-name');
  if (!nameEl) return;
  let copiedTimer = null;
  const doCopy = async () => {
    const dev = store.selectedDevice();
    const name = dev ? (dev.label || dev.name || dev.deviceId || '').trim() : '';
    if (!name) return;
    const ok = await copyText(name);
    if (ok) {
      nameEl.classList.add('copied');
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => nameEl.classList.remove('copied'), 1000);
      toast(COPY.copyOk(`设备名称「${name}」`), 'info');
    } else {
      toast(COPY.copyFailed, 'error');
    }
  };
  nameEl.addEventListener('click', doCopy);
  nameEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      doCopy();
    }
  });
})();

$('composer-text').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    sendComposer();
  }
});
$('composer-text').addEventListener('input', autoGrow);

// 视口断点切换时刷新输入区提示（桌面↔触屏话术，R5）
window.matchMedia('(max-width: 767px)').addEventListener?.('change', () => {
  renderComposerMode();
  autoGrow();
});

// 移动端兼容：#btn-composer-file / #btn-composer-image / #btn-pick-files / #btn-pick-images 均已改为原生 <label for="...">，
// 直接由浏览器原生手势触发文件/相册选择器（规避 iOS Safari/微信/安卓 WebView 拦截 JS .click()），此处仅保留键盘无障碍支持。
const bindLabelKeyboard = (labelId, inputId) => {
  const el = $(labelId);
  if (!el) return;
  el.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      $(inputId)?.click();
    }
  });
};
bindLabelKeyboard('btn-composer-file', 'composer-file');
bindLabelKeyboard('btn-composer-image', 'composer-image');
bindLabelKeyboard('btn-pick-files', 'composer-file');
bindLabelKeyboard('btn-pick-images', 'composer-image');
$('btn-send-files').onclick = () => sendPendingFiles();

/** 拖拽/粘贴进聊天区的文件：默认进待发列表复核；只有拖到文件列表区（list-view）才立即上传 */
function handleIncomingFiles(files, destDir, { immediate = false } = {}) {
  if (immediate) {
    sendFiles(files, destDir);
    return;
  }
  addPendingFiles(files);
}
// 便于自动化验收：暴露统一的"收到文件"入口（网页行为与拖拽/粘贴完全一致）
window.__handleFiles = (files) => handleIncomingFiles(files, store.state.composerSettings.destPath);

const bindFileInputChange = (inputId) => {
  const inp = $(inputId);
  if (!inp) return;
  inp.onchange = () => {
    // 选文件/图片一律先进待发列表：用户可以看到、移除、确认后再发（不再选完立即上传）
    const files = Array.from(inp.files || []);
    if (files.length) addPendingFiles(files);
    inp.value = '';
  };
};
bindFileInputChange('composer-file');
bindFileInputChange('composer-image');

// ＋ 让这台电脑也能被发内容（访客打开一次性安装引导；R4 侧栏入口合并后按钮可能不存在）
$('btn-add-self')?.addEventListener('click', () => openEnableReceive());
// 访客入口（侧栏底部显式按钮）：同一个安装引导
$('btn-guest-join').onclick = () => openEnableReceive();
// 🙈 手动隐藏/显示「本机」
$('btn-toggle-self-visible').onclick = () => {
  store.setHideSelf(!store.state.hideSelf);
  renderDevices();
  renderSidebarActions();
  toast(store.state.hideSelf ? '已在列表隐藏本机（功能不受影响）' : '已在列表显示本机', 'info');
};

// 高级选项已在 v2 简化掉（不再暴露「目标目录 / 同名策略 / 工作目录」这类术语）
  const advBtn = $('btn-composer-settings');
  if (advBtn) advBtn.onclick = () => $('composer-settings')?.classList.toggle('hidden');
// 发送选项（目标目录 / 同名策略 / 工作目录）已从界面移除，默认走收件箱 + 自动重命名；
// 若将来需要恢复，只需把对应输入框加回 HTML，这里的可选绑定会自动生效。
const bindSetting = (id, apply) => {
  const node = $(id);
  if (node) node.onchange = () => apply(node.value);
};
bindSetting('send-dest', (v) => { store.state.composerSettings.destPath = v.trim(); });
bindSetting('send-conflict', (v) => { store.state.composerSettings.conflict = v; });
bindSetting('send-workdir', (v) => { store.state.composerSettings.workDir = v.trim(); });

$('btn-browse').onclick = () => browse(store.state.browsePath, '');
// 位置下拉 + 上一级（设备路径浏览 12-12-device-path-browse）
const locationsBtn = $('btn-locations');
if (locationsBtn) {
  locationsBtn.addEventListener('click', () => {
    if (locationsOpen) closeLocations();
    else openLocations();
  });
}
const browseUpBtn = $('btn-browse-up');
if (browseUpBtn) {
  browseUpBtn.addEventListener('click', () => {
    const cur = store.state.browsePath || '';
    if (!cur) return;
    const parent = parentOf(cur);
    if (parent === cur) return;
    browse(parent, store.state.browsePattern).catch(() => {});
  });
}
// Notion 工具栏：搜索框（替代旧 browse-pattern）+ 类型筛选 + 页内 Tab
const dbSearchInput = $('v2-db-search');
if (dbSearchInput) {
  dbSearchInput.addEventListener('input', () => {
    dbSearch = dbSearchInput.value.trim();
    renderDbTable();
  });
  dbSearchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') browse(store.state.browsePath, dbSearchInput.value.trim());
  });
}
const typeFilter = $('v2-type-filter');
if (typeFilter) {
  typeFilter.addEventListener('change', () => {
    dbType = typeFilter.value;
    renderDbTable();
  });
}
document.querySelectorAll('#v2-db-tabs [data-dbtab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    dbTab = btn.dataset.dbtab;
    document.querySelectorAll('#v2-db-tabs [data-dbtab]').forEach((b) => b.classList.toggle('active', b === btn));
    renderDbTable();
    // 切到「全部文件」时若还没拉过，自动拉一次（设备实时文件系统不走 SSE）
    if (dbTab === 'files' && !store.state.files?.length && !browseLoading) {
      browse(store.state.browsePath || '').catch(() => {});
    }
  });
});
bindLabelKeyboard('v2-btn-upload', 'composer-file');

// 全区拖拽 / 粘贴
bindDropAndPaste($('chat-view'), (files) => handleIncomingFiles(files, store.state.composerSettings.destPath));
bindDropAndPaste($('browse-drop'), (files) => sendFiles(files, store.state.browsePath), { pasteTarget: null });
// ---------------------------------------------------------------- 渲染汇总

function renderAll() {
  renderDevices();
  renderWorkspaceHead();
  renderViewSwitch();
  renderComposerMode();
  renderTimeline();
  renderListView();
  renderGuideState();
  renderSidebarActions();
  renderSettingsMenu();
}

// 小程序视图 + 沙箱插件桥接（Phase 1/2/3）：回调注入，避免组件反向导入
initPluginBridge({ api });
initAppsView({ api, getPreviewUrl, onSaveArtifact: saveInboundFile, onOpenPluginUi: openPluginUi });
mountAppsView();

store.on('devices', () => {
  renderDevices();
  renderSettingsMenu();
  renderSidebarActions();
});
store.on('selected', () => {
  renderWorkspaceHead();
  renderTimeline();
  renderListView();
  resetAppsView();
  renderViewSwitch();
  scheduleRefreshGrants();
});
store.on('messages', () => {
  // 消息变更（含聚合开关切换 emit）既影响设备侧栏徽标，也影响时间线分组形态
  renderTimeline();
  renderDevices();
});
store.on('view', () => {
  renderViewSwitch();
});
store.on('composer', renderComposerMode);
store.on('transfers', () => renderListView());

boot();
