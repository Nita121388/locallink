# PRD：Phase 4 — 通用 WebRTC 信令通道（`plugin.signal`）与高阶远程桌面插件

> 父任务：`12-29-plugin-marketplace` · 依赖 Phase 3（`plugin-p3`）

## 目标
1. 端到端验证通用 **`plugin.signal`** 双向信令转发（Browser WS ↔ Server `PluginSessionBroker` ↔ Agent `PluginHost` ↔ Worker），Server 零编解码、零业务耦合。
2. 交付高阶远程桌面插件 **`plugins/remote-desktop-webrtc/`**：
   - 支持完整的 `plugin.signal` 能力协商与 SDP/ICE 信令通道（预留可选原生 WebRTC 媒体适配层对接，无需改核心）；
   - 内置**零依赖持久化高速桌面采集与输入引擎**（Windows 常驻单实例 Helper 编译一次 P/Invoke，帧耗时较单次拉起下降 10 倍以上，输入响应 <50ms，支持自动背压与 2/5/10 fps 调节）；
   - 借鉴 `TailRemote` / `KuKu Remote` / `Ferry Remote` 交互精髓，提供**桌面自适应/拉满模式、仅查看/操控切换、以及手机竖屏底部悬浮触控板 + 滚轮 + 快捷功能键**。
3. 完成全阶段回归验收（Phase 1～4 + 既有核心测试全绿）并归档整个插件体系任务树。

## 验收标准
- AC-1：`plugin.signal` 双向透传 `negotiate` / `offer` / `answer` / `ice` 帧，往返完整不丢字段。
- AC-2：从工具市场一键安装 `remote-desktop-webrtc`，启动会话后持续抓取多帧真实桌面 JPEG，热态单帧耗时显著低于冷启动且全部通过 JPEG 魔数校验。
- AC-3：支持 `mode: view-only` 默认只读保护，未切换控制模式不注入输入；输入指令返回 `input.ack`。
- AC-4：全部 Phase 1 / 2 / 3 / 4 测试及核心回归（`device-apps`、`feedback`、`perspective`、`exec-policy`、`e2e`、`personal-e2e`）100% 通过，且稳定基线 `v0.1.1`（`audit/2026-12-10`）零改动。
