---
name: locallink
description: 通过 LocalLink 自连通道跨机操作设备（公司内网 Windows 被控机 + 个人云端 macOS/Linux/Windows 设备）：文本收发、文件上传下载、受控执行命令、离线查历史。当用户要求"给某台机器发文件/取日志/看收件箱/在上面跑个命令/查公司历史"时使用；被控机入站端口全封、不能 SSH/RDP，只能走本 Skill。
---

# LocalLink Skill

**禁止 SSH**、被控机**入站端口不可用**，LocalLink 是被控端主动出站到中心服务器的自建通道：
- 🏢 公司内网：`https://192.168.1.100:8100`（Profile：`work`）
- 🏠 我的云端：`https://203.0.113.10:8100`（Profile：`personal`）

本 Skill 用零依赖 CLI `scripts/ll.mjs` 操作这些机器；支持**多环境自动路由**——直接说设备名，CLI 自己找环境。

## 前置检查（必做，别跳）

```bash
node ~/.agents/skills/locallink/scripts/ll.mjs doctor --json
```

`doctor` 会校验：配置文件、证书指纹固定校验、Token scope、服务端健康、设备列表。
失败就如实告知用户，**不要尝试** `NODE_TLS_REJECT_UNAUTHORIZED=0`、不要跳过指纹校验、不要换用其他端口。

## 命令速查

| 目的 | 命令 |
|---|---|
| 列设备（聚合全部环境，含 online / status / profile） | `ll.mjs devices --json` |
| 发文本到收件箱 | `ll.mjs send-text <设备> '文本'` 或 `@本地文件` |
| 读收件箱最新文本 | `ll.mjs get-text <设备>` |
| 列白名单目录 | `ll.mjs ls <设备> [路径] -p '*.log'` |
| 上传文件（走 HTTPS 数据面） | `ll.mjs push <设备> <本地文件> [目标名] [--overwrite]` |
| 下载文件（校验 sha256） | `ll.mjs pull <设备> <远端路径> [本地目录]` |
| 执行命令 | `ll.mjs exec <设备> '<脚本>' --shell bash --timeout 30000` |
| 查历史消息（含离线本机缓存） | `ll.mjs history <设备> [--offline]` |
| 我现在是什么身份 | `ll.mjs whoami` |
| 申请操作别人的设备 | `ll.mjs grant request <设备> --scopes exec --days 3 --reason "为什么要用" --wait` |
| 看我的授权 / 待审批 | `ll.mjs grant list` |

`<设备>` 可以写 deviceId，也可以写 label（如 `cloudcone`、`DESKTOP-S09MO6O`，唯一模糊匹配生效）。

## 遇到「没有权限」时（设备授权）

操作**别人的**设备（读文件 / 下载 / 删除 / 唤醒 / 执行）需要一条**设备授权**：由人批准，N 天有效，可随时吊销。
命令返回 `E_NO_GRANT` / `E_EXPIRED` / `E_REVOKED` 时，按顺序做：

1. `ll.mjs grant list --json` 看是否已有授权（可能只是过期）。
2. 没有就申请：
   ```bash
   ll.mjs grant request <设备> --scopes <需要的动作> --days 3 --reason "<你为什么需要它>" --wait
   ```
   `--scopes` 取 `read`（读收件箱/列目录/看消息）/ `transfer`（上传下载删除）/ `exec`（执行命令），可组合。
3. 把命令打印的**校验码**和理由原样转述给用户，请他批准（手机网页也能批）。
4. `--wait` 的退出码：`0` 已获批 → 直接重跑原命令；`3` 被拒（**不要立刻重新申请**，先问用户）；`4` 超时 → 稍后 `ll.mjs grant wait` 继续等。

纪律：

- **永远不要**尝试用 admin Token 绕过授权，也不要自己批准自己的申请（服务端会拒 `E_SELF_APPROVE`）。
- 被拒后 10 分钟内同一对设备不能重复申请（`E_COOLDOWN`）——不要循环重试骚扰人。
- 本机自己的设备不需要授权；只对「别人的设备」才需要。

CLI 在 `E_NO_GRANT` 时会直接打印一条可复制的申请命令，但**不会自动执行**——申请会打扰人，由你或用户决定。

## 多环境自动路由（双环境用户必读）

- 不传 `--profile` 时，CLI 在**所有可达环境**里按设备名自动匹配：在公司找 `DESKTOP-S09MO6O` 自动走 `work`，找 `cloudcone` 自动走 `personal`；
- 跨环境重名时 CLI 会报 `E_AMBIGUOUS` 并提示传 `--profile work|personal`；
- 手机设备（`deviceKind: mobile`）只能收发文本/文件，`exec` 会被服务端硬拦（`E_UNSUPPORTED_MOBILE`）；
- 设备显示 `💤 sleep-wakeable`（休眠可唤醒）时，`exec`/`push`/`pull` 会**自动发唤醒包并等待上线**（默认 15s，`--wait` 可调）；
- `history --profile work --offline`：在家也能只读查公司历史（只读本机缓存，数据绝不上传公网）。

```bash
# 跨机协作示例（Antigravity / CLI 直接说人话设备名）：
node ~/.agents/skills/locallink/scripts/ll.mjs exec cloudcone 'docker ps' --shell bash
node ~/.agents/skills/locallink/scripts/ll.mjs history DESKTOP-S09MO6O --profile work --offline
```

## 操作纪律（安全红线）

1. **先探测再动手**：任何多步操作前先 `devices --json` 看 `online` 与 `capabilities`。
   - `capabilities` 不含 `exec` = 该机没开执行器。直接告诉用户"需要在安装时勾选允许远程执行并重装"，**严禁**尝试绕过。
   - 遇到 `E_DENY` / `E_OFFLINE` / `E_TIMEOUT`：原样报告错误码，不做"重试到成功"的骚操作。
