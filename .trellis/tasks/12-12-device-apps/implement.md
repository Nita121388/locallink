# 实施计划：设备小程序（agent-node MVP）

## 顺序原则

先做能被测试证明的最小闭环：**解析 → 上报 → 接口 → 执行 → 界面**。
每步结束时都有可运行的验证，不攒到最后一起调。

## 步骤

### 1. agent-node：manifest 解析（无外部依赖）

- [ ] `agent-node/src/apps.js`：`scanApps(dir)`、`parseManifest(...)`、`validateParams(...)`
- [ ] `agent-node/src/apps.js`：`buildEnv(app, params)`（`LL_APP_*` 映射 + secret 脱敏辅助）
- [ ] 单元测试 `tests/device-apps-unit.mjs`：合法/非法 manifest 矩阵、参数校验矩阵、env 映射

**验证**：`node tests/device-apps-unit.mjs` 全绿。

### 2. server：清单存储 + 两个接口

- [ ] `server/src/appsStore.js`：内存 Map + `data/apps.json` 追加写、启动回放
- [ ] `server/src/config.js`：`storage.appsFile`
- [ ] `server/src/server.js`：处理 `apps.list`（缓存 + 广播 `apps.changed`）
- [ ] `server/src/server.js`：`GET /api/devices/:deviceId/apps`（auth read）
- [ ] `server/src/server.js`：`POST .../apps/:appId/run`（auth exec，闸门顺序同 `/exec`）

**验证**：用 `dev-identity` 或直接 POST 一个假 `apps.list`，`curl` 两个接口拿到预期 JSON。

### 3. agent-node：执行与结果

- [ ] `src/agent.js`：连接成功后上报 `apps.list`
- [ ] `src/agent.js`：消息分发加 `app.run`，实现 `runApp()`
- [ ] `src/agent.js`：`app.result` 回传（含 `paramsEcho`）
- [ ] `src/config.js`：`appsDir` 可配，缺省 `<config 目录>/apps`

**验证**：本地起 server + agent-node，注册 `hello` 小程序，`curl POST /run` 拿到 exitCode 0。

### 4. web：小程序视图

- [ ] `web/app.js`：`buildViewSwitch()` 增加「🧩 小程序」
- [ ] `web/app.js`：`renderAppsView()`（卡片 + 内嵌参数 + 运行记录）
- [ ] `web/app.js`：运行结果复用 `renderExecCard`
- [ ] `web/style.css`：`.apps-grid` / `.app-card` / `.app-params`

**验证**：`run-mock` 起来后点一遍 AC-1、AC-2、AC-4、AC-10。

### 5. 安全与审计收尾

- [ ] `run` 路由写 `audit.write({ action: 'app.run', ... })`，`secret` 参数脱敏
- [ ] 参数上限：32 个、单值 ≤ 4096、总请求体 ≤ 64KB
- [ ] appId 白名单校验（路由层 + 执行层双重）

**验证**：AC-5 / AC-6 / AC-7 / AC-8 / AC-9 / AC-11。

### 6. 测试机部署与真机验证

- [ ] 打包工作目录 → scp 到 `nita@100.110.167.25:C:/anydoor-test`
- [ ] 证书（Git openssl）→ init-config → 起服务
- [ ] agent-node 安装 + config + `apps/hello`、`apps/greet`
- [ ] 本机浏览器访问，跑通 AC-1、AC-2、AC-3、AC-9
- [ ] 记录实测结果到 `check.jsonl`

## 验证命令

```bash
# 单元
node tests/device-apps-unit.mjs

# 本地全链路
node scripts/run-mock.mjs --no-open

# 远端（部署后）
curl -k https://100.110.167.25:8100/api/health
```

## 回滚点

| 阶段 | 回滚方式 |
|---|---|
| 1–5（本地代码） | 删除新增文件，撤回三处注册 |
| 6（测试机） | 停进程、删 `C:\anydoor-test` |

## 风险闸门

- 第 3 步若 agent-node 在 Windows 报错 → 停下来记录，不硬改 C#。
- 第 6 步若端口/证书受阻 → 只验服务端 + 手工伪造清单，Agent 验证留到下一轮。

---

## 实测记录（2026-12-12，CHEMCLIN / 100.110.167.25）

### 已完成
| 步骤 | 状态 | 证据 |
|---|---|---|
| 1 agent-node manifest 解析 | done | `tests/device-apps-unit.mjs` 48 项 |
| 2 server 接口 | done | `tests/device-apps-test.mjs` 20 项 |
| 3 agent-node 执行 | done | `tests/device-apps-agent-test.mjs` 7 项（真实进程） |
| 4 web 视图 | done | 浏览器实测截图，卡片/参数/运行记录正常 |
| 5 安全与审计 | done | appId 白名单、参数上限、script 字段被忽略、审计落盘 |
| 6 测试机部署 | done | 见下 |

### 测试机部署结果
- 服务端：`C:\anydoor-test\server`，计划任务 `AnyDoorTestServer`，`https://100.110.167.25:8100`
- Agent：`C:\anydoor-test\agent-node`，计划任务 `AnyDoorTestAgent`，apps 目录 `C:\anydoor-test\agent-data\apps`
- 小程序：`hello`（无参数）、`greet`（3 参数）、`broken-app`（故意做坏，进 invalid）
- 实测：`exitCode=0`，中文参数正确回传，`&` 符号原样传递未被执行
- 临时登录页 `web/test-login.html`（设备令牌换会话），验证完应删除

### 实测暴露并修复的 4 个问题
| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 1 | `spawn detached:true` 在 Windows 上丢 stdout | exec 与 app 都拿不到输出（agent-node 此前只在 macOS/Linux 跑，未暴露） | Windows 用 `detached:false` + `taskkill /T /F` 杀树 |
| 2 | `decodeBuffer` 只处理 UTF-8 | PowerShell 5.1 输出 GBK 变乱码 | Windows 加 GBK 回落（`TextDecoder('gbk')`） |
| 3 | manifest 带 UTF-8 BOM 时 `JSON.parse` 失败 | 记事本/VS Code 保存的清单直接不可用 | 解析前剥 BOM，并加单测 M9 |
| 4 | `timeoutSec` 单位被当毫秒 | 调用方传 9999 秒只得到 9999ms | 明确按秒处理并 clamp 到 manifest 上限 |

### 部署踩坑（与代码无关，供下次复用）
- SSH 会话结束时，`Start-Process` / WMI 起的进程会被回收 → 用 `schtasks` 创建计划任务
- 多个 agent 实例抢同一 deviceId 会 3 秒循环顶号（4001 replaced）→ 确保只有一个实例
- Git-bash 的 MSYS 会把 `-subj "/CN=..."` 路径转换 → 设 `MSYS_NO_PATHCONV=1`
- `gen-certs.ps1` 在 OpenSSL 3.5 下有 bug（CA 证书未生成），改用 `gen-certs.sh`
- PowerShell `set VAR=value && ...` 的尾随空格会被吃进变量值
