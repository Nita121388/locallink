# AnyDoor 部署速查

三种场景一个入口，全部免 sudo、可反复执行（幂等）。

```bash
bash deploy/anydoor.sh lan      # ① 局域网主机：本机/内网某台机器当服务器
bash deploy/anydoor.sh agent    # ② 另一台机器加入这个设备网
bash deploy/anydoor.sh cloud    # ③ 公网云服务器（SSH 远程部署）
```

| 脚本 | 职责 |
|---|---|
| `anydoor.sh` | 统一入口 + `add-device` / `status` / `start` / `stop` / `show-join` |
| `setup-lan.sh` | 局域网主机：签证书 → 初始化配置 → 起服务 → 打印加入方式 |
| `setup-agent.sh` | 被控端：解析加入码 → 写配置 → 自检 → 起 Agent |
| `deploy-cloudcone.sh` | 公网服务器（原有脚本，未改动） |
| `lib.sh` | 共享函数库（探测 IP、证书、JSON、常驻服务、HTTPS 自检） |
| `install-ca.ps1` | Windows：自提权安装**当前服务端**的内部根 CA + 六阶段体检；失败产出「CA 交接包」 |
| `install-ca.sh` | macOS / Linux：同上（钥匙串 / `update-ca-certificates` / `update-ca-trust`） |

## ① 局域网主机

```bash
# 最省事：全默认，自动探测局域网 IP
bash deploy/anydoor.sh lan

# 常用组合
bash deploy/anydoor.sh lan --service              # 开机自启（launchd / systemd --user）
bash deploy/anydoor.sh lan --ip 192.168.1.108     # 手动指定 IP
bash deploy/anydoor.sh lan --port 8200            # 换端口
bash deploy/anydoor.sh lan --with-agent           # 本机也作为设备加入
bash deploy/anydoor.sh lan --force                # 重建证书 + 轮换凭证
```

产物：

| 路径 | 内容 |
|---|---|
| `server/certs/` | 自签 CA + 服务器证书（SAN 含本机局域网 IP） |
| `server/config.json` | 服务端配置（含 `devices` 白名单，gitignore） |
| `~/.anydoor/credentials.json` | 明文凭证（0600）：deviceId / deviceToken / apiToken |
| `~/.anydoor/lan-host.json` | 主机档案：IP / 端口 / 证书指纹 / 加入码 |
| `~/.anydoor/logs/` | 常驻模式日志 |

## ② 加一台设备

```bash
# 在主机上签发加入码
bash deploy/anydoor.sh add-device --label 客厅电脑

# 把打印出的 lc1.xxx 拿到目标机器上执行
bash deploy/setup-agent.sh --join 'lc1.xxx'

# 常驻
bash deploy/setup-agent.sh --join 'lc1.xxx' --service
```

- 加入码 = `lc1.` + base64url(`{url, deviceId, deviceToken, certSha256, label}`)，内含明文 Token，等同密码；
- Agent 侧**固定证书指纹**校验，指纹不符立即断开，不把 Token 发给假服务器；
- 新设备登记后需服务端重载：常驻模式脚本自动重启，前台模式按提示 `Ctrl+C` 重启；
- 本机自己也想被管理：`bash deploy/anydoor.sh add-device --label 我的Mac --self`。

## ③ 日常运维

```bash
bash deploy/anydoor.sh status        # 服务端是否在线 + 各设备在线状态
bash deploy/anydoor.sh start|stop|restart
bash deploy/anydoor.sh show-join     # 重新显示主机自身加入码
```

## 本机自动登录（浏览器 Local Network Access 限制）

公网 HTTPS 页面去读 `http://127.0.0.1:8137/identity`（本机 Agent 自证）会被新版 Chrome 直接拒掉：
`Permission was denied for this request to access the 'loopback' address space`。
结果就是「Agent 明明在线，网页却进不去，被拦到门禁页要输主口令」。

兜底方案：`/api/auth/ip-claim` —— 服务端拿「Agent 连过来的出口 IP」与「浏览器的出口 IP」比对，
同一个 IP 且设备此刻在线，就当成本机（门禁页会显示「检测到这台电脑的本机组件 → 用 XXX 进入」）。

配置（`server/config.json` 的 `auth.ipClaim`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | 个人模式 `true` / 公司内网 `false` | 关了就只能输主口令 |
| `auto` | `false` | `true` 则页面不弹按钮直接换会话（同一 NAT 下有多台设备时会自动选唯一那台，多台仍让人挑） |

