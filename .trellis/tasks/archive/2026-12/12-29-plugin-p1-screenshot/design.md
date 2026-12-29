# 技术设计：Phase 1 — 插件产物回传通道、免重连刷新与「一键截图」插件

> 对应 PRD：`.trellis/tasks/12-29-plugin-p1-screenshot/prd.md`
> 参考规范：`.trellis/spec/backend/directory-structure.md`、`.trellis/spec/backend/error-handling.md`、`.trellis/spec/frontend/component-guidelines.md`

---

## 1. 组件边界与数据流

```mermaid
sequenceDiagram
  participant Web as Web (appsView / Chat)
  participant Srv as Server (server.js + TransferManager)
  participant Agt as agent-node (agent.js + apps.js)
  participant Scr as Plugin Script (quick-screenshot)

  Web->>Srv: POST /api/devices/:id/apps/quick-screenshot/run
  Note over Srv: 校验 auth(exec + transfer) / Grant / presence / manifest.artifacts.enabled
  Srv->>Srv: transfers.reserveArtifactUpload({deviceId, actor, maxBytes})
  Srv->>Agt: WSS RPC app.run { appId, params, timeoutMs, artifactUpload: { transferId, url, maxBytes } }
  Agt->>Agt: 创建独占临时目录 LL_ARTIFACT_DIR (os.tmpdir()/anydoor-art-<rand>)
  Agt->>Scr: spawn(script, env: { LL_APP_*, LL_ARTIFACT_DIR })
  Scr-->>Agt: 写入 screenshot-*.png 到 LL_ARTIFACT_DIR，exit 0
  Agt->>Agt: 校验目录内普通文件（拒符号链接/目录/超 maxBytes）+ 计算 sha256
  Agt->>Srv: HTTPS PUT /transfer/:token (复用 tls.uploadFile + X-File-Sha256)
  Srv-->>Agt: 200 { ok: true, size, sha256 }
  Agt->>Agt: 删除 LL_ARTIFACT_DIR（finally 必定清理）
  Agt-->>Srv: RPC app.result { exitCode, stdout, stderr, ..., artifact: { transferId, filename, size, sha256 } }
  Srv->>Srv: transfers.finalizeArtifactUpload(transferId, { filename, sha256 })
  Srv->>Srv: messageStore.add(kind:'file', status:'ready', transferId, appId) + pushMessage
  Srv-->>Web: 200 { ok: true, data: { ..., artifact: { transferId, filename, size, sha256, msgId } } }
  Note over Web: 聊天流收到 SSE 自动渲染图片气泡；appsView 渲染缩略图+保存按钮
```

核心设计原则：
1. **零新增依赖**：复用现有 `TransferManager.handleAgentPush`（`PUT /transfer/:token`）与 `agent-node/src/tls.js` 的 `uploadFile()`。
2. **不给 Agent 下发 `apiToken`**：沿用一次性 `transferToken`，服务端控制有效期、体积上限和吊销时机。
3. **服务端 `server.js` 防继续膨胀**：将 Phase 1 新增的产物收尾、刷新协调逻辑独立抽到 `server/src/appsHelper.js`（纯协调模块），`server.js` 中路由保持精简胶水（<60 行新增）。

---

## 2. Manifest v2 增量契约（`agent-node/src/apps.js`）

在 `parseManifest(dirName, rawText)` 中新增 3 个可选字段校验（严格校验，不静默回退）：

```js
export const APP_KINDS = new Set(['action']); // Phase 2/3 再扩 'service' / 'link'
export const DEFAULT_ARTIFACT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
export const MIN_ARTIFACT_MAX_BYTES = 1024;
export const MAX_ARTIFACT_MAX_BYTES = 50 * 1024 * 1024; // 50 MB
```

| 字段 | 校验规则 | 缺省值 |
|---|---|---|
| `version` | 可选字符串，`^[0-9A-Za-z._-]{1,32}$`；非字符串或格式非法 → invalid | `""`（兼容 v1） |
| `kind` | 可选字符串，必须在 `APP_KINDS` 内；非法值 → invalid | `"action"` |
| `artifacts` | 可选对象（非 null/数组）；`enabled` 须为 boolean；`sendToChat` 可选 boolean（缺省 `true`）；`maxBytes` 可选有限整数，须在 `[1024, 52428800]` 内，越界或非数字 → invalid | `null`（等价 disabled） |

