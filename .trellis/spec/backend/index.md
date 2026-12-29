# Backend Development Guidelines

> 本项目（任意门 AnyDoor / LocalLink）后端规范：Node 22 + ESM + 零构建，服务端 `server/`，被控端 `agent-node/`（Node）与 `agent/`（Windows C#）。

---

## Overview

后端由三块组成，契约相同、代码不共享：

| 块 | 技术 | 说明 |
|---|---|---|
| `server/` | Node 22 + express + ws | HTTPS/WSS 网关、认证、消息、传输、审批 |
| `agent-node/` | Node 22，零依赖 | macOS/Linux 被控端，主动出站连接 |
| `agent/` | C# .NET Framework 4.x | Windows 被控端，零 NuGet |

持久化不用数据库，用 JSONL 追加写 + 内存索引。

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | 模块划分、server.js 边界、新代码落点 | ✅ Filled |
| [Database Guidelines](./database-guidelines.md) | 无数据库：JSONL 追加/墓碑/回放/compact | ✅ Filled |
| [Error Handling](./error-handling.md) | `{ok,code,msg}` 信封、错误码目录、校验规则 | ✅ Filled |
| [Quality Guidelines](./quality-guidelines.md) | CI 门禁、测试约定、风格、安全红线、禁止项 | ✅ Filled |
| [Logging Guidelines](./logging-guidelines.md) | 审计日志 vs 运行日志、字段约定、EPIPE 教训 | ✅ Filled |
| [CA Trust & Deployment](./ca-trust-deployment.md) | 内部 CA 信任的权威来源、链证明、`LocalMachine\Root`、自提权坑、失败即交接、ESM 校验漏检 | ✅ Filled |
| [Device Apps / Plugin Contract](./device-apps-contract.md) | 小程序/插件 Manifest v2、一次性产物上传槽位、`apps.refresh` 与跨上下文截屏契约 | ✅ Filled |

---

## 读代码前先建立的认知

1. **鉴权是显式声明**：每个路由都有 `auth.middleware(scope)` 或 `ownerGuard`；权限域只有 `read / transfer / exec / admin`，没有用户账号体系（device / guest / token 三类主体）。
2. **错误码是契约**：`code` 稳定，`msg` 可改；前端与 CLI 依赖 `code` 分支。
3. **写入必须可回放**：重启后靠文件尾部重建内存。
4. **设备网的唯一事实源是本机 Agent 的 `/identity` 自报**（`profiles` 数组），不是 CLI 配置也不是服务端列表；详见 directory-structure.md「CLI 契约」。
5. **审批留给人**：CLI/AI 凭证不含 `admin`，不能自我审批。
6. **每次修改都要有可复现测试**，并按 `quality-guidelines.md` 在 macOS + Windows 双平台验证。
7. **CA / 证书类“真相”只认服务端运行时状态**：仓库里的 `server/certs/*` 是本地副本，部署机各生成一套（同名 CN 不同公钥）。任何“发给用户去装”的证书必须从 `GET /ca.crt` 取，并且先做链证明再写入信任存储；细节见 `ca-trust-deployment.md`。

---

## 相关设计文档

- `docs/design/2026-12-08-设备授权-grant.md`
- `docs/design/2026-12-09-CLI凭证申请审批流.md`
- 审计与历史坑汇总：`audit/2026-12-10/00-requirements.md`、`03-findings/FIXES.md`、`03-findings/DECISIONS.md`
