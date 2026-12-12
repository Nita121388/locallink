# 任意门 AnyDoor（LocalLink）

> 产品名 **任意门 AnyDoor**（Logo：`web/icon.svg`，任意门里探头偷看的小白鬼）。仓库/服务/安装目录等工程标识仍为 `LocalLink`，
> 以保持与已部署设备、服务名、`~/.locallink` 配置路径与全部自动化测试的兼容。

[![ci](https://github.com/Nita121388/locallink/actions/workflows/ci.yml/badge.svg)](https://github.com/Nita121388/locallink/actions/workflows/ci.yml)

内网禁 SSH、入站端口被封前提下的**被控端主动出站自连通道**（WSS 控制面 + HTTPS 文件数据面 + Web/CLI 操作 + 被控端傻瓜式一键安装包）。

- 完整架构设计、协议规范、安全模型与 ADR 决策记录：见 `E:\primary\work\2026-12-设备自连通道\`
- **设备授权（Grant）开发设计文档（待实施）**：[`docs/design/2026-12-08-设备授权-grant.md`](docs/design/2026-12-08-设备授权-grant.md)
  —— 设备即身份，操作他人设备需申请 N 天授权、到期自动失效、随时可吊销；含接口契约、安全红线与分期验收。
- **CLI/AI 凭证申请审批流（已实施）**：[`docs/design/2026-12-09-CLI凭证申请审批流.md`](docs/design/2026-12-09-CLI凭证申请审批流.md)
  —— 凭证不是管理员特权：任何设备都能申请、主人批一次即签发（绑定该设备 + 到期时间），agent 获批即可用；审批类操作永远留给人。
- 推荐统一部署位置：
  - Linux 中心服务器：`~/primary/projects/locallink`
  - Windows 被控机：**默认 `C:\LocalLink`**，安装时可在网页上自选（⚙️ → 📁 本机组件安装目录），
    目录下集中放 `agent/`、`inbox/`、`logs/`、`scripts/`。此前的 `C:\primary\project\locallink` 是开发机路径，已废弃。

## 目录结构

| 目录 | 说明 |
|---|---|
| `server/` | Node 22 服务端（HTTPS/WSS 双面网关、认证限流、流式暂存、一键安装包生成、审计日志） |
| `web/` | 零构建原生前端（拖拽上传、两段进度、文本收件箱、远程文件浏览下载、**一键生成被控端安装包**） |
| `agent/` | Windows .NET Framework 4.7.2/4.8 被控端（零 NuGet 依赖，可做 Windows 服务或 `--console` 运行） |
| `deploy/` | TLS 证书生成（`gen-certs.sh`/`gen-certs.ps1`）、内部根 CA 一键安装（`install-ca.ps1`/`.sh`，失败自动产出「CA 交接包」）、`systemd --user` 托管、Windows 双击自提权安装/卸载脚本 |
| `scripts/` | 一键本地 Mock/演示环境（`run-mock.mjs`：脱离内网跑通全链路原型，可选拉起真 Agent） |
| `agent-node/` | 跨平台低功耗被控端（macOS + Linux，Node >= 22；多 Profile / WoL / launchd+systemd / 离线只读缓存） |
| `tests/` | 自动化全链路端到端联调测试（`e2e-test.mjs` + `personal-e2e-test.mjs`） |

## 生产部署（推荐：统一脚本）

三种场景一个入口，免 sudo、幂等可重跑。完整说明见 [`deploy/README.md`](deploy/README.md)。

```bash
bash deploy/anydoor.sh lan                  # ① 局域网主机（本机 / 内网某台机器当服务器）
bash deploy/anydoor.sh lan --service        #    同上 + 开机自启
bash deploy/anydoor.sh add-device --label 客厅电脑   # ② 签发加入码
bash deploy/anydoor.sh agent --join 'lc1.xxx'        # ③ 另一台机器加入
bash deploy/anydoor.sh cloud                # ④ 公网云服务器（SSH 远程）
bash deploy/anydoor.sh status               # ⑤ 状态 + 在线设备
```

| 脚本 | 职责 |
|---|---|
| `deploy/anydoor.sh` | 统一入口 + `add-device` / `status` / `start\|stop` / `show-join` |
| `deploy/setup-lan.sh` | 局域网主机：签 IP 证书 → 初始化配置 → 起服务 → 打印加入方式 |
| `deploy/setup-agent.sh` | 被控端：解析加入码 → 合并写配置 → 证书指纹自检 → 起 Agent |
| `deploy/lib.sh` | 共享函数库（IP 探测 / 证书 / JSON / launchd+systemd / HTTPS 指纹自检） |
| `deploy/deploy-cloudcone.sh` | 公网服务器 SSH 远程部署（原有） |
| `deploy/install-ca.ps1` | Windows：自提权把**当前生效**的内部根 CA 写进 `LocalMachine\Root`；六阶段体检，失败即产出可整段复制的「CA 交接包」（落盘 + 剪贴板） |
| `deploy/install-ca.sh` | macOS / Linux 同构版本（钥匙串 / `update-ca-certificates` / `update-ca-trust`） |

> 只想在本机看界面、不搭真实环境：`node scripts/run-mock.mjs`（见下文「一键演示」）。

## 生产部署（手工流程，供排障参考）

### 1. 中心服务器（`192.168.1.100`，部署到 `~/primary/projects/locallink`）
```bash
mkdir -p ~/primary/projects/locallink
# 同步代码后：
cd ~/primary/projects/locallink/server
npm install --registry=https://registry.npmmirror.com
bash ../deploy/gen-certs.sh ./certs 192.168.1.100
npm run init-config

# 配置 systemd --user 常驻（无需 sudo）
mkdir -p ~/.config/systemd/user
cp ../deploy/locallink-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now locallink-server
loginctl enable-linger "$USER"
```

### 2. 被控端 Windows（傻瓜式 1 步上线，零手改配置）
1. 在任一已装 Agent 的电脑浏览器打开 `https://192.168.1.100:8100`（本机连服即自动管理员，无需登录），直接把生成的 `LocalLink-<机器名>.zip` 发给目标电脑（或服务器命令行运行 `cd server && npm run pack-agent -- --label DESKTOP-S09MO6O`）。
2. 把该 `.zip` 拷到目标 Windows 电脑解压，**直接双击 `一键安装.bat`**（若弹管理员确认点“是”）。
3. 等待约 5 秒看到绿字 **「安装并上线成功！」** 即可（已自动装到默认的 `C:\LocalLink`（可在安装弹窗/⚙️ 里改）、锁死 `config.json` 权限、关闭电源休眠、配置崩溃自动重启）。


### 3. 一台 Windows 同时加入多个设备网（多网单进程，2026-12-09）

一个 `AnyDoorAgent.exe` 进程可以同时连多个设备网：每个网一条 WSS，共享进程/线程池/本机自证端口（8137）。
不用装两份，也不会撞服务名、撞端口、撞身份记。

`config.json` 两种写法都支持（旧单网配置原样可用）：

```json
{
  "defaultProfile": "work",
  "dataDir": "C:\AnyDoorData",
  "pinnedCertSha256": ["<两个网各自的指纹，可写多个>"],
  "identityFile": "C:\ProgramData\AnyDoor\identity.json",
  "profiles": {
    "work":     { "serverWssUrl": "wss://192.168.11.15:8100/agent", "deviceId": "...", "deviceToken": "..." },
    "personal": { "serverWssUrl": "wss://door.break.ccwu.cc/agent", "deviceId": "...", "deviceToken": "..." }
  }
}
```

- **顶层字段是各 profile 的默认值**，profile 内同名字段覆盖顶层。
- **数据目录默认按网隔离**：不写 `inboxDir`/`logsDir` 时自动落到 `<dataDir>/<profile>/inbox|logs`，
  路径白名单也只含自己那份 inbox —— A 网收到的文件不在 B 网的可读范围里。
- **身份记 `identity.json` 共用一本**，按 profile 名分键：换网、重装都不会把机器变成新设备。
- **版本只有一份**：exe 的 `FileVersion` 是唯一口径，安装脚本按「只升不降」，高版本不会被旧包覆盖。
- `/identity` 顶层字段向后兼容，另加 `profiles: [{profile, deviceId, baseUrl, webLoginKey}, ...]`；
  网页的「设备网」下拉框就靠它判断「这台机器加入过哪些网」。
- 回归用例：`node tests/multi-profile-agent-test.mjs`（一个进程、两个服务端、两条连接同时在线）。


## 个人公网多端互联 v2（`serverMode: "personal"`）

同一套代码同时服务两种环境，**`config.json` 缺省 `serverMode` 视为 `"lan"`，公司内网版行为 100% 不变**：

| 模式 | 用途 | 关键差异 |
|---|---|---|
| `lan`（默认） | 公司内网 `192.168.1.100:8100` | 匿名访客可发消息；心跳 15s；本机 Agent 免登 |
| `personal` | 个人云端 `cloudcone` / `203.0.113.10:8100` | **彻底关闭匿名访客**；主口令（scrypt）认领；6 位码反向审批；手机扫码入网；心跳 60s；手机协议层禁 `exec` |

### 个人模式新接口（§6 / §9.2）

| 接口 | 鉴权 | 用途 |
|---|---|---|
| `GET /api/server/info` | 公开脱敏 | serverMode / certFingerprintShort / 配对参数 |
| `GET /ca.crt` | 公开（`no-store`） | **当前生效**的内部 CA（PEM）；`certs/ca.crt` 缺失 → 404 `E_NOFILE`，不 500。真源是服务端，不是仓库副本 |
| `GET /ca/install-ca.ps1` · `/ca/install-ca.sh` | 公开（`no-store`） | 与 `deploy/` 同源分发的 CA 安装脚本，供「不敲命令」路径与 AI 交接包使用；不写审计（无状态变化） |
| `POST /api/auth/master-login` | 公开 + 限流 | 主口令登录（同 IP 错 5 次锁 15 分钟），签发 365 天主人 Cookie |
| `POST /api/pair/request` | 公开 + 限流 | 新设备敲门 → `{requestId, code6, pollSecret, expiresAt}`，SSE 推 `pair.request` |
| `GET /api/pair/pending` / `POST /api/pair/:id/decide` | Owner | 待审批列表 / 同意或拒绝（`action: approve\|reject`） |
| `GET /api/pair/status/:id` | pollSecret | 轮询审批；获批后一次性换会话 Cookie + 合体安装凭证（二次 404） |
| `POST /api/pair/qr-create` | Owner | 5 分钟一次性手机扫码凭证 |
| `GET /pair/:token` | 一次性 | 手机扫码即连（登记 `deviceKind: mobile`，只发 `text/file`） |
| `GET /pair/:token/install.sh` `.ps1` `bundle.json` | 一次性 | 合体安装：校验 `certSha256` + 装 `agent-node` + `locallink` Skill + 多环境 CLI |
| `POST /api/devices/register-mobile` | Owner | 把当前浏览器登记为手机设备（仅收发） |
| `POST /api/devices/:id/wake?waitMs=15000` | Owner / Token | 同 `lanGroup` 在线节点广播 WoL 魔术包并等待上线 |

数据资产边界（红线）：`work` 通道历史只落本机磁盘 `cache/work/` 与浏览器 localStorage，**没有任何接口会把它推到 personal 服务端**；离线只读由 `ll.mjs history --offline` 与前端「🏢 公司内网」胶囊呈现。

### 设备网入口：只认「这台机器真加入过」

设备栏顶部的设备网入口（个人页下拉框 / 内网页跳转按钮）**不预置任何网、也不读服务端配置**，
唯一依据是本机 agent 在 `127.0.0.1:8137-8146` 的 `/identity` 里自报的 `{ profile, baseUrl }`
（每加入一个设备网 = agent 配置里多一个 profile = 一个自证端口）：

| 本机实际情况 | 界面 |
|---|---|
| 没跑 Agent / 只加入了当前正在看的这个网 | 整块入口隐藏 |
| 加入了另一个网（如内网页上看到「☁️ 去 my-cloud ↗」） | 单个纯跳转按钮，不读写任何数据 |
| 加入了多个网（个人页） | 下拉框 + 状态点 + 改名（只改本机显示） |

- 收口原因（2026-12-08）：旧版把 `config.json` 的 `cloudOrigin` 直挂成「🏠 去我的云端」按钮，
  于是**从没加入过该网的机器**（如公司内网服）也在向所有访问者展示主人的私人云端地址，实跳 `door.break.ccwu.cc`。
- 现在 `cloudOrigin` 已不再通过 `/api/server/info`、`/api/auth/me` 下发，也不再驱动任何界面；新部署可删掉该字段。
- 旧版 localStorage 痕迹（`locallink_envs` 自编清单、固定键 `locallink_work_cache`）会在页面首次加载时一次性迁移到
  `locallink_env_meta`（显示名/图标）与按 origin 分键的缓存，不会丢旧快照。
- 给这个能力加字段：`agent-node/src/identity.js` 的 payload（`profile` / `baseUrl` / `lanGroup`）与 `web/app.js` 的探测。
- 开发期验证不用装真 Agent：`node scripts/dev-identity.mjs --port 8137 --profile personal --base-url https://my-cloud.example.com`
  起两个端口（两个 profile）就是「加入了两个网」，刷新页面即可看到入口的出现/消失。
  自动化回归：`node tests/guest-entry-check.mjs`（内网页 + 隐藏）、`node tests/personal-browser-check.mjs`（下拉 + 离线只读）。

### 跨平台 Agent（`agent-node/`）

```bash
node agent-node/src/index.js --config ~/.locallink/agent-node/config.json [--profile personal]
```

- 完整协议：`hello`（含 `platform/macAddresses/lanGroup/powerMode`）、`ping/pong`、`text.*`、`file.*`、`exec.run`（bash/zsh/sh，超时杀进程组，512KB 截断）、`presence.*`、`wol.send`、`127.0.0.1` identity 自证；
- 多 Profile：独立收件箱 / presence / 缓存；离线指数退避 `3s→10s→30s→60s→300s`，网卡变化立即重连；
- 低功耗：默认 `battery-friendly`（仅传输/执行期防休眠）；`always-on` 时 macOS 插电 `caffeinate -s`，切电池自动释放；
- 免 sudo 托管：macOS `launchd`（`ProcessType=Background`）/ Linux `systemd --user`（合体安装脚本自动生成）。

### 多环境 CLI（`skills/locallink/scripts/ll.mjs`）

```bash
ll.mjs devices --json                         # 聚合所有可达环境（每台设备带 profile/profileLabel）
ll.mjs networks --json                        # 本机加入过哪些设备网（读 Agent 自证，纯本机只读、离线可用）
ll.mjs exec cloudcone 'docker ps'             # 未传 --profile：按设备名自动路由
ll.mjs history DESKTOP-S09MO6O --profile work --offline   # 离线只读本机缓存

# Web 端能点的运维动作，CLI v2.1 也有：唤醒 / 改名 / 头像 / 传输记录 / 存储 / 访客 / 审批
ll.mjs wake cloudcone                          # 唤醒休眠设备并等上线
ll.mjs transfers                               # 传输进度与失败原因；cancel <id> 取消
ll.mjs storage cloudcone                       # 服务端暂存 + 本机目录占用
ll.mjs guests cloudcone files                  # 访客隔离区待收文件（accept/reject 处理）
ll.mjs pair                                    # 新设备敲门审批（approve/deny）
ll.mjs login --master --passphrase '***'       # 个人模式以主人身份登录，解锁审批/签发类命令
```

`config.json` 支持 `{defaultProfile, profiles:{work:{...}, personal:{...}}}`，同时向后兼容原有单配置。

### 一键部署（个人云端）

```bash
bash deploy/deploy-cloudcone.sh                # 预演
bash deploy/deploy-cloudcone.sh --apply        # 同步代码 + personal 初始化 + 证书 + 服务端/Agent 常驻 + Skill
```

脚本只允许目标为个人公网服务器；**不会**触碰 `192.168.1.100`。

### v2 验收

```bash
node tests/identity-stability-test.mjs    # 34 项：仪器身份稳定（指纹认领/防顶号/占位记录接回/管理员合并/一行命令加入）
node tests/personal-e2e-test.mjs         # 7 项：准入隔离/主口令锁定/6 位码审批/手机硬禁 exec/agent-node 全链路/多 Profile/WoL
node tests/token-request-test.mjs        # 36 项：AI/CLI 凭证申请审批流（任何设备可申请/自批被阻/无 admin/绑定设备/到期吊销）
node tests/token-cli-test.mjs            # 21 项：agent 自己申请 → 人批 → 自动写入配置即可用（含过期自动降级）
node tests/grants-e2e-test.mjs           # 62 项：设备授权申请/审批/吊销/过期/审计
node tests/grants-cli-test.mjs           # 30 项：授权链路的 CLI 断点续等与自愈提示
node tests/personal-browser-check.mjs    # 真实浏览器：门禁/审批/双 Tab 真二维码/离线只读/移动端（需 Chromium）
node tests/e2e-test.mjs                  # 原有公司内网版回归
node tests/browser-check.mjs             # 原有真实浏览器验收（需 Chromium）
node tests/guest-entry-check.mjs         # 访客加入入口回归：本机 Agent 连着别的服务器时，内网页访客仍能看到「＋/让这台电脑加入」入口（需 Chromium）
```

## 仪器身份稳定（同一台机器重装后仍是同一条记录）

**不变量**：同一台仪器重装、重新加入、换安装目录后，仍是同一个 `deviceId` 与同一个名字。
聊天、文件、传输、拉黑、改名、头像都不迁移、不丢；两台不同仪器绝不会被自动合并。

两层保障（判据都在代码里，不靠人记）：

| 层 | 机制 | 位置 |
|---|---|---|
| 机器持久凭据 | `%ProgramData%\LocalLink\identity.json`（Unix `~/.locallink/identity.json`，0600）存 `deviceId + deviceToken`，重装后优先于安装包新写的值 | `agent/src/IdentityStore.cs`、`agent-node/src/identityStore.js` |
| 服务端指纹认领 | 指纹 = `平台\|主机名\|物理网卡MAC`（剔除 VMware/VirtualBox/Hyper-V/Docker 等虚拟前缀）。命中一条**离线**记录就用旧 `deviceId` 上线，只轮换 token | `server/src/deviceIdentity.js`、`deviceHub.js` |

认领的三条硬边界：

1. **已知 deviceId + 错 token 一律 `E_AUTH`**——否则旧 token／伪造 token 都能靠指纹抢回身份，凭据轮换形同虚设。
2. **目标正在在线不认领**（防顶号），需要时由管理员显式合并。
3. **弱指纹不认领**（无主机名且只有一块 MAC），命中多条也不自动合并（克隆镜像/同型号），交管理员。

机器被重装、`identity.json` 也丢了时：安装包生成的**占位记录**（`selfEnrolled` 且从未上线）首次上线会按指纹接回更早的同指纹记录，占位记录随即删除。

管理员合并重复身份（把旧记录的聊天与传输并进要保留的那条）：

```bash
curl -X POST https://192.168.1.100:8100/api/devices/<旧deviceId>/merge-into/<保留deviceId> \
  -H "Authorization: Bearer <admin token>" -H "Content-Type: application/json" -d '{}'
```

## 加入设备网：复制一行命令，不落地任何脚本

不再只给「下载 .cmd 再双击」：网页点「📋 生成加入命令」后直接复制一条 PowerShell 命令，
粘到目标机器回车即可（不下载脚本文件、不产生临时垃圾）。安装目录仍在 ⚙️「本机组件安装目录」里预先设置，
命令按该目录安装；`.cmd` 与离线 `.zip` 仍作为兜底保留。

```text
$ErrorActionPreference='Stop'; $fp='<证书指纹>'; $url='<install.ps1>'; ... DownloadFile($url,$tmp); & powershell -File $tmp
```

命令保持**纯 ASCII**（中文提示都在被拉取的 `.ps1` 里），避免 `cmd`/PowerShell 编码把字符串写坏。


## 参与者模型（设备 / 访客；无账号）

| 身份 | 来源 | 能做什么 | 头像/名字 |
|---|---|---|---|
| `device:xxx` | 装了 agent 的电脑，打开网页免登 | 本机数据读写传 + 申请 AI/CLI 凭证；**本机可随时自选执行权限**（普通设备不再自动拿 admin） | 安装时生成「打盹的水獭」+ emoji 头像 |
| `guest:g-xxx` | 未装 Agent 的电脑打开网页即自动获得（不注册） | 发文本/文件到任意设备（**不可读、不可下载、不可执行**） | 首次自动生成，可改名、可换头像 |
| `token:xxx` | CLI / AI 凭证（Bearer） | 按 scope 调 API；**可绑定到某台设备**并带到期时间（= 人坐在那台机器前），但永不含 `admin` | — |

- **免登录 + 自动管理员**：同机 agent 在 `127.0.0.1:8137+` 提供 `{deviceId, webLoginKey}` 自证，页面据此换会话（NAT 免疫），
  固定授予 `read,transfer,exec`（设计 08 权限纠偏：普通设备不再默认 admin）——**本机连服即本机主人**，
  顶栏显示 `💻 本机 · <设备名>`；全局管理员需走 ⚙️ 菜单里的 SSH 免密认证（`👑 管理员`）。
- **匿名访客**：`POST /api/auth/guest` 签发 scope 为 `read,transfer,send` 的会话；上传强制落
  `inbox\guests\<guestId>\`，本机在页面点「接受」才移入收件箱（`file.move` 信令）。
- **接单状态（presence）**：`receive-only`（默认，仅收发文本/文件）/ `available`（可执行命令）
  / `paused`（暂停接入，全部 `E_PAUSED`）。**只有本机自己能在自己网页上切换**（工作区分段开关，
  `ttlMinutes:0` 持久生效、随时可切回）；别人（包括管理员）只能替你**关**，绝不能替你**开**。
- **自动识别本机**：完全以 `127.0.0.1` Agent 自证（`loopbackDeviceId`）判定，自动置顶 + 「本机」标签，
  已移除「设为本机」手动认领按钮。
- **一键接入**：侧栏「＋ 让这台电脑加入」→ `POST /api/devices/self-enroll` 自动建号并下载安装包；
  已接入后入口收进 ⚙️ 菜单（替换 / 移除本机组件等）。
- **聊天视图**：右侧=我发的，左侧=他人/设备；命令卡片左对齐整行并带"谁执行"的头像标签。

## 去账号化（电脑即用户，彻底无账号密码）

用户名/密码/恢复码/邀请码/注册/「退出」按钮等账号体系已**彻底移除**（设计 07）：

- **保留三种主体**：`device-login`（本机 Agent 自证）、`guest`（未装 Agent 默认访客）、
  `Bearer API Token`（CLI/AI 凭证，可绑定设备 + 带到期时间，`/api/tokens/requests` 申请审批流）。
- **已移除路由**：`/api/auth/login|register|reset|password|users|invite|logout|policy`（返回 404）；
  `server/scripts/passwd.js` 已删除。
- **旧配置兼容**：`config.json` 里残留的 `users`/`admin` 字段启动时直接忽略，不报错、不迁移。
- **会话失效（401）**：前端静默重走「探测本机 Agent 免登 → 访客会话」，绝不弹登录框。

## 下一阶段能力（Skills 分发 + 聊天工作台）

### 统一消息流

`server/src/messageStore.js` 把每个设备的 `text / file / exec` 事件统一落盘到 `data/messages.jsonl`，
并通过 SSE `device.message` / `device.message.update` 实时推送；查询接口 `GET /api/devices/:id/messages?limit=200`。
被控端还会用 `FileSystemWatcher`（500ms 防抖，忽略 `.part.` / `.inbox-latest.txt` / `text-*.txt`）把
「本机往 inbox 放文件」这一动作上报为 `inbox.inbound`，聊天视图随即出现收到的文件气泡。

### API Token 动态管理 + Skill 一键分发

**2026-12-09 改版：凭证不是管理员特权，是申请-审批的结果。** 任何一台已加入的设备都能申请 AI/CLI 凭证，
主人批一次即签发（绑定该设备 + 带到期时间），批完就能用；网页抽屉与 CLI 都能发起。

| 端点 | 说明 |
|---|---|
| `POST /api/tokens/requests` | **任何有设备身份的会话**都能申请 `{scopes, days, reason}` → `{requestId, code6, pollSecret}` |
| `GET /api/tokens/self` | 自己名下凭证 + 待审批申请（非主人也能看自己的） |
| `GET /api/tokens/requests/pending`・`POST …/:id/decide` | Owner 待审批 / 批或拒（申请人自批 → `E_SELF_APPROVE`） |
| `GET /api/tokens/requests/:id/status?secret=` | 申请方轮询；获批时明文 + 一键安装载荷**只交付一次** |
| `GET/POST /api/tokens`、`DELETE /api/tokens/:name` | Owner 台账 / 手工签发（兼容旧流程）/ 吊销（绑定设备也能吊销自己那张） |
| `POST /api/skills/provision` | 同 `POST /api/tokens`（语义别名） |
| `GET /skill-setup/:token/install.ps1` `.sh` `/raw/:file` `/package.zip` | 免登录分发（安装脚本自带证书指纹固定校验，**不使用** `-EncodedCommand`） |

agent 侧一句话跑通：`ll.mjs token request --reason \"...\" --wait` —— 获批后**自动写入** `~/.locallink/config.json`，
不再需要人复制粘贴安装命令；凭证到期/被吊销时 CLI 自动降级为本机设备身份继续跑并提示重新申请。
审批类操作（批申请/签发/吊销）永远留在人手里，审批流签不出带 `admin` 的凭证。

Skill 安装到 `~/.agents/skills/locallink`，并同步到 `~/.codex/skills` 与 `~/.claude/skills`（Windows 用 Junction，
Unix 用 symlink）；凭证写入 `~/.locallink/config.json`（600）。

### LocalLink Skill（`skills/locallink/`）

```text
skills/locallink/
├── SKILL.md              # 给本地 Agent 的指令集、红线与典型工作流
├── scripts/ll.mjs        # 零依赖 CLI（doctor/devices/收发文件/exec/wake/label/transfers/storage/guests/pair/grant/token）
└── references/api.md     # 端点、错误码、证书固定校验说明
```

`ll.mjs` 只用 Node 内置模块，**不用** `NODE_TLS_REJECT_UNAUTHORIZED=0`：先做一次不带 Token 的 preflight 握手比对
`certSha256`，之后每个请求/SSE 连接再在 `secureConnect` 复核一次。

### Web 三栏工作台（零构建 ES Modules）

```text
web/
├── app.js                 # 入口（自动免登/访客、SSE、三栏布局、双视图、发送、执行权限开关）
├── store.js               # 统一状态（devices/messages/transfers/loopbackDeviceId/viewMode）
└── components/
    ├── ui.js              # escapeHtml / toast / segmentedTabs / copyButton 等原子件
    ├── installGuide.js    # 右侧 AI / CLI 抽屉（设备：申请凭证 → 等待 → 安装命令；主人：待审批 + 台账）
    ├── execCard.js        # Codex/AGY 风格命令卡片（折叠、复制命令、复制输出、重跑）
    ├── fileCard.js        # 文件气泡 / 传输记录行
    └── dropZone.js        # 整区拖拽 + Ctrl+V 粘贴发文件
```

- 左侧设备栏：自动识别「本机」（仅 `127.0.0.1` Agent 自证）并置顶标注「本机」，无手动认领；未读红点 + 最新消息摘要。
- 中央工作区：`💬 聊天视图 | 📋 列表视图` 共享同一状态；聊天底部统一输入栏 `文本 | PS | CMD`。
- 右侧可折叠侧栏：设备视角「申请凭证 → 等审批 → 拿到安装命令」；主人视角额外有「待审批 + 凭证台账（可吊销）」。

## 一键本地演示（脱离内网看原型）

**不需要中心服务器、不需要内网、不需要 mock 数据**：整套是自包含的（依赖只有 `express` + `ws`），
本机即可跑「真 HTTPS/WSS 服务端 + 真 Agent 自连 + 真文件/文本收发」。

```bash
double-click: scripts\run-mock.cmd          # Windows 双击即可
node scripts/run-mock.mjs                   # 或命令行（自动开浏览器）
node scripts/run-mock.mjs --no-agent        # 只起服务端（页面为访客视角，无设备）
node scripts/run-mock.mjs --port 8200       # 换端口
node scripts/run-mock.mjs --fresh           # 重建证书与配置（凭证轮换）
```

脚本自动完成：

1. 用 openssl 自建 Root CA + `SAN=127.0.0.1,localhost` 服务端证书（落在 `tmp/mock/certs/`）；
2. 生成演示配置与随机设备/API Token（`tmp/mock/config.json`，服务端只存哈希，明文仅供本机 Agent 自证）；
3. 以 `LOCALLINK_CONFIG` 启动服务端，健康检查通过后（`/api/health`）；
4. 若 `agent/bin/LocalLinkAgent.exe` 存在，则 `--console` 拉起 Agent 并等它 `online:true`；
5. 打印地址并打开浏览器，`Ctrl+C` 按 PID 清理整棵子进程树。

前置：Node 22 + `server/node_modules`（缺了跑 `cd server && npm install`）+ openssl
（Windows 装 Git for Windows 即自带）；想要完整三栏工作台还需先编译 Agent
（`powershell -ExecutionPolicy Bypass -File .\agent\build.ps1`）。

所有产物在 `tmp/mock/`（已被 `.gitignore` 忽略），不污染仓库、不写系统临时目录。

## 本机编译与自测
```powershell
# 1. 重新编译被控端
powershell -ExecutionPolicy Bypass -File .\agent\build.ps1

# 2. 服务端 + Agent 全链路（16 项：Token CRUD / Skill 分发 / CLI 全子命令 / 消息流 / inbox.inbound）
node .\tests\e2e-test.mjs

# 3. 真实浏览器验收（36 项，需本机有 Playwright 的 chromium；可用 CHROME_PATH 指定）
node .\tests\browser-check.mjs
```

临时目录一律落在项目根 `tmp/`（不写系统临时目录）。

## P2 受控远程执行（已实现最小闭环）

Web 端：选中设备 → 「远程执行脚本（P2）」卡片，选 PowerShell / cmd、设超时与工作目录，点执行即回传
`exitCode / durationMs / timedOut / stdout / stderr`。

API：`POST /api/devices/:deviceId/exec`（**仅 admin scope**）
```json
{ "shell": "powershell", "script": "whoami; hostname", "timeoutMs": 30000, "workDir": "" }
```

开关：安装时不再勾选执行器，默认 `receive-only`（仅收发文本/文件）。每台电脑在自己网页的工作区分段开关
`仅收发文本/文件 | 可执行命令` 随时切换（`ttlMinutes:0` 持久生效，也可随时切回）；被控端以**实时 presence**
为唯一执行闸门。**别人不能远程替你打开**（管理员只能替你关，安全阀）。

安全与鲁棒性要点：
- 脚本落盘（UTF-8 BOM `.ps1` / GBK `.cmd`）后用 `-File` 执行，不拼命令行、不用 `-EncodedCommand`；
- stdout/stderr 收原始字节再按「严格 UTF-8 → 回落 GBK」解码，中文 Windows 不乱码；
- 超时 `taskkill /T /F` 杀整棵进程树，并发上限 2，`workDir` 走白名单校验；
- 脚本留存 `logs/exec/`（最近 200 个），每次执行全量写审计日志。

验证记录：`E:\primary\work\2026-12-设备自连通道\06-测试\P2执行器验收记录.md`
