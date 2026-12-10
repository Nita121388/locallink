# Hook Guidelines（本项目语境：生命周期与订阅模式）

> 没有框架，自然没有 React hooks。本文描述等价物：**事件订阅、SSE、定时器、观察者**的生命周期纪律。

---

## Overview

前端的「副作用管理」由三件东西组成：

1. `store.on(event, fn)` —— 全局状态订阅（返回退订函数）。
2. `EventSource('/api/events')` —— 服务端推送（SSE）。
3. `setInterval` / `setTimeout` —— 轮询与倒计时。

共同铁律：**谁创建谁销毁，重入前先清理旧实例**，否则就是泄漏或竞态。

---

## store.on / emit（状态订阅）

事件目录（新事件先看是否已有同类）：

| event | 触发时机 |
|---|---|
| `devices` | 设备列表变更（增删、在线状态、标签） |
| `messages` | 当前设备消息流变更 |
| `transfers` | 传输进度/状态变更 |
| `tokens` / `skill` | 凭证与 skill 台账变更 |
| `selected` | 选中设备切换 |
| `view` / `composer` / `guide` | 视图模式 / 输入区 / 引导开关 |

```js
// ✅ 每次订阅都保存退订函数；模块级长存订阅只注册一次
const off = store.on('messages', () => renderTimeline());
// 不再需要时：off();
```

- `emit` 内部对 listener 有 try/catch，单个订阅者异常不影响其它订阅者（不要滥用此容错吞 bug）。
- **app.js 的模块级订阅在 `boot()` 里注册一次**；局部 UI 订阅（如弹窗内）在关闭时退订。
- handler 里不要再同步 `emit` 同名事件（循环）。

---

## SSE（`/api/events`）与轮询的配合（F-16 竞态教训）

背景：曾出现「SSE `token.decided` 总是先到并 stopPolling，安装命令永远不出现」的竞态。落地规则：

1. **SSE 为主，轮询为兜底**；两者并存时，任何一方拿到结果都要先判断对方是否已处理（幂等去重）。
2. **轮询必须可停**：`stopPolling()` 在 SSE 收到对应事件时调用，但停之前补拉一次（拉到即用，拉不到才算完）。
3. 弹窗/侧栏关闭时，停掉它启动的轮询与订阅。
4. 新增服务端推送事件时，同步检查前端是否已有轮询路径覆盖同一数据。

```js
// 形态参考 web/components/installGuide.js（F-16 修复后）
es.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === 'token.decided') {
    stopPolling();
    // 兜底补拉：轮询可能比 SSE 先拿到结果
    void pollSecretOnce(msg.requestId);
  }
};
```

---

## 定时器纪律

- 每个 `setInterval` 都有对应的清理函数（`stopAdminPoll` / `clearInterval(guestUpgradeTimer)`）。
- 倒计时类 UI（如授权剩余时间）用持有 timer 引用的局部对象，overlay 关闭时清理。
- 热路径禁止高频轮询：设备在线状态走 SSE，不用轮询。

---

## 依赖注入（跨文件协作，v2.js 模式）

`v2.js` 在登录前就需要 `api`/`toast` 等 app.js 能力，模式是**先兜底、登录后替换**：

```js
// v2.js 顶部：语义等价的兜底实现
const fallbackApi = async (url, opts) => { ... };
// app.js 登录成功后：initV2({ api, toast, ... }) 换成真实现
```

跨模块不要 import 循环：组件 ← app.js 单向依赖；v2 与 app 通过注入对象解耦。

---

## 禁止

- `setInterval` 没有清理路径（泄漏 + 关不掉的 UI 抖动）。
- 在订阅回调里直接再订阅（重复注册）。
- 用轮询去覆盖已有 SSE 事件的数据。
- 把订阅函数当事件总线乱发自定义字符串（先查事件目录，够用再新增）。
- 在 DOM 构造函数里发起异步请求后再改自己（组件应保持同步纯构造；异步更新交给上层重渲染）。
