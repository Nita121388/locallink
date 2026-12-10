# Database Guidelines（本项目：无数据库）

> 本项目**不使用数据库、不使用 ORM**。持久化一律为「JSONL 追加写 + 内存索引」。

---

## Overview

- 没有 SQL、没有迁移工具、没有事务。
- 运行时状态在内存（数组 / Map），落盘通过 `fs.appendFile` 追加 JSONL。
- 重启后回读文件尾部重建内存，因此**任何写入格式都必须可回放**。
- 文件路径全部来自 `config.storage.*`，禁止硬编码。

| 文件 | 内容 | 模块 |
|---|---|---|
| `data/messages.jsonl` | 统一消息流（text / file / exec） | `messageStore.js` |
| `data/transfers.jsonl` | 传输历史 | `transferManager.js` |
| `data/staging/` | 上传暂存分片 | `transferManager.js` |
| `logs/audit-YYYY-MM-DD.jsonl` | 审计日志，按天滚动 | `audit.js` |

---

## 存储模式（必须照抄）

`messageStore.js` 是标准模板，新持久化模块照此实现：

```js
const MAX_IN_MEMORY = 4000;        // 内存上限
const LOAD_TAIL_LINES = 800;       // 启动只回读尾部
const COMPACT_DIRTY_THRESHOLD = 50; // 冗余行阈值，超过则重写

constructor(config) {
  this.file = config.storage.messagesFile;
  this.messages = [];        // 时间序（旧 -> 新）
  this.byId = new Map();     // msgId -> record
  this._load();
}
```

### 不可变 + 可更新字段分离

- 不可变：`msgId` / `deviceId` / `kind` / `direction` / `actor` / `ts`。
- 可更新：`data`（浅合并）与 `status`。
- 更新不原地改文件，而是**追加一条 `{__update: true, msgId, status, data}`**，回读时后者覆盖前者。
- 删除追加墓碑 `{__delete: true, msgId}`，回读时从内存与索引中剔除（重启后不会死灰复燃）。
- 累积冗余行超过 `COMPACT_DIRTY_THRESHOLD` 时重写整个文件。

```js
if (rec.__update) {
  const target = this.byId.get(rec.msgId);
  if (target) {
    target.status = rec.status ?? target.status;
    target.data = { ...target.data, ...(rec.data || {}) };
  }
  continue;
}
```

---

## 硬性规则

1. **写入永不 throw 到调用方**：`_append` 用异步 `appendFile` 并忽略错误；JSONL 损坏行跳过（`try { JSON.parse } catch { continue }`）。历史损坏不影响启动。
2. **可回放优先**：先想「重启后读回来是什么样」，再决定写什么。任何只存在于内存的状态在重启后必然丢，需要就落盘。
3. **删除 = 墓碑，不是物理删除**；物理清理由 compact 或显式 purge 负责（如删设备级联清消息，F-14）。
4. **不要在 handler 里同步读大文件**：启动时一次性回读尾部即可。
5. **不落盘的偏好放 localStorage 在前端**，不进服务端 JSONL。
6. 新增字段必须可缺省（老行没有该字段时按默认值处理），不做数据迁移脚本。

---

## 禁止

- 引入数据库 / ORM / 迁移框架。
- 在路由 handler 里直接 `fs.writeFileSync` 业务数据（用对应 Store 模块）。
- 改写既有行为的历史行语义（旧行必须仍能正确回放）。
- 把密钥、口令哈希、令牌明文写进任何 `.jsonl`（见 `logging-guidelines.md`）。
