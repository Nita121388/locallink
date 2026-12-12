# 执行计划：设备路径浏览

> 顺序执行；每步含验证。全部完成后跑一次全量检查（步骤 7）。

## 1. agent-node：`file.roots` + 异步 `_fileList`

- [ ] `agent-node/src/agent.js`
  - [ ] `_handlerFor` 加 `'file.roots': this._fileRoots`
  - [ ] 新增 `_fileRoots()`：见 design §3.1（复用 `_listQuickLocalRoots()` + `pathGuard.roots/unrestricted/inboxDir` + 60s 缓存 + 收件箱 `path:''` 排第一）
  - [ ] `_fileList` 改 `async`：`fs.promises.stat` + `readdir(withFileTypes)` + 50 条/批并发 stat + 超限截断，见 design §3.2
  - [ ] `_persistLocalDirs()` 末尾清 `_rootsCache`
- 验证：`node --check agent-node/src/agent.js`

## 2. C# Agent：`file.roots`

- [ ] `agent/src/PathGuard.cs`：新增 `public bool IsAllowed(string fullPath)`（复用白名单前缀比对；`Unrestricted` 直接 true；inbox 也算 allowed）
- [ ] `agent/src/AgentCore.cs`：消息分支 `file.roots` → `HandleFileRoots()`（DriveInfo.GetDrives + SpecialFolder + inbox `path:""` + PathGuard.IsAllowed 过滤 + 收件箱第一）
- 验证：`powershell -File agent/build.ps1`（编译零警告退出码 0）

## 3. 服务端：`GET /api/devices/:deviceId/file-roots`

- [ ] `server/src/server.js`：紧挨现有 `/files` 路由新增；闸门复制 `/files`（guest 403 / assertDeviceAccess / E_INTERNAL 兜底收件箱），见 design §5
- 验证：`node --check server/src/server.js`

## 4. 网页：位置下拉 + 上一级

- [ ] `web/index.html`：`crumb-bar` 加 `btn-locations` / `btn-browse-up` / `browse-locations` 浮层（design §6.1）
- [ ] `web/app.js`：`openLocations()` / `fetchRoots()`（60s 缓存，按 deviceId）/ `parentOf()` / `renderBrowse()` 根 crumb 移除、⬆ 显隐禁用
- [ ] `web/style.css`：`.popover` + `.picker-dir-item.on` 高亮 + 窄屏规则
- [ ] 访客/离线/缓存快照设备：打开下拉渲染空态文案，不发请求
- 验证：`node --check web/app.js`；手动开 mock 环境过一遍 UI 冒烟

## 5. CLI：`ll.mjs roots`

- [ ] `cmdRoots(ctx)` + 命令注册 + help 文本
- 验证：`node --check skills/locallink/scripts/ll.mjs`

## 6. e2e 断言

- [ ] `tests/e2e-test.mjs`：新增用例
  - `GET /file-roots` ok 且 `roots` 含 `{ name: '收件箱', path: '' }`
  - 在服务端暂存目录旁建一个临时目录（或用系统 temp 目录在 agent 白名单内——agent-node mock 是 `*`），`/files?path=<tmp>` 列目录成功
  - `file.roots` 对 guest 403
- [ ] mock 环境整跑：`node tests/e2e-test.mjs`（或项目惯用入口，见 tests/ 目录惯例）全绿

## 7. 全量检查（收尾门禁）

- [ ] `node --check` 全部改动 js
- [ ] e2e 全量 + 既有相关测试（local-cli / device-apps 等）不回归
- [ ] 网页 UI 冒烟（位置下拉打开/选择/高亮/⬆/Esc 关闭）
- [ ] C# `build.ps1` 重编通过
- [ ] 汇总报告

## 回滚点

- 每步独立可回滚；整个任务无数据迁移，`git checkout` 即回滚。
- 注意：工作区还有 12-12-device-apps 的未提交改动（等审），提交时必须按任务分开，不得混提。
