# PRD：Phase 1 — 插件产物回传通道、免重连刷新与「一键截图」插件

> 父任务：`12-29-plugin-marketplace`
> 依赖基线：已打标签的 `v0.1.1`（分支 `feat/plugin-system`）

## 1. 目标

在现有设备小程序 MVP（`12-12-device-apps`）基础上，补齐插件化体系的第一块核心拼图：
1. **产物回传能力**：允许声明了 `artifacts` 的插件把生成的图片/文件通过既有文件暂存通道回传，并在当前设备聊天流中自动生成一条原生文件/图片气泡（支持缩略图预览、点击放大、保存到本机）。
2. **清单免重连刷新**：支持从网页/API 主动触发设备重新扫描本机 `apps/` 目录并立即上报最新清单，不再需要重启/重连 Agent 才能看到新放进去或刚删掉的插件。
3. **首个官方标杆插件 `quick-screenshot`（一键截图并发送）**：设备主人放进本机 `apps/quick-screenshot/` 后，调用方在网页或 CLI 点一下即可截下目标机当前屏幕并直接收到图片消息。

## 2. 非目标（本期明确不做）

- 不做远端点击「安装/卸载」插件市场 UI 与包拉取器（留给 Phase 2）。
- 不做双向实时流 `plugin.stream`、沙箱 iframe UI 或 WebRTC 远控桌面（留给 Phase 3 / Phase 4）。
- 不在服务端直接执行或托管任何插件脚本正文（仍严格遵守「脚本不出设备」）。
- 不强制修改公司内网或生产 CloudCone 线上服务（全部在本机与测试机验证通过后再由用户决定发布）。

## 3. 用户故事

1. 作为调用方，我在目标设备的「🧩 小程序」页点击「📸 一键截图」的「一键运行」，几秒内既能在运行记录里看到截图缩略图，也能在设备「聊天」流里直接看到图片气泡并点开放大或保存。
2. 作为设备主人，我往本机 `apps/` 目录放入（或删除）一个插件后，在网页点「🔄 刷新」即可立刻看到最新清单，无需重启本机 Agent。
3. 作为旧版小程序用户，我之前写好的无 `artifacts` 声明的普通脚本小程序行为 100% 不变，没有任何破坏性改动。
4. 作为安全审计者，未声明 `artifacts.enabled: true` 的小程序即使往磁盘写文件也不会被自动上传；声明了产物的小程序也受单文件体积上限与白名单临时目录约束，绝不能借此越权读取设备上任意文件。

## 4. 功能需求

### FR-1 Manifest v2 增量字段（100% 向后兼容 v1）

在现有 `manifest.json` 规范上新增**可选**字段（缺省完全按 v1 行为处理）：

- `version`（string，可选，上限 32 字符）：插件版本号（如 `"1.0.0"`）。
- `kind`（string，可选，枚举 `action`，默认 `"action"`）：为后续 `service` / `link` 预留，非法值按校验失败处理（不静默回退）。
- `artifacts`（object，可选）：
  - `enabled`（boolean，默认 `false`）：是否允许本次执行回传单个产物文件。
  - `sendToChat`（boolean，默认 `true`）：产物回传后是否自动写入该设备的聊天流。
  - `maxBytes`（number，可选，默认 20 MB，范围 `1024` ～ `50 MB`，超出由服务端/解析器校验拦截）。

### FR-2 产物回传通道（Server-mediated Artifact Upload）

- 调用 `POST /api/devices/:deviceId/apps/:appId/run` 时，仅当目标小程序声明 `artifacts.enabled === true` 且调用方同时具备 `exec` 与 `transfer` 权限（或沿用设备既有授权策略）时，服务端为本次运行预留一个**一次性、短 TTL、限体积**的上传槽位，并将上传地址下发给设备。
- 设备侧在执行插件脚本时，为其创建一个**本次运行独享的临时产物目录**，通过环境变量注入目录路径（不复用 `inbox` 或用户桌面等敏感目录）。
- 脚本执行成功（`exitCode === 0`）后，若该独享临时目录内产出有效文件（本期取单个最新合法文件，拒绝符号链接与目录穿越，且体积不超过 `maxBytes`），Agent 自动计算 SHA-256 并通过既有加密上传通道推回服务端，随后立即清理本地临时目录。
- 若脚本失败、超时或未产出文件，服务端自动回收预留槽位与临时文件，不留垃圾记录。
- 产物就绪且 `sendToChat !== false` 时，服务端自动写入一条 `kind: 'file'` 的消息记录（复用既有下载暂存形态），并实时推送给前端聊天流；图片格式（`.png` / `.jpg` / `.webp` 等）自动呈现为图片气泡，支持懒加载缩略图、点击灯箱放大与保存到本机。

### FR-3 清单免重连刷新（`apps.refresh`）

