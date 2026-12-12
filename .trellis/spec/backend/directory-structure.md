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

## 被控端 RPC 双端一致性（新增信令必读）

agent-node（`agent.js` `_handlerFor`）与 C#（`AgentCore.cs` 消息分支）是两套独立实现，新 RPC 必须**双端同语义落地**，不能只做 agent-node 就算完成（`file.roots` 质检教训：C# 漏掉白名单条目，导致推荐配置下功能不可用）。清单：

1. 响应字段、排序、空值语义（如 `path: ''` 表收件箱）逐项对齐，e2e 与 agent-node 各留断言（e2e 跑 C# exe，personal-e2e 跑 agent-node）。
2. 白名单过滤双端口径一致：agent-node 用 `pathGuard.roots/unrestricted`，C# 用 `PathGuard.IsAllowed` + `GetAllowedRoots()`，白名单条目本身也要出现在结果里。
3. 服务端必须给旧版 agent 兜底：不认识新 RPC 时回 `E_INTERNAL` + `不支持的消息类型`，路由捕获后退化返回安全默认值（见 `/file-roots`），前端不报错。
4. C# 特有坑：`Environment.GetFolderPath((Environment.SpecialFolder)N)` 的魔法数字在 .NET Framework 上不保证命中预期目录（实测 54 命中 CommonPictures），未知 GUID 一律 P/Invoke `SHGetKnownFolderPath`。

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
| CLI 新子命令 | `skills/locallink/scripts/ll.mjs`：`cmdXxx(ctx)` + `main()` switch + `HELP` 一行 + 测试 `tests/<name>-cli-test.mjs`（见下节） |

---

## CLI（`skills/locallink/scripts/ll.mjs`）契约

### 设备网的唯一事实源是 `/identity` 自报，不是服务端配置

「这台机器加入过哪些设备网」只能由本机 Agent 证明：`127.0.0.1:8137-8146/identity` 的
`profiles: [{profile, baseUrl, deviceId, webLoginKey, ...}]`。网页设备网下拉框与 CLI `networks` 命令
消费的是同一份证据；**不要**改成读 `~/.locallink/config.json` 或 `/api/devices` 推断——
CLI 配置只记录 CLI 自己见过的环境，会漏网（实测：CLI 配置只有 `default`，Agent 已加入 `door.break.ccwu.cc`）。

### `/identity` 响应两种形状都要兼容

```js
// 新版：顶层是默认 profile（向后兼容）+ profiles 数组
{ deviceId, profile, baseUrl, webLoginKey, label, hostname, agentVer, platform, identityPort,
  profiles: [{ profile, baseUrl, deviceId, ... }] }
// 旧版 agent-node：没有 profiles，只有顶层单条
```

读取方一律「有 `profiles` 用数组，否则退化为顶层单条」：

```js
const items = Array.isArray(id.profiles) && id.profiles.length
  ? id.profiles
  : [{ profile: id.profile, baseUrl: id.baseUrl, deviceId: id.deviceId }];
```

### 约定

- 探测端口列表走 `IDENTITY_PORTS`，**必须**尊重 `LOCALLINK_IDENTITY_PORTS` 环境变量——
  测试靠它把桩端口（181xx）与真实 Agent（8137/8138）隔离，任何新测试不得写死真端口。
- 聚合去重键用 `baseUrl` 去尾斜杠（与 `identityStore.js` 的 `getRememberedIdentity` 同口径）；
  同机多网可能 `profile` 名相同，人读输出以 `baseUrl` 区分。
- 纯本机组件命令（`local`、`networks`）不需要 `~/.locallink/config.json`：
  `main()` 里 `localOnly` 分支要放行，否则无配置机器上直接 `E_NOCONFIG`。
- 输出不含 `webLoginKey` 等凭据；`--json` 结构 `{ok, networks:[{profile, baseUrl, deviceId, label, identityPort}]}`。
- 无 Agent 在跑 → `CliError(..., 'E_NO_AGENT')`，沿用 `pickLocalAgent` 的文案；
  JSON 模式由 `main()` 统一输出 `{ok:false, code}` + 退出码 1。

### 子命令与位置参数的歧义（踩坑）

新子命令若复用已有命令的第一位置参数（如 `label history <dev>` 复用 `label <dev> <新名>`），
必须只吃「明确的查询形态」，否则设备名恰好等于子命令词时会被劫持：

```js
// 例：设备被改名为 "history" 后，`label history --random` 应仍是改名，不是查询
if (ctx.positionals[0] === 'history' && !ctx.flags.random && ctx.positionals.length <= 2) {
  return cmdLabelHistory(ctx);
}
```

### 测试必需断言点

`tests/networks-cli-test.mjs` 的形态可作模板：本地 `http` 桩起 `/identity` → `execFile` 跑 CLI。
必测：聚合正确 / 旧形状退化 / 去重 / 无 Agent（人读与 JSON 两种）/ `--help` 可见 / 无配置文件仍可跑。
