# Device Apps / Plugin Runtime Contract (Phase 1+)

> 对应任务：`12-12-device-apps`、`12-29-plugin-p1-screenshot`

## Scenario: Plugin Artifact Upload & Live Refresh

### 1. Scope / Trigger
- Trigger: 新增跨层 RPC（`apps.refresh`）、扩展 `app.run` 载荷（`artifactUpload`）与 `TransferManager` 一次性上传槽位、以及跨平台 Manifest v2 校验。

### 2. Signatures
- REST:
  - `GET /api/devices/:deviceId/apps[?refresh=1]` (`auth: read`)
  - `POST /api/devices/:deviceId/apps/:appId/run` (`auth: exec`; 若目标 manifest 声明 `artifacts.enabled === true`，追加校验 `transfer` scope 与 `transfer` Grant)
- WSS RPC:
  - `server -> agent`: `apps.refresh` `{}` → `{ apps: PublicApp[], invalid: {dir, reason}[] }`
  - `server -> agent`: `app.run` `{ appId, params, timeoutMs, artifactUpload?: { transferId, url, maxBytes } }` → `{ ..., artifact?: { transferId, filename, size, sha256 }, artifactError?: { code, msg } }`
- `TransferManager`:
  - `reserveArtifactUpload({ deviceId, actor, maxBytes, baseUrl? })`
  - `finalizeArtifactUpload(transferId, { filename, sha256 })`
  - `abortArtifactUpload(transferId)`

### 3. Contracts
- **Manifest v2 可选增量字段**（100% 兼容 v1）：
  - `version`: `^[0-9A-Za-z._-]{1,32}$`
  - `kind`: `action`（严格校验，非法值进 `invalid`，不静默回退）
  - `artifacts`: `{ enabled: boolean, sendToChat?: boolean (default true), maxBytes?: integer in [1024, 52428800] (default 20MB) }`
- **脚本默认选择优先级**（`pickRunScript(dirPath, runField, files, platform)`）：
  - `win32`: `run.ps1` → `run.bat` → `run.sh`
  - 非 `win32`（macOS / Linux）：`run.sh` → `run.ps1` → `run.bat`
- **Agent 执行环境变量**：
  - 仅当 `app.artifacts?.enabled && artifactUpload?.url` 时，Agent 创建本次运行独占的 `os.tmpdir()/anydoor-art-*`，注入 `LL_ARTIFACT_DIR` 与 `LL_ARTIFACT_MAX_BYTES`，并在 `finally` 中必清该目录。
  - 上传复用 `tls.uploadFile({ url, srcPath, certSha256, sha256 })`（带 `X-File-Sha256` 头）到既有 `PUT /transfer/:token`。
- **聊天流自动集成**：`finalizeRunArtifact` 成功后，若 `sendToChat !== false`，写入 `kind: 'file'`, `direction: 'inbound'`, `status: 'ready'`, `data.transferDirection = 'download'`, `data.transferStatus = 'ready'`，自动复用既有 `GET /api/transfers/:id/file?inline=1` 与微信式图片气泡。

### 4. Validation & Error Matrix
- 缺少 `transfer` scope 或跨设备缺 `transfer` Grant → `403 E_DENY` / `E_GRANT_REQUIRED`
- `artifacts` 非对象 / `enabled` 非布尔 / `maxBytes` 越界 / `kind` 非法 → `parseManifest` 返回 `{ ok: false, reason }`，进 `invalid`
- `LL_ARTIFACT_DIR` 内出现符号链接 → Agent `lstatSync` 拦截，回 `artifactError: { code: 'E_DENY' }`，服务端回收槽位
- 产物超过 `maxBytes` → Agent 拦截 `E_LIMIT`（服务端 `handleAgentPush` 同步双防 `413 E_LIMIT`），回收槽位
- 脚本非 0 退出 / 超时 / 无产出 → 服务端 `abortArtifactUpload` 回收令牌与暂存文件，不写空文件消息
- 旧版 Agent 不支持 `apps.refresh` 或超时 → `GET /apps?refresh=1` 平滑降级返回缓存并标 `refreshed: false`

