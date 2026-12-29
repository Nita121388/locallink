# PRD：Phase 2 — 工具市场、设备主权安装与插件生命周期管理

> 父任务：`12-29-plugin-marketplace` · 依赖 Phase 1（`plugin-p1`）

## 目标
1. 提供零依赖内置插件市场（`server/src/appsCatalog.js` + `server/src/appsRoutes.js`），基于 `plugins/` 目录生成带 SHA-256 校验的确定性插件包，内网离线环境也能直接分发安装。
2. 落实**设备主权铁律（与 `execPolicy` 完全对齐）**：
   - 安装 / 启用 / 更新插件（扩权）**仅限目标设备本机**发起或审批同意，连 `admin` 也不得静默给他人设备安装；
   - 远端用户可向目标设备发起「安装申请」，目标设备本机可见待审批条并选择「同意并安装」或「拒绝」；
   - 停用 / 卸载（收紧安全阀）设备本机可随时操作，`admin` 保留安全阀能力。
3. 设备侧新增 `PluginManager`（`agent-node/src/pluginManager.js`）维护 `plugins.json`，支持拉包 → SHA-256 验签 → 原子解包替换 → 失败回滚 → 停用/启用/卸载 → 立即上报最新清单。
4. 上架第 2 个官方插件 **`plugins/system-pulse/`**（跨平台系统运行态、内存/磁盘/进程/端口概览），Web「🧩 小程序」视图升级为 **「🧩 已安装」+「🏪 工具市场」** 双页签。

## 验收标准
- AC-1：`GET /api/apps/catalog?deviceId=...` 返回内置市场清单（`quick-screenshot`、`system-pulse`）及目标设备安装态。
- AC-2：设备本机调用 `POST /api/devices/:id/apps/install` 成功拉包、验 SHA-256、原子落盘并刷新 `apps.list`，立即可运行。
- AC-3：非本机（含 `admin`）直接调用 `install` / `enable` 被 `403 E_DENY` 拦截。
- AC-4：远端发起安装申请 → 目标设备本机 `approve` 后自动安装成功；`deny` 后拒绝且不安装。
- AC-5：SHA-256 不匹配或损坏包被 Agent 拒绝，且不破坏该设备已有已装插件。
- AC-6：`state` 停用插件后，运行返回 `403/404` 拦截但仍保留在 `plugins.json` 中，本机重新启用后恢复运行。
- AC-7：卸载后目录与 `plugins.json` 记录一并清理，清单立即移除。
- AC-8：所有 Phase 1 与既有核心回归测试 100% 通过。