- 现有 `GET /api/devices/:deviceId/apps` 支持可选查询参数 `?refresh=1`（或专用 `POST /api/devices/:deviceId/apps/refresh`，具体接口形态在 `design.md` 定稿）。
- 设备在线时，服务端向 Agent 下发刷新请求，Agent 重新扫描 `appsDir` 并返回最新清单与更新缓存；设备离线或旧版 Agent 不支持该信令时，平滑降级返回既有缓存清单，绝不报错中断页面。

### FR-4 首个标杆插件：`quick-screenshot`（一键截图并发送）

- 在仓库中提供标准参考插件包（含 `manifest.json` + 跨上下文启动脚本），支持：
  - **Windows 交互式用户会话（Session > 0）**：直接捕获虚拟全屏（支持多屏）并保存为 PNG 到产物目录；
  - **Windows 服务会话（Session 0 / `NT AUTHORITY\SYSTEM`，如 `大漂亮`）**：自动识别并投递到当前活动控制台会话截屏；
  - **macOS**：调用系统 `screencapture -x`（若无屏幕录制权限给出清晰错误提示）；
  - **Linux**：探测 `DISPLAY` / `WAYLAND_DISPLAY` 并调用可用截屏工具（无图形会话时给出明确人话错误，不挂死）。
- 支持可选参数 `format`（`choice`：`png` / `jpg`，默认 `png`），验证「带可选参数 + 产物回传」完整链路。

### FR-5 前端展示增强（零构建原生 ESM）

- 「🧩 小程序」页点击「🔄 刷新」按钮时，对在线设备触发真实重新扫描（而非只重拉服务端旧缓存）。
- 若小程序运行结果带回 `artifact`，在下方「最近运行」卡片里展示产物信息（图片直接显示缩略图 + 点击放大 + 保存按钮，非图片显示文件名与大小 + 保存按钮），并提示已同步到「聊天」流。
- 卡片对声明了 `artifacts.enabled` 的小程序显示简洁徽标（如「回传文件」），移动端 `<=768px` 触控与布局正常。

## 5. 安全与稳定约束

1. **防越权读任意文件**：Agent 只扫描本次运行独占的临时产物目录，严格拒绝符号链接、目录穿越及超体积文件；不放宽 `pathGuard` 白名单。
2. **不给 Agent 扩大凭证权限**：上传走服务端签发的一次性 `transferToken`，不向 Agent 下发 `apiToken`，执行结束立即吊销令牌。
3. **审计完整**：`app.run` 审计记录包含是否产生 `artifact`（`transferId`、`filename`、`size`、`sha256`）。
4. **错误码遵循既有目录**：复用 `E_BAD_REQ` / `E_DENY` / `E_LIMIT` / `E_UNAVAILABLE` / `E_NOT_FOUND` / `E_INTERNAL` 等，不造重复码；校验前置、不静默截断。

## 6. 验收标准

| # | 场景 | 期望结果 |
|---|---|---|
| AC-1 | 现有无 `artifacts` 的 v1 小程序（含全部既有测试） | 100% 行为不变，既有 `device-apps` 全部 75 项断言全绿 |
| AC-2 | `manifest.json` 含合法 `version` / `kind: "action"` / `artifacts` | 解析成功，公开清单包含 `version`、`kind`、`artifacts: { enabled, sendToChat, maxBytes }` |
| AC-3 | `manifest.json` 含非法 `kind` 或越界 `artifacts.maxBytes` | 校验明确报错进入 `invalid`，不静默回退 |
| AC-4 | 运行带 `artifacts.enabled: true` 的小程序并生成 PNG | Agent 自动上传并校验 SHA-256，清理本地临时目录；接口返回 `data.artifact` |
| AC-5 | 产物回传后的聊天流呈现 | 服务端自动落盘一条 `kind: 'file'` 消息，前端聊天视图自动显示图片气泡，支持点击放大与保存 |
| AC-6 | 小程序未声明 `artifacts.enabled` | 服务端不下发上传地址，不触发上传，即使脚本尝试写文件也无产物回传 |
| AC-7 | 产物为符号链接或超过 `maxBytes` | Agent 拒绝上传并返回明确错误，不泄露设备任意文件，服务端回收预留槽位 |
| AC-8 | 脚本执行失败（非 0 退出码）或未生成产物 | 服务端回收一次性上传令牌与暂存槽位，不生成空文件消息 |
| AC-9 | 在线设备新增/删除小程序目录后点刷新 | 无需重连 Agent，刷新即刻反映最新清单；旧版 Agent 不支持刷新时平滑降级不报错 |
| AC-10 | 实机验证（Windows 交互会话 & `大漂亮` 环境） | `quick-screenshot` 成功截出有效 PNG（>4KB）并回传，不破坏 `大漂亮` 现有生产 Agent 配置 |
| AC-11 | 权限与安全闸门 | 缺 `transfer` 权限或无 Grant / `receive-only` / 手机设备调用均被正确拦截并写审计日志 |
| AC-12 | 回归测试 | `device-apps` + `feedback` + `perspective` + `exec-policy` 等核心回归全绿 |
