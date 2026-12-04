/**
 * LocalLink Web 入口（零构建 ES Modules）
 *
 * 三栏：设备栏 / 工作区（聊天 · 列表双视图）/ AI Skill 引导侧栏
 * 状态与组件复用：store.js + components/*
 */
import * as store from './store.js';
import { bindDropAndPaste } from './components/dropZone.js';
import { renderExecCard } from './components/execCard.js';
import { renderFileCard, renderTransferRow } from './components/fileCard.js';
import { createInstallGuide } from './components/installGuide.js';
import {
  $,
  copyButton,
  copyText,
  el,
  escapeHtml,
  fmtBytes,
  fmtTime,
  pill,
  segmentedTabs,
  toast,
} from './components/ui.js';

// ---------------------------------------------------------------- API

export async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {},
    ...opts,
  });
  if (res.status === 401) {
    showLogin();
    throw new Error('未登录或会话已过期');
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

// ---------------------------------------------------------------- 本机凭证（免记忆）

const LS_DEVICE = 'locallink_device_id';
const LS_LAST_USER = 'locallink_last_user';
const recoveryKey = (u) => `locallink_recovery_${u}`;

/** 本机设备指纹：浏览器生成一次并存 localStorage，用于「免密重置」与登录登记 */
function deviceId() {
  let id = localStorage.getItem(LS_DEVICE);
  if (!id) {
    id = 'dev-' + (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
    localStorage.setItem(LS_DEVICE, id);
  }
  return id;
}

/** 恢复码自动存在本机：忘记密码时不用手抄 */
function rememberRecovery(username, code) {
  if (!username || !code) return;
  try {
    localStorage.setItem(recoveryKey(username), code);
    localStorage.setItem(LS_LAST_USER, username);
  } catch {
    // 隐私模式下忽略
  }
}

function savedRecovery(username) {
  try {
    return localStorage.getItem(recoveryKey(username)) || '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- 本机 agent 探测 + 设备免登录

const IDENTITY_PORTS = [8137, 8138, 8139, 8140, 8141, 8142, 8143, 8144, 8145, 8146];

/**
 * 探测同机 agent（只监听 127.0.0.1）。命中即可拿到 deviceId + webLoginKey，
 * 这是唯一不被 NAT 干扰的「本机」证据，也是免登录凭据。
 */
async function probeLocalAgent() {
  const probes = IDENTITY_PORTS.map(async (port) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 600);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/identity`, { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.deviceId ? data : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });
  const results = await Promise.all(probes);
  return results.find(Boolean) || null;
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

// ---------------------------------------------------------------- 登录 / 注册 / 忘记密码

function showAuthPanel(name) {
  for (const btn of $('auth-tabs').children) btn.classList.toggle('active', btn.dataset.panel === name);
  for (const panel of ['login', 'register', 'forgot']) {
    const node = $(`auth-${panel}`);
    if (node) node.classList.toggle('hidden', panel !== name);
  }
  for (const id of ['login-error', 'reg-error', 'forgot-error']) {
    const box = $(id);
    if (box) box.classList.add('hidden');
  }
}

function showLogin(hint) {
  $('login-overlay').classList.remove('hidden');
  showAuthPanel(hint === 'register' ? 'register' : 'login');
  const lastUser = localStorage.getItem(LS_LAST_USER);
  if (lastUser && !$('login-user').value) $('login-user').value = lastUser;
  if (hint === 'register') {
    $('reg-hint').textContent = '首次使用：创建第一个账号即为管理员，无需邀请码。';
    $('reg-invite').parentElement.classList.add('hidden');
  }
  applyRegistrationMode();
}

/** 开放注册时隐藏邀请码输入，否则显示 */
function applyRegistrationMode() {
  const open = store.state.registrationOpen;
  const bootstrap = store.state.bootstrap;
  const inviteField = $('reg-invite').parentElement;
  inviteField.classList.toggle('hidden', bootstrap || open);
  if (!bootstrap) {
    $('reg-hint').textContent = open
      ? '开放注册：只需用户名和密码，注册后权限为「读 + 传文件」（远程执行需管理员授权）。'
      : '需要管理员发放的邀请码才能注册。';
  }
}

function hideLogin() {
  $('login-overlay').classList.add('hidden');
}

let lastRecoveryUser = '';
function showRecoveryCode(code, title, username) {
  $('recovery-code').textContent = code;
  document.querySelector('#recovery-overlay .modal-head h2').textContent = title || '🔑 恢复码（已自动保存在本机）';
  if (username) {
    lastRecoveryUser = username;
    rememberRecovery(username, code);
  }
  $('recovery-overlay').classList.remove('hidden');
}

async function boot() {
  try {
    let me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
    store.state.registrationOpen = !!me.registrationOpen;
    store.state.bootstrap = !!me.bootstrap;
    if (me.rememberTtlDays) $('remember-label').textContent = `记住我（${me.rememberTtlDays} 天免登录）`;

    // 无论当前是否已登录，都先探测本机 agent：横幅的「已接入/未接入」必须以此为准，
    // 否则「已登录账号 + 本机装了 agent」会误报“尚未接入”（真实踩过的 bug）。
    const identity = await probeLocalAgent();
    if (identity) {
      store.state.agentPresent = true;
      store.state.agentIdentity = identity;
      store.state.loopbackDeviceId = identity.deviceId;
    }

    // 未登录时：装了 agent 就免登录进工作台；没有 agent 就以匿名访客身份进入
    if (!me.authenticated) {
      if (identity && me.deviceLoginEnabled !== false) {
        try {
          await deviceLogin(identity);
          me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
        } catch (err) {
          console.warn('设备免登录未生效:', err.message);
        }
      }
      if (!me.authenticated) {
        await ensureGuestSession();
        me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
      }
    }

    // 铁律 2：本机连服即管理员。已有「访客」会话且本机 agent 在线时，自动升级为设备管理员；
    // 账号会话是显式登录，不覆盖。
    if (me.authenticated && me.loginMode === 'guest' && identity && me.deviceLoginEnabled !== false) {
      try {
        await deviceLogin(identity);
        const upgraded = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
        if (upgraded && upgraded.authenticated && upgraded.loginMode === 'device') {
          me = upgraded;
        }
      } catch (err) {
        console.warn('访客会话升级为设备身份失败（保持访客）:', err.message);
      }
    }

    if (!me.authenticated) {
      showLogin(me.bootstrap ? 'register' : 'login');
      return;
    }
    onLoggedIn(me);
  } catch {
    showLogin();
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
    const identity = await probeLocalAgent();
    if (!identity) return;
    try {
      await deviceLogin(identity);
      const fresh = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
      if (fresh && fresh.authenticated && fresh.loginMode === 'device') {
        clearInterval(guestUpgradeTimer);
        guestUpgradeTimer = null;
        await onLoggedIn(fresh);
        toast('已识别本机 Agent，自动切换为管理员身份', 'info');
      }
    } catch {
      // device-login 未生效（如设备未登记/离线）：下次巡检再试
    }
  }, 8000);
}

// ---------------------------------------------------------------- 身份徽标（铁律 2：本机连服即管理员并醒目标识）

function renderAuthBadge() {
  const badge = $('auth-badge');
  if (!badge) return;
  const me = store.state.me;
  if (!me || !me.authenticated) {
    badge.classList.add('hidden');
    return;
  }
  badge.classList.remove('hidden');
  if (me.loginMode === 'device') {
    const label = me.deviceLabel || me.deviceId || '本机设备';
    if ((me.scopes || []).includes('admin')) {
      badge.className = 'pill auth-badge admin-badge';
      badge.textContent = `🛡️ 管理员 · ${label}`;
      badge.title = '已通过本机 Agent 自动认证，免密管理';
    } else {
      badge.className = 'pill auth-badge device-badge';
      badge.textContent = `💻 ${label}`;
      badge.title = '本机设备身份（免登录，未授予管理员）';
    }
  } else if (me.actorKind === 'guest') {
    badge.className = 'pill auth-badge guest-badge';
    badge.textContent = `👤 访客 · ${me.displayName || '未命名'}`;
    badge.title = '匿名访客：可发文本与隔离文件，仅能删除自己发出的消息';
  } else {
    badge.className = 'pill auth-badge';
    badge.textContent = `🔑 ${me.username || me.actor || ''}`;
    badge.title = '已登录账号';
  }
}

async function onLoggedIn(me) {
  store.state.me = me;
  store.state.isAdmin = (me.scopes || []).includes('admin');
  store.state.registrationOpen = !!me.registrationOpen;
  store.state.bootstrap = !!me.bootstrap;
  if (me.username && !String(me.username).startsWith('device:')) localStorage.setItem(LS_LAST_USER, me.username);
  // 设备免登录：把本机设备固定为首选
  if (me.loginMode === 'device' && me.deviceId) {
    store.state.loopbackDeviceId = me.deviceId;
    store.state.deviceLogin = true;
  }
  store.state.clientIp = me.clientIp || '';
  // 顶栏身份徽标：管理员 / 访客 / 账号，醒目可辨
  renderAuthBadge();
  $('client-ip').textContent = me.clientIp ? `出口 IP: ${me.clientIp}` : '';
  document.querySelectorAll('.admin-only').forEach((n) => n.classList.toggle('hidden', !store.state.isAdmin));
  hideLogin();
  await Promise.all([
    refreshDevices(),
    store.state.isAdmin ? refreshTokens() : Promise.resolve(),
    refreshServerStorage(),
  ]);
  connectSse();
  renderAll();
  // 访客态时开启巡检：期间装好 Agent / Agent 上线，自动升级为设备管理员
  if (me.loginMode === 'guest') startGuestUpgradeWatch();
}

for (const btn of $('auth-tabs').children) {
  btn.onclick = () => showAuthPanel(btn.dataset.panel);
}

const afterAuthSuccess = async () => {
  const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
  await onLoggedIn(me);
};

$('auth-login').onsubmit = async (ev) => {
  ev.preventDefault();
  const errBox = $('login-error');
  errBox.classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('login-user').value.trim(),
        password: $('login-pass').value,
        remember: $('login-remember').checked,
        deviceId: deviceId(),
      }),
    });
    await afterAuthSuccess();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
};

$('auth-register').onsubmit = async (ev) => {
  ev.preventDefault();
  const errBox = $('reg-error');
  errBox.classList.add('hidden');
  const username = $('reg-user').value.trim();
  const password = $('reg-pass').value;
  const inviteEl = $('reg-invite');
  const inviteCode = inviteEl.parentElement.classList.contains('hidden') ? '' : inviteEl.value.trim();
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, inviteCode, deviceId: deviceId() }),
    });
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, remember: true, deviceId: deviceId() }),
    });
    await afterAuthSuccess();
    showRecoveryCode(data.recoveryCode, '🔑 账号已创建（恢复码已自动存在本机）', username);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
};

const doReset = async (mode) => {
  const errBox = $('forgot-error');
  errBox.classList.add('hidden');
  const username = $('forgot-user').value.trim();
  if (!username) {
    errBox.textContent = '请填写用户名';
    errBox.classList.remove('hidden');
    return;
  }
  try {
    const data = await api('/api/auth/reset', {
      method: 'POST',
      body: JSON.stringify({
        username,
        newPassword: $('forgot-pass').value,
        mode,
        deviceId: deviceId(),
        recoveryCode: mode === 'recovery' ? $('forgot-code').value.trim() : '',
      }),
    });
    $('login-user').value = username;
    $('login-pass').value = '';
    showAuthPanel('login');
    showRecoveryCode(data.recoveryCode, '🔑 密码已重设（恢复码已自动存在本机）', username);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
};

// 主按钮 = 本机免密重置（不用记任何码）
$('auth-forgot').onsubmit = (ev) => {
  ev.preventDefault();
  return doReset('device');
};
$('btn-forgot-recovery').onclick = () => doReset('recovery');
$('btn-use-saved-recovery').onclick = () => {
  const code = savedRecovery($('forgot-user').value.trim() || localStorage.getItem(LS_LAST_USER) || '');
  if (!code) {
    toast('本机没有保存过恢复码', 'error');
    return;
  }
  $('forgot-code').value = code;
  toast('已填入本机保存的恢复码', 'info');
};

$('btn-copy-recovery').onclick = async () => {
  toast((await copyText($('recovery-code').textContent)) ? '恢复码已复制' : '复制失败', 'info');
};
$('btn-close-recovery').onclick = () => $('recovery-overlay').classList.add('hidden');

// ---------------------------------------------------------------- 账号设置

function showAccountPanel(name) {
  for (const btn of $('account-tabs').children) btn.classList.toggle('active', btn.dataset.panel === name);
  for (const panel of ['password', 'users', 'invite']) {
    const node = $(`acc-${panel}`);
    if (node) node.classList.toggle('hidden', panel !== name);
  }
  if (name === 'users') loadUsers();
  if (name === 'invite') loadInviteCode();
}

async function loadInviteCode() {
  try {
    const data = await api('/api/auth/policy');
    $('acc-invite-code').textContent = data.inviteCode || '（未生成，注册向所有人关闭）';
    $('acc-open-registration').checked = !!data.openRegistration;
    $('acc-device-login').checked = !!(data.deviceLogin && data.deviceLogin.enabled);
  } catch (err) {
    $('acc-invite-code').textContent = err.message;
  }
}

async function loadUsers() {
  const box = $('acc-user-list');
  box.innerHTML = '';
  try {
    const data = await api('/api/auth/users');
    for (const u of data.users) {
      const row = el('div', { class: 'token-row' });
      row.append(
        el('span', { class: 'token-name', text: u.username }),
        el('span', { class: 'muted small-text', text: (u.scopes || []).join(',') }),
        el('span', { class: 'muted small-text', text: u.hasRecovery ? '有恢复码' : '无恢复码' })
      );
      const resetBtn = el('button', { class: 'icon-btn', type: 'button', title: '重置密码', text: '↻' });
      resetBtn.onclick = async () => {
        const pwd = window.prompt(`给 ${u.username} 设置新密码（至少 8 位），留空则随机生成：`, '');
        if (pwd === null) return;
        try {
          const res = await api(`/api/auth/users/${encodeURIComponent(u.username)}/reset`, {
            method: 'POST',
            body: JSON.stringify({ newPassword: pwd || `Ll-${Math.random().toString(36).slice(2, 10)}!` }),
          });
          showRecoveryCode(res.recoveryCode, `🔑 ${u.username} 的新恢复码`);
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      const delBtn = el('button', { class: 'icon-btn', type: 'button', title: '删除账号', text: '✕' });
      delBtn.onclick = async () => {
        if (!window.confirm(`删除账号 ${u.username}？`)) return;
        try {
          await api(`/api/auth/users/${encodeURIComponent(u.username)}`, { method: 'DELETE' });
          toast('已删除', 'info');
          loadUsers();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      row.append(resetBtn, delBtn);
      box.appendChild(row);
    }
  } catch (err) {
    box.appendChild(el('div', { class: 'muted small-text', text: err.message }));
  }
}

for (const btn of $('account-tabs').children) {
  btn.onclick = () => showAccountPanel(btn.dataset.panel);
}
$('btn-account').onclick = async () => {
  if (store.state.me?.actorKind === 'guest') {
    const me = store.state.me;
    const name = window.prompt('给自己起个名字（1-24 字）', me.displayName || '');
    if (name === null) return;
    const rotate = window.confirm('要顺便换一个头像吗？\n（确定=换头像，取消=只改名字）');
    try {
      const data = await api('/api/auth/guest/profile', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), rotateAvatar: rotate }),
      });
      store.state.me = { ...me, displayName: data.name, avatar: data.avatar };
      if (data.name) localStorage.setItem('locallink_guest_name', data.name);
      renderAuthBadge();
      renderTimeline();
      toast('已更新访客名片', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  $('account-overlay').classList.remove('hidden');
  showAccountPanel(store.state.isAdmin ? 'password' : 'password');
};
$('btn-account-close').onclick = () => $('account-overlay').classList.add('hidden');

$('btn-acc-change-pass').onclick = async () => {
  const errBox = $('acc-pass-error');
  errBox.classList.add('hidden');
  try {
    const data = await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: $('acc-old-pass').value, newPassword: $('acc-new-pass').value }),
    });
    $('acc-old-pass').value = '';
    $('acc-new-pass').value = '';
    showRecoveryCode(data.recoveryCode, '🔑 密码已修改（恢复码已自动存在本机）', store.state.me?.username);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
};

$('btn-invite-rotate').onclick = async () => {
  try {
    const data = await api('/api/auth/invite', { method: 'POST', body: JSON.stringify({ action: 'rotate' }) });
    $('acc-invite-code').textContent = data.inviteCode;
    toast('已生成新邀请码（旧邀请码立即失效）', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
};
$('acc-device-login').onchange = async () => {
  const enabled = $('acc-device-login').checked;
  try {
    const data = await api('/api/auth/policy', {
      method: 'POST',
      body: JSON.stringify({ deviceLogin: { enabled } }),
    });
    toast(enabled ? '已开启设备免登录' : '已关闭设备免登录（需账号密码）', 'info');
    $('acc-device-login').checked = !!(data.deviceLogin && data.deviceLogin.enabled);
  } catch (err) {
    $('acc-device-login').checked = !enabled;
    toast(err.message, 'error');
  }
};

$('acc-open-registration').onchange = async () => {
  const open = $('acc-open-registration').checked;
  try {
    const data = await api('/api/auth/invite', {
      method: 'POST',
      body: JSON.stringify({ action: open ? 'open' : 'close' }),
    });
    store.state.registrationOpen = !!data.registrationOpen;
    toast(open ? '已开放自助注册（任何人可注册，权限：读+传文件）' : '已关闭自助注册', 'info');
    applyRegistrationMode();
  } catch (err) {
    $('acc-open-registration').checked = !open;
    toast(err.message, 'error');
  }
};

$('btn-invite-copy').onclick = async () => {
  toast((await copyText($('acc-invite-code').textContent)) ? '邀请码已复制' : '复制失败', 'info');
};

$('btn-logout').onclick = async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // 会话已失效也继续本地清理
  }
  // 不做整页 reload：直接清状态回登录页，避免与正在进行的请求/SSE 竞态
  if (es) {
    es.close();
    es = null;
  }
  store.state.devices = [];
  store.state.selectedDeviceId = null;
  store.state.messages.clear();
  store.state.transfers.clear();
  store.state.skill = null;
  store.state.tokens = [];
  store.state.me = null;
  store.state.isAdmin = false;
  store.state.deviceStorage = null;
  store.state.serverStorage = null;
  renderAuthBadge();
  const pillBtn = document.getElementById('btn-device-storage');
  if (pillBtn) pillBtn.classList.add('hidden');
  const clearBtn = document.getElementById('btn-clear-device');
  if (clearBtn) clearBtn.classList.add('hidden');
  const serverBar = document.getElementById('server-storage-bar');
  if (serverBar) serverBar.classList.add('hidden');
  $('device-view').classList.add('hidden');
  $('no-device-hint').classList.remove('hidden');
  $('recovery-overlay').classList.add('hidden');
  $('account-overlay').classList.add('hidden');
  renderAll();
  showLogin('login');
};

// ---------------------------------------------------------------- 数据加载

async function refreshDevices() {
  const data = await api('/api/devices');
  store.setDevices(data.devices || []);
  // 自动识别本机并默认选中
  const local = store.detectLocalDevice();
  if (local && !store.state.selectedDeviceId) store.selectDevice(local.deviceId);
  $('badge-local').classList.toggle('hidden', true);
}

async function refreshTokens() {
  try {
    const data = await api('/api/tokens');
    store.setTokens(data.tokens || []);
  } catch {
    store.setTokens([]);
  }
}

async function loadMessages(deviceId) {
  if (!deviceId) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceId)}/messages?limit=200`);
    store.setMessages(deviceId, data.messages || []);
    store.markRead(deviceId);
  } catch (err) {
    console.warn('加载消息失败', err);
  }
}

// ---------------------------------------------------------------- SSE

let es = null;
function connectSse() {
  if (es) es.close();
  es = new EventSource('/api/events');
  const setSse = (ok, text) => {
    const node = $('sse-status');
    node.textContent = text;
    node.className = `pill ${ok ? 'online' : 'offline'}`;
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
  es.addEventListener('device.label', (ev) => {
    const { deviceId, label } = JSON.parse(ev.data);
    const dev = store.deviceById(deviceId);
    if (dev) store.upsertDevice({ ...dev, label });
    renderDevices();
    renderWorkspaceHead();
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
    store.upsertMessage(msg);
    if (msg.deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      scrollTimelineToBottom();
    }
    renderDevices();
    renderListView();
  });
  es.addEventListener('device.message.update', (ev) => {
    const msg = JSON.parse(ev.data);
    store.upsertMessage(msg);
    if (msg.deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
  });
  es.addEventListener('device.message.deleted', (ev) => {
    const { deviceId, msgId } = JSON.parse(ev.data);
    store.removeMessage(deviceId, msgId);
    if (deviceId === store.state.selectedDeviceId) {
      renderTimeline();
      renderListView();
    }
    renderDevices();
  });
  es.addEventListener('device.messages.cleared', (ev) => {
    const { deviceId } = JSON.parse(ev.data);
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
  es.addEventListener('setup.progress', (ev) => {
    const { deviceId, step } = JSON.parse(ev.data);
    if (deviceId !== store.state.provision.deviceId) return;
    if (step === 'online') {
      toast('本机已上线，正在切换为设备身份…', 'info');
      setTimeout(() => location.reload(), 1500);
    }
  });
  es.onerror = () => setSse(false, '重连中…');
}

// ---------------------------------------------------------------- 头像 / 名片

function avatarNode(avatar, { size = 'sm', clickable = false, sender = null } = {}) {
  const a = avatar || { emoji: '👤', bg: 'linear-gradient(135deg,#cbd5e1,#94a3b8)' };
  const node = el('span', {
    class: `avatar ${size}${clickable ? ' clickable' : ''}`,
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
        text: isGuest ? '未验证访客' : sender.trust === 'device' ? '设备' : sender.trust === 'verified' ? '已验证账号' : 'Token',
      }),
    ])
  );
  card.appendChild(head);
  const info = sender.info || {};
  const rows = [
    ['身份', sender.id],
    ['首次出现', info.firstSeenAt ? new Date(info.firstSeenAt).toLocaleString('zh-CN', { hour12: false }) : '—'],
    ['最近活跃', info.lastActiveAt ? new Date(info.lastActiveAt).toLocaleString('zh-CN', { hour12: false }) : '—'],
    ['发送次数', info.sentCount != null ? String(info.sentCount) : '—'],
  ];
  for (const [k, v] of rows) {
    card.appendChild(el('div', { class: 'name-card-row' }, [el('span', { text: k }), el('span', { text: v })]));
  }
  if (isGuest && store.state.isAdmin) {
    const actions = el('div', { class: 'name-card-actions' });
    const block = el('button', { class: 'btn danger small', type: 'button', text: '阻止此人' });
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
        toast(err.message, 'error');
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
function mySenderId() {
  const me = store.state.me;
  if (!me) return '';
  if (me.actorKind === 'guest' && me.guestId) return `guest:${me.guestId}`;
  if (me.loginMode === 'device' && me.deviceId) return `device:${me.deviceId}`;
  if (me.username && !String(me.username).includes(':')) return `user:${me.username}`;
  return String(me.actor || '');
}

function senderOf(msg) {
  if (msg.sender) return msg.sender;
  const actor = String(msg.actor || 'system');
  return { id: actor, kind: actor.startsWith('device:') ? 'device' : 'user', name: actor.replace(/^[a-z]+:/, ''), avatar: null, trust: 'verified' };
}

// ---------------------------------------------------------------- 设备列表

function renderDevices() {
  const list = $('device-list');
  list.innerHTML = '';
  const devices = store.state.devices;
  if (!devices.length) {
    list.appendChild(el('div', { class: 'muted small-text pad', text: '还没有设备' }));
    return;
  }
  for (const dev of devices) {
    const isLocal = store.isLocalDevice(dev);
    const unread = store.unreadCount(dev.deviceId);
    const latest = store.latestMessage(dev.deviceId);
    const node = el('div', {
      class: `device-item${dev.deviceId === store.state.selectedDeviceId ? ' active' : ''}${dev.online ? '' : ' offline'}`,
      'data-id': dev.deviceId,
    });
    const title = el('div', { class: 'device-title' });
    title.append(avatarNode(dev.avatar));
    title.append(el('span', { class: `dot ${dev.online ? 'on' : 'off'}` }));
    title.append(el('span', { class: 'device-name', text: dev.label || dev.name || dev.deviceId }));
    if (isLocal) title.append(el('span', { class: 'pill local tiny', text: '本机' }));
    if (unread) title.append(el('span', { class: 'badge-unread', text: String(unread) }));
    node.appendChild(title);

    const sub = el('div', { class: 'device-sub muted small-text' });
    if (latest) {
      sub.textContent = summarize(latest);
    } else {
      sub.textContent = dev.online ? `${(dev.capabilities || []).join(' · ') || 'online'}` : '离线';
    }
    node.appendChild(sub);
    node.onclick = () => {
      store.selectDevice(dev.deviceId);
      loadMessages(dev.deviceId);
      renderAll();
    };
    list.appendChild(node);
  }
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
let modeSwitchEl = null;

function renderWorkspaceHead() {
  const dev = store.selectedDevice();
  $('no-device-hint').classList.toggle('hidden', !!dev);
  $('device-view').classList.toggle('hidden', !dev);
  if (!dev) return;

  $('cur-device-name').textContent = dev.label || dev.name || dev.deviceId;
  const headAvatar = $('cur-device-avatar');
  if (headAvatar) {
    const a = dev.avatar || { emoji: '💻', bg: '#e2e8f0' };
    headAvatar.textContent = a.emoji || '💻';
    headAvatar.style.background = a.bg || '#e2e8f0';
  }
  const badge = $('cur-device-badge');
  badge.textContent = dev.online ? '在线' : '离线';
  badge.className = `pill ${dev.online ? 'online' : 'offline'}`;

  const isLocal = store.isLocalDevice(dev);
  const manualLocal = dev.deviceId === store.state.localDeviceId;
  $('badge-local').classList.toggle('hidden', !isLocal);
  $('btn-mark-local').textContent = manualLocal ? '取消本机' : '设为本机';
  $('btn-mark-local').disabled = false;

  const meta = [
    dev.hostname ? `主机 ${dev.hostname}` : '',
    (dev.capabilities || []).length ? `能力 ${dev.capabilities.join('/')}` : '',
    dev.remoteIp ? `IP ${dev.remoteIp}` : '',
    dev.agentVer ? `agent ${dev.agentVer}` : '',
  ].filter(Boolean);
  $('cur-device-meta').textContent = meta.join(' · ');

  // 接单状态徽标
  const presenceBadge = $('cur-presence-badge');
  const presence = dev.online ? dev.presence || 'receive-only' : 'offline';
  presenceBadge.classList.remove('hidden');
  if (presence === 'available') {
    presenceBadge.textContent = '可执行';
    presenceBadge.className = 'pill presence-available';
  } else if (presence === 'offline') {
    presenceBadge.textContent = '离线';
    presenceBadge.className = 'pill offline';
  } else {
    presenceBadge.textContent = '仅收件';
    presenceBadge.className = 'pill presence-receive';
  }

  // 「允许远程执行」只有本机设备会话能开（管理员只能关）
  const isThisDeviceSession = store.state.me?.loginMode === 'device' && store.state.me?.deviceId === dev.deviceId;
  const canToggle = dev.online && (isThisDeviceSession || store.state.isAdmin);
  const presenceBtn = $('btn-presence');
  presenceBtn.classList.toggle('hidden', !canToggle);
  if (canToggle) {
    presenceBtn.textContent = presence === 'available' ? '关闭远程执行' : '允许远程执行';
    presenceBtn.disabled = presence === 'available' ? false : !isThisDeviceSession;
    presenceBtn.title =
      presence === 'available'
        ? '把本机切回「仅收件」'
        : isThisDeviceSession
          ? '允许其他电脑对本机执行命令（默认 120 分钟后自动关闭）'
          : '「允许远程执行」只能在这台机器自己的网页上开启';
  }

  const rm = $('btn-remove-device');
  rm.classList.toggle('hidden', dev.online);

  if (!viewSwitchEl) {
    viewSwitchEl = segmentedTabs(
      [
        { value: 'chat', label: '💬 聊天视图' },
        { value: 'list', label: '📋 列表视图' },
      ],
      store.state.viewMode,
      (v) => {
        store.setViewMode(v);
        renderViewSwitch();
      }
    );
    $('view-switch').appendChild(viewSwitchEl);
  }
  if (!modeSwitchEl) {
    const isGuest = store.state.me?.actorKind === 'guest';
    modeSwitchEl = segmentedTabs(
      isGuest
        ? [{ value: 'text', label: '文本' }]
        : [
            { value: 'text', label: '文本' },
            { value: 'powershell', label: 'PS' },
            { value: 'cmd', label: 'CMD' },
          ],
      store.state.execMode,
      (v) => {
        store.setComposerMode(v);
        renderComposerMode();
      },
      'segmented small'
    );
    $('mode-switch').appendChild(modeSwitchEl);
  }

  // 双端占用胶囊（防抖拉取，访客自动隐藏）
  scheduleDeviceStorageRefresh();
}

function renderViewSwitch() {
  if (!viewSwitchEl) return;
  for (const btn of viewSwitchEl.children) {
    btn.classList.toggle('active', btn.dataset.value === store.state.viewMode);
  }
  const chat = store.state.viewMode === 'chat';
  $('chat-view').classList.toggle('hidden', !chat);
  $('list-view').classList.toggle('hidden', chat);
  if (!chat) renderListView();
}

function renderComposerMode() {
  if (!modeSwitchEl) return;
  for (const btn of modeSwitchEl.children) {
    btn.classList.toggle('active', btn.dataset.value === store.state.execMode);
  }
  const isExec = store.state.execMode !== 'text';
  const dev = store.selectedDevice();
  const canExec =
    !dev || !dev.online || store.state.me?.actorKind === 'guest'
      ? false
      : (dev.presence || 'receive-only') === 'available';
  const blockedByPresence = isExec && dev && dev.online && !canExec;
  $('btn-composer-send').disabled = !!blockedByPresence;
  $('composer-timeout').classList.toggle('hidden', !isExec);
  // 只在一处决定提示语，避免被后面的默认文案覆盖
  $('composer-hint').textContent = blockedByPresence
    ? '本机当前为「仅收件」：可发文本/文件，执行命令需在那台机器的网页上打开「允许远程执行」'
    : isExec
      ? '命令发给被控端的 shell（Session 0 / SYSTEM）· Enter 执行 · 拖拽/Ctrl+V 发文件'
      : 'Enter 发送 · Shift+Enter 换行 · 拖拽 / Ctrl+V 粘贴文件';
  $('composer-text').placeholder = isExec
    ? store.state.execMode === 'cmd'
      ? '输入 cmd 命令，例如 hostname & whoami'
      : '输入 PowerShell 脚本，例如 Get-Service LocalLinkAgent'
    : '给这台机器发一条文本…';
  $('btn-composer-send').textContent = isExec ? '执行' : '发送';
}

// ---------------------------------------------------------------- 聊天时间线

function renderParticipants(messages) {
  const bar = $('participants');
  if (!bar) return;
  bar.innerHTML = '';
  const seen = new Map();
  for (const m of messages) {
    const s = senderOf(m);
    if (!s || !s.id || seen.has(s.id)) continue;
    seen.set(s.id, s);
  }
  if (!seen.size) return;
  bar.appendChild(el('span', { class: 'muted', text: '参与者' }));
  for (const s of [...seen.values()].slice(0, 12)) {
    const chip = el('span', { class: 'participant-chip' });
    chip.append(avatarNode(s.avatar, { clickable: true, sender: s }), el('span', { class: 'muted small-text', text: s.name || s.id }));
    bar.appendChild(chip);
  }
}

function renderTimeline() {
  const dev = store.selectedDevice();
  const box = $('timeline');
  if (!dev) return;
  const messages = store.state.messages.get(dev.deviceId) || [];
  renderParticipants(messages);
  box.innerHTML = '';
  if (!messages.length) {
    box.appendChild(
      el('div', { class: 'timeline-empty muted small-text' }, [
        el('div', { text: '还没有往来记录' }),
        el('div', { text: '发一条文本，或把文件拖进来；被控端主动上报的内容也会出现在这里。' }),
      ])
    );
    return;
  }
  for (const msg of messages) box.appendChild(renderMessage(msg));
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
    toast(err.message, 'error');
  }
}

function renderMessage(msg) {
  const dev = store.selectedDevice();
  const deletable = canDeleteMessage(msg);
  if (msg.kind === 'exec') {
    // 命令卡片按整行左对齐（居中会显得漂浮、和气泡对不齐）
    const wrap = el('div', { class: 'tl-row exec-row' });
    const sender = senderOf(msg);
    const head = el('div', { class: 'exec-owner' });
    head.append(
      avatarNode(sender.avatar, { size: 'sm', clickable: true, sender }),
      el('span', { class: 'muted small-text', text: `${sender.name || '匿名'} 执行` })
    );
    wrap.appendChild(head);
    wrap.appendChild(
      renderExecCard(msg, {
        onRerun: (p) => runExec(p.script, p.shell, p.timeoutMs, p.workDir),
        onDelete: deletable
          ? (m) => {
              if (window.confirm('删除这条命令记录？')) deleteMessageRecord(m);
            }
          : null,
      })
    );
    return wrap;
  }
  if (msg.kind === 'file') {
    const sender = senderOf(msg);
    const outbound = sender.id === mySenderId();
    const wrap = el('div', { class: `tl-row ${outbound ? 'right' : 'left'}` });
    const holder = el('div', { class: 'bubble-wrap' });
    holder.appendChild(avatarNode(sender.avatar, { clickable: true, sender }));
    holder.appendChild(
      renderFileCard(msg, {
        onSave: (d) => saveInboundFile(d),
        onDelete: deletable ? (m) => openFileDeleteModal(m) : null,
      })
    );
    wrap.appendChild(holder);
    return wrap;
  }
  // text：右侧＝我发的，左侧＝别人/设备发来的（不能用 direction，那是相对设备而言的）
  const sender = senderOf(msg);
  const outbound = sender.id === mySenderId() || (msg.direction === 'outbound' && sender.trust === 'system');
  const wrap = el('div', { class: `tl-row ${outbound ? 'right' : 'left'}` });
  const holder = el('div', { class: 'bubble-wrap' });
  holder.appendChild(avatarNode(sender.avatar, { clickable: true, sender }));
  const bubble = el('div', { class: `bubble ${outbound ? 'out' : 'in'}` });
  const sname = el('div', { class: 'bubble-sender' });
  sname.append(
    el('span', { class: 'name', text: sender.name || '匿名' }),
    el('span', {
      text: sender.trust === 'guest' ? '访客' : sender.trust === 'device' ? '设备' : '账号',
    })
  );
  bubble.appendChild(sname);
  bubble.appendChild(el('div', { class: 'bubble-text', text: msg.data?.text || '' }));
  const foot = el('div', { class: 'bubble-foot muted small-text' });
  foot.append(el('span', { text: fmtTime(msg.ts) }), el('span', { text: msg.actor || '' }));
  const copy = el('button', { class: 'icon-btn tiny', type: 'button', title: '复制文本', text: '⧉' });
  copy.onclick = async () => toast((await copyText(msg.data?.text || '')) ? '已复制' : '复制失败', 'info');
  foot.appendChild(copy);
  if (deletable) {
    const del = el('button', { class: 'icon-btn tiny', type: 'button', title: '删除这条消息', text: '🗑' });
    del.onclick = () => deleteMessageRecord(msg);
    foot.appendChild(del);
  }
  bubble.appendChild(foot);
  holder.appendChild(bubble);
  wrap.appendChild(holder);
  void dev;
  return wrap;
}

function scrollTimelineToBottom() {
  const box = $('timeline');
  if (box) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------- 发送

async function sendComposer() {
  const dev = store.selectedDevice();
  if (!dev) return toast('请先选择设备', 'error');
  const text = $('composer-text').value;
  if (!text.trim()) return;
  if (store.state.execMode === 'text') {
    try {
      await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/text`, {
        method: 'POST',
        body: JSON.stringify({ text, target: 'inbox' }),
      });
      $('composer-text').value = '';
      autoGrow();
    } catch (err) {
      toast(err.message, 'error');
    }
  } else {
    await runExec(text, store.state.execMode, Number($('composer-timeout').value) || 30000, store.state.composerSettings.workDir);
    $('composer-text').value = '';
    autoGrow();
  }
}

async function runExec(script, shell = 'cmd', timeoutMs = 30000, workDir = '') {
  const dev = store.selectedDevice();
  if (!dev) return toast('请先选择设备', 'error');
  if (!(dev.capabilities || []).includes('exec')) {
    return toast('这台设备未开启执行器（安装时未勾选）', 'error');
  }
  if (!script.trim()) return;
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/exec`, {
      method: 'POST',
      body: JSON.stringify({ shell, script, timeoutMs, workDir }),
    });
  } catch (err) {
    toast(err.message, 'error');
  }
}

function autoGrow() {
  const ta = $('composer-text');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
}

/** 上传文件（两段进度：→ 服务端暂存，→ 被控端拉取；进度由 SSE transfer.update 驱动） */
function uploadFile(file, destPath) {
  const dev = store.selectedDevice();
  if (!dev) return Promise.reject(new Error('请先选择设备'));
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/devices/${encodeURIComponent(dev.deviceId)}/upload`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Dest-Path', encodeURIComponent(destPath || file.name));
    xhr.setRequestHeader('X-Conflict', store.state.composerSettings.conflict);
    xhr.onload = () => {
      let json = null;
      try {
        json = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && json?.ok) resolve(json);
      else reject(new Error(json?.msg || `上传失败 HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('上传失败（网络错误）'));
    xhr.send(file);
  });
}

async function sendFiles(files, destDir = '') {
  const dev = store.selectedDevice();
  if (!dev) return toast('请先选择设备', 'error');
  for (const file of files) {
    const dest = destDir ? joinRemote(destDir, file.name) : file.name;
    try {
      await uploadFile(file, dest);
    } catch (err) {
      toast(`${file.name}: ${err.message}`, 'error');
    }
  }
}

function joinRemote(dir, name) {
  if (!dir) return name;
  const sep = dir.includes('\\') || /^[A-Za-z]:/.test(dir) ? '\\' : '/';
  return dir.endsWith('\\') || dir.endsWith('/') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

async function saveInboundFile(d) {
  try {
    const res = await fetch(`/api/transfers/${encodeURIComponent(d.transferId)}/file`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: d.filename || 'download.bin' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    toast(`保存失败: ${err.message}`, 'error');
  }
}

async function saveTransfer(t) {
  await saveInboundFile({ transferId: t.transferId, filename: t.filename });
}

// ---------------------------------------------------------------- 列表视图

function renderListView() {
  const dev = store.selectedDevice();
  if (!dev) return;
  renderExecHistory(dev);
  renderTransferList(dev);
}

function renderExecHistory(dev) {
  const box = $('exec-history');
  if (!box) return;
  const messages = (store.state.messages.get(dev.deviceId) || []).filter((m) => m.kind === 'exec');
  box.innerHTML = '';
  $('exec-count').textContent = messages.length ? `${messages.length} 条` : '';
  if (!messages.length) {
    box.appendChild(el('div', { class: 'muted small-text', text: '暂无命令记录' }));
    return;
  }
  for (const msg of [...messages].reverse()) {
    box.appendChild(renderExecCard(msg, { onRerun: (p) => runExec(p.script, p.shell, p.timeoutMs, p.workDir), compact: true }));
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
    box.appendChild(el('div', { class: 'muted small-text', text: '暂无传输记录' }));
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
  const qs = new URLSearchParams();
  if (path) qs.set('path', path);
  if (pattern) qs.set('pattern', pattern);
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/files?${qs.toString()}`);
    store.state.browsePath = data.data?.resolvedPath || path || '';
    store.state.browsePattern = pattern || '';
    store.state.files = data.data?.entries || [];
    renderBrowse();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderBrowse() {
  const tbody = $('file-list-body');
  const crumbs = $('browse-crumbs');
  if (!tbody) return;
  const path = store.state.browsePath;
  crumbs.innerHTML = '';
  const rootItem = el('button', { class: 'crumb', type: 'button', text: '收件箱' });
  rootItem.onclick = () => browse('', store.state.browsePattern);
  crumbs.append(rootItem);
  if (path) crumbs.append(el('span', { class: 'muted small-text', text: `› ${path}` }));
  const refresh = el('button', { class: 'crumb ghost', type: 'button', text: '↻' });
  refresh.onclick = () => browse(path, store.state.browsePattern);
  crumbs.append(refresh);
  crumbs.append(el('span', { class: 'muted small-text', text: '拖入文件可上传到当前目录' }));

  tbody.innerHTML = '';
  const files = store.state.files;
  if (!files.length) {
    const tr = el('tr');
    tr.appendChild(el('td', { colspan: '4', class: 'muted center small-text', text: '目录为空' }));
    tbody.appendChild(tr);
    return;
  }
  for (const f of files) {
    const tr = el('tr');
    tr.appendChild(el('td', { text: `${f.isDir ? '📁' : '📄'} ${f.name}` }));
    tr.appendChild(el('td', { class: 'muted small-text', text: f.isDir ? '<DIR>' : fmtBytes(f.size) }));
    tr.appendChild(el('td', { class: 'muted small-text', text: new Date(f.mtime || f.modifiedAt || Date.now()).toLocaleString('zh-CN', { hour12: false }) }));
    const td = el('td', { class: 'actions-cell' });
    if (f.isDir) {
      const open = el('button', { class: 'btn ghost small', type: 'button', text: '打开' });
      open.onclick = () => browse(joinRemote(path, f.name), store.state.browsePattern);
      td.appendChild(open);
    } else {
      const dl = el('button', { class: 'btn ghost small', type: 'button', text: '下载' });
      dl.onclick = async () => {
        try {
          await api(`/api/devices/${encodeURIComponent(store.selectedDevice().deviceId)}/download`, {
            method: 'POST',
            body: JSON.stringify({ srcPath: joinRemote(path, f.name) }),
          });
          toast('已开始回传，完成后在「传输记录」保存', 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      td.appendChild(dl);
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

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
  const pillBtn = $('btn-device-storage');
  const clearBtn = $('btn-clear-device');
  const dev = store.selectedDevice();
  const isGuest = store.state.me?.actorKind === 'guest';
  if (!dev || isGuest || !pillBtn) {
    if (pillBtn) pillBtn.classList.add('hidden');
    if (clearBtn) clearBtn.classList.add('hidden');
    return;
  }
  pillBtn.classList.remove('hidden');
  if (clearBtn) clearBtn.classList.toggle('hidden', !store.state.isAdmin);
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/storage`);
    store.state.deviceStorage = { deviceId: dev.deviceId, ...data };
    const s = data.server || {};
    const serverBytes = (s.messageBytes || 0) + (s.stagingBytes || 0);
    const a = data.agent || {};
    pillBtn.textContent = a.available
      ? `💾 本机 ${fmtBytes(a.totalBytes || 0)} · 服务端 ${fmtBytes(serverBytes)}`
      : `💾 服务端 ${fmtBytes(serverBytes)}（本机离线）`;
    renderDeviceStorageModal(store.state.deviceStorage);
  } catch {
    pillBtn.textContent = '💾 占用未知';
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
    bar.textContent = `🖥️ 服务端占用 ${fmtBytes(data.totalInteractiveBytes || 0)} · 余 ${fmtBytes(data.disk?.freeBytes || 0)}`;
    renderServerStorageModal(data);
  } catch {
    bar.classList.add('hidden');
  }
}

// —— 本设备存储胶囊 / 清理弹窗 ——
$('btn-device-storage').onclick = async () => {
  $('device-storage-overlay').classList.remove('hidden');
  await refreshDeviceStorage({ force: true });
};
$('btn-device-storage-close').onclick = () => $('device-storage-overlay').classList.add('hidden');
$('btn-device-storage-refresh').onclick = () => refreshDeviceStorage({ force: true });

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
    toast(err.message, 'error');
  }
};

// 「执行清理」：清空聊天记录 / 释放暂存 / 清理 guests / 清空 inbox（分步组合）
$('btn-device-storage-clean').onclick = async () => {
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
    toast(err.message, 'error');
  }
};

// —— 服务端全局占用指示条 / 概览弹窗 ——
$('server-storage-bar').onclick = async () => {
  $('server-storage-overlay').classList.remove('hidden');
  await refreshServerStorage({ force: true });
};
$('btn-server-storage-close').onclick = () => $('server-storage-overlay').classList.add('hidden');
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
    toast(err.message, 'error');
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
  $('file-delete-overlay').classList.remove('hidden');
}
const closeFileDeleteModal = () => {
  $('file-delete-overlay').classList.add('hidden');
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

// ---------------------------------------------------------------- 本机接入横幅（一键接入 / 暂停 / 恢复 / 移除）

function renderEnrollBanner() {
  const banner = $('enroll-banner');
  if (!banner) return;

  // 本机设备：① loopback 自证 ② 设备列表里被判为本机的那台（localIps/手动标记）
  const selected = store.selectedDevice();
  const dev =
    (store.state.loopbackDeviceId && store.deviceById(store.state.loopbackDeviceId)) ||
    store.detectLocalDevice() ||
    (selected && store.isLocalDevice(selected) ? selected : null);
  const isDeviceSession = store.state.me?.loginMode === 'device';
  const agentPresent = !!store.state.agentPresent || !!store.state.loopbackDeviceId;
  const show = (btn, on) => $(btn).classList.toggle('hidden', !on);

  $('enroll-avatar').textContent = '';

  if (agentPresent && dev) {
    banner.classList.remove('hidden');
    const avatar = dev.avatar || { emoji: '💻', bg: '#e2e8f0' };
    const el = $('enroll-avatar');
    el.textContent = avatar.emoji;
    el.style.background = avatar.bg || '#e2e8f0';
    const presence = dev.presence || 'receive-only';
    $('enroll-text').textContent =
      presence === 'paused'
        ? `已接入：${dev.label || dev.name} · 已暂停（不接收任何内容）`
        : `已接入：${dev.label || dev.name} · ${presence === 'available' ? '可执行' : '仅收件'}`;
    show('btn-enroll', false);
    show('btn-enroll-later', false);
    const canManage = isDeviceSession || store.state.isAdmin;
    show('btn-lifecycle-pause', canManage && presence !== 'paused');
    show('btn-lifecycle-resume', canManage && presence === 'paused');
    show('btn-lifecycle-uninstall', canManage);
    return;
  }

  if (!agentPresent) {
    banner.classList.remove('hidden');
    $('enroll-text').textContent = '本机尚未接入 LocalLink';
    show('btn-enroll', true);
    show('btn-enroll-later', true);
    show('btn-lifecycle-pause', false);
    show('btn-lifecycle-resume', false);
    show('btn-lifecycle-uninstall', false);
    return;
  }

  // 装了组件但服务端查不到这台设备（被移除/换了服务器）→ 提示重新登记
  if (agentPresent && !dev) {
    banner.classList.remove('hidden');
    $('enroll-text').textContent = '本机已安装组件，但服务端没有登记这台设备（可能被移除或换了服务器）';
    show('btn-enroll', true);
    show('btn-enroll-later', true);
    show('btn-lifecycle-pause', false);
    show('btn-lifecycle-resume', false);
    show('btn-lifecycle-uninstall', false);
    return;
  }

  banner.classList.add('hidden');
}

let enrollDismissed = false;

$('btn-enroll').onclick = async () => {
  const btn = $('btn-enroll');
  btn.disabled = true;
  btn.textContent = '生成中…';
  try {
    const data = await api('/api/devices/self-enroll', { method: 'POST', body: JSON.stringify({}) });
    store.state.provision = { deviceId: data.deviceId, label: data.label };
    const link = document.createElement('a');
    link.href = data.cmdDownloadUrl;
    link.download = '';
    document.body.appendChild(link);
    link.click();
    link.remove();
    $('enroll-text').textContent = `已生成安装包「${data.label}」· 下载后双击运行（会弹一次 UAC）`;
    toast('已下载安装包，双击运行即可上线', 'info');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '⚡ 一键接入';
  }
};

$('btn-enroll-later').onclick = () => {
  enrollDismissed = true;
  $('enroll-banner').classList.add('hidden');
  toast('可以只发消息；需要被远程操作时再点「一键接入」', 'info');
};

const lifecycle = async (action) => {
  const deviceId = store.state.loopbackDeviceId || store.state.me?.deviceId;
  if (!deviceId) return;
  if (action === 'uninstall' && !window.confirm('彻底移除本机组件？将停止服务并删除安装目录，需要一次 UAC 确认。')) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceId)}/lifecycle`, {
      method: 'POST',
      body: JSON.stringify({ action, keepLogs: true }),
    });
    if (action === 'uninstall') {
      toast('已发起移除，3 秒后停止服务并删除目录', 'info');
      store.state.agentPresent = false;
      store.state.loopbackDeviceId = '';
      setTimeout(() => location.reload(), 4000);
      return;
    }
    const dev = store.deviceById(deviceId);
    if (dev) store.upsertDevice({ ...dev, presence: data.presence });
    renderEnrollBanner();
    renderWorkspaceHead();
    toast(action === 'pause' ? '已暂停接入（不接收任何内容）' : '已恢复（可接收文本/文件）', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
};

$('btn-lifecycle-pause').onclick = () => lifecycle('pause');
$('btn-lifecycle-resume').onclick = () => lifecycle('resume');
$('btn-lifecycle-uninstall').onclick = () => lifecycle('uninstall');
void enrollDismissed;

// ---------------------------------------------------------------- 侧栏 Skill 引导

const guideBody = createInstallGuide({ api, refreshTokens });
$('install-guide').appendChild(guideBody);

function renderGuideState() {
  $('layout').classList.toggle('guide-collapsed', !store.state.guideOpen);
  $('btn-toggle-guide').classList.toggle('active', store.state.guideOpen);
}
$('btn-toggle-guide').onclick = () => store.setGuideOpen(!store.state.guideOpen);
$('btn-guide-collapse').onclick = () => store.setGuideOpen(false);
store.on('guide', renderGuideState);

// ---------------------------------------------------------------- 交互绑定

$('btn-refresh-devices').onclick = () => refreshDevices().then(renderDevices).catch((e) => toast(e.message, 'error'));

$('btn-presence').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  const target = (dev.presence || 'receive-only') === 'available' ? 'receive-only' : 'available';
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/presence`, {
      method: 'POST',
      body: JSON.stringify({ mode: target, ttlMinutes: 120 }),
    });
    store.upsertDevice({ ...dev, presence: data.presence, presenceExpiresAt: data.expiresAt });
    renderWorkspaceHead();
    renderDevices();
    toast(
      data.presence === 'available'
        ? '已允许远程执行（120 分钟后自动关闭）'
        : '已切换为仅收件模式（仍可收文本/文件）',
      'info'
    );
  } catch (err) {
    toast(err.message, 'error');
  }
};

