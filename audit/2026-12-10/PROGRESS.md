# 实时进度台账（接手的 agent 先读这里）

> 每完成一步立即更新本文件再退出。最新在最上。

## 当前状态

| 项 | 值 |
|---|---|
| 分支 | `audit/2026-12-10`（基于 `polish/product-audit` @ c57245a） |
| 阶段 | P3 进行中（API ✅ 79/79、CLI ✅ 39/39；UI 待做） |
| 最后更新 | 2026-12-10 · 主会话 |
| 下一步 | `run/ui.mjs`（shot.mjs 14 场景 + 自定义断言）→ P4 真环境只读探针 → P6 报告 |

## 阶段清单

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 建分支 / 建档 / 环境连通性快照 | ✅ |
| P1 | 历史修改梳理 → `00-requirements.md` | ✅（子代理产出，已人工抽查） |
| P2 | 用例设计 → `01-cases/*` | ✅（118 API + 76 UI + 58 CLI + 45 边界） |
| P3 | 执行：本机隔离 mock（API/CLI/UI 全量） | 🔄 API ✅ CLI ✅ UI ⬜ |
| P4 | 执行：本机真部署 + 云端真环境（只读/负向） | ⬜ |
| P5 | 问题确认与修复 → `03-findings/FIXES.md` | 🔄 3 已修（F-01/02/03）|
| P6 | 最终报告 → `04-report/index.html` + `~/Primary/Apps/answer-me-with-html` | ⬜ |
| P7 | 提交推送 | 🔄（阶段性提交中） |

## 事件日志（倒序）

- 2026-12-10 · P3：**CLI 套件 39/39 通过**（`02-runs/local/cli.md`）。期间确认并修复 2 个 CLI 缺陷：F-02（devices 全环境失败仍 exit 0，含指纹告警被吞）、F-03（重名提示写死 work|personal）。
- 2026-12-10 · P3：**API 套件 79/79 通过**（lan 58 + personal 21，`02-runs/local/api-*.md`）。沉淀 F-04/F-05 及 D-02/04/07 等待拍板项。
- 2026-12-10 · P3：**发现并修复 F-01（agent-node EPIPE 孤儿进程 100% CPU 死循环）**，`run/repro-epipe-spin.mjs` 可一键复现验证（修复后 0.1% CPU）。
- 2026-12-10 · P2：四份用例设计完成（api/ui/cli/boundary + INDEX 汇总）。
- 2026-12-10 · P1：子代理产出 `00-requirements.md`（16 条带证据原则 / 11 类历史错误模式 / 12 条回归提示），人工抽查证据无误。

- 2026-12-10 · P0：建分支 `audit/2026-12-10`；把「补 pair-join-test 进 CI」的改动因 GitHub OAuth token 缺 `workflow` scope 无法推送，已导出为
  `pending-ci-workflow.patch` 并保留在目录内（工作树已还原干净）。
- 2026-12-10 · P0：环境探测完成。`127.0.0.1:8100` LAN 真部署在线（pid 11375，agent-node 也在线 8137）；
  `door.break.ccwu.cc` personal 在线（linux-x64, v22.18.0，masterConfigured=true，guest=false）；
  `100.110.167.25`（chemclin）Tailscale 离线 20h，SSH/8100 均不可达 → 阻塞记录。
