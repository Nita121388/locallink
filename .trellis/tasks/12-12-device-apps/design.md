# 设计：设备小程序（agent-node MVP）

## 1. 组件边界

```mermaid
flowchart LR
  A[设备本机 apps/ 目录] -->|扫描| B[agent-node]
  B -->|apps.list| C[server]
  C -->|GET /apps| D[web 设备详情]
  D -->|POST /run appId+params| C
  C -->|app.run RPC| B
  B -->|执行 run 脚本| E[子进程]
  E -->|app.result| B
  B -->|app.result| C
  C -->|exec 记录 + 审计| D
```

三条约束：

1. **脚本正文不出设备**：`C` 只转发 `appId + params`，从不持有脚本内容。
2. **不新增权限域**：沿用 `read`（看清单）/ `exec`（运行）。
3. **清单是设备自报**：与现有「设备网唯一事实源是本机 Agent 自报」一致。

## 2. manifest 解析规则

```js
// agent-node/src/apps.js
parseManifest(dirName, rawText) -> { ok, app } | { ok: false, reason }
```

- `id` 缺省取目录名；给了但与目录名不一致 → 判为 invalid（避免两份 id 打架）。
- `id` 必须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`。
- `name` 缺失 → 用目录名。
- `run` 缺失 → 依次找 `run.ps1` / `run.bat` / `run.sh`，都不存在则 invalid。
- `timeoutSec` clamp 到 `[1, 3600]`。
- `params` 逐项校验：`id` 匹配 `^[a-z][a-z0-9_]{0,31}$`；`type` ∈ {string, choice, secret}；`choice` 必须有非空 `options`；总数 ≤ 32，字符串默认值 ≤ 4096。
- 任一项非法 → 丢掉该参数并在 `invalid` 里记原因，不整体报废（减少"改一个字段全废"的挫败）。
- manifest 超过 64KB 或 JSON 解析失败 → 整个 app invalid。

## 3. 接口契约

### 3.1 清单

```
GET /api/devices/:deviceId/apps        auth: read
```

```json
{ "ok": true, "data": {
    "deviceId": "...", "cached": false, "reportedAt": 1765...,
    "apps": [ { "id": "hello", "name": "打招呼", "icon": "👋",
                "description": "...", "timeoutSec": 300, "confirm": false,
                "params": [ { "id": "who", "label": "对谁说", "type": "string",
                              "required": true, "placeholder": "如 世界" } ] } ],
    "invalid": [ { "dir": "broken", "reason": "manifest.json 解析失败: Unexpected token" } ]
} }
```

- 设备离线时返回内存缓存并 `cached: true`；`apps` 为空且从未上报过 → 返回空数组，前端显示引导。
- **不返回** `run` 字段（脚本文件名属于设备内部实现，前端不需要）。

### 3.2 运行

```
POST /api/devices/:deviceId/apps/:appId/run    auth: exec
body: { "params": { "who": "世界" }, "timeoutSec": 120 }
```

错误码（复用现有目录，不新增无必要的码）：

| 场景 | HTTP | code |
|---|---|---|
| appId 格式非法 | 400 | `E_BAD_REQ` |
| 未知 appId | 404 | `E_NOT_FOUND` |
| 参数缺失/类型错/值超长 | 400 | `E_BAD_REQ` |
| 无 exec scope | 403 | `E_DENY` |
| Grant 未授权 | 403 | `E_GRANT_REQUIRED`（沿用现有） |
| 目标机非 available | 403 | `E_UNAVAILABLE` |
| 手机设备 | 403 | `E_UNSUPPORTED_MOBILE` |
| 执行超时 | 200 + `timedOut: true` | 与 exec 一致 |

成功响应体与 `/exec` 完全一致，前端可复用同一套渲染。

### 3.3 RPC（WSS）

```js
// server -> agent
{ type: 'app.run', reqId, data: { appId, params, timeoutSec } }
// agent -> server
{ type: 'app.result', reqId, data: { exitCode, stdout, stderr, durationMs, timedOut, paramsEcho } }
// agent -> server（上报，无需应答）
{ type: 'apps.list', data: { apps: [...], invalid: [...] } }
```

`paramsEcho` 是设备实际收到的参数（脱敏后），用于排查"前端传了但脚本没收到"。

## 4. 代码落点

### 4.1 `agent-node/`

| 文件 | 改动 |
|---|---|
| `src/apps.js` | **新增**：扫描目录、解析 manifest、参数校验、环境变量映射 |
| `src/agent.js` | 连接成功后调 `apps.list`；消息分发加 `case 'app.run'`；实现 `runApp()`（复用 `runExec` 的子进程逻辑） |
| `src/config.js` 或启动参数 | 读取 `appsDir`（缺省 `<config 目录>/apps`，可用 config 覆盖） |

`runApp` 与 `runExec` 的差异只有三点：工作目录固定为 app 目录、参数走环境变量、脚本路径来自 manifest。

### 4.2 `server/`

| 文件 | 改动 |
|---|---|
| `src/appsStore.js` | **新增**：内存 + `data/apps.json` 持久化，`set(deviceId, payload)` / `get(deviceId)` |
| `src/server.js` | `deviceHub` 消息回调里处理 `apps.list`；新增两个路由（紧邻现有 `/exec` 路由） |
| `src/audit.js` | 无需改，沿用 `write({action, ...})` |
| `src/config.js` | 新增 `storage.appsFile`（缺省 `./data/apps.json`） |

### 4.3 `web/`

| 文件 | 改动 |
|---|---|
| `app.js` | `buildViewSwitch()` 增加 `apps` 视图；新增 `renderAppsView()`；运行结果复用 `renderExecCard` |
| `style.css` | 新增 `.apps-grid` / `.app-card` 等（按已确认的原型 A 方案） |

**不新增构建步骤**，保持零构建原生前端。

## 5. 测试环境部署（本次验证用）

### 5.1 目标机现状（已实测）

| 项 | 值 |
|---|---|
| Tailscale | `chemclin` / `100.110.167.25` |
| SSH | `nita@100.110.167.25`（免密可用） |
| OS | Windows 11 专业版 |
| Node | v24.12.0（`E:\App\NodeJS`） |
| git | `E:\App\Git\cmd\git.exe` |
| bash | `E:\App\Git\usr\bin\bash.exe` |
| openssl | PATH 里没有，但 **`E:\App\Git\usr\bin\openssl.exe` 可用（3.5.7）** |
| 8100 端口 | 空闲 |
| 磁盘 | 117.7 GB 可用 |
| GitHub | 可达（`git ls-remote` 成功） |

### 5.2 选定方案：全栈部署在该机（方案 A）

理由：隔离干净（不污染本机开发环境）、证书只需一个 IP、能真实验证「另一台机器的 Agent 自连」。

```
CHEMCLIN (100.110.167.25)
├─ C:\anydoor-test\           代码
├─ server\certs\              自签证书（SAN=100.110.167.25, 127.0.0.1）
├─ server\config.json         由 init-config 生成
├─ server\data\apps.json      小程序清单缓存
└─ C:\anydoor-test-agent\     agent-node 安装根
   ├─ config.json
   └─ apps\
      ├─ hello\               无参数 demo
      └─ greet\               带参数 demo（验证中文与注入）
