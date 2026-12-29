# PRD：AnyDoor 插件系统与复杂远程控制演进（父任务）

## 1. 背景与目标

AnyDoor 当前核心链路（文本、文件、受控执行、设备配对、权限审批）已稳定运行在个人云端（`v0.1.1`）与公司内网环境。随着远程办公与手机端操控多台设备的需求增强，我们需要进一步扩展能力——从轻量动作（如「一键截图并发送过来」）逐步演进到复杂交互式远程控制（对标 `TailRemote`、`KuKu Remote`、`Ferry Remote` 的浏览端免装客户端、实时看屏、交互终端、低延迟桌面操控等体验）。

核心目标：
- **借鉴 DeepSeek Harness「一切皆插件」的微内核思路**，把现有「小程序（`12-12-device-apps`）」演进为一套**独立隔离、按设备主权选装的能力插件系统**；
- **严格守住现有核心功能稳定**：不把重型远程控制逻辑硬编码进核心服务端或核心 Agent，不破坏现有文本/文件/exec/小程序 v1 契约，且所有变更在独立分支 `feat/plugin-system` 分阶段验收、可随时回滚至 `v0.1.1`。

## 2. 架构不变式（跨全部子任务红线）

1. **核心极简与向后兼容**：所有插件能力均为增量可选扩展；未安装插件的设备与旧版 Agent / 旧版前端行为 100% 不变。
2. **三层隔离防崩溃**：设备侧插件运行在独立子进程（Worker Crash 不影响 Core Agent 在线）；Web 交互插件运行在受限 `<iframe sandbox="allow-scripts">`（UI 异常不拖垮主站且拿不到凭证）；服务端仅转发通用通道（不加载第三方插件代码、不碰媒体编解码）。
3. **设备主权铁律（对齐现有 `execPolicy`）**：每台设备独立决定是否安装/启用某个插件（扩权只能本机发起或本机审批同意，连 `admin` 也不得静默强装；禁用/卸载可作为安全阀随时生效）。
4. **零新增核心依赖**：`server/` 保持仅 `express` + `ws`，`web/` 保持零构建原生 ESM，内网离线环境可用。

## 3. 子任务拆分地图（4 阶段渐进交付）

| 阶段 | 子任务目录 | 核心交付 | 依赖顺序 | 状态 |
|---|---|---|---|---|
| **Phase 1** | `12-29-plugin-p1-screenshot` | 产物回传通道（`artifactUploadUrl` → 聊天流图片气泡）+ `apps.refresh` 免重连刷新 + 首个标杆插件「一键截图并发送（`quick-screenshot`）」 | 无（基线 `v0.1.1`） | `completed` (`plugin-p1`) |
| **Phase 2** | `12-29-plugin-p2-marketplace` | 工具市场 Catalog（本地缓存优先 + SHA-256）+ 设备侧 `PluginManager` & `plugins.json` + 设备主权安装/审批/更新/卸载 + Web「已安装 / 工具市场」视图 + `system-pulse` | 依赖 Phase 1 | `completed` (`plugin-p2`) |
| **Phase 3** | `12-29-plugin-p3-stream-ui` | 独立进程 `PluginHost` + 通用双向流 `plugin.stream`（443 全网必通）+ 沙箱 iframe UI 槽位与 Bridge SDK + `remote-terminal` & `screen-control-lite` | 依赖 Phase 2 | `completed` (`plugin-p3`) |
| **Phase 4** | `12-29-plugin-p4-webrtc-remote` | 通用信令通道 `plugin.signal`（WebRTC SDP/ICE 中继）+ `remote-desktop-webrtc`（常驻高速采集/输入引擎 + 手机悬浮触控板 UI）+ 全量回归验收 | 依赖 Phase 3 | `completed` (`plugin-p4`) |

## 4. 跨子任务总验收标准

- 任意阶段完成后，稳定基线 `v0.1.1`（`audit/2026-12-10`）不受影响，且既有核心回归测试全部通过。
- 每个阶段产出可独立验收的功能与独立 Git 阶段标签（`plugin-p1` ～ `plugin-p4`），不出现「半成品阻塞已有能力」的情况。
- 实机验证覆盖 `agent-node` 与用户指定的测试资源机 **`大漂亮`（Windows 11）**，确保不破坏该机现有生产 Agent 配置。
