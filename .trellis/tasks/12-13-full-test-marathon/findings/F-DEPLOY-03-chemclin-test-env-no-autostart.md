# F-DEPLOY-03 · chemclin(100.110.167.25) 测试环境无自启，重启/SSH 断开即整体掉线

- 严重级：P2（测试环境可用性；用户实际感知为「这台电脑的 AnyDoor 不在线」）
- 状态：fixed（2026-12-13 15:58 已注册计划任务，未入库脚本）
- 主机：chemclin（Windows 11，`nita@100.110.167.25` 免密 SSH），部署根 `C:\anydoor-test`

## 现象
用户反馈「100.110.167.25 这台电脑 anydoor 不在线」。实测：
- 机器在线、Tailscale 在线（100.110.167.25）、SSH 可用；
- **8100 无监听、`Get-Process node` 为空**（一个 node 进程都没有）；
- `LastBootUpTime = 2026-12-13 01:15:03` —— 机器当天凌晨重启过。

## 根因（两层，都必要）
1. **没有自启机制**：该环境是 12-12 手工用 `node src/server.js` + `node src/index.js --config ...` 前台式拉起的，
   机器重启后没有东西把它拉回来 → 重启即永久离线。
2. **经 SSH 启动的进程会随 SSH 会话结束被杀**：ppid 是 sshd，会话关闭时整棵进程树被回收。
   本次按第 1 种思路先在 SSH 里 `Start-Process` 拉起 server+agent，**2 分钟内进程全部消失**（本地也 curl 不通，
   误判为「服务起来又崩」）；带 `-RedirectStandardOutput/-Error` 在会话内观察时进程才短暂存活。
   → 任何「SSH 里 nohup/Start-Process 起长驻服务」在这台机器上都不可靠。

## 修法（已实施）
注册两个**计划任务**，SYSTEM 身份、`AtStartup` 触发、失败每 1 分钟重启（`RestartCount 999`）、无执行时限：

| 任务名 | 动作 |
|---|---|
| `AnyDoorTest-Server` | `E:\App\NodeJS\node.exe src/server.js`，工作目录 `C:\anydoor-test\server` |
| `AnyDoorTest-Agent` | `E:\App\NodeJS\node.exe src/index.js --config C:\anydoor-test\agent-data\config.json`，工作目录 `C:\anydoor-test\agent-node` |

一次性复现命令（管理员 PowerShell）：

```powershell
$a1 = New-ScheduledTaskAction -Execute "E:\App\NodeJS\node.exe" -Argument "src/server.js" -WorkingDirectory "C:\anydoor-test\server"
$t  = New-ScheduledTaskTrigger -AtStartup
$p  = New-ScheduledTaskPrincipal -UserId "SYSTEM" -RunLevel Highest
$s  = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "AnyDoorTest-Server" -Action $a1 -Trigger $t -Principal $p -Settings $s -Force
Start-ScheduledTask "AnyDoorTest-Server"
```

## 验证（2026-12-13 15:58）
- 两个任务 State=Running，node 跑在 SessionId=0（SYSTEM，不随 SSH 退出）；
- 8100 Listen=1；开发机 `curl https://100.110.167.25:8100/` → **200**，`apps-view` 标记存在；
- 服务端审计：`{"action":"device.online","deviceId":"de05a526-...","hostname":"chemclin"}` + `apps.reported count=2`；
- `Get-NetTCPConnection -LocalPort 8100 -State Established` → 127.0.0.1:1400 ↔ agent（WSS 在线）。

## 待办（脚本化，交后续任务）
- 把上述注册逻辑做成 `deploy/install-windows-testtask.ps1`（参数化部署根/Node 路径），
  让「测试环境部署」可一条命令重建，而不是每次手工 Start-Process。
- 顺带核对：agent 的 `identity` 端口 8137 与 server 8100 都要放行（现有防火墙规则已有 Node.js 条目，本次未改）。
- 记录：该环境的 server 证书 SAN = 100.110.167.25，只能从 Tailscale 内网访问，公网不可达（符合预期）。
