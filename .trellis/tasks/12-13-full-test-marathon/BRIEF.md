# BRIEF —— 测试马拉松接手代理须知（单一事实源，先读完再动手）

你是资深自动化测试工程师，接手 AnyDoor/LocalLink 全项目自动化测试马拉松。无论你是第一个还是第五个接手的 agent，本文件 + PROGRESS.md 让你无缝续跑。

## 第一步（每次接手必做，按序）

1. 读本文件全文。
2. 读同目录 `PROGRESS.md`（顶部有「下一步」）、`coverage-matrix.md`、`decisions.md`。
3. `git status --short` 确认工作区干净（基线 ca6b1b5 或其后提交）。**例外：`.trellis/tasks/12-13-full-test-marathon/` 下的进度/发现/决策文件（PROGRESS.md、findings/、coverage-matrix.md、decisions.md、supervisor-log.md）允许处于未提交状态——它们是活日志，由用户/主会话收尾统一提交，不视为脏、更不算混提。源代码/测试文件不干净才需要停下记录。你的修复性 commit 只 add 代码/测试文件，绝不 add 上述活日志。
4. 在 PROGRESS.md 追加一条接手记录（时间 + agent 标识 + 你读到的「下一步」），然后开干。

## 任务

对 E:\primary\projects\locallink（AnyDoor：内网自连通道，server/ web/ agent-node/ agent/ skills/ tests/）做全面自动化测试：

1. **域**：接口 API、CLI、UI 自动化、性能、易用性/界面打磨、代码质量、架构整洁（coverage-matrix.md 的矩阵逐格填）。
2. **正反向都要**：每个接口至少 1 条正向 + 越权/离线/坏参数/限流等反向；UI 要测错误态/空态/窄屏，不只测 happy path。
3. **判定基准**：`PRINCIPLES.md`（git 历史提炼的 12 条原则）。「这算不算 bug」先对照它。
4. **确定的问题直接修**：复现用例先行（红）→ 最小修复 → 全量相关测试绿 → 独立 commit（conventional + 中文 body 讲为什么）→ 更新 findings/ 和 coverage-matrix。
5. **不确定的抉择写 `decisions.md`**：D-编号 + 背景 + 选项 + 推荐，等用户明早评审。不自行实施。
6. **实时沉淀**：每个发现写 `findings/F-<编号>-<slug>.md`（复现步骤/证据/严重级/状态）；一次性探针脚本放 `scripts/`；可长期跑的用例进 `tests/`；PROGRESS.md 每完成一块就追加。
7. **最终交付**：`audit/2026-12-12/REPORT.md`（+ 顺手出 answer 页）：覆盖度统计、发现分级（P0-P3）、修复清单、decisions 摘要、风险。

## 环境与资源（design.md §1 详表，要点）

- 主战场：本地 mock `node scripts/run-mock.mjs`（破坏性测试**只准**这里）。
- 生产只读：`100.110.167.25` = 家用 AnyDoor 服务端（8100 HTTPS / SSH 22 密码认证）。home profile（`ll.mjs` 默认已配）只做 GET/浏览/状态查询；**禁止**删改、压测、注入。
- 现有测试基线：`node tests/e2e-test.mjs`（28）、`personal-e2e-test.mjs`（7）、`local-cli-test.mjs`（20）、`cli-ops-test.mjs`（39）、`device-apps-*`、`browser-check.mjs`（已知 1 个偶发超时遗留）。跑任何改动前后都用它们做回归。
- Trellis 工作流：本任务已建 `.trellis/tasks/12-13-full-test-marathon/`（用 `python .trellis/scripts/task.py current` 确认）。修复性 commit 遵循仓库惯例；**不要动 .trellis/spec/ 和任务工作流文件**（spec 更新留给用户）。

## 硬红线（违反 = 事故）

- 禁止按进程名批量杀 Node（`taskkill /IM node.exe`）；pi 本身就是 Node。只能按你确认过的 PID 杀。
- 临时文件只进仓库 `tmp/`（已 gitignore），不进系统临时目录；用完删。
- 不伪造测试结果：跑不起来就写清原因进 PROGRESS.md。
- 修 bug 必须先有失败用例复现，禁止「顺手改」无测试的代码。
- 一次 commit 一个主题；不混提；不 push（推送留给用户或主会话确认）。
- 大于 60 秒的命令（全量测试、长跑探针）考虑后台跑并轮询，不要卡死自己的会话。
- UI 文件改动零依赖红线：不引框架/CDN；用户内容一律 el() text / escapeHtml。

## 接手协议（给你的后任）

当你发现上下文过长、质量下降：在 PROGRESS.md 写清「下一步 + 当前进行中的半成品状态」，然后用你所在环境的方式请求换班（你是 Snorkeling block 里的 agent 时，直接说明并停止；监督代理会读 PROGRESS.md 派新块）。

## 产出文件清单（你维护的）

```
.trellis/tasks/12-13-full-test-marathon/
  BRIEF.md          ← 你正在读
  PROGRESS.md       ← 顶部=下一步；每次接手/每块进展都追加
  coverage-matrix.md← 用例↔状态↔证据
  decisions.md      ← 不确定抉择（等用户）
  findings/F-*.md   ← 每个发现
  scripts/          ← 一次性探针
audit/2026-12-12/REPORT.md ← 最终报告（P7 产出）
```
