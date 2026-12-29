# AnyDoor（任意门）API / CLI 速查

服务端默认：`https://192.168.1.100:8100`（自签证书，客户端按 SHA-256 指纹固定校验，不导入系统信任库）。

## 1 认证

| 方式 | 用法 | 说明 |
|---|---|---|
| 浏览器会话 | `Cookie: ll_session=...` | 网页登录后自动带；设备会话 scope = `read/transfer/exec`，主人口令/SSH 会话额外含 `admin` |
| API Token（CLI/AI 凭证） | `Authorization: Bearer <token>` | CLI / Agent 用；服务端只存 `sha256`，明文仅在签发时返回一次；**可绑定设备**（`boundDeviceId`）并**带到期时间** |

Token scope：`read`（列设备/读文本/列目录）、`transfer`（上传下载）、`exec`（远程执行）、`admin`（仅主人手工签发）。

**凭证 = 设备代理权，不是主人权**（2026-12-09）：

- 凭证可绑定到某台设备 → 拿到它等于「人坐在那台机器前」（本机免授权、可开 presence）；
- 申请-审批流签出来的凭证**永远不含 `admin`**，审批类操作（批申请/签发/吊销）只留在人手里；
- 到期/被吊销后每次请求实时判（`E_EXPIRED` / `E_REVOKED`），不靠定时任务。

## 2 端点

### 设备与通道

| 方法 | 路径 | scope | 说明 |
|---|---|---|---|
| GET | `/api/health` | 无 | 健康检查（不泄露敏感信息） |
| GET | `/api/auth/me` | read | 当前身份 + `clientIp`（已剥离 `::ffff:`） |
| GET | `/api/devices` | read | `{ deviceId, label, online, capabilities, localIps, remoteIp, agentVer }` |
| POST | `/api/devices/:id/text` | transfer | `{ text, target:'inbox' }` → 落盘收件箱 |
| GET | `/api/devices/:id/text?target=inbox` | read | 读取最新文本（GBK 自动转 UTF-8） |
| GET | `/api/devices/:id/files?path=&pattern=&limit=` | read | 目录列表（白名单内） |
| POST | `/api/devices/:id/upload` | transfer | Raw body；头 `X-Filename` / `X-Dest-Path` / `X-Conflict`（rename\|overwrite\|reject），值需 `encodeURIComponent` |
| POST | `/api/devices/:id/download` | transfer | `{ srcPath }` → 202 + `transferId` |
| GET | `/api/transfers` | read | 传输记录（含 `status` / `sha256` / `finalPath`） |
| GET | `/api/transfers/:tid/file` | read | 取回下载文件；响应头 `X-File-Sha256` |
| POST | `/api/devices/:id/exec` | exec | `{ shell:'cmd'\|'powershell', script, timeoutMs, workDir }` |
| GET | `/api/devices/:id/messages?limit=100` | read | 统一消息流（text/file/exec 时间线） |

### Token 与 Skill 分发

> 推荐路径：**任何设备自己申请，主人批一次**（不需要管理员手工发 Token）。
> agent 侧：`ad.mjs token request --reason "..." --wait` → 获批后自动写入本机配置，当场可用。

| 方法 | 路径 | 谁能调 | 说明 |
|---|---|---|---|
| POST | `/api/tokens/requests` | 任何有设备身份的会话 | `{ scopes, days, reason }` → `{ requestId, code6, pollSecret, expiresAt }`；重复申请 `E_EXISTS`，刚被拒 `E_COOLDOWN` |
| GET | `/api/tokens/self` | 任何有设备身份的会话 | 我这台设备名下的凭证 + 我在等的申请 |
| GET | `/api/tokens/requests/pending` | Owner | 待审批列表（含 `code6` 供口头核对） |
| POST | `/api/tokens/requests/:id/decide` | Owner | `{ action:'approve'\|'reject', days?, scopes?, note? }`；申请人自批 → `E_SELF_APPROVE` |
| GET | `/api/tokens/requests/:id/status?secret=` | 免登录（`pollSecret`） | 轮询结果；获批时回传 `tokenPlaintext` **仅一次** + 一键安装载荷 |
| GET | `/api/tokens` | Owner | 全部凭证台账 + 待审批（无明文、无哈希） |
| POST | `/api/tokens` | Owner | 手工签发（兼容旧流程；可带 `boundDeviceId`） |
| POST | `/api/skills/provision` | Owner | 同 `POST /api/tokens`（语义别名） |
| DELETE | `/api/tokens/:name` | Owner 或该凭证绑定的设备 | 吊销并作废相关安装会话（自己的收得回） |
| GET | `/skill-setup/:token/install.ps1` | 免登录（短期） | Windows 安装脚本（UTF-8 BOM；**不含** `-EncodedCommand`） |
| GET | `/skill-setup/:token/install.sh` | 免登录（短期） | macOS/Linux 安装脚本（先做 openssl 指纹校验） |
| GET | `/skill-setup/:token/raw/:file` | 免登录（短期） | 白名单：`SKILL.md`、`scripts/ad.mjs`、`scripts/ll.mjs`（兼容 shim）、`references/api.md` |
| GET | `/skill-setup/:token/package.zip` | 免登录（短期） | 离线包（Skill 文件 + 预填 `config.json` + 双平台安装脚本） |

