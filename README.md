# LocalLink

[![ci](https://github.com/Nita121388/locallink/actions/workflows/ci.yml/badge.svg)](https://github.com/Nita121388/locallink/actions/workflows/ci.yml)

内网禁 SSH、入站端口被封前提下的**被控端主动出站自连通道**（WSS 控制面 + HTTPS 文件数据面 + Web/CLI 操作 + 被控端傻瓜式一键安装包）。

- 完整架构设计、协议规范、安全模型与 ADR 决策记录：见 `E:\primary\work\2026-12-设备自连通道\`
- 推荐统一部署位置：
  - Linux 中心服务器：`~/primary/projects/locallink`
  - Windows 被控机：`C:\primary\project\locallink`（旗下集中放 `agent/`、`inbox/`、`logs/`、`scripts/`）

## 目录结构

| 目录 | 说明 |
|---|---|
| `server/` | Node 22 服务端（HTTPS/WSS 双面网关、认证限流、流式暂存、一键安装包生成、审计日志） |
| `web/` | 零构建原生前端（拖拽上传、两段进度、文本收件箱、远程文件浏览下载、**一键生成被控端安装包**） |
| `agent/` | Windows .NET Framework 4.7.2/4.8 被控端（零 NuGet 依赖，可做 Windows 服务或 `--console` 运行） |
| `deploy/` | TLS 证书生成（`gen-certs.sh`/`gen-certs.ps1`）、`systemd --user` 托管、Windows 双击自提权安装/卸载脚本 |
| `tests/` | 自动化全链路端到端联调测试（`e2e-test.mjs`） |

## 生产部署（极简流程）

### 1. 中心服务器（`192.168.11.15`，部署到 `~/primary/projects/locallink`）
```bash
mkdir -p ~/primary/projects/locallink
# 同步代码后：
cd ~/primary/projects/locallink/server
npm install --registry=https://registry.npmmirror.com
bash ../deploy/gen-certs.sh ./certs 192.168.11.15
npm run init-config

# 配置 systemd --user 常驻（无需 sudo）
mkdir -p ~/.config/systemd/user
cp ../deploy/locallink-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now locallink-server
loginctl enable-linger "$USER"
```

### 2. 被控端 Windows（傻瓜式 1 步上线，零手改配置）
1. 在浏览器打开 `https://192.168.11.15:8100` 登录，点击左侧 **「+ 新增安装包」** 输入机器名，下载生成的 `LocalLink-<机器名>.zip`（或服务器命令行运行 `cd server && npm run pack-agent -- --label DESKTOP-S09MO6O`）。
2. 把该 `.zip` 拷到目标 Windows 电脑解压，**直接双击 `一键安装.bat`**（若弹管理员确认点“是”）。
3. 等待约 5 秒看到绿字 **「安装并上线成功！」** 即可（已自动装到 `C:\primary\project\locallink`、锁死 `config.json` 权限、关闭电源休眠、配置崩溃自动重启）。


## 参与者模型（设备 / 访客 / 账号）

| 身份 | 来源 | 能做什么 | 头像/名字 |
|---|---|---|---|
| `device:xxx` | 装了 agent 的电脑，打开网页免登录 | 收文本/文件；**本机可开「允许远程执行」**；只能操作自己 | 安装时生成「打盹的水獭」+ emoji 头像 |
| `guest:g-xxx` | 任何人打开网页即自动获得（不注册） | 发文本/文件到任意设备（**不可读、不可下载、不可执行**） | 首次自动生成，可改名、可换头像 |
| `user:xxx` | 注册/管理员开的账号 | 跨机读写、管理设备与 Token | 同套头像规则 |

- **免登录**：同机 agent 在 `127.0.0.1:8137` 提供 `{deviceId, webLoginKey}` 自证，页面据此换会话（NAT 免疫）。
- **匿名访客**：`POST /api/auth/guest` 签发 scope 为 `read,transfer,send` 的会话；上传强制落
  `inbox\guests\<guestId>\`，本机在页面点「接受」才移入收件箱（`file.move` 信令）。
- **接单状态（presence）**：`receive-only`（默认，只收文本/文件）/ `available`（可执行，本机开、120 分钟自动回退）
  / `paused`（暂停接入，全部 `E_PAUSED`）。**只有本机设备会话能开 available**，管理员只能关。
- **一键接入**：网页顶部横幅「⚡ 一键接入」→ `POST /api/devices/self-enroll` 自动建号并下载安装包；
  已接入后横幅提供「暂停 / 恢复 / 移除」（`POST /devices/:id/lifecycle`，移除需一次 UAC）。
- **聊天视图**：右侧=我发的，左侧=他人/设备；命令卡片左对齐整行并带"谁执行"的头像标签。

## 账号体系（自助注册 / 忘记密码 / 记住我）

单管理员写死配置的时代结束了。现在 `config.json` 用 `users[]` 存账号（旧版 `admin.passwordSalt/passwordHash`
在启动时自动迁移成 `users[0]`，密码不变、不会锁死），`auth.secret` 自动生成用于签发**无状态会话 Cookie**。

### 三条「不用记」的路

| 场景 | 做法 | 要记什么 |
|---|---|---|
| 日常使用 | 登录时勾「记住我」→ **365 天免登录**（签名 Cookie，服务重启也不掉） | 不用记 |
| 忘了密码、还是这台电脑 | 登录页「忘记密码」→ 只填用户名 + 新密码 → **一键重设**（本机设备指纹已登记过） | **不用记任何码** |
| 换电脑 / 清过浏览器数据 | 「忘记密码」→ 展开「用恢复码」→ 点「用本机保存的码」（注册/改密时自动存在本机）；实在没有就 SSH `npm run passwd` | 恢复码（可自动填充） |

> 恢复码现在**默认自动保存在浏览器 localStorage**（`locallink_recovery_<用户名>`），不用手抄；
> 只有换机器/清缓存才需要它，而那时还可以让管理员重置或在服务器上 `npm run passwd`。

### 开放注册开关

「账号 → 邀请码」里的 **「开放自助注册」**：打开后任何人打开网页即可注册（默认权限 `read,transfer`，
不含远程执行与账号管理）；关闭则只能用邀请码注册。服务端 `auth.openRegistration` 持久化，热生效。

| 能力 | 位置 | 说明 |
|---|---|---|
| 首个账号 | `POST /api/auth/register` | 全新部署时无需邀请码，第一个账号自动是 admin |
| 自助注册 | 登录页「注册」 | 开放注册时可直连注册；关闭时需**邀请码**（`账号 → 邀请码`），默认给 `read,transfer` |
| 忘记密码 | 登录页「忘记密码」 | 主路径 = **本机免密重置**（设备指纹）；次路径 = 一次性**恢复码**（自动存在本机），重设后轮换 |
| 改密码 | 右上「账号 → 修改密码」 | 需旧密码；改后旧密码与所有旧会话立即失效，并返回新恢复码 |
| 记住我 | 登录页勾选（默认勾选） | 365 天免登录；Cookie 带签名，服务重启不掉登录 |
| 管理员重置他人 | 「账号 → 用户管理」 | 直接设新密码并拿到对方的新恢复码 |
| 服务器兜底 | `cd server && npm run passwd -- --user admin` | 忘记密码/没有恢复码时的终极手段（SSH 即可） |

`npm run passwd` 用法：

```bash
npm run passwd -- --list                           # 列账号（含是否有恢复码）
npm run passwd -- --user admin                     # 重置密码（随机生成并打印）+ 新恢复码
npm run passwd -- --user admin --password 'xxx'    # 指定新密码
npm run passwd -- --user admin --recovery-only     # 只补发恢复码，不改密码
npm run passwd -- --add alice --password 'xxx'     # 新建账号（--admin 给管理权限）
```

CLI 改完 `config.json` **无需重启服务**（AuthManager 按 mtime 自动重载）。

恢复码形如 `XXXX-XXXX-XXXX-XXXX`（去掉易混字符 I/O/0/1），只哈希存储、只在生成时显示一次；
登录/注册/重置共用同一限流（单 IP 连续失败 5 次锁 5 分钟）。

## 下一阶段能力（Skills 分发 + 聊天工作台）

### 统一消息流

`server/src/messageStore.js` 把每个设备的 `text / file / exec` 事件统一落盘到 `data/messages.jsonl`，
并通过 SSE `device.message` / `device.message.update` 实时推送；查询接口 `GET /api/devices/:id/messages?limit=200`。
被控端还会用 `FileSystemWatcher`（500ms 防抖，忽略 `.part.` / `.inbox-latest.txt` / `text-*.txt`）把
「本机往 inbox 放文件」这一动作上报为 `inbox.inbound`，聊天视图随即出现收到的文件气泡。

### API Token 动态管理 + Skill 一键分发

| 端点 | 说明 |
|---|---|
| `GET/POST /api/tokens`、`DELETE /api/tokens/:name` | admin 会话管理 Token（只回显元信息，明文仅创建时返回一次；写入 `config.json` 热生效） |
| `POST /api/skills/provision` | 生成 Token + 15 分钟有效的 Skill 安装会话，返回 `psOneLiner` / `shOneLiner` / `zipDownloadUrl` |
| `GET /skill-setup/:token/install.ps1` `.sh` `/raw/:file` `/package.zip` | 免登录分发（安装脚本自带证书指纹固定校验，**不使用** `-EncodedCommand`） |

Skill 安装到 `~/.agents/skills/locallink`，并同步到 `~/.codex/skills` 与 `~/.claude/skills`（Windows 用 Junction，
Unix 用 symlink）；凭证写入 `~/.locallink/config.json`（600）。

### LocalLink Skill（`skills/locallink/`）

```text
skills/locallink/
├── SKILL.md              # 给本地 Agent 的指令集、红线与典型工作流
├── scripts/ll.mjs        # 零依赖 CLI（doctor/devices/send-text/get-text/ls/push/pull/exec）
└── references/api.md     # 端点、错误码、证书固定校验说明
```

`ll.mjs` 只用 Node 内置模块，**不用** `NODE_TLS_REJECT_UNAUTHORIZED=0`：先做一次不带 Token 的 preflight 握手比对
`certSha256`，之后每个请求/SSE 连接再在 `secureConnect` 复核一次。

### Web 三栏工作台（零构建 ES Modules）

```text
web/
├── app.js                 # 入口（登录、SSE、三栏布局、双视图、发送、新增设备）
├── store.js               # 统一状态（devices/messages/transfers/localDeviceId/viewMode）
└── components/
    ├── ui.js              # escapeHtml / toast / segmentedTabs / copyButton 等原子件
    ├── installGuide.js    # 右侧 AI Skill 安装引导（三步：凭证 → 安装命令 → 示例提问）
    ├── execCard.js        # Codex/AGY 风格命令卡片（折叠、复制命令、复制输出、重跑）
    ├── fileCard.js        # 文件气泡 / 传输记录行
    └── dropZone.js        # 整区拖拽 + Ctrl+V 粘贴发文件
```

- 左侧设备栏：自动识别「本机」（`clientIp` 与 `localIps`/`remoteIp` 匹配）并置顶，手动可改标记；未读红点 + 最新消息摘要。
- 中央工作区：`💬 聊天视图 | 📋 列表视图` 共享同一状态；聊天底部统一输入栏 `文本 | PS | CMD`。
- 右侧可折叠侧栏：生成 Token、复制一行安装命令、下载 ZIP、按当前设备生成可复制的提问示例。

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

开关：执行器**默认关闭**。只有「新增设备」时勾选「允许远程执行」，`execEnabled=true` 才会写进被控端
`config.json`；否则 `capabilities` 不含 `exec`（Web 自动隐藏面板）、任何 `exec.*` 信令一律 `E_DENY`。
服务端与协议层**没有**远程开关接口（见 ADR-003）。

安全与鲁棒性要点：
- 脚本落盘（UTF-8 BOM `.ps1` / GBK `.cmd`）后用 `-File` 执行，不拼命令行、不用 `-EncodedCommand`；
- stdout/stderr 收原始字节再按「严格 UTF-8 → 回落 GBK」解码，中文 Windows 不乱码；
- 超时 `taskkill /T /F` 杀整棵进程树，并发上限 2，`workDir` 走白名单校验；
- 脚本留存 `logs/exec/`（最近 200 个），每次执行全量写审计日志。

验证记录：`E:\primary\work\2026-12-设备自连通道\06-测试\P2执行器验收记录.md`
