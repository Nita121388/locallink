# Type Safety

> 无 TypeScript。类型安全靠运行时防御 + JSDoc，重点防三类崩溃：null 链、API 形状漂移、字段类型混用。

---

## Overview

- 不引入 TS / JSDoc 全量标注（成本大于收益），但**必须**在关键边界做运行时校验。
- 三个原则：**边界防御、可选链兜底、fail-safe 默认值**。
- 服务端契约（`{ok, code, msg}` 信封与字段形状）是唯一「类型来源」，前端假设都可能过期。

---

## 运行时防御模式（代码库现行做法）

### 1. 响应信封先判，字段后取

```js
const data = await api('/api/devices');
if (!data?.ok) return;                    // ✅ 永远先判信封
const dev = data.devices?.find(...) ?? null;  // ✅ 数组/对象字段都当可能缺省
```

### 2. 可选链 + 空值合并，不假设嵌套存在

```js
const text = msg.data?.text || '';           // 消息 data 可能缺失（老消息/新类型）
const label = String(d.label || d.deviceId); // 名字可能空，回退 deviceId
```

### 3. 用户输入先归一化类型再比较

```js
if (typeof name !== 'string' || !name.trim()) → 提示 E_BAD_REQ
const num = Number(raw) || 0;
```

（服务端同规则：见 `backend/error-handling.md`「校验规则」——非法类型 400，不静默转换。）

---

## JSDoc 使用场景（局部、不铺开）

只在**跨文件契约**上写，例如组件 options、导出工具函数：

```js
/**
 * @param {Object} msg 消息记录
 * @param {{ onRerun?: Function, onDelete?: Function, compact?: boolean }} opts
 */
export function renderExecCard(msg, opts = {}) { ... }
```

- 消息形状以 `server/src/messageStore.js` 的字段为准：不可变 `msgId/deviceId/kind/direction/actor/ts`，可变 `status/data`。
- `direction` 相对设备（outbound=发往该设备）；「我发的」判定不能只看 direction（见 `renderMessage` 注释），必须结合 sender。

---

## 常见坑（历史教训）

| 坑 | 正确做法 |
|---|---|
| `msg.data.text` 直接访问 | `msg.data?.text`（历史消息可能无 data） |
| 数字当字符串比较 | 先 `Number()`；ID 类永远字符串比较用 `===` |
| `sort` 里返回布尔 | 必须 `-1/0/1`（见 `byLocalThenOnline`） |
| 数组方法在可能为 undefined 上调用 | `\|\| []` 兜底 |
| 依赖枚举字符串拼写 | 与服务端 `E_*` code 对齐，改 code 要全库 grep |
| 日期当本地时区格式化 | 统一 `fmtTime/fmtDateTime/fmtAgo`（ui.js），ts 用 ms 时间戳 |

---

## 禁止

- 隐式类型魔法（`+unknown`、`unknown == ''`）。
- 假设 API 字段永远存在——每个跨网络字段都要可缺省。
- 同一语义两种类型存两个字段（如秒/毫秒混用）。
- 为省一行而跳过信封判断直接取业务字段。
