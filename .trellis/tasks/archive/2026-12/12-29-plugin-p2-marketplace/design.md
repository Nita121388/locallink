# 技术设计：Phase 2 — 工具市场与设备主权生命周期

## 1. 模块划分（不膨胀 `server.js`）
- `server/src/appsCatalog.js`：扫描 `plugins/` 生成确定性 JSON bundle（base64 文件表 + SHA-256 + 体积），维护一次性 bundle 下载 token（5 分钟 TTL）与安装申请队列（`installRequests` 内存 + `data/plugin-requests.jsonl`）。
- `server/src/appsRoutes.js`：独立路由注册模块 `registerAppsMarketplaceRoutes(app, deps)`，挂载市场目录、bundle 下载、本机安装、安装申请/审批/拒绝、启停、卸载路由；`server.js` 只调用一行注册。
- `agent-node/src/pluginManager.js`：管理 `<appsDir>/plugins.json`，实现 `installPlugin`（拉包 → 验 SHA-256 → 校验 manifest & 路径 → 暂存解包 → 原子切换/失败回滚）、`setPluginEnabled`、`uninstallPlugin`。
- `agent-node/src/apps.js`：新增可选 `category`、`platforms`、`capabilities`、`hasUi` 校验；`scanApps(rootDir, pluginState)` 支持识别已停用插件（`disabledApps`），避免已停用插件被 `app.run` 执行。
- `plugins/system-pulse/`：跨平台（Win/Mac/Linux）运行态与进程/端口观测插件。
- `web/components/appsView.js` + `web/index.html` + `web/style.css`：双页签「🧩 已安装 / 🏪 工具市场」+ 本机待审批条 + Pulse 风格状态与管理操作。

## 2. 安全边界（对齐 `execPolicy`）
- 本机判定：`isSelfCaller(req, deviceId)` 与 `server.js` 的 `execPolicy` 保持一致（`req.auth?.deviceId === deviceId` 或本机 IP/loopback 绑定）。
- 扩权（`install` / `approve` / `enable`）：严格 `isSelfCaller`；非本机（哪怕 `admin`）直接 `403 E_DENY`。
- 收紧（`disable` / `uninstall` / `deny`）：`isSelfCaller || isAdmin`。
- 停用态拦截：`app.run` 仅允许 `enabled !== false` 的已注册小程序，停用后在服务端与设备端双重拒绝。
