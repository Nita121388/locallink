/**
 * 统一状态（零依赖、无框架）
 *
 * 只暴露最小 API：state + on/emit + 领域方法。
 * 视图（app.js）订阅事件后整块重渲染，避免手写细粒度 diff。
 */

const LS_VIEW_MODE = 'locallink_view_mode';
const LS_GUIDE_OPEN = 'locallink_guide_open';
const LS_READ_TS = 'locallink_read_ts';
const LS_HIDE_SELF = 'locallink_hide_self';
// 批量消息聚合（任务 12-10-ui-batch-groups）：默认开启；「始终展开」仅影响组卡初始形态
const LS_GROUP_MSGS = 'locallink_group_msgs';
const LS_GROUP_ALWAYS_EXPAND = 'locallink_group_always_expand';

const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event)?.delete(fn);
}

export function emit(event, payload) {
  for (const fn of listeners.get(event) || []) {
    try {
      fn(payload);
    } catch (err) {
      console.error(`[store] listener error on ${event}`, err);
    }
  }
}

const readTsMap = (() => {
  try {
    return JSON.parse(localStorage.getItem(LS_READ_TS) || '{}') || {};
  } catch {
    return {};
  }
})();

export const state = {
  me: null,
  clientIp: '',
  isAdmin: false,
  devices: [],
  selectedDeviceId: null,
  loopbackDeviceId: '', // 同机 agent 通过 127.0.0.1 自证（唯一、自动的本机识别依据）
  agentPresent: false,
  agentIdentity: null,
  // 本机 agent 自证清单（每个加入过的设备网一条，含 profile/baseUrl）：
  // 「设备网」入口的唯一成员证据，v2.joinedNets() 只读这份
  localAgents: [],
  deviceLogin: false,
  viewMode: localStorage.getItem(LS_VIEW_MODE) || 'chat',
  // 只读模式（切到本机缓存环境时）：输入区置灰，不可发送
  readonly: false,
  envId: 'personal',
  guideOpen: localStorage.getItem(LS_GUIDE_OPEN) !== '0',
  messages: new Map(), // deviceId -> message[]
  transfers: new Map(), // transferId -> transfer
  readTs: readTsMap, // deviceId -> 已读时间戳
  tokens: [],
  myTokens: [], // 当前设备自己名下的 CLI/AI 凭证（非主人也能看自己的）
  tokenRequests: [], // 待我审批的凭证申请（主人）
  myTokenRequests: [], // 我自己提交、还在等审批的申请
  isOwner: false, // 与 v2.isOwner 对齐（个人模式下已审批设备也算 owner）
  canManageTokens: false, // 带 👑 的管理员：能看全局凭证台账、能批别人的申请
  skill: null, // 最近一次创建的 { token, skillSetupToken, psOneLiner, shOneLiner, zipDownloadUrl, expiresAt }
  browsePath: '',
  browsePattern: '',
  files: [],
  deviceStorage: null, // 当前设备的双端存储占用（/api/devices/:id/storage）
  serverStorage: null, // 服务端全局交互数据占用（/api/storage/stats）
  execMode: 'text', // text | file | powershell | cmd
  composerSettings: { destPath: '', conflict: 'rename', workDir: '' },
  pendingFiles: [], // 文件模式下待发送的文件
  hideSelf: localStorage.getItem(LS_HIDE_SELF) === '1', // 在左侧列表隐藏「本机」
  groupMessages: localStorage.getItem(LS_GROUP_MSGS) !== '0', // 连续命令/文件/图片折叠成组
  groupAlwaysExpand: localStorage.getItem(LS_GROUP_ALWAYS_EXPAND) === '1', // 分组默认展开（不折叠九宫格/组头）
  provision: { deviceId: null, label: '' },
};

// ---------------------------------------------------------------- 设备

export function deviceById(deviceId) {
  return state.devices.find((d) => d.deviceId === deviceId) || null;
}