### 实时事件（SSE `/api/events`）

| event | 时机 | 载荷 |
|---|---|---|
| `init` | 建立连接时 | `{ devices, transfers, clientIp }` |
| `device.online` / `device.offline` | 设备上下线 | 设备视图 |
| `device.message` | 新消息（text/file/exec 开始） | 完整消息记录 |
| `device.message.update` | 消息状态变化（exec 完成、传输终态） | 完整消息记录（含 `status`/`data`） |
| `transfer.update` | 传输进度/终态 | 传输记录 |
| `exec.done` | 执行结束（兼容旧前端） | `{ deviceId, exitCode, durationMs }` |
| `setup.progress` | 被控端安装步骤推进 | `{ deviceId, step }` |

消息模型：

```json
{
  "msgId": "msg-1a2b3c4d5e6f7a8b",
  "deviceId": "17c200e0-...",
  "kind": "text | file | exec",
  "direction": "outbound | inbound",
  "actor": "user:admin | token:agent-ops",
  "ts": 1796269104697,
  "status": "running | done | error | timeout | ready",
  "data": {}
}
```

## 3 CLI（`scripts/ad.mjs`）

```bash
node ad.mjs doctor [--json]
node ad.mjs devices [--json]
node ad.mjs send-text <dev> <文本|@文件>
node ad.mjs get-text <dev>
node ad.mjs ls <dev> [路径] [-p '*.log'] [--limit 100]
node ad.mjs push <dev> <本地文件> [目标路径] [--overwrite|--rename]
node ad.mjs pull <dev> <远端路径> [本地目录]
node ad.mjs exec <dev> <脚本|@文件> [--shell cmd|powershell] [--timeout 30000] [--workdir <白名单目录>]
node ad.mjs history <dev> [--offline]

# 设备授权（操作别人的设备：agent 申请、人审批、N 天到期、可吊销）
node ad.mjs grant request <dev...> --reason "..." [--scopes read,transfer,exec] [--days 3] [--wait|--no-wait] [--json]
node ad.mjs grant wait [requestId] [--timeout 600000] [--json]
node ad.mjs grant list [--json]
node ad.mjs grant revoke <grantId> [--json]
node ad.mjs grant pending [--json]                    # 管理员
node ad.mjs grant approve <requestId> [--days 3] [--scopes read]   # 管理员
node ad.mjs grant deny <requestId> --note "理由"       # 管理员
node ad.mjs whoami [--json]
node ad.mjs login --device <deviceId> --device-token <token> [--profile <name>]
node ad.mjs device provision --agentless --device <名字>   # 管理员：签发无代理身份
node ad.mjs device rotate <deviceId>                       # 管理员：轮换设备令牌
node ad.mjs device rm <dev> --yes                          # 管理员：移除设备记录（连带清授权）
node ad.mjs device presence <dev> <paused|receive-only|available> [--ttl 分钟]
node ad.mjs device lifecycle <pause|resume|uninstall> <dev> [--yes]
node ad.mjs device participants <dev>
node ad.mjs device install [--label 名字]              # 管理员：生成带 Agent 的安装包（15 分钟短链/zip/一行命令）
node ad.mjs device merge <源设备> <目标设备> [--force] --yes   # 重装后合并身份：消息/传输记录并入，源删除
node ad.mjs pair request --server https://IP:端口 --label "名字" [--wait]   # 新机器：敲门（无需配置文件，TOFU 固定指纹）
node ad.mjs pair status [requestId] [--wait]           # 查看敲门结果；获批自动写入身份，立即可用
node ad.mjs pair qr [--label 手机]                     # 个人模式：5 分钟一次性手机扫码凭证
```

