# 执行计划（P0→P7 顺序推进，每阶段完成即更新 PROGRESS.md + coverage-matrix）

## P0 基线（~30min）
- [ ] 全量跑现有套件记录基线：e2e-test / personal-e2e-test / local-cli-test / cli-ops-test / device-apps-unit / device-apps-test / device-apps-agent-test / browser-check / grouping-test / grants-* / ca-distributor-test / token-* / pair-join-test / multi-profile-agent-test / identity-stability-test / reinstall-identity-test / visibility-check / guest-entry-check / label-history-test / networks-cli-test
- [ ] 把「跑不起来/偶发失败」记录成 findings（已知：browser-check 批量文件发送偶发超时，HEAD 基线也复现——修复它）
- [ ] grep 清点 server.js 路由总数、ll.mjs 子命令总数，填 coverage-matrix 骨架

## P1 接口（预计最大块）
- [ ] 从路由清单建正反向用例集：`tests/api-matrix-test.mjs`（mock 环境，沿用 e2e 的 httpsReq 风格）
- [ ] 重点反向：guest 越权矩阵（每个 read/exec 路由都试 guest）、离线 503、错误码契约表逐条断言、limit/rate
- [ ] file-roots / apps 新接口对旧 agent 兜底行为桩测

## P2 CLI
- [ ] `tests/cli-matrix-test.mjs`：子命令 × 正反向参数；--json 契约一致性
- [ ] 跨 profile 路由 + 不可达 profile 的退出码与错误信息
- [ ] 修复中发现的问题（复现→修→回归）

## P3 UI 自动化
- [ ] 基于 browser-check.mjs 风格扩：桌面 + 375px 双视口；新功能（位置下拉/小程序/CA 引导）必测
- [ ] 错误态注入（断开 mock 服务端、无授权会话）
- [ ] 截图存 findings/evidence/（tmp/ 外的任务目录内）

## P4 性能
- [ ] `tests/perf-test.mjs`（或 scripts/ 探针不入库）：4 项阈值断言（coverage-matrix §4）
- [ ] 发现超阈值 → findings + 直接修（同步阻塞/内存泄漏类确定性 bug）

## P5 易用性/打磨
- [ ] 文案诚实性清单走查（对照 PRINCIPLES §2）
- [ ] 窄屏/移动端走查；键盘可达性
- [ ] 修 polish 类 → 独立 polish commit；行为取舍 → decisions.md

## P6 代码质量/架构
- [ ] 静态扫描脚本 `scripts/quality-scan.mjs`：innerHTML grep、错误信封、外部 import、server.js 60 行块、双端 RPC 对照表
- [ ] 产出结构化报告进 findings；确定违例直接修

## P7 报告
- [ ] audit/2026-12-12/REPORT.md：覆盖度统计（从 coverage-matrix 汇总）、发现分级、修复清单、decisions 摘要、遗留风险
- [ ] answer 页（am render）一页可视化
- [ ] PROGRESS.md 写「马拉松完成声明」；等待用户验收

## 收尾（主会话/用户）
- 任务归档、推送、CI 绿
