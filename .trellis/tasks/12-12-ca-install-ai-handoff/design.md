# 设计：内部 CA 一键安装 + 失败即交接给 AI

## 1. 边界与契约

```
         ┌──────────────────────────────────────────────┐
         │ 权威来源：服务端当前实际生效的 CA              │
         │   certs/ca.crt（与 server.crt 同目录）         │
         └───────────────┬──────────────────────────────┘
                         │ GET /ca.crt（公开，PEM）
        ┌────────────────┴────────────────┐
        │                                 │
┌───────▼──────────┐          ┌───────────▼──────────────┐
│ install-ca.ps1   │          │ Web ⚙️ 菜单弹窗           │
│ install-ca.sh    │          │  · 平台标签页命令         │
│ （服务端同源分发） │          │  · 一键复制「AI 交接包」  │
└───────┬──────────┘          └───────────┬──────────────┘
        │ 成功：写入信任存储                 │ 用户选择不自己装
        │ 失败：落盘报告 + 剪贴板交接块       │
        ▼                                 ▼
   本机信任生效                       交给 AI（pi / Claude Code …）
```

**核心不变量（防坑 3）**：安装前必须证明「这份 CA 确实签发了当前服务端正在下发的叶子证书」。
做法：`SslStream` 抓叶子证书 → 用待装 CA 作为**唯一信任根**构建链（`CustomRootTrust` / `-CAfile`）→ 构建成功才允许写入信任存储。失败即判为"装错 CA"，不写入。

## 2. 服务端（backend）

新增文件 `server/src/caDistributor.js`：

| 导出 | 契约 |
|---|---|
| `readCaCert()` | 读 `path.join(path.dirname(config.tls.certPath), 'ca.crt')`；返回 `{ pem, sha256, subject }`；文件不存在返回 `null`（不抛） |
| `readScript(kind)` | `kind ∈ {ps1, sh}`，从 `REPO_ROOT/deploy/install-ca.<kind>` 读取；不存在返回 `null` |

`server/src/server.js` 新增 3 个**无鉴权**路由（放在 `/api/server/info` 附近，同属"公开面"）：

| 路由 | 响应 |
|---|---|
| `GET /ca.crt` | `200` `application/x-x509-ca-cert`，正文 PEM；`null` → `404` `{ ok:false, code:'E_NOFILE', msg:'服务端未生成 CA 证书' }` |
| `GET /ca/install-ca.ps1` | `200` `text/plain; charset=utf-8`（**不加** `-EncodedCommand`，遵循 README 既有约束）；`null` → 404 同上 |
| `GET /ca/install-ca.sh` | 同上，`text/x-shellscript` |

安全边界：
- 只暴露 CA **公钥材料** 与**脚本正文**，不含 key、配置、token、路径清单。
- `/ca.crt` 不带任何 cache 强缓存（`Cache-Control: no-store`），避免旧 CA 被缓存后形成坑 3。
- 不新增写操作，无 CSRF 面。

前端所需的元信息（CA 指纹）来自 `/ca.crt` 自身计算，避免再开一个 JSON 端点；页面若已拿到 `/api/server/info`，只用其中的 `publicBaseUrl`。

## 3. 脚本：`deploy/install-ca.ps1`（Windows）

结构对齐既有 `deploy/install-agent.ps1`（自提权 + `Write-Diag` + 落盘 + 剪贴板），保持用户心智一致。

```
param(
  [string]$BaseUrl,             # 例 https://door.break.ccwu.cc；为空则从脚本同源/交互推断
  [string]$CaFile,              # 本地已有 CA 文件（离线场景）
  [string]$ExpectedCaSha256,    # 可选强校验（Web 交接包会带上）
  [string]$ReportPath,          # 交接块落盘路径，默认 %TEMP%\locallink-ca-report-<ts>.txt
  [switch]$Check,               # 只体检不安装
  [switch]$NoPause
)
```

执行阶段（每阶段失败都走 `Emit-Handoff`）：

1. **提权**：非管理员 → `Start-Process powershell -Verb RunAs -ArgumentList ... -Wait` 重启自身。UAC 被拒（`ERROR_CANCELLED`）→ 交接块标注"用户在 UAC 点了否"，并给出免提权替代方案（导出 `ca.crt` 交 AI / 手动导入步骤）。
2. **取 CA**：优先 `-CaFile`；否则 `Invoke-WebRequest <BaseUrl>/ca.crt`，用 `-SkipCertificateCheck` 等价手段（`ServerCertificateValidationCallback` 临时放行）——这是必须的，因为此时信任尚未建立。
3. **指纹校验**：算 SHA256；`-ExpectedCaSha256` 或服务端公告值不一致 → `E_CA_MISMATCH`，**拒绝写入**（坑 3 的闸门）。
4. **链证明**：抓 `<BaseUrl>` 叶子证书，`X509Chain` + `ChainPolicy.CustomTrustStore = 待装 CA`、`TrustMode=CustomRootTrust`、`RevocationMode=NoCheck` 构建；失败 → `E_CA_NOT_ISSUER`，拒绝写入。
5. **写存储**：`X509Store('Root','LocalMachine')`（提权后可用）。**禁止**走 `certutil -user -addstore Root`（实测：本机挂死、chemclin 报 `ERROR_NOT_SUPPORTED`，且都不写入）；代码注释写明原因。已存在同指纹 → `ALREADY_PRESENT`（幂等）。
6. **复验**：重新打开 store 读回；`X509Chain` 默认策略构建（期望 `True`，吊销状态可能为 `Unknown`，单列说明）；`Invoke-WebRequest` 实测首页（不走 `-SkipCertificateCheck`）。
7. **curl 说明**：附上 `curl` 需要的 `--ssl-no-revoke` 结论（坑 4），但**不改全局吊销策略**（不动 `WMIC`/注册表）。
8. **结果**：成功 → 打印 CA 指纹、有效期、复验结果，退出码 0。

