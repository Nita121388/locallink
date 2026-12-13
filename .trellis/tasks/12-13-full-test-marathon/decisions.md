# DECISIONS —— 不确定抉择队列（等用户评审，不自行实施）

## D-001 · [open] server.js 超长 handler（12 处 >60 行）是否在本马拉松内重构

- 背景：F-004 实锤 12 个路由 handler 违反 `.trellis/spec/backend/directory-structure.md`「>60 行业务逻辑必须抽模块」规则，最大 188 行（provision）、168 行（apps/:appId/run）、153 行（upload）。仓库先例支持抽取：transferManager / grants 就这么抽出来的。
- 选项：
  - A. 本马拉松内顺手重构：违反「测试马拉松只修确定 bug + 独立 commit」纪律；exec/upload/apps 是热路径，回归面大。
  - B. 逐块抽取，每块一个 commit + 全量回归（约 12 个 commit，半天工作量，测试覆盖已比 12-10 时厚）。
  - C. 只登记不改，单独开重构任务（推荐）。
- 推荐：C。本马拉松产出是「证据与修复」，架构重构是行为无关的大动作，值得单独任务 + 单独评审窗口。
