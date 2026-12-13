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

## 追加（16:09）：真正让用户看到「不在线」的原因——它根本不在那个设备网里

用户截图是**家里 AnyDoor（door.break.ccwu.cc）的设备列表**（2/7 在线）。chemclin 查证结果：

- 家里服务端 `config.json` 的 7 台设备里没有 chemclin；`logs/audit-*.jsonl` 里 **从未出现过 `chemclin`**；
- chemclin 上的那套是**独立服务端**（`C:\anydoor-test\server`，`https://100.110.167.25:8100`），
  自带一台设备（label `legion`，服务端显示名 `轻飘飘的小波变换`）。它在线，但只属于自己的网。

→ 「不在线」是**根本没加入**，不是掉线。两套 AnyDoor 互不相干。

### 处置（已实施，可撤销）
把 chemclin 作为**被控设备**并入家里的网（不动它原有测试服务端）：

1. 家里服务端 `config.json` 追加一条设备（备份 `config.json.bak-*`）：
   `deviceId=c4e1589b-edb7-4d93-8b02-2cf3d344de69`，`label=chemclin`，`tokenSha256` 由新生成 token 的 sha256 算出；
   重启 `locallink-server` 加载白名单。
   （注：家里服务端是 `deploy-cloudcone.sh` 部署的，没有 `~/.anydoor/credentials.json`，`anydoor.sh add-device` 用不了，需手工登记。）
2. chemclin 新增第二套 agent 配置 `C:\anydoor-home-agent\config.json`（复用已有代码 `C:\anydoor-test\agent-node`）：
   `baseUrl=https://door.break.ccwu.cc`、`certSha256=7babc150…e499`（实测与服务器 443 呈现的证书一致）、
   `identityPort=8138`（**避开**测试实例占用的 8137）、独立 dataDir。
3. 计划任务 `AnyDoorHome-Agent`（SYSTEM / AtStartup / 失败每分钟重启）——与服务器同款，重启后自动回来。

### 验证
- `ll devices` → `● chemclin [online] caps=file,text,exec platform=windows ip=114.240.161.62`
- 审计：`device.fingerprint_bound(first_bind)` + `device.online` + `apps.reported`
- 家里列表从 2/7 变 3/8

### 撤销方法
家里服务端 config.json 删掉该 deviceId 条目并重启；chemclin 上 `Unregister-ScheduledTask AnyDoorHome-Agent -Confirm:$false` 并删除 `C:\anydoor-home-agent`。

### 遗留
- chemclin 上还有两个 12-12 遗留的一次性任务 `AnyDoorTestServer` / `AnyDoorTestAgent`（无连字符，TimeTrigger 已过期、Ready 永不触发），建议清理。
- 同一台机器现在跑 3 个 node 进程（测试 server + 测试 agent + 家网 agent），presence 各自独立；测试环境的 agent presence=available，家网这台默认 receive-only（更安全，需要执行命令要显式开启）。