安全边界：只认「此刻在线 + 出口 IP 完全相同」的设备；多候选不自作主张；全程写审计
`auth.ip_claim_ok` / `auth.ip_claim_denied`，并受 `device-login` 同一条限流。

## 让本机信任内部 CA（消除「不是私密连接」）

证书是 `gen-certs.sh` / `gen-certs.ps1` 用内部 CA 自签的，所以浏览器第一次访问会警告。
装一次根证书就彻底消失，**两条路都不用你自己拼命令**。

### 档一（推荐）：Web ⚙️ 菜单「🔐 让本机信任证书」

打开站点 → 右上 ⚙️ → **🔐 让本机信任证书**：

| 弹窗里的东西 | 作用 |
|---|---|
| Windows / macOS / Linux 标签页 | 按浏览器 UA 自动选中当前平台，可手动切 |
| 📋 复制命令 | 一行可直接粘进 PowerShell / 终端；脚本自己弹 UAC / 提示 sudo |
| 📋 复制交给 AI | 把整段「`# LocalLink CA 交接包`」写进剪贴板，粘给 pi / Claude Code 即可 |
| ⬇️ 下载 CA 证书 | 就是 `GET /ca.crt`——服务端**当前生效**那张 CA |
| 折叠「常见失败原因」 | 下面四类坑的一句话判定 |

剪贴板写不进去（页面不是 HTTPS、或权限被拒）时不会静默失败：退回可选中的只读文本框，内容一字不少。

弹窗里 Windows 那条一行命令等价于下面两步（`%TEMP%` 里落地的那份脚本就是服务端分发的同一份）：

```powershell
curl.exe -fsSk https://door.break.ccwu.cc/ca/install-ca.ps1 -o $env:TEMP\install-ca.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\install-ca.ps1 -BaseUrl https://door.break.ccwu.cc
```

macOS / Linux 等价于：

```bash
curl -fsSk https://door.break.ccwu.cc/ca/install-ca.sh -o /tmp/install-ca.sh && sudo bash /tmp/install-ca.sh --url https://door.break.ccwu.cc
curl -fsSk https://door.break.ccwu.cc/ca/install-ca.sh -o /tmp/install-ca.sh && bash /tmp/install-ca.sh --check --url https://door.break.ccwu.cc
```

**为什么引导下载要带 `-k`（还有人问是不是降低了安全性）**：这一步本来就是在「CA 还没装」的机器上跑，
TLS 校验必然失败（实测：`curl -fsSL .../ca/install-ca.sh` → `curl: (60)`、exit 60；`-fsSk` → exit 0）。
`-k` 只放行**这一跳**「下载脚本」；脚本拿到 CA 后并不信任它，而是先做链证明
（待装 CA 必须真的签发了站点此刻下发的叶子证书）+ SHA256 指纹校验，两条任一不过就退出 3/4 且**不写入**。
所以安全性不靠这跳 TLS 校验，靠链证明与指纹；不用 `-k` 的唯一效果是用户永远卡在第一步。
同理，Windows 侧**不要**再用 `[Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }` 这种
scriptblock 回调：回调跑在 .NET 的 TLS 线程上，那里没有 PowerShell Runspace，实测直接抛
「此线程中没有可用于运行脚本的运行空间」。脚本与一行命令都改用 `curl.exe -fsSk`（`install-ca.ps1`
在无 `curl.exe` 的旧系统上回退到 `Add-Type` 的 `ICertificatePolicy`）。

### 档二：直接跑脚本

```powershell
# Windows（普通 PowerShell 窗口即可，脚本会自己弹一次 UAC）
powershell -NoProfile -ExecutionPolicy Bypass -File deploy/install-ca.ps1 -BaseUrl https://door.break.ccwu.cc

# 只体检不安装（read-only，不需要管理员）
powershell -NoProfile -ExecutionPolicy Bypass -File deploy/install-ca.ps1 -Check -BaseUrl https://door.break.ccwu.cc
```

```bash
# macOS / Linux（--yes 走 sudo -n；不加 --yes 会在终端里提示输密码）
bash deploy/install-ca.sh --url https://door.break.ccwu.cc
bash deploy/install-ca.sh --check --url https://door.break.ccwu.cc
```

装完再复验（只读）：把 `<SHA256>` 换成 `/ca.crt` 算出来的指纹（大小写/冒号都行）。
非交互环境（无 sudo / 非 TTY）下脚本会打印的也是这条带 `--expected-sha256` 的复验命令：