`toPublicApp(app)` 对外透出：
- 保留原全部字段；
- 若 `app.version` 非空则透出 `version`；
- 透出 `kind`（默认 `'action'`）；
- 若 `app.artifacts?.enabled` 为 `true`，透出 `artifacts: { enabled: true, sendToChat: !!app.artifacts.sendToChat, maxBytes: app.artifacts.maxBytes }`（否则省略或 `null`，确保老前端无感）。

---

## 3. 服务端数据面与接口设计

### 3.1 `TransferManager` 新增 3 个方法（`server/src/transferManager.js`）

不改动现有 `startUpload` / `startDownload` 语义，仅增量添加：

1. **`reserveArtifactUpload({ deviceId, actor, maxBytes })`**
   - 生成 `transferId`（`art-${randomUUID}`），创建 `transfer` 记录：
     - `direction: 'download'`（复用现有下载通道的预览/保存接口 `/api/transfers/:id/download`）
     - `status: 'transferring'`
     - `source: 'app-artifact'`
     - `maxBytes: Math.min(maxBytes || 20MB, this.config.storage.maxFileSizeBytes)`
     - `filename: 'artifact.bin'`（收尾时以 Agent 上报的清洗后 basename 覆盖）
   - 调 `this._issueToken(transferId, deviceId, 'push')`，返回 `{ transferId, token, url: '${publicBaseUrl}/transfer/${token}', maxBytes }`。
2. **`handleAgentPush` 单行增强**
   - 体积校验从固定 `this.config.storage.maxFileSizeBytes` 改为 `const maxBytes = transfer.maxBytes || this.config.storage.maxFileSizeBytes;`（既有普通下载 `transfer.maxBytes` 为空，行为 100% 不变）。
3. **`finalizeArtifactUpload(transferId, { filename, sha256 })`**
   - 吊销一次性 token；
   - 校验 `fs.existsSync(transfer.stagingPath)` 与 `transfer.size > 0`；
   - 若调用方提供 `sha256` 且与 `transfer.sha256` 不一致 → 清理暂存文件、置 `failed`（`E_SHA`）并返回 `{ ok: false, code: 'E_SHA', msg: '...' }`；
   - 清洗 `filename`（`path.basename`，剔除控制字符、路径分隔符、`..`，限制长度 <=120，空值回落 `artifact.bin`）；
   - 置 `transfer.status = 'ready'`、`completedAt = Date.now()`、写入历史与 `transfer.update` 事件；
   - 返回 `{ ok: true, transfer: this._publicView(transfer) }`。
4. **`abortArtifactUpload(transferId, reason)`**
   - 吊销 token、从 `this.transfers` 移除并删除暂存文件/`.part`（不写历史噪声，防止空跑污染传输列表）。

### 3.2 REST 与 RPC 契约

#### A. 刷新清单

```
GET /api/devices/:deviceId/apps?refresh=1    auth: read
```

- 无 `refresh=1`：行为 100% 同现有代码。
- 带 `refresh=1` 且设备在线：
  - 服务端向 Agent 发送 RPC `apps.refresh`（超时 5000ms）；
  - Agent 重新调用 `scanApps(this.profile.appsDir)`，返回 `{ apps, invalid }`，服务端同时更新 `appsStore.set(deviceId, ...)` 并广播 SSE `apps.changed`；
  - 若设备离线、或旧版 Agent 返回 `E_INTERNAL`（不支持的消息类型）或超时：**不报错**，平滑降级返回既有 `appsStore` 缓存并附带 `refreshed: false`（成功时 `refreshed: true`）。

#### B. 运行小程序 + 产物回传

```
POST /api/devices/:deviceId/apps/:appId/run   auth: exec
```

增量闸门与逻辑（在 `server/src/appsHelper.js` 封装）：
1. **权限复核**：若目标小程序声明 `artifacts?.enabled === true`：
   - 校验调用方具备 `transfer` scope（无则 403 `E_DENY`：`运行带文件回传的小程序需要 transfer 权限`）；
   - 若开启 Grant 策略且跨设备调用非 admin：同时校验 `grants.hasGrant(bound, deviceId, 'transfer')`（沿用 `E_GRANT_REQUIRED` 提示）。
2. **预留上传槽位**：调用 `transfers.reserveArtifactUpload(...)`，在 `app.run` RPC `data` 中附带：
   ```json
   {
     "appId": "quick-screenshot",
     "params": { "format": "png" },
     "timeoutMs": 30000,
     "artifactUpload": {
       "transferId": "art-...",
       "url": "https://.../transfer/<one-time-token>",
       "maxBytes": 20971520
     }
   }
   ```