export function selectedDevice() {
  return deviceById(state.selectedDeviceId);
}

const byLocalThenOnline = (a, b) => {
  const aLocal = a.deviceId === state.loopbackDeviceId ? 0 : 1;
  const bLocal = b.deviceId === state.loopbackDeviceId ? 0 : 1;
  if (aLocal !== bLocal) return aLocal - bLocal;
  if (!!a.online !== !!b.online) return a.online ? -1 : 1;
  return String(a.label || a.deviceId).localeCompare(String(b.label || b.deviceId), 'zh-CN');
};

export function setDevices(devices) {
  state.devices = [...devices].sort(byLocalThenOnline);
  if (!state.selectedDeviceId && state.devices.length) {
    const preferred = detectLocalDevice() || state.devices.find((d) => d.online) || state.devices[0];
    state.selectedDeviceId = preferred.deviceId;
  }
  if (state.selectedDeviceId && !state.devices.some((d) => d.deviceId === state.selectedDeviceId)) {
    state.selectedDeviceId = state.devices[0]?.deviceId || null;
  }
  emit('devices');
}

export function upsertDevice(device) {
  const idx = state.devices.findIndex((d) => d.deviceId === device.deviceId);
  if (idx >= 0) state.devices[idx] = { ...state.devices[idx], ...device };
  else state.devices.push(device);
  state.devices.sort(byLocalThenOnline);
  emit('devices');
}

export function removeDevice(deviceId) {
  state.devices = state.devices.filter((d) => d.deviceId !== deviceId);
  state.messages.delete(deviceId);
  if (state.selectedDeviceId === deviceId) state.selectedDeviceId = state.devices[0]?.deviceId || null;
  emit('devices');
  emit('selected');
}

/**
 * 是否判定为「本机」：同机 Agent 通过 127.0.0.1 自证（loopbackDeviceId）。
 * 已彻底去掉手动认领与 IP 猜测（内网 SNAT 下 IP 不可信）。
 */
export function isLocalDevice(dev) {
  if (!dev) return false;
  return !!state.loopbackDeviceId && dev.deviceId === state.loopbackDeviceId;
}

/**
 * 弱证据「本机」：当前会话就绑在这台设备上（loginMode==='device'），但同机 Agent 没自证。
 * 典型场景：本机装过组件、但 Agent 现在没跑（或被指到了别的服务器）——此时列表里
 * 依然应该指出「这台就是你正在用的电脑」，否则用户会去别处找自己。
 * 与 isLocalDevice 的区别：不能据此推断「它一定能收发」，所以 UI 上要和强证据区分开。
 */
export function isSessionDevice(dev) {
  if (!dev) return false;
  const me = state.me;
  return !!me && me.loginMode === 'device' && !!me.deviceId && dev.deviceId === me.deviceId;
}

/** 任一证据成立即视为「我这台机器」：强证据优先，弱证据兜底（列表标识/隐藏本机用它） */
export function isSelfDevice(dev) {
  return isLocalDevice(dev) || isSessionDevice(dev);
}

/** 自动识别本机：只认 127.0.0.1 Agent 自证，命中即返回设备记录 */
export function detectLocalDevice() {
  if (!state.loopbackDeviceId) return null;
  return deviceById(state.loopbackDeviceId);
}

export function selectDevice(deviceId) {
  if (!deviceId || state.selectedDeviceId === deviceId) return;
  state.selectedDeviceId = deviceId;
  markRead(deviceId);
  emit('selected');
}

export function setViewMode(mode) {
  state.viewMode = mode;
  localStorage.setItem(LS_VIEW_MODE, mode);
  emit('view');
}

export function setGuideOpen(open) {
  state.guideOpen = open;
  localStorage.setItem(LS_GUIDE_OPEN, open ? '1' : '0');
  emit('guide');
}

// ---------------------------------------------------------------- 消息

export function setMessages(deviceId, messages) {
  state.messages.set(deviceId, messages);
  emit('messages', deviceId);
}

