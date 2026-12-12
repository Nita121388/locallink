# 内部 CA 信任与部署交接

> 让「这台机器信任内部 CA」这件事只做一次、做对、失败可交接。任务来源：`12-12-ca-install-ai-handoff`。

---

## 1. Scope / Trigger

改以下任一处之前先读本页：

- `deploy/install-ca.ps1` / `deploy/install-ca.sh`（安装/体检/交接包）
- `server/src/caDistributor.js` + `server.js` 的 `/ca.crt`、`/ca/install-ca.{ps1,sh}`
- `web/caTrust.js`（⚙️ → 🔐 让本机信任证书）
- 任何「让用户导入根证书 / 清浏览器警告」的文档

核心风险：**装错 CA**。内部 CA 是每个部署点现场生成的，同名 CN 不同公钥，装错的表现是「都装好了，还是不受信」，用户无从判断。

---

## 2. Signatures

```
# 后端模块
readCaCert(config) -> { pem, sha256, subject, notAfter } | null
  caCertPathOf(config) = path.join(path.dirname(config.tls.certPath), 'ca.crt')
readScript('ps1' | 'sh') -> string | null          # 白名单即路径穿越闸门

# 公开端点（免登录，Cache-Control: no-store）
GET /ca.crt                 -> 200 application/x-x509-ca-cert | 404 {ok:false,code:'E_NOFILE',msg}
GET /ca/install-ca.ps1      -> 200 text/plain; charset=utf-8 | 404 E_NOFILE
GET /ca/install-ca.sh       -> 200 text/x-shellscript; charset=utf-8 | 404 E_NOFILE

# 脚本
install-ca.ps1 [-BaseUrl] [-CaFile] [-ExpectedCaSha256] [-ReportPath] [-Check] [-NoPause]
install-ca.sh  [--url] [--ca-file] [--expected-sha256] [--check] [--report] [--yes]
```

`sha256` 一律**小写无冒号 hex**，与 `deploy/lib.sh` 的 `cert_fp`、agent 的 `pinnedCertSha256` 同口径。带冒号/大写的比较会制造「同一张证书判定不匹配」的假故障。

---

## 3. Contracts

**权威来源（最重要的一条）**：CA 的真相是**服务端此刻正在用的那张**，即与 `server.crt` 同目录的 `ca.crt`（`gen-certs.sh` 的产物布局）。**不是**仓库 `server/certs/ca.crt` 快照。

实测（2026-12-12，两台 Windows + 线上 VPS）：

| 来源 | SHA256 |
|---|---|
| 仓库 `server/certs/ca.crt` | `AB:BB:A6:56:EF:74:19:46:…:B3:59` |
| 线上 VPS 实际签发者 | `C0:94:11:6A:C6:5A:A8:7B:…:28:14` |

两者 `Subject` 完全相同（`CN=LocalLink Internal Root CA`），**只有指纹能区分**。所以任何「把仓库那份发给用户」的做法都是 bug。

**链证明必须在写存储之前**：拿待装 CA 当唯一信任根，去构建站点当前叶子证书的链。

| 平台 | 做法 |
|---|---|
| Windows (.NET 5+) | `ChainPolicy.CustomTrustStore.Add(ca)` + `TrustMode = CustomRootTrust` + `RevocationMode = NoCheck` |
| Windows (.NET Framework 4.x，无 `CustomRootTrust`) | `ExtraStore.Add(ca)` 建链 + 比较**链尾证书 thumbprint** 是否等于待装 CA；`UntrustedRoot / RevocationStatusUnknown / PartialChain` 视为预期 |
| macOS / Linux | `openssl verify -CAfile ca.pem [-untrusted chain.pem] leaf.pem` |

构建失败 = `E_CA_NOT_ISSUER`（退出码 4），**不写存储**。

**写入路径（Windows 唯一可行）**：`X509Store('Root', 'LocalMachine')`，需提权一次。

> **禁止**：`certutil -user -addstore Root`。
> 实测：本机执行直接**挂死不返回**且什么都没写入；另一台报 `0x80070032 ERROR_NOT_SUPPORTED`，同样没写入。
> 且 `CurrentUser\Root` 未必被浏览器/其他进程的信任判断采信。代码里保留注释说明原因，不要「优化」回去。

**失败即交接**：任一阶段失败 → 产出可整段复制的 `# LocalLink CA 交接包`（首行固定），并