## 6 运维类命令（与 Web 端按钮对齐）

```bash
# 设备
node ad.mjs wake <dev> [--wait 15000]                  # 唤醒休眠设备并等上线
node ad.mjs label <dev> '新名字' | label <dev> --random
node ad.mjs avatar <dev> [--emoji 🐱]                  # 不传则随机

# 传输与存储
node ad.mjs transfers [list]                           # 进度 / 失败原因 / transferId
node ad.mjs transfers cancel <transferId>
node ad.mjs storage                                    # 服务端总占用（管理员）
node ad.mjs storage <dev>                              # 单台：服务端暂存 + 本机目录
node ad.mjs storage cleanup [--idle] [--no-compact] --yes
node ad.mjs storage clean <dev> --scope guests|inbox --yes

# 消息与访客
node ad.mjs history <dev> --delete <msgId> [--delete-local]
node ad.mjs history <dev> --clear [--guest-files] [--inbox-files] --yes
node ad.mjs pull <dev> --msg <msgId> [本地目录]        # 取回服务端暂存的附件
node ad.mjs guests <dev> [list|files]
node ad.mjs guests <dev> accept|reject <guestId> <文件名>
node ad.mjs guests <dev> block|unblock <guestId>

# 新设备入网审批（个人模式）+ 主人会话
node ad.mjs pair [pending] | pair approve <requestId> | pair deny <requestId> --note "理由"
node ad.mjs login --master --passphrase "主口令"        # 落盘主人会话 Cookie（0600），审批类命令可用
node ad.mjs login --ip-claim [--device <dev>]          # 本机 IP 认领（与网页「本机连服即管理员」同机制）
node ad.mjs login --ssh                               # 人在服务器上：打印核销命令，终端执行后自动领管理员会话
node ad.mjs login --logout
node ad.mjs token list --all                           # 全局凭证台账
node ad.mjs token issue --name ci-x --scopes read,transfer [--device <dev>]
node ad.mjs info                                      # 服务端模式 / 版本 / 证书指纹 / 配对开关
```

危险动作（清理 / 卸载 / 移除设备 / 清空记录）必须显式 `--yes`，否则只打印可重跑的命令。
`ownerGuard` 类接口（`storage` 总量、`history --clear` 之外的审批/签发）需要主人会话：要么本机 `login --master`，
要么在个人模式下用本机设备身份（设备即 Owner）。Bearer 凭证永远不是主人。

`grant request` / `grant wait` 的退出码：`0` 已获批、`2` 待审批、`3` 被拒、`4` 超时——便于 agent 直接分支。

授权相关接口：`POST /api/grants/request`、`GET /api/grants/status/:id?secret=`（免 Cookie，凭 pollSecret）、`GET /api/grants/self`、`GET|POST /api/grants...`（admin）、`DELETE /api/grants/:grantId`。
无 Agent 的机器用 `POST /api/auth/device-token-login { deviceId, deviceToken }` 换设备会话（等价于本机自证那条路，只能拿到 read/transfer/exec）。

全局：`--config <path>`（默认 `~/.anydoor/config.json`，旧 `~/.locallink/config.json` 自动回落读取）、`--json`、`--device <name>`。旧入口 `scripts/ll.mjs` 转发到 `ad.mjs`，历史命令原样可用。

配置文件：

```json
{
  "baseUrl": "https://192.168.1.100:8100",
  "certSha256": "91d6…35c2",
  "token": "（Bearer Token，600 权限，勿外传）",
  "defaultDevice": "DESKTOP-S09MO6O"
}
```

## 4 证书固定校验的实现

`ad.mjs` **不使用** `NODE_TLS_REJECT_UNAUTHORIZED=0`，也无需把 Root CA 导入系统信任库：

1. 进程内首次请求先做 **preflight**：`GET /api/health`（**不带 Token**），在 `secureConnect` 回调里读 `socket.getPeerCertificate(true).raw`，算 SHA-256 与 `certSha256` 比对；不一致立即中止；
2. 之后每个请求/SSE 连接都在 `secureConnect` 时再复核一次（防会话中换证）；
3. bash 安装脚本用 `openssl s_client | openssl x509 -fingerprint -sha256` 做同样的固定校验，不一致直接退出。

