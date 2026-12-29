# PRD：Phase 3 — 独立进程插件宿主、通用双向流通道与沙箱 UI 槽位

> 父任务：`12-29-plugin-marketplace` · 依赖 Phase 2（`plugin-p2`）

## 目标
1. 设备侧落地 **`PluginHost`（独立进程插件宿主）**：`runtime: "worker"` 插件运行在隔离的独立子进程中，崩溃/异常自动熔断并通知前端，**绝不导致 Core Agent 掉线**。
2. 服务端与 Agent 打通通用双向流通道 **`plugin.stream`**（复用 443 HTTPS/WSS，严格遵守 `ADR-002` 纯 UTF-8 JSON 帧，含并发上限、载荷上限与断线自动回收）。
3. Web 端落地 **沙箱 UI 槽位（`<iframe sandbox="allow-scripts" srcdoc>` + `postMessage` Bridge SDK）**：插件 UI 运行在隔离 null-origin 沙箱内，物理隔离主站 DOM/Cookie/Token，所有通信经宿主代理。
4. 交付 2 个面向真实远程控制的交互插件并上架工具市场：
   - **`plugins/remote-terminal/`**：浏览器内实时交互终端（支持手机端快捷按键）；
   - **`plugins/screen-control-lite/`**：443 全网必通的「实时看屏 + 鼠标/键盘轻操控」（默认只读看屏，可一键切换操控模式）。

## 验收标准
- AC-1：通过市场安装 `remote-terminal` 后建立会话，实时收发命令与输出，关闭会话后 Worker 子进程干净退出。
- AC-2：通过市场安装 `screen-control-lite` 后建立会话，实时拉取真实桌面 JPEG 帧（含宽/高与有效 JPEG 魔数 `FF D8 FF`）。
- AC-3：**进程崩溃隔离**：强杀插件 Worker 子进程后，客户端立即收到 `close`（`E_WORKER_CRASH`），Core Agent WSS 心跳与常规 API 100% 保持在线不受影响。
- AC-4：权限与安全闸门：未安装/已停用插件、`receive-only` 模式、无 `exec` scope 或手机设备无法建立会话；并发超限返回 `429 E_LIMIT`；沙箱 iframe 无 `allow-same-origin` 且 CSP 禁止外连。
- AC-5：全部既有 Phase 1/2 及核心回归测试 100% 通过。