export function upsertMessage(msg) {
  if (!msg || !msg.deviceId) return;
  const list = state.messages.get(msg.deviceId) || [];
  const idx = list.findIndex((m) => m.msgId === msg.msgId);
  if (idx >= 0) list[idx] = { ...list[idx], ...msg, data: { ...list[idx].data, ...(msg.data || {}) } };
  else list.push(msg);
  list.sort((a, b) => a.ts - b.ts);
  if (list.length > 500) list.splice(0, list.length - 500);
  state.messages.set(msg.deviceId, list);
  if (msg.direction === 'inbound' && state.selectedDeviceId !== msg.deviceId) markUnread(msg.deviceId, msg.ts);
  emit('messages', msg.deviceId);
}

export function removeMessage(deviceId, msgId) {
  const list = state.messages.get(deviceId);
  if (!list) return false;
  const idx = list.findIndex((m) => m.msgId === msgId);
  if (idx < 0) return false;
  list.splice(idx, 1);
  emit('messages', deviceId);
  return true;
}

export function clearMessages(deviceId) {
  state.messages.set(deviceId, []);
  emit('messages', deviceId);
}

export function markRead(deviceId) {
  state.readTs[deviceId] = Date.now();
  try {
    localStorage.setItem(LS_READ_TS, JSON.stringify(state.readTs));
  } catch {
    // ignore quota
  }
  emit('devices');
}

export function markUnread(deviceId, ts) {
  const cur = state.readTs[deviceId] || 0;
  if (ts > cur) emit('devices');
}

export function unreadCount(deviceId) {
  const since = state.readTs[deviceId] || 0;
  const list = state.messages.get(deviceId) || [];
  return list.filter((m) => m.direction === 'inbound' && m.ts > since).length;
}

export function latestMessage(deviceId) {
  const list = state.messages.get(deviceId) || [];
  return list.length ? list[list.length - 1] : null;
}

// ---------------------------------------------------------------- 传输

export function upsertTransfer(t) {
  if (!t || !t.transferId) return;
  state.transfers.set(t.transferId, { ...(state.transfers.get(t.transferId) || {}), ...t });
  emit('transfers');
}

export function setTransfers(list) {
  state.transfers.clear();
  for (const t of list || []) state.transfers.set(t.transferId, t);
  emit('transfers');
}

// ---------------------------------------------------------------- 杂项

export function setComposerMode(mode) {
  state.execMode = mode;
  if (mode !== 'file') state.pendingFiles = [];
  emit('composer');
}

/** 左侧列表是否隐藏「本机」（用户可手动切换，持久化） */
export function setHideSelf(hide) {
  state.hideSelf = !!hide;
  localStorage.setItem(LS_HIDE_SELF, state.hideSelf ? '1' : '0');
  emit('devices');
}

export function setGroupMessages(on) {
  state.groupMessages = !!on;
  localStorage.setItem(LS_GROUP_MSGS, state.groupMessages ? '1' : '0');
  emit('messages'); // 聚合只影响渲染：时间线重画即可
}

export function setGroupAlwaysExpand(on) {
  state.groupAlwaysExpand = !!on;
  localStorage.setItem(LS_GROUP_ALWAYS_EXPAND, state.groupAlwaysExpand ? '1' : '0');
  emit('messages');
}

export function setSkill(skill) {
  state.skill = skill;
  emit('skill');
}

export function setTokens(tokens) {
  state.tokens = tokens;
  emit('tokens');
}

export function setMyTokens(tokens) {
  state.myTokens = tokens;
  emit('tokens');
}

export function setTokenRequests(requests) {
  state.tokenRequests = requests;
  emit('tokens');
}

export function setMyTokenRequests(requests) {
  state.myTokenRequests = requests;
  emit('tokens');
}

export function setBrowse(path, pattern) {
  state.browsePath = path;
  state.browsePattern = pattern;
}