3. **收尾与聊天流落盘**：
   - `app.run` 正常返回且 `data.artifact?.transferId === reserved.transferId`：
     - 调用 `transfers.finalizeArtifactUpload(...)`；
     - 若成功且 `target.artifacts.sendToChat !== false`：
       - 写入 `messageStore.add({ deviceId, kind: 'file', direction: 'inbound', actor: req.auth.actor, sender: senderSnapshot(req.auth, null), visibility: 'public', status: 'ready', data: { transferId, filename, size, sha256, transferDirection: 'download', transferStatus: 'ready', appId, appName: target.name } })`；
       - 调 `pushMessage(fileMsg)` 实时推送到聊天流；
       - 在 `app.run` HTTP 响应 `data.artifact` 中补上 `msgId: fileMsg.msgId` 与 `transferId`；
   - 任何异常、非 0 退出、超时或脚本未产生产物：调用 `transfers.abortArtifactUpload(reserved.transferId)`，确保零泄漏。
4. **审计**：`audit.write({ action: 'app.run', ..., artifact: finalized ? { transferId, filename, size, sha256 } : null })`。

> **关键核对（防图片预览坑）**：检查 `web/app.js` 的 `getPreviewUrl(msg)`——它通过 `msg.data.transferId` 请求 `/api/transfers/:transferId/download`（带认证 Cookie/Bearer）并转成 Blob URL 给 `<img src>`。因为我们复用了 `direction: 'download'` + `status: 'ready'` 的标准 transfer，**无需改动下载接口或 `fileCard.js` 核心逻辑，图片气泡、点击放大、保存到本机全部自动生效！**

---

## 4. Agent 侧设计（`agent-node/src/agent.js` & `agent-node/src/apps.js`）

1. **`_handlerFor` 新增 `case 'apps.refresh'`**：
   - 重新扫描 `scanApps(this.profile.appsDir)`，返回 `{ apps: apps.map(toPublicApp), invalid }`（不依赖断线重连）。
2. **`_runApp(msg)` 支持 `LL_ARTIFACT_DIR` 与产物安全收集**：
   - 仅当 `app.artifacts?.enabled === true` 且 `msg.data?.artifactUpload?.url` 有效时：
     - 创建独占目录 `fs.mkdtempSync(path.join(os.tmpdir(), 'anydoor-art-'))`；
     - 环境变量增加 `LL_ARTIFACT_DIR: artifactDir`、`LL_ARTIFACT_MAX_BYTES: String(maxBytes)`；
   - 进程结束后（`finally` 中无论成功失败都 `fs.rmSync(artifactDir, { recursive: true, force: true })`）：
     - 若 `result.exitCode === 0 && !result.timedOut` 且存在 `artifactDir`：
       - `fs.readdirSync(artifactDir, { withFileTypes: true })` 枚举一级条目；
       - **安全过滤**：使用 `fs.lstatSync` 严格拒绝符号链接（`isSymbolicLink()`）、子目录、0 字节文件；若存在非法符号链接则记录 `artifactError: 'E_DENY: 拒绝上传符号链接'` 并不上传；
       - 选取 `mtimeMs` 最新的 1 个合法普通文件；
       - 校验 `stat.size <= Math.min(app.artifacts.maxBytes, msg.data.artifactUpload.maxBytes)`，超限记 `artifactError` 并拒绝上传；
       - 计算文件 SHA-256，调用 `uploadFile({ url, srcPath, certSha256: this.profile.certSha256 })`（同时在 `tls.js` 的 `uploadFile` 中补传 `X-File-Sha256` 头以端到端验签）；
       - 成功后在 `app.result` 的 `payload` 中返回 `artifact: { transferId, filename: path.basename(srcPath), size: stat.size, sha256 }`。

---

## 5. 首个标杆插件：`plugins/quick-screenshot/`

仓库内新增示例/官方参考插件目录 `plugins/quick-screenshot/`（Phase 2 将直接被工具市场打包分发）：

```
plugins/quick-screenshot/
├── manifest.json     # id: "quick-screenshot", version: "1.0.0", kind: "action", artifacts: { enabled: true, sendToChat: true, maxBytes: 20971520 }
├── run.ps1           # Windows: 自动探测 Session 0 (SYSTEM) vs 交互桌面 (Session > 0)
└── run.sh            # macOS (screencapture -x) / Linux (grim / scrot / gnome-screenshot)
```