### 5. Good / Base / Bad Cases
- **Good**: `plugins/quick-screenshot` 写 PNG 到 `LL_ARTIFACT_DIR`，Agent 算 SHA-256 并 PUT 上传、删临时目录，服务端 finalize 并推送图片气泡进聊天流。
- **Base**: v1 小程序无 `artifacts` 声明，服务端不下发 `artifactUpload`，Agent 不建临时目录，行为与 `v0.1.1` 完全一致。
- **Bad**: 脚本往 `LL_ARTIFACT_DIR` 放指向 `/etc/passwd` 或宿主机文件的符号链接 → Agent `lstatSync` 拒绝上传且返回 `E_DENY`。

### 6. Tests Required
- `tests/device-apps-unit.mjs`：Manifest v2 校验、非法字段拒收、跨平台 `pickRunScript`
- `tests/plugin-artifact-test.mjs`：真实 `agent-node` 端到端验证（产物上传 + inline 预览 + 聊天消息 + `exec-only` 权限拦截 + 超限/失败/符号链接拦截 + `?refresh=1` 热增删与旧 Agent 降级 + 真实 `plugins/quick-screenshot` 截屏）

### 7. Wrong vs Correct
#### Wrong
- 给 Agent 下发 `apiToken` 让其直接调用户上传 API，或把截图写到硬编码路径并放宽 `pathGuard` 白名单。
- Windows 截屏脚本无条件调用 `WTSQueryUserToken`（仅 `LocalSystem` Session 0 有效，普通用户态 `agent-node` 必报 Win32 1314）。

#### Correct
- 由服务端签发一次性、限体积、短 TTL 的 `transferToken`（`reserveArtifactUpload`），Agent 只扫独占 `LL_ARTIFACT_DIR` 且 `lstatSync` 拒符号链接。
- Windows 截屏脚本先检查 `Process.GetCurrentProcess().SessionId`：`> 0` 直接本地截屏，`== 0` 才走 `WTSQueryUserToken` 投递控制台桌面。

---

## Scenario: Plugin Marketplace & Device-Sovereign Lifecycle (Phase 2)

### 1. Signatures & Ownership Boundary
- `GET /api/apps/catalog[?deviceId=&category=]` (`auth: read`)
- `GET /api/apps/catalog/:pluginId/bundle/:token` (one-time 5min token, no `apiToken` needed)
- `GET /api/apps/catalog/:pluginId/ui/*` (`auth: read`, strict CSP `connect-src 'none'`)
- `POST /api/devices/:deviceId/apps/install` (**STRICT `isOwnDeviceAuth`** — even `admin` and CLI tokens get `403 E_DENY`)
- `POST /api/devices/:deviceId/apps/install-requests` (`auth: read` + `assertDeviceAccess`) → `POST .../approve` (**STRICT `isOwnDeviceAuth`**) / `POST .../deny` (`isOwnDeviceAuth || admin`)
- `POST /api/devices/:deviceId/apps/:appId/state` (`enabled: true` requires **STRICT `isOwnDeviceAuth`**; `enabled: false` allows `isOwnDeviceAuth || admin`)
- `DELETE /api/devices/:deviceId/apps/:appId` (`isOwnDeviceAuth || admin`)

### 2. Device-Side Atomic Install Contract (`agent-node/src/pluginManager.js`)
- 持久化：`<appsDir>/plugins.json`（临时文件 + `renameSync` 原子写）。
- 安装流程：证书固定流式拉包（上限 10MB）→ 强制校验 `SHA-256 === expectedSha256`（不匹配抛 `E_SHA` 且不动原目录）→ 路径穿越与 `manifest.json` 校验 → 解包 `.staging-*` → 备份原目录 `.bak-*` 并原子 rename，失败自动恢复原目录。
- 停用态：`app.run` 在服务端与设备侧双重拦截 `enabled === false`（`403 E_DENY`）。

---

## Scenario: Out-of-Process PluginHost, Duplex Stream & Sandboxed UI (Phase 3 & 4)

### 1. Signatures & Isolation Guarantees
- `POST /api/devices/:deviceId/apps/:appId/sessions` (`auth: exec` + Grant + `presence === 'available'` + `runtime === 'worker'` + `enabled !== false`) → `201 { sessionId, wsPath, meta }`
- `DELETE /api/devices/:deviceId/apps/:appId/sessions/:sessionId` (`auth: read`)
- Browser WS: `wss://<host>/ws/plugin-session/:sessionId?token=<one-time-ws-token>`（一次性消费，重放返 401，单设备上限 4 路并发，单帧 <= 1.5MB）
- Agent WSS（遵循 ADR-002 纯 UTF-8 JSON 帧）：
  - `server -> agent`: `plugin.session.open` (RPC), `plugin.stream.data` (one-way), `plugin.signal` (one-way), `plugin.session.close` (one-way)
  - `agent -> server`: `plugin.stream.data`, `plugin.signal`, `plugin.stream.close`