```

浏览器从本机通过 tailscale 访问 `https://100.110.167.25:8100`。

### 5.3 部署步骤

```powershell
# 0. 准备（每次会话）
$env:Path = "E:\App\Git\usr\bin;" + $env:Path
$Root = "C:\anydoor-test"

# 1. 代码到位（不走 git clone：本机有未推送改动，用归档传输）
#    本机执行：git archive 打包（排除 node_modules）→ scp
#    （见 5.4 传输方式）

# 2. 证书
cd $Root
bash deploy/gen-certs.sh server/certs 100.110.167.25

# 3. 服务端配置与依赖
cd server
npm install --registry=https://registry.npmmirror.com
node scripts/init-config.js --mode lan --public-url https://100.110.167.25:8100 --force

# 4. 起服务（前台观察日志）
node src/server.js

# 5. 签发设备加入码（另一窗口）
cd $Root
bash deploy/anydoor.sh add-device --label legion

# 6. agent-node
cd agent-node
npm install --omit=dev --registry=https://registry.npmmirror.com
# 写 config.json（baseUrl=https://127.0.0.1:8100 + 上一步的 deviceId/token + 证书指纹）
# 放 demo 小程序到 <安装根>\apps\
node src/index.js --config <安装根>\config.json

# 7. 验证
# 本机浏览器打开 https://100.110.167.25:8100 → 选中设备 → 🧩 小程序
```

### 5.4 代码传输方式（三选一，按可用性降级）

| 方式 | 命令 | 适用 |
|---|---|---|
| A. 归档 + scp | 本机 `git archive --format=tar --prefix=anydoor-test/ HEAD > tmp/dep.tar`（**需先把改动暂存**），再 `scp` | 默认 |
| B. 目录 scp | `scp -r` 排除 `node_modules`/`tmp`/`.git` | 归档不可用时 |
| C. 远端 clone | 远端 `git clone -b <branch>` | 改动已推送到远端时最省事 |

**本次选 B**：改动尚未提交，用 `tar` 打包工作目录（排除大目录）再 scp，避免动 git 状态。

### 5.5 风险与降级

| 风险 | 现象 | 降级 |
|---|---|---|
| agent-node 在 Windows 未验证 | 启动即报错 / 连接不上 | 先只验服务端 + 用 `scripts/dev-identity.mjs` 伪造 `apps.list`；Agent 侧改用 C#（不在本期） |
| Node 24 与依赖不兼容 | `npm install` 或启动报错 | 装 Node 22 LTS 到独立目录 |
| 证书不受信 | 浏览器红警告 | 手动点「继续」，或走 `GET /ca.crt` 安装（已有 install-ca 链路） |
| 防火墙挡 8100 | 本机访问超时 | 加防火墙入站规则，或改用 tailscale 内网直连（通常已放行） |
| 中文乱码 | 脚本收到的参数变问号 | agent-node 已按 UTF-8 传环境变量；验证 demo 专门测中文 |

## 6. 兼容性与回滚

- 新增两个路由、一个新的 RPC 类型、一个新视图；**不修改任何既有接口的语义**。
- 老 Agent（C# 或旧版 agent-node）不发 `apps.list` → 清单为空，前端显示引导文案，其余功能不受影响。
- 老前端连新服务端 → 不认识 `apps` 视图，按原样工作。
- 回滚：删除新增文件 + 撤回三处路由/视图注册即可；数据只需删 `data/apps.json`。

## 7. 测试策略

| 层级 | 内容 |
|---|---|
| 单元 | `apps.js` 的 manifest 解析与参数校验（含非法输入矩阵） |
| 集成 | 本地起 server + agent-node（用 `run-mock` 的证书与配置），跑 AC-1～AC-12 |
| 远端 | 在 CHEMCLIN 上跑通 AC-1、AC-2、AC-3（中文）、AC-9（注入） |