```bash
bash deploy/install-ca.sh --check --url https://door.break.ccwu.cc --expected-sha256 <SHA256>
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy/install-ca.ps1 -Check -NoPause -BaseUrl https://door.break.ccwu.cc -ExpectedCaSha256 <SHA256>
```

Windows 参数：

| 参数 | 说明 |
|---|---|
| `-BaseUrl <https://host>` | 目标站点。CA 与叶子证书都从它现取（也可用环境变量 `LOCALLINK_CA_URL`） |
| `-CaFile <path>` | 离线场景用本地 CA；仍会与 `/ca.crt` 对账，不一致直接拒写 |
| `-ExpectedCaSha256 <hex>` | 强校验指纹，大小写与冒号都行（Web 交接包里带的就是它） |
| `-Check` | 只体检：取 CA、对指纹、做链证明、查存储现状，**不写任何东西** |
| `-ReportPath <path>` | 交接包落盘位置，默认 `%TEMP%\locallink-ca-report-<时间戳>.txt` |
| `-NoPause` | 结束不 `Read-Host`（给 CI / AI 用） |

macOS / Linux 参数一一对应：`--url` / `--ca-file` / `--expected-sha256` / `--check` / `--report`，另有 `--yes`（免密 sudo）。
交接包默认落 `~/.locallink/ca-report-<时间戳>.txt`。

退出码（两端一致）：`0` 成功或已存在 · `2` 需人工或 AI 介入（含 UAC/sudo 被拒）· `3` CA 指纹不匹配 · `4` CA 未签发当前证书。

### 服务端公开端点（装 CA 时用，免登录）

| 端点 | 内容 | 缺失时 |
|---|---|---|
| `GET /ca.crt` | PEM，服务端**当前生效**的 CA（与 `server.crt` 同目录的 `ca.crt`） | `404` `{"ok":false,"code":"E_NOFILE",...}` |
| `GET /ca/install-ca.ps1` | `deploy/install-ca.ps1` 正文（与仓库同源，不会「下载到的和仓库不一致」） | `404` `E_NOFILE` |
| `GET /ca/install-ca.sh` | `deploy/install-ca.sh` 正文 | `404` `E_NOFILE` |

三个端点都带 `Cache-Control: no-store`（旧 CA 被缓存 = 装了还是不受信，见坑 3），只暴露公钥材料与脚本正文，不碰 `ca.key` / 配置 / 令牌。
注意：脚本端点读的是 `deploy/`，所以「服务器有脚本、没生成 CA」时 `/ca.crt` 404 而脚本仍 200——这是有意的，可先下脚本再救 CA。

实测（本机临时服务端，`server/certs/` 那套）：

```text
$ curl -sk -D - -o /dev/null https://127.0.0.1:<port>/ca.crt | head -4
HTTP/1.1 200 OK
Content-Type: application/x-x509-ca-cert; charset=utf-8
Cache-Control: no-store

$ curl -sk -o /dev/null -w '%{http_code} %{content_type}\n' https://127.0.0.1:<port>/ca/install-ca.ps1
200 text/plain; charset=utf-8

$ 没有 certs/ca.crt 时：
$ curl -sk https://127.0.0.1:<port>/ca.crt
{"ok":false,"code":"E_NOFILE","msg":"服务端未生成 CA 证书（certs/ca.crt 不存在）"}
```

### 内部 CA 信任的四类坑（2026-12-12 两台 Windows 实测）

| # | 现象 | 判定 | 为什么 |
|---|---|---|---|
| 1 | `certutil -addstore -f Root ca.crt` → `0x80070005 ERROR_ACCESS_DENIED` | 错误码 `0x80070005` / 「使用选择的选项需要管理员权限」 | 写 `LocalMachine\Root` 必须提权。脚本会 `Start-Process -Verb RunAs` 自己弹 UAC |
| 2 | `certutil -user -addstore -f Root ca.crt` → 本机**挂死不返回**且什么都没写入；chemclin 上直接 `0x80070032 ERROR_NOT_SUPPORTED` | 命令卡住不动，或报 `ERROR_NOT_SUPPORTED`，存储里查不到 | 这条路对当前用户存储不可用，且 `CurrentUser\Root` 也未必被浏览器采信。**脚本刻意不用它**，只走 `X509Store('Root','LocalMachine')` |
| 3 | 装了仓库里的 `server/certs/ca.crt` 仍报警告 | 两条 SHA256 不一致：仓库 `AB:BB:A6:56…` ≠ 线上实际签发者 `C0:94:11:6A…` | 两套独立 CA，**同名 CN `LocalLink Internal Root CA`、不同公钥**。部署时各生成一份，仓库那份只是本地开发用的 |
| 4 | 信任通了，`curl` 还是失败：`CRYPT_E_NO_REVOCATION_CHECK (0x80092012)` | 浏览器能开、`curl` 失败 → 加 `--ssl-no-revoke` 就通 | 内部 CA 没有 CRL/OCSP 分发点，Windows Schannel 的吊销检查必然 Unknown。浏览器是 soft-fail，`curl` 是 hard-fail |