1. 落盘到 `%TEMP%\locallink-ca-report-<ts>.txt`（Windows）/ `~/.locallink/ca-report-<ts>.txt`（POSIX）；
2. 复制到剪贴板：`Set-Clipboard` → `clip.exe` → 打印「请手动选中复制」（POSIX：`pbcopy` → `wl-copy` → `xclip` → `xsel` → 手动）；
3. 块内含：环境、目标（叶子 subject/issuer/SHA256、CA subject/SHA256/有效期）、诊断（存储现状、三种链构建结果、三种 HTTPS 实测）、已尝试（命令 + 退出码）、已排除、交接方待办、报告路径。

**退出码（两端一致）**：`0` 成功/已存在 · `2` 需人工或 AI 介入（含 UAC/sudo 被拒、非交互 TTY）· `3` CA 指纹不匹配 · `4` CA 未签发当前证书。

---

## 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| `certs/ca.crt` 缺失 / 不可读 / PEM 损坏 | 端点 `404 E_NOFILE`，**不 500**（`readCaCert` 返回 `null`，绝不抛） |
| `deploy/install-ca.<kind>` 缺失或 `kind` 不在白名单 | `404 E_NOFILE` |
| 已存在同指纹 CA | `ALREADY_PRESENT`，退出 0，不重复写 |
| `-ExpectedCaSha256` 与实际不符 | 退出 3，**不写** |
| `-CaFile` 与服务端 `/ca.crt` 不符 | 退出 3，**不写**（本地文件也必须通过权威来源对账） |
| 链证明失败（CA 没签发当前叶子） | 退出 4，**不写**，`已排除` 里写明「同名不同钥」 |
| UAC 被拒 / 无 sudo / 非交互 TTY | 退出 2 + 交接包 + 打印待执行单行命令 |
| `curl` 报 `CRYPT_E_NO_REVOCATION_CHECK` | 不算安装失败：脚本输出 `--ssl-no-revoke` 结论，**不改**全局吊销策略（不动注册表） |

`-Check` 语义：只读体检，不需要提权；未安装时返回退出 2（「尚未安装」也是需要动作的状态，不是 0）。

---

## 5. Good / Base / Bad

- **Good**：`/ca.crt` 现场取 CA → 指纹闸门 → 链证明 → 写 `LocalMachine\Root` → 读回 + `Invoke-WebRequest` 实测 → 打印卸载用的 `certutil -delstore`。
- **Base**：用户选「复制交给 AI」，浏览器把目标地址、CA 指纹、平台命令、报告路径、一句话任务说明写进剪贴板；AI 在本机跑 `-Check` 后接手。
- **Bad**：文档让用户「把 `server/certs/ca.crt` 导入受信任根证书」——大概率装的是仓库那份 `AB:BB…`，警告照旧，还污染了根存储。

---

## 6. Tests Required

| 套件 | 必测断言 |
|---|---|
| `tests/ca-distributor-test.mjs` | `readCaCert` 存在/缺失/损坏三态；`sha256` 是 64 位小写 hex 且与 openssl 一致；`readScript` 白名单（`'../package.json'`、`'PS1'` → `null`）；`/ca.crt` 200 + `no-store` + 指纹等于 `certs/ca.crt`；`ps1` 带 BOM 且不含 `-EncodedCommand`；CA 缺失 → 404 `E_NOFILE`（非 500） |
| `tests/ca-trust-ui-check.mjs` | ⚙️ 入口存在；UA 预选平台；「复制命令 / 复制交给 AI」内容含目标地址 + 指纹 + 命令 + 报告路径；剪贴板被禁时回退 readonly textarea；`/ca.crt` 404 时隐藏命令区但保留「交给 AI」；390×844 视口不溢出；**Windows 命令不含 `ServerCertificateValidationCallback`、含 `curl.exe -fsSk`、不含裸 `$_`/`$LASTEXITCODE`；macOS/Linux 命令含 `-fsSk` 不含 `-fsSL`**（见 §10） |
| 脚本手工验收 | `-Check` 已装 → `ALREADY_PRESENT` exit 0；装错 CA → exit 4；指纹不符 → exit 3；任意失败 → 报告文件存在且路径被打印；**未装 CA 的干净机器上引导下载全链路**（Windows 一行命令 / `curl -fsSk` 取 sh）——见 §10 |