退出码：`0` 成功或已存在；`2` 需要人工/AI 介入（含 UAC 拒绝）；`3` CA 不匹配；`4` CA 未签发当前证书。

### 交接块格式（两端脚本共用同构）

```
# LocalLink CA 交接包
## 任务
让这台机器信任内部 CA，使 https://<host> 不再报警告。安装失败请按"诊断"定位后修复，勿删根证书。
## 环境
OS / 版本 / 架构 / PowerShell 版本 / 提权状态 / 用户 / 主机名 / 时间
## 目标
BaseUrl / 叶子证书 subject+issuer+SHA256+有效期 / CA subject+SHA256+有效期
## 诊断（脚本已采集）
Root(LocalMachine) 是否含该 CA / Root(CurrentUser) 是否含该 CA
链构建：CustomRootTrust=?, 默认策略=? status=[...]
HTTPS 实测：Invoke-WebRequest=?, curl(默认)=?, curl(--ssl-no-revoke)=?
## 已尝试
按顺序列命令 + 退出码 + 关键输出（截断上限 200 行）
## 已排除
（由脚本判断填入，如"CA 指纹与服务器一致"、"确认是提权问题"）
## 交接方需要做的
1. 读到本块即视为已授权在**这台机器**上以管理员权限排查
2. 先复跑 `install-ca.ps1 -Check` 确认状态
3. 修完复验：Invoke-WebRequest 200 且 X509Chain 默认策略 True
4. 仍失败则回传本块 + 报告路径 <path>
## 报告文件
%TEMP%\locallink-ca-report-<ts>.txt（已尝试复制到剪贴板）
```

剪贴板：`Set-Clipboard`（不存在时回退 `clip.exe`）；两者都失败则打印"请手动选中复制上方内容"，绝不静默。

## 4. 脚本：`deploy/install-ca.sh`（macOS / Linux）

| 平台 | 安装动作 |
|---|---|
| macOS | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain <ca>` |
| Debian/Ubuntu | `sudo cp <ca> /usr/local/share/ca-certificates/locallink-internal-root-ca.crt && sudo update-ca-certificates` |
| RHEL/CentOS/Fedora | `sudo cp .../ca-trust/source/anchors/ && sudo update-ca-trust extract` |

参数：`--url` / `--ca-file` / `--expected-sha256` / `--check` / `--report` / `--yes`。
同样的 6 阶段 + 交接块；`openssl verify -CAfile` 做链证明；成功率最高的复验是 `curl -fsS <url>/api/server/info`（**不加** `-k`）。
无 sudo / 非交互 TTY → 打印需要执行的单行命令 + 交接块，退出码 2。

## 5. 前端（Web ⚙️ 菜单）

落点：`web/app.js` 的 ⚙️ 设置菜单（`renderSettings…` 区域，约 line 622-700），新增一行「🔐 让本机信任证书」；弹窗实现放新模块 `web/caTrust.js`（约 150-200 行），由 `app.js` 动态 `import()`，避免主包膨胀。

弹窗内容：

1. 平台标签页（Windows / macOS / Linux），按 `navigator.userAgent` 预选。
2. 每页：一行可复制的命令（PowerShell / bash）。
3. 「📋 复制交给 AI」主按钮 → 生成交接包（**与服务端脚本同构**，但环境段写"用户在浏览器里点击复制，环境未知，请自行探测"）。
4. 「下载 CA 证书」链接 `→ /ca.crt`。
5. 折叠的「常见失败原因」：坑 1/2/3/4 各一句人话 + 判定方法。

实现约束（对齐 `.trellis/spec/frontend`）：
- 复用现有 `el()` 构造器与既有 modal/`.modal-tabs` 样式类，不引入新依赖、不写内联样式。
- 剪贴板：`navigator.clipboard.writeText` → 失败回退 `document.execCommand('copy')` → 再失败展示 `<textarea readonly>` 并全选，三档显式反馈。
- 非安全上下文（`window.isSecureContext === false`）时不隐藏按钮，而是提示"此页面非 HTTPS，命令里的地址请换成本机局域网地址"。
- 文案与既有中文语气一致；不写 emoji 以外的图标。

## 6. 兼容与回滚

- 纯增量：新增 1 个后端模块 + 3 个 GET 路由 + 1 个前端模块 + 1 个菜单项 + 2 个脚本 + 文档段落。
- 回滚：删掉上述文件与菜单项即可，无数据迁移、无配置项变更。
- 脚本可反复执行（幂等）；已装用户不受影响。
- 服务端读不到 `certs/ca.crt` 或 `deploy/install-ca.*` 时端点 404，前端隐藏"下载/命令"区并提示改用"复制交给 AI"（AI 可自行向用户要文件）。

## 7. 风险

| 风险 | 处置 |
|---|---|
| 前端拿不到 CA 指纹（跨域/404） | 交接包里指纹标 `未知`，让 AI 用 `-Check` 自行取 |
| `X509Chain.CustomRootTrust` 在旧 .NET 不可用 | 回退：比对叶子 `Issuer` 与 CA `Subject` + `AKI/SKI`，并降级为警告而非硬失败 |
| 用户把「交接包」贴给无权限的 AI | 交接包里显式写明"需要管理员权限，若 AI 无法提权请让它只输出待执行命令" |
| 误把生产 CA 装到不该装的机器 | 不提供 `-Force` 绕过指纹校验；只能人工删根证书回滚（文档给命令） |