实跑证据（本机已装线上那张 CA `C0:94:11…`，仓库副本是 `AB:BB:A6…`；线上那份从已装存储导出到临时文件后作为 `-CaFile` 传入，跑完已删除）：

```text
$ powershell -File deploy/install-ca.ps1 -Check -NoPause -BaseUrl https://door.break.ccwu.cc -CaFile <线上那张 CA.pem>
[6/6] 写入本机根证书存储（LocalMachine\Root）
Root(LocalMachine) 已存在: True
  [OK] 本机已信任该 CA，无需重复写入
[复验] 链 + 真实 HTTPS + curl 吊销结论
链构建（默认策略）: False [RevocationStatusUnknown]
链构建（NoCheck）: True []
  [OK] HTTPS 实测通过：HTTP 200
curl（默认）：exit=-1 http=curl: (35) schannel: ... CRYPT_E_NO_REVOCATION_CHECK (0x80092012) ...
curl（--ssl-no-revoke）：exit=0 http=200
结果：ALREADY_PRESENT    # 退出码 0

$ powershell -File deploy/install-ca.ps1 -Check -NoPause -BaseUrl https://door.break.ccwu.cc -CaFile server/certs/ca.crt   # 坑 3
  [X ] 未完成（这份 CA 没有签发当前站点证书（… 构建失败），已拒绝写入），退出码 4
## 已排除
- 主题相同但签名不匹配：同名不同钥（两套 CA 用了同一个 CN），必须以指纹为准

$ ... -CaFile <线上那张 CA.pem> -ExpectedCaSha256 AB:BB:A6:56        # 指纹闸门
  [X ] 未完成（CA 指纹不匹配（期望 AB:BB:A6:56，实际 C0:94:11:6A:...），已拒绝写入），退出码 3
```

脚本的防线是**链证明**：拿待装 CA 当唯一信任根，去构建「站点此刻下发的叶子证书」的链。
构建不通过就不写——所以坑 3 那种「装错了还以为装对了」在脚本这里直接变成退出码 4。

### 卸载 / 回滚

```powershell
# Windows：脚本成功时会直接打印这行（用 CA 的 SHA1 指纹）
certutil -store Root <thumbprint>        # 先看一眼是不是这张
certutil -delstore Root <thumbprint>
```

```bash
# macOS
sudo security delete-certificate -Z <sha1> /Library/Keychains/System.keychain

# Debian / Ubuntu
sudo rm -f /usr/local/share/ca-certificates/locallink-internal-root-ca.crt && sudo update-ca-certificates

# RHEL 系
sudo rm -f /etc/pki/ca-trust/source/anchors/locallink-internal-root-ca.crt && sudo update-ca-trust extract
```

脚本可反复执行（幂等）：已装就报 `ALREADY_PRESENT` 并退出 0，不重复写。

## 注意事项

- **IP 稳定性**：证书 SAN 与 Agent 配置都写死了局域网 IP。建议路由器上给主机绑定静态 IP；IP 变了就重跑 `lan`（会为新 IP 重签证书）并在各设备重跑 `setup-agent`。
- **防火墙**：macOS 系统设置 → 网络 → 防火墙 → 允许 `node` 接受传入连接；Linux 按脚本末尾提示放行端口。
- **浏览器证书警告**：自签证书首次访问会提示「不是私密连接」，点「高级 → 继续前往」也能用；想彻底消除见上面「让本机信任内部 CA」——**别手动导入 `server/certs/ca.crt`**，仓库那份很可能不是线上正在用的那张（坑 3）。
- **不是 mock**：本目录脚本跑的是真实服务端 + 真实 Agent。只想看界面用 `node scripts/run-mock.mjs`。
