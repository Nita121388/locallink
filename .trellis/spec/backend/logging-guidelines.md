# Logging Guidelines

> 两套日志：**审计日志**（业务可追溯，JSONL 落盘）与 **运行日志**（排障，stderr/文件）。

---

## Overview

| 类型 | 落点 | 用途 | 保留 |
|---|---|---|---|
| 审计日志 | `logs/audit-YYYY-MM-DD.jsonl`（`audit.js`） | 谁在什么时候对哪台设备做了什么 | 按天文件，长期 |
| 运行日志 | `console.error` / agent 的 `log()` 写入设备 logs 目录 | 异常、启动、连接状态 | 滚动，可丢 |

**审计日志不是调试日志**：只记录「安全相关且需要事后追责」的动作。

---

## 审计日志

`AuditLogger.write(entry)` 自动补 `ts`（ISO 时间）并按天写文件：

```js
audit.write({ action: 'grant.decide', actor: 'device:abc', target: 'device:def', result: 'approved' });
```

### 必须审计的动作

- 认证与授权：登录（含失败）、登出、提权、降权、锁定触发。
- 设备生命周期：加入、配对、认领、合并、删除、吊销。
- 跨设备操作：授权申请/审批/吊销、凭证申请/审批/吊销、远程执行。
- 文件数据面：上传、下载、删除、暂存清理（记录 deviceId + 大小，不记录内容）。

### 审计字段约定

| 字段 | 说明 |
|---|---|
| `ts` | 自动注入，ISO 8601 |
| `action` | `域.动作`，如 `grant.request`、`device.delete`、`token.decide` |
| `actor` | 主体，格式 `device:<id>` / `guest:<id>` / `token:<name>` / `system` |
| `target` | 被操作对象（可缺省） |
| `result` | `ok` / `denied` / `failed` / `approved` / `rejected` / `expired` |
| `meta` | 少量补充（天数、大小、原因摘要）；**不放正文、不放口令** |

---

## 运行日志

- 服务端：`console.error('[模块] 说明:', err.message)`，前缀统一 `[audit]` `[ws]` `[transfer]` 这类方括号标签。
- agent-node：通过注入的 `log()` 函数写文件（`PowerManager({ log })` 即此模式），不要直接 `console.*`。
- 日志**不做结构化分析**，不要为了「以后可能统计」加字段。

---

## 安全红线（违反即阻断合并）

1. **绝不打日志**：口令、口令哈希、API token 明文、私钥、证书私钥、会话 cookie 值。
2. **绝不打日志**：文件内容、消息正文、命令 stdout 全文（只记长度/退出码）。
3. 用户可输入内容如需记录，只记长度或截断后的类型摘要。
4. 令牌如需排障，只打印**前后各 4 位**或短指纹（`fingerprintShort`）。

---

## EPIPE / 日志风暴（F-01 教训）

agent 的日志写入必须容忍 stderr 关闭：

- 写失败（`EPIPE`）直接吞掉，不要抛出。
- 进程级安装 `EPIPE` 守卫；捕获后不能再 `console.error`（会二次抛错）。
- 异常风暴要有自杀/退避（连续异常超过阈值则退出，交给进程管理器重启），否则 100% CPU 死循环。

参考：`agent-node/src/index.js`、`agent-node/src/power.js`，复现脚本 `audit/2026-12-10/run/repro-epipe-spin.mjs`。

---

## 禁止

- 用 `console.log` 打业务数据（服务端唯一允许的启动信息用 `console.log`，其余用 `console.error`）。
- 在热路径（每条消息、每次心跳）写文件日志。
- 把审计日志当调试日志用（会导致文件膨胀、真正的事件被淹没）。
