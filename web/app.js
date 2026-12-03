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
    const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
    store.state.registrationOpen = !!me.registrationOpen;
    store.state.bootstrap = !!me.bootstrap;
    if (me.rememberTtlDays) $('remember-label').textContent = `记住我（${me.rememberTtlDays} 天免登录）`;
    if (!me.authenticated) {
      showLogin(me.bootstrap ? 'register' : 'login');
      return;
    }
    onLoggedIn(me);
  } catch {
    showLogin();
  }
}

async function onLoggedIn(me) {
  store.state.me = me;
  store.state.isAdmin = (me.scopes || []).includes('admin');
  store.state.registrationOpen = !!me.registrationOpen;
  store.state.bootstrap = !!me.bootstrap;
  if (me.username) localStorage.setItem(LS_LAST_USER, me.username);
  store.state.clientIp = me.clientIp || '';
  $('actor-label').textContent = me.username || me.actor || '';
  $('client-ip').textContent = me.clientIp ? `出口 IP: ${me.clientIp}` : '';
  document.querySelectorAll('.admin-only').forEach((n) => n.classList.toggle('hidden', !store.state.isAdmin));
  hideLogin();
  await Promise.all([refreshDevices(), store.state.isAdmin ? refreshTokens() : Promise.resolve()]);
  connectSse();
  renderAll();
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
    const data = await api('/api/auth/invite');
    $('acc-invite-code').textContent = data.inviteCode || '（未生成，注册向所有人关闭）';
    $('acc-open-registration').checked = !!data.openRegistration;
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
$('btn-account').onclick = () => {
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
  $('device-view').classList.add('hidden');
  $('no-device-hint').classList.remove('hidden');
  $('recovery-overlay').classList.add('hidden');
  $('account-overlay').classList.add('hidden');
  $('provision-overlay').classList.add('hidden');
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
  es.addEventListener('transfer.update', (ev) => {
    store.upsertTransfer(JSON.parse(ev.data));
    renderListView();
  });
  es.addEventListener('setup.progress', (ev) => {
    const { deviceId, step } = JSON.parse(ev.data);
    if (deviceId !== store.state.provision.deviceId) return;
    markProvisionStep(step);
  });
  es.onerror = () => setSse(false, '重连中…');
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
    title.append(el('span', { class: `dot ${dev.online ? 'on' : 'off'}` }));
    title.append(el('span', { class: 'device-name', text: dev.label || dev.deviceId }));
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

  $('cur-device-name').textContent = dev.label || dev.deviceId;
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
    modeSwitchEl = segmentedTabs(
      [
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
  $('composer-timeout').classList.toggle('hidden', !isExec);
  $('composer-hint').textContent = isExec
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

function renderTimeline() {
  const dev = store.selectedDevice();
  const box = $('timeline');
  if (!dev) return;
  const messages = store.state.messages.get(dev.deviceId) || [];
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

function renderMessage(msg) {
  const dev = store.selectedDevice();
  if (msg.kind === 'exec') {
    const wrap = el('div', { class: 'tl-row center' });
    wrap.appendChild(
      renderExecCard(msg, {
        onRerun: (p) => runExec(p.script, p.shell, p.timeoutMs, p.workDir),
      })
    );
    return wrap;
  }
  if (msg.kind === 'file') {
    const outbound = (msg.data?.transferDirection || 'upload') === 'upload';
    const wrap = el('div', { class: `tl-row ${outbound ? 'right' : 'left'}` });
    wrap.appendChild(
      renderFileCard(msg, {
        onSave: (d) => saveInboundFile(d),
      })
    );
    return wrap;
  }
  // text
  const outbound = msg.direction === 'outbound';
  const wrap = el('div', { class: `tl-row ${outbound ? 'right' : 'left'}` });
  const bubble = el('div', { class: `bubble ${outbound ? 'out' : 'in'}` });
  bubble.appendChild(el('div', { class: 'bubble-text', text: msg.data?.text || '' }));
  const foot = el('div', { class: 'bubble-foot muted small-text' });
  foot.append(el('span', { text: fmtTime(msg.ts) }), el('span', { text: msg.actor || '' }));
  const copy = el('button', { class: 'icon-btn tiny', type: 'button', title: '复制文本', text: '⧉' });
  copy.onclick = async () => toast((await copyText(msg.data?.text || '')) ? '已复制' : '复制失败', 'info');
  foot.appendChild(copy);
  bubble.appendChild(foot);
  wrap.appendChild(bubble);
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

// ---------------------------------------------------------------- 新增设备弹窗

function markProvisionStep(step) {
  const order = ['downloaded_cmd', 'fetched_ps1', 'downloaded_agent', 'opened_page', 'online'];
  const map = { opened_page: 1, downloaded_cmd: 1, fetched_ps1: 2, downloaded_agent: 2, online: 3 };
  const level = map[step] ?? (order.includes(step) ? 1 : 0);
  const items = [...$('prov-stepbar').children];
  items.forEach((li, i) => li.classList.toggle('done', i < level));
  const status = $('prov-live-status');
  if (step === 'online') {
    status.textContent = '✅ 已上线';
    status.className = 'status-box done';
  } else if (step === 'downloaded_agent') {
    status.textContent = '⏳ 已下载 Agent，等待握手…';
  } else if (step === 'fetched_ps1') {
    status.textContent = '⏳ 正在下载安装脚本…';
  }
}

$('btn-provision').onclick = () => {
  store.state.provision.deviceId = null;
  $('provision-overlay').classList.remove('hidden');
  $('prov-step-input').classList.remove('hidden');
  $('prov-step-ready').classList.add('hidden');
  [...$('prov-stepbar').children].forEach((li) => li.classList.remove('done'));
  $('prov-live-status').textContent = '⏳ 等待设备上线…';
  $('prov-live-status').className = 'status-box waiting';
};

$('btn-prov-close').onclick = () => $('provision-overlay').classList.add('hidden');

$('btn-prov-generate').onclick = async () => {
  const label = $('prov-label').value.trim() || 'Lab-PC-01';
  const installBaseDir = $('prov-base-dir').value.trim() || 'C:\\primary\\project\\locallink';
  const execEnabled = $('prov-exec-enabled').checked;
  try {
    const data = await api('/api/devices/provision', {
      method: 'POST',
      body: JSON.stringify({ label, installBaseDir, execEnabled }),
    });
    store.state.provision = { deviceId: data.deviceId, label: data.label };
    $('prov-cmd-link').href = data.cmdDownloadUrl;
    $('prov-zip-link').href = data.zipDownloadUrl;
    $('prov-ps-cmd').value = data.psOneLiner;
    $('btn-copy-page-url').onclick = async () => {
      const abs = new URL(data.installPageUrl, location.origin).toString();
      toast((await copyText(abs)) ? '安装页链接已复制' : '复制失败', 'info');
    };
    $('btn-copy-ps').onclick = async () => {
      toast((await copyText(data.psOneLiner)) ? 'PowerShell 命令已复制' : '复制失败', 'info');
    };
    $('prov-step-input').classList.add('hidden');
    $('prov-step-ready').classList.remove('hidden');
    markProvisionStep('opened_page');
  } catch (err) {
    toast(err.message, 'error');
  }
};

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
  renderViewSwitch();
  renderComposerMode();
  renderTimeline();
  renderListView();
  renderGuideState();
}

store.on('devices', renderDevices);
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