$('btn-rename-device').onclick = async () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  try {
    const data = await api(`/api/devices/${encodeURIComponent(dev.deviceId)}/label`, {
      method: 'POST',
      body: JSON.stringify({ action: 'random' }),
    });
    store.upsertDevice({ ...dev, label: data.label });
    renderDevices();
    renderWorkspaceHead();
    toast(`已改名为「${data.label}」`, 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
};

$('btn-mark-local').onclick = () => {
  const dev = store.selectedDevice();
  if (!dev) return;
  const isLocal = dev.deviceId === store.state.localDeviceId;
  store.setLocalDevice(isLocal ? '' : dev.deviceId);
  renderDevices();
  renderWorkspaceHead();
  toast(isLocal ? '已取消本机标记' : `已将 ${dev.label} 标记为本机`, 'info');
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
    toast(err.message, 'error');
  }
};

$('btn-composer-send').onclick = sendComposer;

$('composer-text').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    sendComposer();
  }
});
$('composer-text').addEventListener('input', autoGrow);

$('btn-composer-file').onclick = () => $('composer-file').click();
$('composer-file').onchange = () => {
  const files = Array.from($('composer-file').files || []);
  if (files.length) sendFiles(files, store.state.composerSettings.destPath);
  $('composer-file').value = '';
};

