# 待执行：Windows 侧 LocalLink → AnyDoor 改名与数据迁移

> 状态：**已登记，待升级窗口执行**
> 登记时间：2026-12-08
> 触发原因：产品名已统一为 AnyDoor，但 Windows 侧服务名/进程名/数据目录仍叫 LocalLink，
> 用户在任务管理器、「服务」面板、防火墙规则里看到的都是旧名字。

## 一、目标命名（权威定义）

| 项 | 旧值 | 新值 | 说明 |
|---|---|---|---|
| Windows 服务名（sc.exe 的 name） | `LocalLinkAgent` | `AnyDoorAgent` | PascalCase，Windows 服务惯例 |
| 服务显示名（DisplayName） | `LocalLink Device Agent` | `AnyDoor Device Agent` | 服务面板里给人看的 |
| 服务描述 | `LocalLink 内网出站自连通道被控端服务` | `AnyDoor 内网出站自连通道被控端服务` | |
| 可执行文件名 | `LocalLinkAgent.exe` | `AnyDoorAgent.exe` | |
| C# 命名空间 | `LocalLinkAgent` | `AnyDoorAgent` | 10 个 .cs 文件 |
| 单实例互斥锁 | `Global\LocalLinkAgentSingleInstance` | `Global\AnyDoorAgentSingleInstance` | |
| 机器级数据目录 | `%ProgramData%\LocalLink` | `%ProgramData%\AnyDoor` | 存 `identity.json` |
| 默认安装目录 | `C:\LocalLink` | `%LOCALAPPDATA%\AnyDoor` | **已完成**（`DEFAULT_INSTALL_DIR`） |

**保持不变**（改了会破坏已部署环境或生态）：

| 项 | 保持 | 原因 |
|---|---|---|
| `~/.locallink`（macOS/Linux） | ⚠️ 新增 `~/.anydoor` 优先，旧路径继续认 | 已装设备配置在里面，硬改=掉线 |
| 仓库名 / npm 包名 | `locallink` | CI、部署脚本、文档引用 |
| localStorage 键 `locallink_*` | 不变 | 有迁移逻辑，改了丢缓存 |
| API 路径 `/api/*` | 不变 | 协议兼容 |
| 配置键 `serverWssUrl` / `inboxDir` 等 | 不变 | 协议兼容 |

## 二、需要迁移的机器级数据（升级时必须处理）

### 1. `%ProgramData%\LocalLink\identity.json`（最重要）

内容：`deviceId` + `deviceToken`（机器级身份，重装也不变）。

**不迁移的后果**：同一台仪器会变成"新机器"——聊天记录、传输历史、拉黑列表、头像全部挂到孤儿记录下。

迁移动作：

```powershell
$old = Join-Path $env:ProgramData "LocalLink"
$new = Join-Path $env:ProgramData "AnyDoor"
if ((Test-Path $old) -and -not (Test-Path $new)) {
    New-Item -ItemType Directory -Force -Path $new | Out-Null
    Copy-Item "$old\identity.json" "$new\identity.json" -Force
    # ACL 收口：仅 SYSTEM + Administrators
    icacls "$new\identity.json" /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)"
}
```

### 2. 旧 Windows 服务

```powershell
# 必须按顺序：先停再删，否则文件被占用导致删除失败
sc.exe stop LocalLinkAgent
sc.exe delete LocalLinkAgent
# 等待服务真正消失（最多 15 秒）
```

### 3. 旧安装目录里的收件箱/日志

旧默认 `C:\LocalLink`（早期版本），新默认 `%LOCALAPPDATA%\AnyDoor`。
**不自动搬**：里面可能有用户文件，交给用户决定。安装脚本只提示位置。

### 4. 防火墙规则

如果曾经手加过 `LocalLinkAgent.exe` 规则，升级后要清理：

```powershell
Remove-NetFirewallRule -DisplayName "*LocalLink*" -ErrorAction SilentlyContinue
```

## 三、代码里需要同步改的 26 处

| 文件 | 处数 | 内容 |
|---|---|---|
| `agent/src/*.cs`（10 个文件） | 10 | `namespace LocalLinkAgent` |
| `agent/src/Program.cs` | 7 | ServiceName、日志文案、mutex 名 |
| `agent/src/AgentCore.cs` | 3 | 自卸载时的 `sc.exe stop/delete` |
| `agent/src/IdentityStore.cs` | 1 | `%ProgramData%\LocalLink` 路径 |
| `server/src/agentPackager.js` | 9 | 服务名、exe 名、诊断脚本、安装 PS1 模板 |
| `server/src/server.js` | 2 | 503 / 404 错误文案 |
| `deploy/install-agent.ps1` | 5 | 默认服务名、exe 路径 |
| `deploy/uninstall-agent.ps1` | 1 | 默认服务名 |
| `tests/e2e-test.mjs` | 6 | exe 路径、产物清单断言 |
| `tests/identity-stability-test.mjs` | 1 | 桩文件路径 |
| `tests/browser-check.mjs` | 1 | exe 路径 |
| `scripts/run-mock.mjs` | 2 | exe 路径 |
| `deploy/deploy-cloudcone.sh` | 4 | 打包/同步的 exe 名 |
| `agent/build.ps1` | 2 | 输出文件名 |

## 四、升级执行顺序（给 AI 的操作清单）

```
1. 备份 %ProgramData%\LocalLink\identity.json
2. sc.exe stop LocalLinkAgent && sc.exe delete LocalLinkAgent（等 15s）
3. 复制 identity.json → %ProgramData%\AnyDoor\
4. 清理旧防火墙规则（*LocalLink*）
5. 运行新安装包 → 注册 AnyDoorAgent 服务
6. 验证：sc.exe query AnyDoorAgent → RUNNING
7. 验证：设备在网页上「在线」，且 deviceId 与升级前一致
8. 验证：历史聊天记录仍在（说明身份没丢）
9. 确认无误后再删 %ProgramData%\LocalLink\
```

## 五、验收标准

- [ ] `sc.exe query LocalLinkAgent` → 服务不存在
- [ ] `sc.exe query AnyDoorAgent` → STATE: RUNNING
- [ ] 任务管理器里进程名是 `AnyDoorAgent.exe`
- [ ] 网页上设备 `deviceId` 与升级前**完全一致**（关键）
- [ ] 该设备的历史消息、传输记录、头像都还在
- [ ] `%ProgramData%\LocalLink` 已清空或可安全删除
