# Backend Directory Structure

> 服务端 `server/` + 跨平台被控端 `agent-node/` + Windows 被控端 `agent/`（C#）。

---

## Overview

- 零构建：纯 ESM（`"type": "module"`），Node >= 22，无 TypeScript、无打包器、无 babel。
- 依赖极简：`server/package.json` 只有 `express` + `ws`，其它能力全部用 Node 内置模块（`crypto`、`https`、`fs`、`http2`、`child_process`）。
- 一个文件一个职责，`server/src/` 平铺，不做多层目录；新增能力优先加新模块，而不是往 `server.js` 里堆。
- 所有路径从 `config` 注入（`resolveRel`），**禁止在模块里硬编码 `./data` 之类的相对路径**。

---

## Directory Layout

```
server/
├── src/
│   ├── server.js          # HTTP/HTTPS 路由 + 中间件 + 启动（本文件最大，见下文约束）
│   ├── config.js          # 配置加载、默认值、相对路径解析（resolveRel）
│   ├── auth.js            # 会话/令牌/权限域（device/guest/token），middleware(scope)
│   ├── deviceHub.js       # WSS 设备连接池、在线状态、广播
│   ├── messageStore.js    # 统一消息流 JSONL 存储（text/file/exec）
│   ├── transferManager.js # 文件数据面：分片、暂存、冲突策略、生命周期
│   ├── grants.js          # 设备授权申请/审批/吊销
│   ├── tokenRequests.js   # CLI/AI 凭证申请审批流
│   ├── pairing.js         # 加入码 / 扫码配对
│   ├── agentPackager.js   # 生成 agent-node 安装包
│   ├── agentNodePackager.js
│   ├── pairPackager.js / pairInstallCmd.js / pairInstallPs1.js
│   ├── skillPackager.js   # 生成 skill zip
│   ├── deviceIdentity.js  # 设备指纹（buildFingerprint / 短指纹）
│   ├── names.js           # 默认设备名/生成规则
│   └── audit.js           # 审计日志（JSONL 按天滚动）
├── scripts/
│   ├── init-config.js     # 生成配置
│   ├── pack-agent.js      # 打包 agent
│   └── approve-admin.js   # 运维提权
└── package.json

agent-node/src/
├── index.js          # 入口：参数解析、Profile 调度、进程级 EPIPE 守卫
├── agent.js          # 与 server 的 WSS 长连、心跳、任务分发
├── config.js         # 多 Profile 配置合并（profile 覆盖全局）
├── identity.js       # 设备身份（~/.anydoor/agent-node/identity.json，旧 ~/.locallink 沿用）
├── identityStore.js
├── tls.js            # 证书指纹固定（不验 CA，验指纹）
├── pathGuard.js      # 文件路径白名单/越界拦截
├── power.js          # 电源策略（caffeinate / systemd-inhibit）
├── cache.js          # 离线只读缓存
└── wol.js            # 局域网唤醒

agent/                # Windows .NET Framework 被控端（C#，零 NuGet）
deploy/               # 部署脚本（bash / ps1），统一入口 anydoor.sh
scripts/              # 本地 mock / demo（run-mock.mjs）
skills/locallink/     # CLI（ll.mjs），非服务端但同属后端契约
tests/                # *.mjs 契约/端到端测试
```

---

## server.js 的边界（重要）

`server/src/server.js` 是唯一路由入口（约 90 个路由），历史原因较厚。约定：

1. **路由 handler 只做三件事**：鉴权中间件 → 参数校验 → 调领域模块 / 返回。
2. 任何超过 ~60 行的业务逻辑必须抽到独立模块（如 `transferManager`、`grants`），`server.js` 里只留胶水。
3. 新路由必须落在同类路由区块中（认证 / pair / devices / grants / tokens / transfer / exec / messages），不要塞到文件末尾。
4. 每个路由必须显式声明鉴权：`auth.middleware('read' | 'transfer' | 'exec' | 'admin')` 或 `ownerGuard`。**没有裸路由**（除 `/api/health`、配对页等明确公开项）。

```js
// 典型形态：鉴权 → 校验 → 领域调用
app.post('/api/grants/request', auth.middleware('read'), (req, res) => {
  const { deviceId, days, reason } = req.body || {};
  if (!deviceId) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '缺少 deviceId' });
  // ... 领域逻辑（grants.js）
});
```

---

## Config 约定

- 配置从 `server/src/config.js` 的单一入口读取，带默认值，缺字段不崩。
- 路径一律 `resolveRel(raw.x, './data/xxx')`，相对 `config` 文件所在目录解析。
- 旧字段（如 `users`、`admin`）保留兼容：读到时静默忽略，不报错、不迁移。

---

## Where new code goes

| 需求 | 落点 |
|---|---|
| 新 REST 路由 | `server/src/server.js` 对应区块；逻辑抽到 `server/src/<domain>.js` |
| 新鉴权方式 / 权限域 | `server/src/auth.js`（`SCOPES` 常量 + `middleware`） |
| 新持久化 | 新模块，模仿 `messageStore.js`（JSONL + 内存索引） |
| 新被控端生命周期能力 | `agent-node/src/agent.js` 发/收，服务端 `server.js` 分发 |
| 部署行为 | `deploy/*.sh` / `*.ps1`，统一从 `deploy/anydoor.sh` 暴露 |
