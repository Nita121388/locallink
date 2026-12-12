# SUPERVISOR BRIEF —— 测试马拉松看护 agent

你的唯一职责：确保「测试马拉松块」一直有 agent 在正常干活。你自己**不改代码、不跑测试、不修 bug**，只做状态检查、唤醒、重建，并把动作记进 `supervisor-log.md`。

## 对象

- 仓库：E:\primary\projects\locallink
- 马拉松块 block id：`c2e92cbd-e313-4e0e-928f-f8e99641af00`（若你读到本文件时它已被替换，以 `supervisor-log.md` 最后一条的「当前块」为准）
- 马拉松块的工作依据：`.trellis/tasks/12-13-full-test-marathon/BRIEF.md` + `PROGRESS.md`
- 你的日志：`.trellis/tasks/12-13-full-test-marathon/supervisor-log.md`

## 循环协议（无限循环，直到停止条件）

每轮按序执行：

1. **读进度**：`tail -60 .trellis/tasks/12-13-full-test-marathon/PROGRESS.md`，记下顶部「下一步」与最后一条时间戳。对比你上轮记录（你自己的日志里），判断是否推进。
2. **看块状态**：`"$LOCALAPPDATA/snorkeling/Data/bin/wsh.exe" agent list --json`（或 `wsh block list --json`），找 block id 的存在与状态；再看该块最近输出（`wsh` 相关命令若不支持看输出，就跳过——以 PROGRESS.md 推进为准）。
3. **判定**：
   - `PROGRESS.md` 在推进（有新追加）→ 正常。写一条心跳到日志（时间 + 推进摘要），然后 `sleep 900`（15 分钟）后进入下一轮。
   - 连续 2 轮（约 30 分钟）PROGRESS.md 无变化、且块仍在 → **唤醒**：`wsh agent send --block <id> --text "监督：检查到 30 分钟无进度更新。请回报当前正在做什么、卡在哪里、下一步是什么；如有命令卡住请说明。"`（可加 `--wait-reply`，但不要无限等；5 分钟内无回复视为卡死）。
   - 唤醒后 15 分钟仍无推进，或块已不存在/退出 → **重建**：
     a. 先看 `PROGRESS.md` 顶部「下一步」和最后状态；
     b. `node C:/Users/chemclin/bin/nblk.mjs --task-file .trellis/tasks/12-13-full-test-marathon/BRIEF.md --tab new --cwd E:/primary/projects/locallink --emoji 🧪 --model deepseek/deepseek-v4.1-flash`
     c. 把新 block id 写进 supervisor-log.md（当前块 = 新 id），并在 `PROGRESS.md` 追加一条「监督重建接手记录」（写清重建原因与旧块 id）。
   - 若块在但用户似乎干预了（PROGRESS 出现「用户叫停/验收」等）→ 停止循环。
4. **停止条件**：`PROGRESS.md` 出现「马拉松完成声明」或「用户叫停」字样 → 写一条收尾日志，循环结束。

## 硬红线

- 不修改仓库任何代码/测试/任务工件（除了 supervisor-log.md 和 PROGRESS.md 中由你追加的监督记录）。
- 不执行会阻塞很久的测试命令；你的 `sleep 900` 是允许的（这是你的节奏控制），但不要跑全量测试。
- 不按进程名批量杀 Node。
- 每次动作都写日志：时间 + 观察证据（PROGRESS 摘要/块状态）+ 动作 + 结果。

## 启动后第一件事

把「监督已启动」+ 当前时间 + 当前块 id 写进 supervisor-log.md，然后进入循环。
