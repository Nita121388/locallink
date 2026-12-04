/**
 * 统一状态（零依赖、无框架）
 *
 * 只暴露最小 API：state + on/emit + 领域方法。
 * 视图（app.js）订阅事件后整块重渲染，避免手写细粒度 diff。
 */

const LS_SELF_DEVICE = 'locallink_self_device_id';
const LS_VIEW_MODE = 'locallink_view_mode';
const LS_GUIDE_OPEN = 'locallink_guide_open';
const LS_READ_TS = 'locallink_read_ts';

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
  localDeviceId: localStorage.getItem(LS_SELF_DEVICE) || '',
  loopbackDeviceId: '', // 同机 agent 自证（免登录来源），最高可信度
  deviceLogin: false,
  registrationOpen: false,
  bootstrap: false,
  viewMode: localStorage.getItem(LS_VIEW_MODE) || 'chat',
  guideOpen: localStorage.getItem(LS_GUIDE_OPEN) !== '0',
  messages: new Map(), // deviceId -> message[]
  transfers: new Map(), // transferId -> transfer
  readTs: readTsMap, // deviceId -> 已读时间戳
  tokens: [],
  skill: null, // 最近一次创建的 { token, skillSetupToken, psOneLiner, shOneLiner, zipDownloadUrl, expiresAt }
  browsePath: '',
  browsePattern: '',
  files: [],
  deviceStorage: null, // 当前设备的双端存储占用（/api/devices/:id/storage）
  serverStorage: null, // 服务端全局交互数据占用（/api/storage/stats）
  execMode: 'text', // text | powershell | cmd
  composerSettings: { destPath: '', conflict: 'rename', workDir: '' },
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
  const aLocal = a.deviceId === state.localDeviceId ? 0 : 1;
  const bLocal = b.deviceId === state.localDeviceId ? 0 : 1;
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

/** 是否判定为「本机」：手动标记优先，其次 remoteIp / localIps 与当前浏览器出口 IP 匹配 */
export function isLocalDevice(dev) {
  if (!dev) return false;
  // ① 手动标记优先
  if (state.localDeviceId) return dev.deviceId === state.localDeviceId;
  // ② 同机 agent 自证（127.0.0.1 探测，NAT 免疫）——最可靠
  if (state.loopbackDeviceId) return dev.deviceId === state.loopbackDeviceId;
  // ③ 仅当浏览器出口 IP 命中该设备的「本机网卡 IP」才算
  //    注意：绝不能用 dev.remoteIp === clientIp —— 内网有 SNAT 时所有客户端 IP 相同，必然误判
  if (!state.clientIp || !dev.online) return false;
  return Array.isArray(dev.localIps) && dev.localIps.includes(state.clientIp);
}

/** 本机识别：手动标记优先，其次 remoteIp / localIps 与当前浏览器出口 IP 匹配 */
export function detectLocalDevice() {
  // 与 isLocalDevice 保持同一套规则；绝不用 remoteIp（内网 SNAT 下所有客户端同 IP，必然误判）
  if (state.localDeviceId) {
    const manual = deviceById(state.localDeviceId);
    if (manual) return manual;
  }
  if (state.loopbackDeviceId) {
    return deviceById(state.loopbackDeviceId);
  }
  if (!state.clientIp) return null;
  return state.devices.find((d) => d.online && Array.isArray(d.localIps) && d.localIps.includes(state.clientIp)) || null;
}

export function setLocalDevice(deviceId) {
  state.localDeviceId = deviceId || '';
  if (deviceId) localStorage.setItem(LS_SELF_DEVICE, deviceId);
  else localStorage.removeItem(LS_SELF_DEVICE);
  state.devices.sort(byLocalThenOnline);
  emit('devices');
  emit('selected');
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
  emit('composer');
}

export function setSkill(skill) {
  state.skill = skill;
  emit('skill');
}

export function setTokens(tokens) {
  state.tokens = tokens;
  emit('tokens');
}

export function setBrowse(path, pattern) {
  state.browsePath = path;
  state.browsePattern = pattern;
}