## 4.1 个人公网模式新增接口（设计 09 §6）

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/server/info` | 公开脱敏 | `serverMode` / `certFingerprintShort` / 配对 TTL / `masterConfigured` |
| `POST /api/auth/master-login` | 公开 + 限流 | 主口令登录（同 IP 错 5 次锁 15 分钟），签发 365 天主人 Cookie |
| `POST /api/pair/request` | 公开 + 限流 | 新设备敲门 → `{requestId, code6, pollSecret, expiresAt}`，SSE `pair.request` |
| `GET /api/pair/pending` | Owner | 待审批列表（按设备名/平台/IP 判断是谁，**不需要确认码**） |
| `POST /api/pair/:requestId/decide` | Owner | `{action:"approve"\|"reject"}` |
| `GET /api/pair/status/:requestId?pollSecret=...` | 凭 pollSecret | `pending` / `rejected` / `approved`（**一次性**换 Cookie + 安装凭证，二次 404） |
| `POST /api/pair/qr-create` | Owner | 5 分钟一次性手机扫码凭证 `{token, url, expiresAt}` |
| `GET /pair/:token` | 一次性 | 手机扫码即连：登记 `deviceKind:"mobile"`，签 Cookie 后 302 `/` |
| `GET /pair/:token/install.sh` `.ps1` `bundle.json` | 一次性安装 Token | 合体安装（校验 `certSha256` + `agent-node` + Skill + CLI 配置） |
| `POST /api/devices/register-mobile` | Owner | 把当前浏览器登记为手机（仅 `text/file`） |
| `POST /api/devices/:deviceId/wake?waitMs=15000` | Owner / Token | 同 `lanGroup` 在线节点广播 WoL，可等待上线 |
| `GET\|POST /api/auth/ip-claim` | 公开 / 限流 | 本机 IP 认领：返回同 IP 在线候选，POST 签设备会话 Cookie（仅个人模式默认开） |
| `POST /api/auth/ssh-challenge` → `POST /api/auth/ssh-claim` | 公开 + 限流 | SSH 终端核销认领管理员：挑战码 120s，内部接口 `/api/internal/ssh-approve`（仅回环）核销 |
| `POST /api/devices/:fromId/merge-into/:toId` | admin | 重装后合并身份：消息/传输/拉黑并入目标，源删除；源在线时需 `force:true` |

`GET /api/devices` 在个人模式新增字段：`status`（`online` / `sleep-wakeable` / `mobile-standby` / `offline`）、
`deviceKind`、`platform`、`platformLabel`、`macAddresses`、`lanGroup`、`powerMode`、`lastSeenAt`。

## 5 错误码

| code | 场景 |
|---|---|
| `E_TLS_PIN` | 证书指纹不匹配（可能换证或中间人） |
| `E_AUTH` | Token/会话无效 |
| `E_DENY` | 执行器未开启、路径越界、shell 不支持 |
| `E_OFFLINE` | 设备离线 |
| `E_TIMEOUT` | 信令或传输超时 |
| `E_LIMIT` | 文本 >1MB、脚本 >256KB、文件超上限、登录限流 |
| `E_EXISTS` | 目标文件存在且 conflict=reject |
| `E_NOFILE` | 远端文件/目录不存在 |
| `E_BUSY` | 并发执行超过 2 |
| `E_NO_SESSION` | Session 0 无法访问桌面剪贴板 |
| `E_UNSUPPORTED_MOBILE` | 目标是手机设备：协议层永久禁止 `exec` |
| `E_UNAVAILABLE` | 设备存在但当前不可执行 / 无法唤醒（无 MAC 或同网段无常开节点） |
| `E_EXPIRED` | 敲门请求 / 二维码 / 安装链接过期或已被使用 |
| `E_AMBIGUOUS` | 设备名跨环境重名，需显式 `--profile` |

## 6 现场事实（实测，2026-12-03）

- 被控端进程身份：`nt authority\system`（Windows 服务，**Session 0，无桌面**）；
- `cmd` 执行 ~70–130ms；`powershell` 冷启动 4–11s（火绒扫描）；
- 控制面口令走 WSS（UTF-8 JSON 文本帧，禁二进制）；文件走独立 HTTPS 数据面，支持 `Range`；
- 中文输出：服务端先收原始字节，再「严格 UTF-8 → 失败回落 GBK(CP936)」。