- Process Isolation：`agent-node/src/pluginHost.js` 以独立子进程运行 `worker.mjs`（NDJSON over stdio），进程崩溃仅发 `E_WORKER_CRASH` 关会话，绝不拖垮 Core Agent。
- UI Isolation：`web/pluginBridge.js` 宿主代取 HTML 后以 `<iframe sandbox="allow-scripts" srcdoc>`（无 `allow-same-origin`）加载，且服务端下发 `CSP: connect-src 'none'`，物理隔离主站 Cookie / localStorage / DOM。

### 2. Official Built-in Plugins (`plugins/`)
| Plugin ID | Runtime | Capabilities | Purpose |
|---|---|---|---|
| `quick-screenshot` | `script` | `artifacts.upload`, `desktop.capture` | 一键截图并自动发回聊天流（适配 Win Session 0 / 桌面 / Mac / Linux） |
| `system-pulse` | `script` | `system.inspect` | 跨平台系统概览、磁盘、内存 Top 进程与监听端口观测 |
| `remote-terminal` | `worker` | `stream.duplex`, `pty` | 浏览器内持久交互终端（支持手机快捷按键） |
| `screen-control-lite` | `worker` | `stream.duplex`, `desktop.capture`, `desktop.input` | 443 全网必通的轻量看屏与键鼠轻操控（默认只读） |
| `remote-desktop-webrtc` | `worker` | `webrtc.signal`, `stream.duplex`, `desktop.capture`, `desktop.input` | 支持 `plugin.signal` WebRTC 协商 + Windows 常驻高速采集引擎 + 手机悬浮触控板 UI |

---

## Scenario: C# Agent (`AnyDoorAgent.exe`) Dual-Agent Parity & Pre-Deploy Gate (Phase 5)

### 1. C# Runtime Parity (`agent/src/PluginRuntime.cs` + `AgentCore.cs`)
- `AgentConfig.AppsDir` 默认落于 `<profileRoot>/apps`（与 `inbox`/`logs` 同级，多网模式天然隔离）。
- `AgentCore` 版本升级为 `0.2.0`（`AssemblyInfo.cs` 同步 `0.2.0.0`，经 `agent/build.ps1` 输出无 BOM UTF-8 `agent/bin/agent-manifest.json` 供 `SelfUpdate.cs` 自动滚动升级 Windows 服务机）。
- 上线握手 `hello.ok` 后立即异步上报 `apps.list`；断连/退出自动 `CloseAll()` 清理所有 Worker 子进程。
- 全量对齐 `agent-node` 信令：`apps.refresh`、`app.install`、`app.setState`、`app.uninstall`、`app.run`（`LL_APP_*` + 独占 `LL_ARTIFACT_DIR` + `ReparsePoint` 符号链接拦截 + `X-File-Sha256` 上传）、`plugin.session.open`、`plugin.stream.data`、`plugin.signal`、`plugin.session.close`。
- **零 NuGet 约束**：全部基于 .NET Framework 4.x 内置库；`JavaScriptSerializer` 反序列化数组同时兼容 `IList`（`ArrayList` / `object[]`），`MaxJsonLength` 提高至 8MB。

### 2. Pre-Deploy Fleet Availability & First-Screen Verification Gate
> 根因教训（2026-12-29 CloudCone 上线复盘）：禁止在「只跑完 `agent-node` 单测 + 看到 `/api/apps/catalog` 返回 200」后就宣布上线完成。

- **上线前必须核对目标线上车队构成**：确认在线机器跑的是 C# `AnyDoorAgent.exe` 还是 `agent-node`，版本是否支持新协议；如涉及 Windows C# 机，必须同步构建并上传 `agent/bin/AnyDoorAgent.exe` + `agent/bin/agent-manifest.json` 触发自更新。
- **前端首次进入零安装态体验**：`web/components/appsView.js` 在设备首次加载且 `installed === 0 && marketCount > 0` 时自动落焦到「工具市场」页签（不展示空白的 `已安装 (0)` 页），并在设备尚未上报插件能力时给出诚实的升级提示横幅。
- **验证测试**：`tests/csharp-plugin-test.mjs` 真实拉起编译产物 `agent/bin/AnyDoorAgent.exe` 完成全链路 7 项端到端验证。