$('btn-composer-settings').onclick = () => $('composer-settings').classList.toggle('hidden');
$('send-dest').onchange = () => {
  store.state.composerSettings.destPath = $('send-dest').value.trim();
};
$('send-conflict').onchange = () => {
  store.state.composerSettings.conflict = $('send-conflict').value;
};
$('send-workdir').onchange = () => {
  store.state.composerSettings.workDir = $('send-workdir').value.trim();
};

$('btn-browse').onclick = () => browse(store.state.browsePath, $('browse-pattern').value.trim());
$('browse-pattern').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') browse(store.state.browsePath, $('browse-pattern').value.trim());
});

// 全区拖拽 / 粘贴
bindDropAndPaste($('chat-view'), (files) => sendFiles(files, store.state.composerSettings.destPath));
bindDropAndPaste($('browse-drop'), (files) => sendFiles(files, store.state.browsePath));

// ---------------------------------------------------------------- 渲染汇总

function renderAll() {
  renderDevices();
  renderWorkspaceHead();
  renderEnrollBanner();
  renderViewSwitch();
  renderComposerMode();
  renderTimeline();
  renderListView();
  renderGuideState();
}

store.on('devices', () => {
  renderDevices();
  renderEnrollBanner();
});
store.on('selected', () => {
  renderWorkspaceHead();
  renderTimeline();
  renderListView();
});
store.on('messages', () => {
  renderDevices();
});
store.on('view', () => {
  renderViewSwitch();
});
store.on('composer', renderComposerMode);
store.on('transfers', () => renderListView());

boot();
