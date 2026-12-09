# F-01 复现证据（EPIPE 孤儿进程 100% CPU）

1. `node tmp/scratch/spin2.mjs &` 启动隔离环境（父进程 + 2 个 agent）。
2. `kill -9 <父进程>`。
3. 20~25 秒后 `ps -o pid,%cpu,stat`：
   - 修复前：`52324 99.0 R` / `52325 97.5 R`（持续）
   - `sample 52324 3`：`TriggerUncaughtException → InspectorConsoleCall → ...` 递归
4. 修复（power.js try/catch + index.js EPIPE 守卫）后同场景：`0.0 S`，日志按 3s→10s→30s 退避重连。
5. `agent.log` 为修复前的断连日志样本（退避本身正常，死转发生在写 stderr 失败时）。
