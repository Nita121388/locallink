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

## 注意事项

- **IP 稳定性**：证书 SAN 与 Agent 配置都写死了局域网 IP。建议路由器上给主机绑定静态 IP；IP 变了就重跑 `lan`（会为新 IP 重签证书）并在各设备重跑 `setup-agent`。
- **防火墙**：macOS 系统设置 → 网络 → 防火墙 → 允许 `node` 接受传入连接；Linux 按脚本末尾提示放行端口。
- **浏览器证书警告**：自签证书首次访问会提示「不是私密连接」，点「高级 → 继续前往」即可；想彻底消除可把 `server/certs/ca.crt` 导入系统受信任根证书。
- **不是 mock**：本目录脚本跑的是真实服务端 + 真实 Agent。只想看界面用 `node scripts/run-mock.mjs`。
