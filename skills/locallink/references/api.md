# LocalLink API / CLI 速查

服务端默认：`https://192.168.1.100:8100`（自签证书，客户端按 SHA-256 指纹固定校验，不导入系统信任库）。

## 1 认证

| 方式 | 用法 | 说明 |
|---|---|---|
| 浏览器会话 | `Cookie: ll_session=...` | 网页登录后自动带，scope = `admin` |
| API Token | `Authorization: Bearer <token>` | CLI / Agent 用；服务端只存 `sha256`，明文仅在创建时返回一次 |

Token scope：`read`（列设备/读文本/列目录）、`transfer`（上传下载）、`exec`（远程执行）、`admin`（含 Token 管理与设备增删）。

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

| 方法 | 路径 | scope | 说明 |
|---|---|---|---|
| GET | `/api/tokens` | admin | `{name, scopes, createdAt}`（无明文、无哈希） |
| POST | `/api/tokens` | admin | `{name, scopes}` → 返回 `tokenPlaintext`（仅一次）+ `psOneLiner` / `shOneLiner` / `zipDownloadUrl`（15 分钟有效 `skillSetupToken`） |
| POST | `/api/skills/provision` | admin | 同 `POST /api/tokens`（语义别名） |
| DELETE | `/api/tokens/:name` | admin | 删除并作废相关安装会话 |
| GET | `/skill-setup/:token/install.ps1` | 免登录（短期） | Windows 安装脚本（UTF-8 BOM；**不含** `-EncodedCommand`） |
| GET | `/skill-setup/:token/install.sh` | 免登录（短期） | macOS/Linux 安装脚本（先做 openssl 指纹校验） |
| GET | `/skill-setup/:token/raw/:file` | 免登录（短期） | 白名单：`SKILL.md`、`scripts/ll.mjs`、`references/api.md` |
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

## 3 CLI（`scripts/ll.mjs`）

```bash
node ll.mjs doctor [--json]
node ll.mjs devices [--json]
node ll.mjs send-text <dev> <文本|@文件>
node ll.mjs get-text <dev>
node ll.mjs ls <dev> [路径] [-p '*.log'] [--limit 100]
node ll.mjs push <dev> <本地文件> [目标路径] [--overwrite|--rename]
node ll.mjs pull <dev> <远端路径> [本地目录]
node ll.mjs exec <dev> <脚本|@文件> [--shell cmd|powershell] [--timeout 30000] [--workdir <白名单目录>]
node ll.mjs history <dev> [--offline]

# 设备授权（操作别人的设备：agent 申请、人审批、N 天到期、可吊销）
node ll.mjs grant request <dev...> --reason "..." [--scopes read,transfer,exec] [--days 3] [--wait|--no-wait] [--json]
node ll.mjs grant wait [requestId] [--timeout 600000] [--json]
node ll.mjs grant list [--json]
node ll.mjs grant revoke <grantId> [--json]
node ll.mjs grant pending [--json]                    # 管理员
node ll.mjs grant approve <requestId> [--days 3] [--scopes read]   # 管理员
node ll.mjs grant deny <requestId> --note "理由"       # 管理员
node ll.mjs whoami [--json]
node ll.mjs login --device <deviceId> --device-token <token> [--profile <name>]
node ll.mjs device provision --agentless --device <名字>   # 管理员：签发无代理身份
node ll.mjs device rotate <deviceId>                       # 管理员：轮换设备令牌
```

`grant request` / `grant wait` 的退出码：`0` 已获批、`2` 待审批、`3` 被拒、`4` 超时——便于 agent 直接分支。

授权相关接口：`POST /api/grants/request`、`GET /api/grants/status/:id?secret=`（免 Cookie，凭 pollSecret）、`GET /api/grants/self`、`GET|POST /api/grants...`（admin）、`DELETE /api/grants/:grantId`。
无 Agent 的机器用 `POST /api/auth/device-token-login { deviceId, deviceToken }` 换设备会话（等价于本机自证那条路，只能拿到 read/transfer/exec）。

全局：`--config <path>`（默认 `~/.locallink/config.json`）、`--json`、`--device <name>`。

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

`ll.mjs` **不使用** `NODE_TLS_REJECT_UNAUTHORIZED=0`，也无需把 Root CA 导入系统信任库：

1. 进程内首次请求先做 **preflight**：`GET /api/health`（**不带 Token**），在 `secureConnect` 回调里读 `socket.getPeerCertificate(true).raw`，算 SHA-256 与 `certSha256` 比对；不一致立即中止；
2. 之后每个请求/SSE 连接都在 `secureConnect` 时再复核一次（防会话中换证）；
3. bash 安装脚本用 `openssl s_client | openssl x509 -fingerprint -sha256` 做同样的固定校验，不一致直接退出。

## 4.1 个人公网模式新增接口（设计 09 §6）

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/server/info` | 公开脱敏 | `serverMode` / `certFingerprintShort` / 配对 TTL / `masterConfigured` |
| `POST /api/auth/master-login` | 公开 + 限流 | 主口令登录（同 IP 错 5 次锁 15 分钟），签发 365 天主人 Cookie |
| `POST /api/pair/request` | 公开 + 限流 | 新设备敲门 → `{requestId, code6, pollSecret, expiresAt}`，SSE `pair.request` |
| `GET /api/pair/pending` | Owner | 待审批列表（含 6 位确认码） |
| `POST /api/pair/:requestId/decide` | Owner | `{action:"approve"\|"reject"}` |
| `GET /api/pair/status/:requestId?pollSecret=...` | 凭 pollSecret | `pending` / `rejected` / `approved`（**一次性**换 Cookie + 安装凭证，二次 404） |
| `POST /api/pair/qr-create` | Owner | 5 分钟一次性手机扫码凭证 `{token, url, expiresAt}` |
| `GET /pair/:token` | 一次性 | 手机扫码即连：登记 `deviceKind:"mobile"`，签 Cookie 后 302 `/` |
| `GET /pair/:token/install.sh` `.ps1` `bundle.json` | 一次性安装 Token | 合体安装（校验 `certSha256` + `agent-node` + Skill + CLI 配置） |
| `POST /api/devices/register-mobile` | Owner | 把当前浏览器登记为手机（仅 `text/file`） |
| `POST /api/devices/:deviceId/wake?waitMs=15000` | Owner / Token | 同 `lanGroup` 在线节点广播 WoL，可等待上线 |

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
| `E_EXPIRED` | 6 位确认码 / 二维码 / 安装链接过期或已被使用 |
| `E_AMBIGUOUS` | 设备名跨环境重名，需显式 `--profile` |

## 6 现场事实（实测，2026-12-03）

- 被控端进程身份：`nt authority\system`（Windows 服务，**Session 0，无桌面**）；
- `cmd` 执行 ~70–130ms；`powershell` 冷启动 4–11s（火绒扫描）；
- 控制面口令走 WSS（UTF-8 JSON 文本帧，禁二进制）；文件走独立 HTTPS 数据面，支持 `Range`；
- 中文输出：服务端先收原始字节，再「严格 UTF-8 → 失败回落 GBK(CP936)」。