### `run.ps1` 上下文自适应关键逻辑（修正二次审计发现的 Session 0 陷阱）

1. 读取 `$env:LL_ARTIFACT_DIR`（无则退出并报清晰错误），读取 `$env:LL_APP_FORMAT`（`png` / `jpg`，默认 `png`），拼接输出文件名 `screenshot-YYYYMMDD-HHmmss.<ext>`。
2. 判断当前会话：
   - `[System.Diagnostics.Process]::GetCurrentProcess().SessionId`：
     - **`SessionId -gt 0`（普通交互桌面会话，如用户态 `agent-node`）**：直接在本进程加载 `System.Windows.Forms` / `System.Drawing` 截 `VirtualScreen` 并保存（支持多显示器 + DPI 感知 `SetProcessDPIAware`），无需 `WTSQueryUserToken`！
     - **`SessionId -eq 0`（Windows 服务态 / `NT AUTHORITY\SYSTEM`，如 `大漂亮` 的服务上下文）**：复用已验证的 `WTSGetActiveConsoleSessionId` + `WTSQueryUserToken` + `CreateProcessAsUser(winsta0\default)` 投递 `-Capture` 到活动控制台桌面，等待文件落盘（>1024 字节）。
3. 成功后打印简短摘要（分辨率与字节数，不刷屏）。

### 跨平台脚本挑选（`agent-node/src/apps.js` 小改进）

现有 `pickRunScript` 固定按 `['run.ps1', 'run.bat', 'run.sh']` 顺序挑脚本——这意味着当一个跨平台插件目录**同时**放了 `run.ps1` 和 `run.sh` 时，在 Linux/macOS 上会错误挑中 `run.ps1` 并去找 `pwsh`！
- **顺手修复**：`pickRunScript` 按 `process.platform === 'win32'` 区分优先级：
  - Windows：`['run.ps1', 'run.bat', 'run.sh']`
  - macOS / Linux：`['run.sh', 'run.ps1', 'run.bat']`
- 对原有单脚本目录 100% 兼容，同时让跨平台官方插件包一份目录通吃 Win/Mac/Linux！

---

## 6. 前端改造（`web/components/appsView.js` + `web/app.js` + `web/components/ui.js`）

严格遵循 `.trellis/spec/frontend/component-guidelines.md`：
1. `appsView.js`：
   - `initAppsView({ api, getPreviewUrl, onDownloadTransfer })` 注入预览与下载回调（避免反向 import `app.js`）；
   - 「🔄 刷新」按钮调用 `GET /api/devices/:id/apps?refresh=1`；
   - 卡片标题区对 `app.artifacts?.enabled` 显示柔和标签 `回传文件`；
   - 「最近运行」卡片若 `rec.data?.artifact` 存在：渲染产物区（图片直接显示可点击放大的缩略图 +「保存」按钮 +「已同步到聊天」提示；非图片显示文件名/大小 +「保存」按钮）。
2. `ui.js` `COPY` 表补充新增文案；所有动态文本一律走 `el(..., { text })`。
3. `style.css` 新增 `.app-artifact-box` / `.app-artifact-img` 样式，确保 `<=768px` 移动端图片自适应宽与 `44px` 触控高度。

---

## 7. 兼容性、回滚与 `大漂亮` 测试策略

### 兼容性与回滚
- 所有新增字段与接口参数均为可选，老 Agent / 老前端 / 老 manifest 零破坏。
- 若需回滚 Phase 1：直接切回标签 `v0.1.1`（或撤销 `feat/plugin-system` 上 Phase 1 commit），零数据结构迁移。

### `大漂亮` 实机测试方案（绝对零污染生产配置）
- 实测已知：`大漂亮`（`hostname=chemclin`，Windows 11，Node `v24.12.0`）上已有生产 C# 服务（`大漂亮`，`SYSTEM`）与 `chemclin`（`agent-node`）。
- 测试策略：
  1. **本地自动化测试先行**：在开发机跑完 unit + API + real `agent-node` 全套集成测试（覆盖 AC-1～AC-12）；
  2. **`大漂亮` 独立隔离实测**：只在临时隔离目录（如 `C:\anydoor-p1-test\`，独立自签端口与独立临时 config）验证 `quick-screenshot/run.ps1` 在 **Session 0（`SYSTEM`）** 与 **交互会话** 两种模式下的真实截图质量与产物回传，**绝不改动 `大漂亮` 现有生产 `AnyDoorAgent` 服务或 CloudCone 线上配置**，测完清理临时目录。