改脚本后至少跑一遍：`bash -n deploy/install-ca.sh`、`install-ca.ps1 -Check`（真站点或本地桩）、上面两个 `tests/*.mjs`。

---

## 7. Wrong vs Correct

#### Wrong 1：把仓库副本当真相

```powershell
# 文档/交接文案里这么写，用户装完照样报警告
Invoke-WebRequest $BaseUrl/certs/ca.crt ...
Import-Certificate -FilePath server/certs/ca.crt -CertStoreLocation Cert:\LocalMachine\Root
```

#### Correct 1：从服务端取，且先做链证明

```powershell
$ca = Get-RemoteText "$BaseUrl/ca.crt"     # 权威来源
if (-not (Test-ChainWithRoot $leaf $ca)) { Fail "CA 未签发当前站点证书" 4 }   # 失败不写
$store = [X509Store]::new('Root', 'LocalMachine'); $store.Open('ReadWrite'); $store.Add($ca)
```

#### Wrong 2：用 `certutil -user` 图省事（不必提权）

```powershell
certutil -user -addstore -f Root ca.crt   # 挂死不返回 / ERROR_NOT_SUPPORTED，且不写入
```

#### Correct 2：自提权 + 机器级存储

```powershell
$p = Start-Process powershell -Verb RunAs -ArgumentList $argList -Wait -PassThru
exit $p.ExitCode
```

---

## 8. 自提权脚本的三个坑（照抄可用）

### 8.1 提权后子进程的 cwd 是 `C:\Windows\System32`

`Start-Process -Verb RunAs` 走 ShellExecute，子进程不继承用户的当前目录。所以 `-CaFile .\ca.crt`、`-ReportPath .\r.txt` 在提权后全部失效。

**做法**：提权**之前**把所有用户给的相对路径归一化为绝对路径，再拼进 `-ArgumentList`。

```powershell
function Resolve-UserPath([string]$p) {
    if ([string]::IsNullOrEmpty($p)) { return $p }
    if ([IO.Path]::IsPathRooted($p)) { return $p }
    try { return (Join-Path (Get-Location).ProviderPath $p) } catch { return $p }
}
$CaFile = Resolve-UserPath $CaFile
$ReportPath = Resolve-UserPath $ReportPath
```

### 8.2 编码与杀软

- `.ps1` **必须带 UTF-8 BOM**：PowerShell 5.1 按 ANSI 解码无 BOM 的 UTF-8，中文会截断/乱码。
- 不使用 `-EncodedCommand`（CI 硬约束扫描，且会被杀软判为恶意）。

### 8.3 前端 ESM 校验：`node --check` 抓不到 ESM 语法错

`.js` 文件若含 `import`/`export` 且**没有**就近 `package.json` 的 `"type": "module"`（本项目 `web/*.js` 正是如此），`node --check` 直接返回 **0**，哪怕里面有真语法错 —— Node 22 把它当 ESM，而 `--check` 不校验 ESM 文件。

实测（Node v22.18.0，`web/` 无 package.json）：

```text
$ printf "import fs from 'node:fs';\nexport const a = ;\n" > x.js
$ node --check x.js                     ; 退出码 0   ← 漏检
$ node --input-type=module --check < x.js
x.js:2  export const a = ;
SyntaxError: Unexpected token ';'
                                        ; 退出码 1   ← 抓到
```

**做法**：`web/*.js`、`web/components/*.js` 一律用

```bash
node --input-type=module --check < web/caTrust.js
```

并且**新 UI 必须配套 `tests/*-ui-check.mjs`**（`tests/ca-trust-ui-check.mjs` 是模板：起真服务端 + headless Chrome + CDP，断言 DOM 与剪贴板内容）。只靠 `node --check` 通过 = 什么都没验证。

> CI 现状（`ci.yml` 的 `node --check` 循环）对这些 ESM 文件是空转。补 CI 时按上面的 stdin 形式加一遍，或给 `web/` 加 `package.json {"type":"module"}`。

---

## 9. 文档写作要求（本类任务的验收方式）

安装类文档里**每条命令都要真跑过**再写，贴真实输出（含失败输出与退出码），不写「预期输出」。

已知真实输出样式：

