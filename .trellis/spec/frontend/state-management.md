# State Management

> `web/store.js`：零依赖单例状态中心。state + on/emit + 领域方法。

---

## Overview

- **单例 `state` 对象**：全应用唯一状态源，直接可读。
- **领域方法**：`setDevices()`、`upsertDevice()`、`addMessage()`… 状态只通过这些方法变更，方法末尾 `emit` 对应事件。
- **视图订阅事件后整块重渲染**，不做细粒度 diff、不做双向绑定。
- store 不碰 DOM、不 fetch（网络在 app.js/v2.js，拿到结果后调 store 方法）。

---

## state 结构（关键字段）

```js
export const state = {
  me: null,                    // 当前身份
  isAdmin: false,
  devices: [],                 // 设备列表（本机优先 → 在线优先 → 名称序）
  selectedDeviceId: null,
  messages: new Map(),         // deviceId -> message[]（按设备分区）
  transfers: new Map(),        // transferId -> transfer
  readTs: {},                  // deviceId -> 已读时间戳
  tokens: [], myTokens: [], tokenRequests: [], myTokenRequests: [],
  isOwner: false, canManageTokens: false,
  viewMode: 'chat',            // 'chat' | 'files' ...
  readonly: false,             // 只读缓存快照
  envId: 'personal',           // 'personal' | LAN 环境
  pendingFiles: [],            // 待发送文件队列
};
```

---

## 使用规则

### 读

```js
const dev = store.selectedDevice();      // 领域方法（含空态兜底）
const list = store.state.messages.get(id) || [];
```

- 组件函数**不要直接读 store**——数据由调用方（app.js）取好作为入参传入。store 的消费者是 app.js / v2.js。

### 写（必须走领域方法）

```js
// ✅
store.upsertDevice(device);       // 内部合并 + 排序 + emit('devices')
store.setDevices(devices);

// ❌ 直接改 state 再不 emit —— 视图永远不会更新
state.devices.push(device);
```

- 新状态字段：在 `state` 顶部声明（含注释），配套至少一个更新方法 + 事件；持久化偏好同步加 `LS_*` 常量。

### 服务器数据合并模式

设备更新采用**浅合并覆盖**，保留本地字段：

```js
if (idx >= 0) state.devices[idx] = { ...state.devices[idx], ...device };
else state.devices.push(device);
```

消息按 `(deviceId, ts/msgId)` 定位合并，本地乐观消息（临时 id）在服务器确认后被替换——新增消息类型时保持这个模式。

---

## localStorage 约定

- 键名常量集中在 store.js 顶部：`LS_VIEW_MODE`、`LS_GUIDE_OPEN`、`LS_READ_TS`、`LS_HIDE_SELF`，统一 `locallink_` 前缀。
- 读写都包 `try/catch`（隐私模式/损坏数据返回默认值）。
- **绝不在 localStorage 存密钥、令牌、口令**；work 环境数据明确只存本机、不上传公网（P4 设计约束）。
- 新偏好默认值要考虑「老用户没有该键」的路径。

---

## 排序与选中不变量

`byLocalThenOnline`：本机(loopback)最前 → 在线优先 → `zh-CN` 名称序。任何改列表的代码都必须重跑这个排序，且保证：

1. `selectedDeviceId` 永远指向存在的设备（失效时回退到第一个）。
2. 设备被删时级联清理其消息分区与选中态。

---

## 重渲染策略

- 事件驱动整块重渲染（`renderTimeline()` / `renderSidebar()`），简单可预测——不要引入局部更新优化，除非出现实测性能问题（10k 消息量级目前没问题）。
- 重渲染前记得保留滚动位置、折叠状态、焦点（overlay 管理已有 `restoreFocus` 模式）。

---

## 禁止

- 组件直接 import store 或改 state。
- 变更 state 不 emit（静默状态，视图不更新）。
- 在 store.js 里出现 `document` / `window` 引用。
- 为绕过领域方法而复制一份状态到全局变量。
- localStorage 新键不带 `locallink_` 前缀或忘记 try/catch。
