## 2026-12-13 16:00 · 主会话(pi) 排障：chemclin 测试环境离线
- 现象：用户报 100.110.167.25 上的 AnyDoor 不在线
- 根因两层：① 该环境无自启，机器 01:15 重启后 server/agent 没被拉起；② 经 SSH 启动的长驻进程会随 SSH 会话结束被一起杀掉（本次实测进程 2 分钟内消失）
- 修法：注册 SYSTEM 计划任务 AnyDoorTest-Server / AnyDoorTest-Agent（AtStartup + 失败每分钟重启 + 无执行时限）
- 验证绿：8100/200、device.online + apps.reported、WSS established、两任务 Running
- 沉淀：findings/F-DEPLOY-03-chemclin-test-env-no-autostart.md（含可复现 PowerShell + 待脚本化 TODO）

## 2026-12-13 06:20 · 主会话(pi) 部署记录
- 用户指令「部署到 cloudcone」已执行：HEAD 74f48b4 → yuzifq（door.break.ccwu.cc），只更代码不动 config/certs/data/logs，未轮换 Token
- 验证绿：443 HTTPS 200、新 UI（位置下拉/小程序视图）上线、设备重连 online、`ll roots cloudcone` 正常
- 新发现：F-DEPLOY-01（deploy-cloudcone.sh 无更新模式，需加 --update）/ F-DEPLOY-02（生产监听 443 vs 文档 8100，口径待统一）
- 下一步：马拉松按原计划继续；F-DEPLOY-01 可作为确定性修复项（加 --update 模式 + 回归脚本），F-DEPLOY-02 进 decisions.md

## ⚠ 主会话通知（2026-12-13 00:55）——所有接手 agent 必读
- 任务工件已提交入库；BRIEF.md 第 3 条已更新：本任务目录下的 PROGRESS/findings/coverage/decisions/supervisor-log 是活日志，允许未提交，不算脏工作区。
- 修复性 commit 只 add 代码/测试文件，绝不 add 上述活日志（由用户/主会话收尾统一提交）。
- 其余照旧，继续 P0/P1。

# PROGRESS —— 测试马拉松日志（追加式，最新在最上）

## 下一步
- [ ] 马拉松完成，等用户验收：评审 D-001（超长 handler 重构取舍）与 F-005（PRINCIPLES 文本修正）
- [ ] 收尾（用户/主会话）：归档任务 12-13、推送 8 个 commit

## 2026-12-13 02:25 · 马拉松完成声明（等用户验收）
- 最终全量回归：30/30 PASS（27 旧 + 3 新），0 FAIL/TIMEOUT/SKIP，总耗时 4m25s（tmp/final-regression-2026-12-13/summary.md → evidence/）
- 产出：9 发现（7 修 / 1 决策 D-001 / 1 文档漂移 F-005）、8 个 commit、3 个新套件（99 断言）、报告 + answer 页
- 基线失败全部根因化：browser-check「偶发」实为文件组折叠下的确定性失败；两个 Windows 可移植性缺陷
- 未推送；生产只读环境未使用

## 2026-12-13 02:15 · P1-P7 主体完成，最终回归中
- P1 ✅ tests/api-matrix-test.mjs 63 项全绿；修 4 处错误码/限流缺陷（F-006/007/008/009，commit 3281d8c）
- P2 ✅ tests/cli-matrix-test.mjs 22 项全绿（commit e1b5215）
- P4 ✅ tests/perf-test.mjs 14 项全绿，4 阈值余量大（commit bdd7f87）
- P5 ✅ 静态走查 + 既有 UI 套件证据（coverage-matrix §5）；键盘可达性无自动化用例（遗留）
- P6 ✅ 静态扫描全部结论化（转义/信封/零构建/审计留痕/DPC 一致性/依赖方向）
- P7 ✅ audit/2026-12-12/REPORT.md + answer 页（测试马拉松报告-2026-12-13.html，6 面板）
- 生产只读环境未触发使用（本地 mock 覆盖充分）

## 2026-12-13 01:10 · P0 基线完成 + 3 个失败全部处置
- 全量 27 套件：PASS 24 / FAIL 3 / TIMEOUT 0（tmp/baseline-2026-12-13/summary.md）
- 3 个 FAIL 全部已修（3 个独立 commit）：
  - F-001 `c4916f5` grouping-test Windows ESM 路径 → 29/0
  - F-002 `db7bab7` grouping-ui-check 补 Windows Chrome 候选 → 10/0
  - F-003 `390579e` browser-check 批量发送断言跟进 12-10 文件组折叠设计 → 106/0 连续 3 轮
- 关键发现：所谓「browser-check 偶发超时」真相是机器快必失败（文件组折叠不渲染子卡）、机器慢才偶然通过；本机 3/3 确定性复现，已实锤修复
- P1 静态盘点完成：99 条路由注册 / 25 个 CLI 命令已写进 coverage-matrix
- P6 静态扫描（进行中）：innerHTML 64 处逐条复检无可利用注入（12 处非清空式均静态/已转义）；错误信封 228 处全 ok 首键；零构建无外部域/ CDN
- 待办 findings：F-004 server.js 12 个 handler >60 行（违反 spec/backend 规则，已在 D-001 记取舍）、F-005 PRINCIPLES「agent-node 零依赖」与 ws 实际依赖的文本漂移

## 2026-12-13 00:40 · 接手 agent（deepseek-v4.1-flash，cwd=仓库根）
- 已读 BRIEF/PROGRESS/coverage-matrix/decisions/PRINCIPLES/implement.md；git status 干净（仅任务目录未跟踪）
- 起后台子代理跑全量基线，主会话同步做 P1 静态盘点

## 旧下一步（建档时）
- [ ] P0：全量基线跑一遍（e2e / personal-e2e / local-cli / cli-ops / device-apps-*），记录基线结果
- [ ] P1：路由清单盘点（server/src/server.js 全部 app.get/post），填 coverage-matrix 接口域
（首次接手从这里开始；详见 implement.md 各阶段）

## 2026-12-12 22:5x · 主会话(pi) 建档
- 建任务 12-13-full-test-marathon；写 prd/design/BRIEF/PRINCIPLES/coverage-matrix/decisions 模板
- 基线：代码干净于 ca6b1b5（已推送）；本机环境就绪；100.110.167.25 已探明=家用服务端(只读)
- 马拉松块 + 监督块即将由主会话拉起（见 supervisor-log.md）