```text
[6/6] 写入本机根证书存储（LocalMachine\Root）
Root(LocalMachine) 已存在: True
  [OK] 本机已信任该 CA，无需重复写入
[复验] 链 + 真实 HTTPS + curl 吊销结论
链构建（默认策略）: False [RevocationStatusUnknown]
链构建（NoCheck）: True []
curl（默认）：exit=-1 http=curl: (35) schannel: ... CRYPT_E_NO_REVOCATION_CHECK (0x80092012) ...
curl（--ssl-no-revoke）：exit=0 http=200
结果：ALREADY_PRESENT
```

「默认策略 False + `RevocationStatusUnknown`」是**正常状态**（内部 CA 无 CRL/OCSP），不要为了让输出好看去关吊销检查。

---

## 10. 引导下载：两个真机实测的坑（2026-12-12，改 `install-ca.ps1` / `caTrust.js` 前必读）

这一节记的是「CA 还没装的那台机器」上才暴露的 bug。**CA 已装的机器（开发机往往是这种）根本走不到这些分支，所以自测全绿也说明不了什么** —— 必须在一台真正未装 CA 的机器上验。

### 10.1 scriptblock 不能当证书回调：`此线程中没有可用于运行脚本的运行空间`

```powershell
# 错误（曾经就是这么写的）：干净机器上 100% 失败
[Net.ServicePointManager]::ServerCertificateValidationCallback = { param($s, $c, $ch, $e) $true }
```

实测输出：

```text
callback set: True
ERR type=System.Net.WebException
msg=基础连接已经关闭: 发送时发生错误。
inner=此线程中没有可用于运行脚本的运行空间。你可以在 … DefaultRunspace 属性中提供一个运行空间。
     你尝试调用的脚本块为: param($s,$c,$ch,$e) $true
```

回调由 .NET 的 TLS 握手线程（**非** PowerShell 线程）调用，scriptblock 转成的委托在那条线程上没有 Runspace，于是「临时放行」直接抛异常。写 `True` 也不行，因为异常发生在赋值之后的调用期。

| 场景 | 可用做法 |
|---|---|
| 有 `curl.exe`（Win10 1803+ 自带） | `curl.exe -fsSk <url> -o <file>` —— 首选 |
| 无 `curl.exe`（Win7/8.1、Server 2012） | `Add-Type` 一个 `ICertificatePolicy` 实现，赋给 `[Net.ServicePointManager]::CertificatePolicy`（.NET FX 上不走 Runspace）；`Add-Type` 必须带 `-ErrorAction SilentlyContinue`，否则同一窗口第二次运行会因「类型已存在」失败 |
| 前端给用户的一行命令 | 同样只能 `curl.exe -fsSk`（见 10.2），**不要**在命令行里塞 scriptblock 回调 |

### 10.2 引导阶段必须 `-k`，安全性由链证明 + 指纹兜底

```text
$ curl -fsSL https://door.break.ccwu.cc/ca/install-ca.sh -o /tmp/install-ca.sh   # 未装 CA 时
curl: (60) SSL certificate problem: unable to get local issuer certificate …  exit=60
$ curl -fsSk …                                                                  # exit=0
```

引导下载发生在「信任尚未建立」这一前提下，校验必然失败。**`-k` 只放行这一跳**，不代表信任：脚本随后用
`openssl verify -CAfile` / `X509Chain` 做链证明（待装 CA 必须真的签发了站点此刻下发的叶子证书）+ SHA256 指纹比对，
任一不过 → 退出 3/4 且**不写入**。所以这条路径的安全性不依赖 TLS 校验，也不该为了「看起来安全」而写 `-fsSL`。

### 10.3 前端一行命令的引号纪律

用户会把命令粘进 **PowerShell 控制台**，外层双引号会先展开 `$变量`：

- 禁用裸 `$_`（变成空，消息乱码）、禁用 `$LASTEXITCODE`（被换上一层会话的旧值，判断失效）；
- `$env:TEMP` 例外（外层/内层同一用户，展开结果一致，故意保留）；
- 下载失败要能翻译成人话：先 `Remove-Item` 旧文件 → `curl.exe` 下载 → `Test-Path` 判定 → 没下到就 `exit 2`，
  否则会被后续 `& $env:TEMP\install-ca.ps1` 掩盖成「找不到路径」。

`tests/ca-trust-ui-check.mjs` 已把这些写成断言：Windows 命令**不含** `ServerCertificateValidationCallback`、含 `curl.exe -fsSk`、不含 `$_`/`$LASTEXITCODE`；macOS/Linux 命令含 `-fsSk` 且不含 `-fsSL`。
