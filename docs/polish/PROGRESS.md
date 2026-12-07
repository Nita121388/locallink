# 打磨进度台账（实时更新 · 接手先读）

> **接手的新 agent 必读**：`REQUIREMENTS.md`（需求）→ `RUBRIC.md`（评审标准）→ 本文件（当前状态）→ `HANDOFF.md`（怎么干活）。
> 每完成任何一步（评审/修改/截图/轮次收尾）**立即更新本文件再退出**，避免接手数据丢失。

## 当前状态

- **分支**：`polish/product-audit`（master 不动）
- **阶段**：R1 实施中 —— 4 个开发工人（W1 样式 / W2 交互逻辑 / W3 v2+组件 / W4 HTML 文案）并行修改中 🔧
- **最后更新**：2026-12-07 20:20 · by Team Leader（主会话）

## 轮次总览

| 轮 | 主题（动态确定） | 状态 | 记录 |
|---|---|---|---|
| R1 | 全面基线评审（五组）+ 合并实施（4 工人并行） | 🔧 实施中 | `rounds/R01{,-product,-design,-ux,-qa}.md` |
| R2 | 修改实施 + 调研经验实验 | ⬜ | `rounds/R02.md` |
| R3-R9 | 待排（每轮主题在 R1 评审结论后细化） | ⬜ | — |
| R10 | 收尾 + 总对比报告 | ⬜ | `reports/FINAL-REPORT.md` |

## 事件日志（倒序，最新在上）

- 2026-12-07 20:20 R1 评审产出全部落档并 commit（bc36c9c）：产品 32 条 / 设计 27 条 / UX 22 条 / QA 超时（范围拆分，教训已记录）/ 调研 Top10。R1 实施批次派 4 个工人并行（文件所有权互斥：style.css / app.js / v2+components / index.html），统一文案规范已写入 R01.md §2。
- 2026-12-07 19:45 R1 五组返回：product/design/ux 完成；qa 30 分钟超时（76 次工具调用未收尾，判定不再重派，范围拆分）；research 声称写文件但未落盘（已由 TL 整理为 research/R01-brief.md 摘要版+实验台账）。
- 2026-12-07 19:30 基建完成并 commit（77e2acd）：截图工具 `docs/polish/tools/shot.mjs` 验证通过（6/6 场景，3 设备在线、本机识别正常）；R00 基线 6 张已入库；`server/`、`agent-node/` 已 npm install（node_modules，gitignore 内）。R1 五组并行评审已派发。
- 2026-12-07 19:25 建档完成：REQUIREMENTS / RUBRIC / PROGRESS / HANDOFF；分支 `polish/product-audit` 已建；私聊暂缓、默认群聊（用户决策）已记录。
- 2026-12-07 19:17 用户指令：建档 + 实时记录进度 + 私聊暂不做、默认群聊。
- 2026-12-07 19:08 用户补充：三类核心问题不完整，需团队扩充 → RUBRIC v1（A-G 共 30 条）。
- 2026-12-07 19:00 前后：需求复述确认 + 微信化注意事项讨论（学习/不学/独有坑三原则，已并入 RUBRIC §G）。

## 待用户决策（不阻塞推进，采用默认方案）

| 事项 | 默认方案 | 状态 |
|---|---|---|
| exec 确认严格度 | 每次确认（安全优先），可信设备白名单后续加 | ⏳ 用户未拍板 |
| 私聊会话视图 | 不做（用户已明确） | ✅ 已决策 |

## 已知环境事实（接手直接用）

- Node v26.3.0 / npm 11.16.0；macOS。
- 系统有 Chrome（`/Applications/Google Chrome.app`）与 Playwright chromium（`~/Library/Caches/ms-playwright/chromium-1255`）。
- 截图工具：`docs/polish/tools/shot.mjs`（进程内服务端 + 3 agent-node 模拟设备 + CDP 无头截图，6 场景，验证 6/6）。
- e2e 基线：`node tests/browser-check.mjs`（依赖 Windows agent exe，mac 上跑不了；本轮回归=node --check + 截图对比 + 人工走查）。
- QA 类大范围任务教训：必须拆 ≤15 分钟小任务，或交带 bash 的 worker 产出，纯只读 reviewer 易超时。
