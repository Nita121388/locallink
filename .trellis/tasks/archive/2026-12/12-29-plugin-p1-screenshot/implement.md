# 执行计划：Phase 1 — 插件产物回传通道、免重连刷新与「一键截图」插件

> 分支：`feat/plugin-system`（基线标签：`v0.1.1`，绝不触碰 `audit/2026-12-10`）
> 前置门禁：须经用户评审 `prd.md` / `design.md` / `implement.md` 并执行 `task.py start 12-29-plugin-p1-screenshot` 后再动代码。

---

## 1. 有序实施清单

### Step 1：Manifest v2 增量解析 + 跨平台脚本挑选（`agent-node/`）
- [x] 修改 `agent-node/src/apps.js`：
  - 导出 `APP_KINDS`、`DEFAULT_ARTIFACT_MAX_BYTES`、`MIN_ARTIFACT_MAX_BYTES`、`MAX_ARTIFACT_MAX_BYTES`；
  - `parseManifest` 增加可选 `version`、`kind`、`artifacts` 严格校验（不静默回退）；
  - `toPublicApp` 透出 `version`、`kind`、`artifacts`；
  - `pickRunScript` 按 `platform` 调整默认优先级（Win 优先 `.ps1`，Unix 优先 `.sh`，支持测试传入 `platform` 参数）。
- [x] 扩展 `tests/device-apps-unit.mjs`：覆盖新字段正反例与跨平台脚本挑选。

### Step 2：Server 产物上传槽位与 `apps.refresh`（`server/`）
- [x] 修改 `server/src/transferManager.js`：
  - 新增 `reserveArtifactUpload` / `finalizeArtifactUpload` / `abortArtifactUpload`；
  - `handleAgentPush` 尊重 `transfer.maxBytes` 上限。
- [x] 新增 `server/src/appsHelper.js`：
  - 封装 `refreshDeviceApps`（带旧版 Agent 平滑降级）与 `finalizeRunArtifact`（验签 + `messageStore.add` 写入聊天图片/文件消息 + `pushMessage`）。
- [x] 修改 `server/src/server.js`（仅最小胶水）：
  - `GET /api/devices/:deviceId/apps` 支持 `?refresh=1`；
  - `POST /api/devices/:deviceId/apps/:appId/run` 在 `artifacts.enabled` 时校验 `transfer` 权限/Grant、预留槽位、传递 `artifactUpload`、执行后收尾或回收并记审计。

### Step 3：Agent 侧 `apps.refresh` 与 `LL_ARTIFACT_DIR` 安全上传（`agent-node/`）
- [x] 修改 `agent-node/src/tls.js`：`uploadFile` 支持可选 `sha256` 参数并发送 `X-File-Sha256` 头。
- [x] 修改 `agent-node/src/agent.js`：
  - `_handlerFor` 增加 `case 'apps.refresh'`；
  - `_runApp` 在 `artifacts.enabled && artifactUpload?.url` 时创建独占临时目录、注入 `LL_ARTIFACT_DIR` / `LL_ARTIFACT_MAX_BYTES`、安全枚举（`lstatSync` 拒绝符号链接/目录/超体积）、计算 SHA-256 并上传、在 `finally` 中必清临时目录。

### Step 4：首个标杆插件 `plugins/quick-screenshot/`
- [x] 新增 `plugins/quick-screenshot/manifest.json`（含 `format` choice 参数 + `artifacts` 声明）。
- [x] 新增 `plugins/quick-screenshot/run.ps1`（DPI 感知 + 自动区分 Session 0 与交互会话 + 输出至 `LL_ARTIFACT_DIR`）。
- [x] 新增 `plugins/quick-screenshot/run.sh`（macOS `screencapture -x` + Linux 图形会话探测）。

### Step 5：前端「刷新真重扫」与产物结果预览（`web/`）
- [x] 修改 `web/components/ui.js`：补充 `COPY` 文案。
- [x] 修改 `web/components/appsView.js` & `web/app.js`：
  - 注入 `getPreviewUrl` / `onSaveArtifact` 回调；
  - 「🔄 刷新」请求 `?refresh=1`；
  - 卡片显示 `回传文件` 标记；运行结果卡片展示产物缩略图（点开复用 Lightbox）/ 保存按钮 / 同步到聊天提示。
- [x] 修改 `web/style.css`：补产物预览区与移动端 `<=768px` 响应式样式。

### Step 6：自动化测试 + `大漂亮` 实机验证
- [x] 扩展 `tests/device-apps-test.mjs` 与 `tests/device-apps-agent-test.mjs`（或新增 `tests/plugin-artifact-test.mjs`）覆盖 AC-1 ～ AC-12（含符号链接拦截、超大小拦截、非 0 退出回收槽位、`transfer` 权限拦截、`apps.refresh` 与旧 Agent 降级）。
- [x] 跑全量核心回归测试。
- [x] 在 `大漂亮` 临时隔离目录实测 `quick-screenshot/run.ps1`（验证真实截屏 PNG 输出 >4KB 且不改动生产配置），测完清理临时文件。

---

## 2. 验证命令清单

```powershell
# 1. 语法检查
Get-ChildItem server/src/*.js, agent-node/src/*.js, web/*.js, web/components/*.js | ForEach-Object { node --check $_.FullName }

# 2. Phase 1 专项与小程序套件
node tests/device-apps-unit.mjs
node tests/device-apps-test.mjs
node tests/device-apps-agent-test.mjs

# 3. 核心功能防回归套件
node tests/feedback-test.mjs
node tests/perspective-test.mjs
node tests/exec-policy-test.mjs
node tests/e2e-test.mjs
node tests/personal-e2e-test.mjs
```

---

## 3. 评审门禁与回滚点

- **开发前门禁**：用户确认本计划后，再运行 `python ./.trellis/scripts/task.py start 12-29-plugin-p1-screenshot`。
- **提交前门禁**：Phase 2.2 全量 `trellis-check`（规范核对 + 全部测试全绿 + `git diff` 确认零无关改动）。
- **回滚点**：
  - 生产/公司内网基线随时可用 `git checkout v0.1.1`；
  - Phase 1 完成后在 `feat/plugin-system` 单独提交并打标签 `plugin-p1`，未获用户确认前不合入 `audit/2026-12-10`、不自动部署生产。