2. **shell 选型**：macOS/Linux 设备用 `--shell bash`（或 `zsh`/`sh`）；Windows 用 `--shell cmd`（实测 70–130ms），
   `powershell` 冷启动 4–11s，只在需要复杂逻辑/对象管道时用。不传 `--shell` 时按设备平台自动选。
3. **通道边界**：
   - 传文件一律 `push` / `pull`（HTTPS 数据面，支持 2GB），**绝不能**把文件内容塞进 `exec` 脚本或 `send-text`；
   - 单个脚本 ≤ 256KB；单条文本 ≤ 1MB；
   - 执行超时上限 600000ms，默认 30000ms。
4. **执行上下文**：命令跑在**被控机的 Windows 服务（Session 0 / `nt authority\system`）**里。
   - 能读文件、跑命令行、查服务、取日志；
   - **不能**操作 GUI（点击界面、驱动桌面软件），需要 GUI 时必须告知用户走人工或桌面助手方案。
5. **输出编码**：被控端已做「严格 UTF-8 → 回落 GBK(CP936)」转码，中文输出可直接使用；
   若看到 `?` 串，说明源程序输出的不是 GBK/UTF-8，改用 `--json` 并报告。
6. **不内嵌 Token**：凭证只存在 `~/.locallink/config.json`（600）。**禁止**把 token 写进脚本、SKILL.md、命令行历史或提交到仓库。

## 路径白名单

被控端只允许访问安装目录下的 `inbox\` 与 `scripts\`：

```text
C:\primary\project\locallink\inbox
C:\primary\project\locallink\scripts
```

越界路径会返回 `E_DENY`（服务端已做 5 步校验：UNC / 前缀绕过 / ADS / 保留设备名 / `..`）。
需要读其他目录 → 让用户先把文件放进 `inbox`，或在该机上用 `exec` 自身把文件复制进 `inbox` 再 `ls`。

## 远程截图（Session 0 必读）

Agent 跑在 **Session 0 / SYSTEM**，直接 `CopyFromScreen` 只会得到黑图。正确做法是用
`scripts/screenshot.ps1`（已内置投递逻辑）：

```bash
node ll.mjs exec <设备> @scripts/screenshot.ps1 --shell powershell --timeout 60000
node ll.mjs pull <设备> 'C:\primary\project\locallink\inbox\screenshot-<时间戳>.png' ./
```

原理：`WTSQueryUserToken(活动控制台会话)` → `DuplicateTokenEx` → `CreateProcessAsUser`
（`lpDesktop=winsta0\default`）把自己投递到交互式桌面再截图，输出到收件箱后用 `pull` 拉回。

限制（如实告知用户，别硬猜）：
- 目标机**没有用户登录**或**锁屏**时截不到真实桌面（锁屏会得到锁屏界面/黑图）；
- 需要在 `exec` 里跑，因此设备必须开启执行器（`capabilities` 含 `exec`）；
- 4K 多屏机器图片会比较大（一次约 200KB–1MB），`pull` 走数据面没问题。

## 典型工作流

**A. 取被控机日志**

```bash
ll.mjs exec LAB-PC-01 'copy "C:\ProgramData\AppX\logs\*.log" "C:\primary\project\locallink\inbox\"' --shell cmd
ll.mjs ls LAB-PC-01
ll.mjs pull LAB-PC-01 'C:\primary\project\locallink\inbox\app.log' ./logs
```

**B. 给被控机送配置文件**

```bash
ll.mjs push LAB-PC-01 ./config-override.json 'C:\primary\project\locallink\inbox\config-override.json'
ll.mjs exec LAB-PC-01 'dir C:\primary\project\locallink\inbox' --shell cmd
```

**C. 环境探针（优先 cmd，快）**

```bash
ll.mjs exec LAB-PC-01 'hostname & whoami & echo --- & ipconfig | findstr IPv4' --shell cmd
```

## 错误码

| code | 含义 | 处理 |
|---|---|---|
| `E_TLS_PIN` | 服务端证书指纹不匹配 | 立即停止，报告用户（可能换证或中间人） |
| `E_AUTH` | Token 无效/过期 | 回网页右侧「AI Skill 安装引导」重新生成 |
| `E_DENY` | 执行器未开启 / 路径越界 | 如实报告，不绕过 |
| `E_OFFLINE` | 设备离线 | 报告并提示用户检查被控机电源/网络/服务 |
| `E_TIMEOUT` | 设备或传输超时 | 报告；必要时调大 `--timeout` 重试一次 |
| `E_LIMIT` | 超出大小/频率限制 | 切分或改走 `push`/`pull` |
| `E_EXISTS` | 目标文件已存在且策略为 reject；或已有覆盖这些动作的授权 | 让用户选覆盖或改名；授权已够用就别重复申请 |
| `E_NO_GRANT` | 没有操作这台设备的授权 | 按「遇到没有权限时」一节申请，不要绕过 |
| `E_EXPIRED` | 授权已到期 | 重新申请一次 |
| `E_REVOKED` | 授权被管理员或目标机主人吊销 | 停止操作并报告；是否重新申请由用户决定 |
| `E_SELF_APPROVE` | 试图批准自己发起的申请 | 这是被禁止的，交给真正的审批人 |
| `E_COOLDOWN` | 刚被拒，冷却中 | 不要重试；先问用户 |
| `E_DENY_DEVICE` | 当前身份不是设备身份 | 本机装有 Agent 时会自动取得；否则让管理员执行 `device provision --agentless` 后 `login --device` |

更多细节见 `references/api.md`。
