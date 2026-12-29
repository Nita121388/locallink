<#
  LocalLink 内部 CA 一键安装 / 体检（Windows）

  用户不敲命令：双击或在 PowerShell 里 `-File install-ca.ps1 -BaseUrl https://<站点>`
  非管理员会自动弹一次 UAC 提权后继续。

  六阶段（任一阶段失败 → 产出「# LocalLink CA 交接包」并落盘 + 复制到剪贴板）：
    1. 提权                      2. 取 CA（本地文件 或 GET <BaseUrl>/ca.crt）
    3. SHA256 指纹校验（防装错 CA）4. 链证明：待装 CA 必须真的签发了当前站点叶子证书
    5. 写入 LocalMachine\Root     6. 复验（链 + 真实 HTTPS + curl 吊销结论）

  退出码：0 成功/已存在，2 需人工或 AI 介入（含 UAC 被拒），3 CA 指纹不匹配，4 CA 未签发当前证书。

  === 为什么不用 certutil -user -addstore Root ===
  2026-12-12 两台 Windows 实测：
    - 本机执行 `certutil -user -addstore -f Root ca.crt` 直接挂死不返回，且什么都没写入；
    - 另一台（chemclin）报 0x80070032 ERROR_NOT_SUPPORTED，同样没写入。
  这条路对当前用户存储不可用（且 CurrentUser\Root 也未必被所有浏览器的信任判断采信），
  所以本脚本只用 .NET 的 X509Store('Root','LocalMachine') 写机器级存储，需要提权一次即可。

  === 为什么不写 CRL/OCSP ===
  内部 CA 没有 CRL/OCSP 分发点，所以任何吊销检查都必然返回 Unknown。脚本全程 RevocationMode=NoCheck，
  并把「curl 需要 --ssl-no-revoke」作为结论输出，但**不**改系统全局吊销策略（不动注册表）。

  编码约束：文件必须带 UTF-8 BOM（PowerShell 5.1 按 ANSI 解码无 BOM 的 UTF-8 会截断中文），
  且不使用 -EncodedCommand（会被杀软判为恶意，见仓库 CI 的硬约束扫描）。
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = "",
    [string]$CaFile = "",
    [string]$ExpectedCaSha256 = "",
    [string]$ReportPath = "",
    [switch]$Check,
    [switch]$NoPause
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# ============================================================ 输出与记录

$script:Log = New-Object System.Collections.Generic.List[string]
$script:Excluded = New-Object System.Collections.Generic.List[string]
$script:Diag = @{}
$script:FailCode = 2
$script:Ts = Get-Date -Format "yyyyMMdd-HHmmss"
if (-not $ReportPath) { $ReportPath = Join-Path $env:TEMP "locallink-ca-report-$($script:Ts).txt" }

# 提权后的子进程 cwd 是 C:\Windows\System32（不是用户当初所在的目录），
# 相对路径（-CaFile .\ca.crt / -ReportPath .\r.txt）在子进程里会直接失效——
# 所以在提权之前就把用户给的路径转成绝对路径。
function Resolve-UserPath([string]$p) {
    if ([string]::IsNullOrEmpty($p)) { return $p }
    if ([IO.Path]::IsPathRooted($p)) { return $p }
    try { return (Join-Path (Get-Location).ProviderPath $p) } catch { return $p }
}
$CaFile = Resolve-UserPath $CaFile
$ReportPath = Resolve-UserPath $ReportPath

function Add-Log([string]$line) { $script:Log.Add($line) | Out-Null }
function Add-Excluded([string]$line) { $script:Excluded.Add($line) | Out-Null }
function Write-Info([string]$msg) { Write-Host $msg -ForegroundColor Gray }
function Write-Ok([string]$msg) { Write-Host ("  [OK] " + $msg) -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host ("  [! ] " + $msg) -ForegroundColor Yellow }
function Write-Bad([string]$msg) { Write-Host ("  [X ] " + $msg) -ForegroundColor Red }
function Write-Stage([string]$msg) { Write-Host ""; Write-Host $msg -ForegroundColor Cyan; Add-Log ("== " + $msg) }

function Fail([string]$reason, [int]$code = 2) {
    $script:FailCode = $code
    throw $reason
}

function Exit-With([int]$code) {
    if (-not $NoPause) {
        Write-Host ""
        Read-Host "按回车键关闭窗口" | Out-Null
    }
    exit $code
}

# ============================================================ 基础工具

function Get-Sha256Hex([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hex = [BitConverter]::ToString($sha.ComputeHash($bytes))
        return ($hex -replace "-", "").ToLower()
    } finally {
        $sha.Dispose()
    }
}

function Format-Fp([string]$hex) {
    if (-not $hex) { return "(未知)" }
    $upper = $hex.ToUpper()
    $pairs = @()
    for ($i = 0; $i -lt $upper.Length; $i += 2) {
        if ($i + 1 -lt $upper.Length) { $pairs += $upper.Substring($i, 2) } else { $pairs += $upper.Substring($i, 1) }
    }
    return ($pairs -join ":")
}

function Invoke-External([string]$exe, [string[]]$argv) {
    $shown = $exe
    if ($argv -and $argv.Count -gt 0) { $shown = $shown + " " + ($argv -join " ") }
    $out = ""
    $code = 0
    try {
        $out = ((& $exe @argv 2>&1) | Out-String).Trim()
        $code = $LASTEXITCODE
        if ($null -eq $code) { $code = 0 }
    } catch {
        $code = -1
        $out = $_.Exception.Message
    }
    Add-Log ("`$ " + $shown + "  (exit=" + $code + ")")
    if ($out) {
        foreach ($line in ($out -split "`r?`n" | Select-Object -First 5)) {
            Add-Log ("  | " + $line)
        }
    }
    return [pscustomobject]@{ Code = $code; Out = $out }
}

# 通过 TLS 抓取远端文本。此刻信任还没建立（这正是要装 CA 的原因），必须临时放行证书校验
# 才能「引导」下载脚本 / CA。放行只作用于这一次引导下载：CA 的真伪由阶段 4 的指纹校验与
# 阶段 5 的链证明兜底，所以引导阶段不校验是安全的（-k 不等于「信任」）。
#
# === 严禁把 scriptblock 赋给 ServerCertificateValidationCallback（2026-12-12 真机实测）===
#   [Net.ServicePointManager]::ServerCertificateValidationCallback = { param($s,$c,$ch,$e) $true }
#   callback set: True
#   ERR type=System.Net.WebException
#   inner=此线程中没有可用于运行脚本的运行空间。你可以在 … DefaultRunspace 属性中提供一个运行空间。
# 该回调是由 .NET 的 TLS 握手线程（非 PowerShell 线程）调用的，scriptblock 委托在那个线程上
# 没有 Runspace，于是「临时放行」变成直接抛异常 —— 干净机器上 `-BaseUrl` 取 CA 必然失败。
# （CA 已装的机器根本走不到取 CA 这一步，所以旧实现能自测「通过」。）
#
# 只用两种不依赖 Runspace 的做法：
#   1. 首选 curl.exe -fsSk（Win10 1803+ 自带）；
#   2. 回退 Add-Type 一个 ICertificatePolicy 实现赋给 [Net.ServicePointManager]::CertificatePolicy
#      （.NET FX 上这条不走 Runspace，旧 Win7/8.1 也能用）。
function Get-RemoteText([string]$url) {
    $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curlCmd) {
        $tmp = [IO.Path]::GetTempFileName()
        try {
            # --write-out 拿状态码：正文落文件（不污染日志），404 才能翻译成人话
            # -k 只放行这一跳；-fsS 让 curl 在 4xx/5xx 时给非 0 退出码而不是静默写错误页
            $r = Invoke-External "curl.exe" @("--fail", "--silent", "--show-error", "--insecure", "--ssl-no-revoke", "--max-time", "30", "--output", $tmp, "--write-out", "%{http_code}", $url)
            if ($r.Code -eq 0) {
                $http = $r.Out.Trim()
                if ($http -eq "200") { return [IO.File]::ReadAllText($tmp) }
                throw ("请求 " + $url + " 失败：HTTP " + $http)
            }
            # --fail 下 curl 不写状态码正文，只能从退出码判 404（22 = HTTP >= 400）
            if ($r.Code -eq 22 -and $r.Out -match "404") { throw "服务端未提供 $url（HTTP 404）：服务端可能没有生成 CA 证书" }
            throw ("请求 " + $url + " 失败：curl 退出码 " + $r.Code)
        } finally {
            try { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } catch { }
        }
    }

    # --- 回退：本机没有 curl.exe（Win10 1803 以前）---
    # -ErrorAction SilentlyContinue 必须有：同一个窗口里跑第二次时类型已存在，Add-Type 会报
    # 「类型已存在」，不去压制就会让整条回退路径失败。
    Add-Type -ErrorAction SilentlyContinue -TypeDefinition @"
using System.Net;
using System.Security.Cryptography.X509Certificates;
public class LocalLinkTrustAnyPolicy : ICertificatePolicy {
    public bool CheckValidationResult(ServicePoint sp, X509Certificate cert, WebRequest req, int problem) { return true; }
}
"@
    $old = [Net.ServicePointManager]::CertificatePolicy
    try {
        [Net.ServicePointManager]::CertificatePolicy = New-Object LocalLinkTrustAnyPolicy
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
        $wc = New-Object Net.WebClient
        $wc.Encoding = [Text.Encoding]::UTF8
        $wc.Headers.Add("User-Agent", "LocalLink-CA-Installer")
        return $wc.DownloadString($url)
    } catch [Net.WebException] {
        # 404 = 服务端没有 certs/ca.crt（部署不完整），给一句人话而不是英文 WebException
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        if ($status -eq 404) { throw "服务端未提供 $url（HTTP 404）：服务端可能没有生成 CA 证书" }
        throw ("请求 " + $url + " 失败：HTTP " + $status)
    } catch {
        throw ("请求 " + $url + " 失败：" + $_.Exception.Message)
    } finally {
        try { [Net.ServicePointManager]::CertificatePolicy = $old } catch { }
    }
}

# 抓站点叶子证书（不看信任，只看它是谁签发的）
function Get-RemoteLeaf([string]$baseUrl) {
    $uri = [Uri]$baseUrl
    $tcp = New-Object Net.Sockets.TcpClient
    try {
        $tcp.Connect($uri.Host, $uri.Port)
        $cb = [Net.Security.RemoteCertificateValidationCallback] { param($s, $c, $ch, $e) $true }
        $ssl = [Net.Security.SslStream]::new($tcp.GetStream(), $false, $cb)
        try {
            $done = $false
            try {
                $ssl.AuthenticateAsClient($uri.Host, $null, [Net.SecurityProtocolType]::Tls12, $false)
                $done = $true
            } catch { }
            if (-not $done) { $ssl.AuthenticateAsClient($uri.Host) }
            return [Security.Cryptography.X509Certificates.X509Certificate2]::new($ssl.RemoteCertificate)
        } finally {
            $ssl.Dispose()
        }
    } finally {
        $tcp.Close()
    }
}

function ConvertTo-Cert([string]$text, [string]$origin) {
    if ($text -match "-----BEGIN CERTIFICATE-----") {
        $m = [regex]::Match($text, "-----BEGIN CERTIFICATE-----(?<b64>[\s\S]*?)-----END CERTIFICATE-----")
        if (-not $m.Success) { Fail "证书内容无法解析（来源：$origin）" 2 }
        $b64 = ($m.Groups["b64"].Value -replace "\s", "")
        try {
            return [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($b64))
        } catch {
            Fail "证书内容不是有效的 X.509 证书（来源：$origin）" 2
        }
    }
    if (Test-Path $origin) {
        try {
            return [Security.Cryptography.X509Certificates.X509Certificate2]::new($origin)
        } catch {
            Fail "本地文件不是有效的 X.509 证书：$origin" 2
        }
    }
    Fail "无法解析证书（来源：$origin）" 2
}

# ============================================================ 证书链

# 把待装 CA 当成唯一信任根，证明它真的签发了叶子证书
function Test-ChainWithRoot([Security.Cryptography.X509Certificates.X509Certificate2]$leaf, [Security.Cryptography.X509Certificates.X509Certificate2]$root) {
    $res = [pscustomobject]@{ Ok = $false; Mode = ""; Status = @(); Detail = "" }
    $chain = [Security.Cryptography.X509Certificates.X509Chain]::new()
    try {
        $chain.ChainPolicy.RevocationMode = "NoCheck"
        $chain.ChainPolicy.RevocationFlag = "ExcludeRoot"
        $chain.ChainPolicy.VerificationFlags = "NoFlag"
        $custom = $false
        try {
            $chain.ChainPolicy.CustomTrustStore.Add($root) | Out-Null
            $chain.ChainPolicy.TrustMode = "CustomRootTrust"
            $custom = $true
        } catch {
            $custom = $false
        }
        if (-not $custom) { $chain.ChainPolicy.ExtraStore.Add($root) | Out-Null }

        $ok = $chain.Build($leaf)
        $status = @()
        foreach ($s in $chain.ChainStatus) {
            if ($s.Status -and ([string]$s.Status) -ne "NoError") { $status += [string]$s.Status }
        }
        if ($custom) {
            $res.Mode = "CustomRootTrust（待装 CA 作为唯一根）"
            $res.Ok = ($ok -and $status.Count -eq 0)
        } else {
            # 旧 .NET 没有 CustomRootTrust：塞进 ExtraStore 建链，再比较链尾证书指纹。
            # 此时 UntrustedRoot / RevocationStatusUnknown 属预期（根还没装、没有 CRL），不算阻塞。
            $res.Mode = "ExtraStore + 比较链尾指纹（旧 .NET 回退）"
            $blocking = @($status | Where-Object { $_ -ne "UntrustedRoot" -and $_ -ne "RevocationStatusUnknown" -and $_ -ne "PartialChain" })
            $last = $null
            if ($chain.ChainElements.Count -gt 0) { $last = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate }
            $sameRoot = ($null -ne $last -and $last.Thumbprint -eq $root.Thumbprint)
            $res.Ok = ($sameRoot -and $blocking.Count -eq 0)
        }
        $res.Status = $status
        $res.Detail = ("链长度=" + $chain.ChainElements.Count)
        return $res
    } catch {
        $res.Detail = "异常：" + $_.Exception.Message
        return $res
    } finally {
        $chain.Dispose()
    }
}

# 默认策略建链（用于复验；吊销状态单独记，因为内部 CA 没有 CRL/OCSP）
function Test-ChainDefault([Security.Cryptography.X509Certificates.X509Certificate2]$leaf, [string]$revocationMode) {
    $res = [pscustomobject]@{ Ok = $false; Status = @(); Detail = "" }
    $chain = [Security.Cryptography.X509Certificates.X509Chain]::new()
    try {
        $chain.ChainPolicy.RevocationMode = $revocationMode
        $chain.ChainPolicy.RevocationFlag = "ExcludeRoot"
        $ok = $chain.Build($leaf)
        $status = @()
        foreach ($s in $chain.ChainStatus) {
            if ($s.Status -and ([string]$s.Status) -ne "NoError") { $status += [string]$s.Status }
        }
        $res.Ok = $ok
        $res.Status = $status
        $res.Detail = ("链长度=" + $chain.ChainElements.Count)
        return $res
    } catch {
        $res.Detail = "异常：" + $_.Exception.Message
        return $res
    } finally {
        $chain.Dispose()
    }
}

# 复验：链构建（默认策略 / NoCheck）+ 真实 HTTPS 实测 + curl 两种模式。
# 抽成函数是因为 -Check 未安装时也必须先跑一遍：否则交接包里的「链构建」「HTTPS 实测」
# 全是「(未测)」，AI 拿到块后无法判断「现在到底通不通」（trellis-check S1）。
function Invoke-Recheck([Security.Cryptography.X509Certificates.X509Certificate2]$leaf) {
    Write-Stage "[复验] 链 + 真实 HTTPS + curl 吊销结论"
    $chainDefault = Test-ChainDefault $leaf "Online"
    $script:Diag.ChainDefault = $(if ($chainDefault.Ok) { "True" } else { "False" })
    $script:Diag.ChainDefaultStatus = ($chainDefault.Status -join ",")
    $chainNoRev = Test-ChainDefault $leaf "NoCheck"
    $script:Diag.ChainNoRev = $(if ($chainNoRev.Ok) { "True" } else { "False" })
    $script:Diag.ChainNoRevStatus = ($chainNoRev.Status -join ",")

    Write-Info ("链构建（默认策略）: " + $script:Diag.ChainDefault + " [" + $script:Diag.ChainDefaultStatus + "]")
    Write-Info ("链构建（NoCheck）: " + $script:Diag.ChainNoRev + " [" + $script:Diag.ChainNoRevStatus + "]")

    $webOk = $false
    try {
        $r = Invoke-WebRequest -Uri "$BaseUrl/api/server/info" -UseBasicParsing -TimeoutSec 20 -ErrorAction Stop
        $webOk = $true
        $script:Diag.Web = ("HTTP " + [int]$r.StatusCode)
    } catch {
        $script:Diag.Web = "失败：" + $_.Exception.Message
    }
    Add-Log ("Invoke-WebRequest $BaseUrl/api/server/info → " + $script:Diag.Web)

    $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curlCmd) {
        $c1 = Invoke-External "curl.exe" @("--silent", "--show-error", "--max-time", "20", "--output", "NUL", "--write-out", "%{http_code}", "$BaseUrl/api/server/info")
        $script:Diag.Curl = ("exit=" + $c1.Code + " http=" + $c1.Out.Trim())
        $c2 = Invoke-External "curl.exe" @("--silent", "--show-error", "--max-time", "20", "--output", "NUL", "--write-out", "%{http_code}", "--ssl-no-revoke", "$BaseUrl/api/server/info")
        $script:Diag.CurlNoRevoke = ("exit=" + $c2.Code + " http=" + $c2.Out.Trim())
    } else {
        $script:Diag.Curl = "(本机无 curl.exe)"
        $script:Diag.CurlNoRevoke = "(本机无 curl.exe)"
    }

    Write-Host ""
    if ($webOk) { Write-Ok ("HTTPS 实测通过：" + $script:Diag.Web) } else { Write-Warn ("HTTPS 实测失败：" + $script:Diag.Web) }
    Write-Info ("curl（默认）：" + $script:Diag.Curl)
    Write-Info ("curl（--ssl-no-revoke）：" + $script:Diag.CurlNoRevoke)
    return $webOk
}

# ============================================================ 证书存储

function Find-CaInStore([string]$locationName, [string]$sha256) {
    $loc = [Security.Cryptography.X509Certificates.StoreLocation]$locationName
    $store = [Security.Cryptography.X509Certificates.X509Store]::new("Root", $loc)
    try {
        $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
        foreach ($c in $store.Certificates) {
            if ((Get-Sha256Hex $c.RawData) -eq $sha256) { return $c }
        }
        return $null
    } catch {
        Add-Log ("读取 Root(" + $locationName + ") 失败：" + $_.Exception.Message)
        return $null
    } finally {
        try { $store.Close() } catch { }
    }
}

# ============================================================ 交接包

function Emit-Handoff([int]$code, [string]$reason) {
    $d = $script:Diag
    $sb = New-Object System.Text.StringBuilder
    $add = { param($t) [void]$sb.AppendLine($t) }

    & $add "# LocalLink CA 交接包"
    & $add ""
    & $add "## 任务"
    & $add "让这台机器信任内部 CA，使 $($d.BaseUrl) 不再报警告。安装失败请按「诊断」定位后修复，勿删根证书。"
    & $add ""
    & $add "## 环境"
    & $add ("OS: " + $d.OS)
    & $add ("架构: " + $d.Arch + " / PowerShell: " + $d.PSVersion)
    & $add ("提权状态: " + $d.Admin)
    & $add ("用户: " + $d.User + " / 主机名: " + $d.Host_ + " / 时间: " + $d.Time)
    & $add ("脚本: " + $PSCommandPath + "  模式: " + $d.Mode)
    & $add ""
    & $add "## 目标"
    & $add ("BaseUrl: " + $d.BaseUrl)
    & $add ("CA 来源: " + $d.CaFrom)
    & $add ("叶子证书: subject=" + $d.LeafSubject + " | issuer=" + $d.LeafIssuer)
    & $add ("叶子 SHA256: " + $d.LeafSha + " | 有效期至: " + $d.LeafNotAfter)
    & $add ("CA: subject=" + $d.CaSubject + " | SHA256=" + (Format-Fp $d.CaSha))
    & $add ("CA 有效期至: " + $d.CaNotAfter)
    & $add ""
    & $add "## 诊断（脚本已采集）"
    & $add ("Root(LocalMachine) 是否含该 CA: " + $d.LmPresent)
    & $add ("Root(CurrentUser) 是否含该 CA: " + $d.CuPresent)
    & $add ("链构建(CustomRootTrust): " + $d.ChainCustom + " [" + $d.ChainCustomStatus + "] " + $d.ChainCustomDetail)
    & $add ("链构建(默认策略): " + $d.ChainDefault + " [" + $d.ChainDefaultStatus + "]")
    & $add ("链构建(默认策略+NoCheck): " + $d.ChainNoRev + " [" + $d.ChainNoRevStatus + "]")
    & $add ("HTTPS 实测 Invoke-WebRequest: " + $d.Web)
    & $add ("HTTPS 实测 curl(默认): " + $d.Curl)
    & $add ("HTTPS 实测 curl(--ssl-no-revoke): " + $d.CurlNoRevoke)
    & $add ""
    & $add "## 已尝试"
    if ($script:Log.Count -eq 0) { & $add "(无)" }
    foreach ($line in $script:Log) { & $add $line }
    & $add ""
    & $add "## 已排除"
    if ($script:Excluded.Count -eq 0) { & $add "(无)" }
    foreach ($line in $script:Excluded) { & $add ("- " + $line) }
    & $add ""
    & $add "## 交接方需要做的"
    & $add "1. 读到本块即视为已授权在**这台机器**上以管理员权限排查（Windows / PowerShell）。"
    & $add "2. 先复跑（只体检，可重复执行）：powershell -NoProfile -ExecutionPolicy Bypass -File install-ca.ps1 -Check -NoPause -BaseUrl $($d.BaseUrl)"
    & $add "   （必须带 -NoPause：不带的话非交互复跑会停在「按回车键关闭窗口」，AI 会一直挂住）"
    & $add "3. 修完复验：Invoke-WebRequest $($d.BaseUrl)/api/server/info 返回 200，且 X509Chain 默认策略构建成功。"
    & $add ("4. 仍失败则回传本块 + 报告路径 " + $ReportPath + "（本块应已在该文件里）。")
    & $add ""
    & $add "## 报告文件"
    & $add $ReportPath

    $report = $sb.ToString()

    $written = $false
    try {
        $dir = Split-Path -Parent $ReportPath
        if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        [IO.File]::WriteAllText($ReportPath, $report, (New-Object System.Text.UTF8Encoding($false)))
        $written = $true
    } catch {
        $written = $false
    }

    # 内网便捷上报：若已提供 BaseUrl 且非 -Check 只读模式，尝试把交接包自动回传到服务端
    $uploadedId = $null
    if ($written -and $d.BaseUrl -and ($d.BaseUrl -match '^https?://') -and (-not $Check)) {
        try {
            $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
            if ($curlCmd) {
                $qs = "source=ca-win&hostname=" + [Uri]::EscapeDataString($env:COMPUTERNAME) + "&platform=windows&stage=ca&reason=" + [Uri]::EscapeDataString($reason.Substring(0, [Math]::Min(200, $reason.Length)))
                $diagUrl = ($d.BaseUrl.TrimEnd('/')) + "/api/diag/report?" + $qs
                $respText = (& curl.exe --silent --show-error --insecure --ssl-no-revoke --max-time 8 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary ('@' + $ReportPath) $diagUrl 2>$null | Out-String).Trim()
                if ($respText) {
                    $j = $respText | ConvertFrom-Json
                    if ($j -and $j.ok -and $j.id) { $uploadedId = [string]$j.id }
                }
            }
        } catch { }
    }

    $copied = $false
    $copyHow = ""
    try {
        Set-Clipboard -Value $report -ErrorAction Stop
        $copied = $true
        $copyHow = "Set-Clipboard"
    } catch {
        try {
            $report | clip.exe
            $copied = $true
            $copyHow = "clip.exe"
        } catch {
            $copied = $false
        }
    }

    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Yellow
    Write-Bad ("未完成（" + $reason + "），退出码 " + $code)
    Write-Host "=========================================" -ForegroundColor Yellow
    Write-Host ""
    Write-Host $report
    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Yellow
    if ($uploadedId) {
        Write-Host ("已自动上传交接包到服务端（编号: " + $uploadedId + "，可用 ad.mjs diags " + $uploadedId + " 查看）。") -ForegroundColor Green
    }
    if ($copied) {
        Write-Host ("已把上面的交接包复制到剪贴板（" + $copyHow + "）。") -ForegroundColor Yellow
        Write-Host "请直接 Ctrl+V 粘贴给 AI，并说明「帮我在这台机器上装好内部 CA」。" -ForegroundColor Yellow
    } else {
        Write-Host "剪贴板不可用：请手动选中上面整段（从 # LocalLink CA 交接包 开始）复制给 AI。" -ForegroundColor Yellow
    }
    if ($written) {
        Write-Host ("报告文件：" + $ReportPath) -ForegroundColor Yellow
    } else {
        Write-Host "报告文件写入失败：请直接用上面的文本交接。" -ForegroundColor Yellow
    }
    Write-Host "=========================================" -ForegroundColor Yellow
    return $code
}

# ============================================================ 主流程

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$script:Diag.OS = [Environment]::OSVersion.VersionString
$script:Diag.Arch = $env:PROCESSOR_ARCHITECTURE
$script:Diag.PSVersion = $PSVersionTable.PSVersion.ToString()
$script:Diag.Admin = $isAdmin
$script:Diag.User = $env:USERNAME
$script:Diag.Host_ = $env:COMPUTERNAME
$script:Diag.Time = (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
$script:Diag.Mode = $(if ($Check) { "Check（只体检不安装）" } else { "安装" })
$script:Diag.BaseUrl = $BaseUrl
$script:Diag.CaFrom = "(未取到)"
$script:Diag.CaSubject = "(未取到)"
$script:Diag.CaSha = ""
$script:Diag.CaNotAfter = ""
$script:Diag.LeafSubject = "(未取到)"
$script:Diag.LeafIssuer = "(未取到)"
$script:Diag.LeafSha = ""
$script:Diag.LeafNotAfter = ""
$script:Diag.LmPresent = "(未检查)"
$script:Diag.CuPresent = "(未检查)"
$script:Diag.ChainCustom = "(未检查)"
$script:Diag.ChainCustomStatus = ""
$script:Diag.ChainCustomDetail = ""
$script:Diag.ChainDefault = "(未检查)"
$script:Diag.ChainDefaultStatus = ""
$script:Diag.ChainNoRev = "(未检查)"
$script:Diag.ChainNoRevStatus = ""
$script:Diag.Web = "(未测)"
$script:Diag.Curl = "(未测)"
$script:Diag.CurlNoRevoke = "(未测)"

try {
    # ---------------- 阶段 1：提权 ----------------
    Write-Stage "[1/6] 权限检查"
    if ($isAdmin) {
        Write-Ok "已是管理员权限"
    } elseif ($Check) {
        Write-Warn "非管理员，但 -Check 只读体检，无需提权"
        Add-Excluded "提权状态：否；本次是 -Check 只读模式，未尝试提权"
    } else {
        Write-Info "需要管理员权限才能写入本机根证书存储，正在请求 UAC 提权..."
        $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ('"' + $PSCommandPath + '"'))
        if ($BaseUrl) { $argList += @("-BaseUrl", ('"' + $BaseUrl + '"')) }
        if ($CaFile) { $argList += @("-CaFile", ('"' + $CaFile + '"')) }
        if ($ExpectedCaSha256) { $argList += @("-ExpectedCaSha256", ('"' + $ExpectedCaSha256 + '"')) }
        $argList += @("-ReportPath", ('"' + $ReportPath + '"'))
        if ($NoPause) { $argList += "-NoPause" }
        $childCode = 2
        try {
            $p = Start-Process -FilePath "powershell" -Verb RunAs -ArgumentList $argList -Wait -PassThru -ErrorAction Stop
            $childCode = $p.ExitCode
        } catch {
            # UAC 被拒：用户点了「否」，或组策略禁止提权（.NET 报 ERROR_CANCELLED / 0x800704C7）
            Add-Excluded "用户在 UAC 弹窗点了「否」或系统禁止提权，未做任何写入"
            throw "提权被拒绝（UAC）"
        }
        exit $childCode
    }

    # ---------------- 阶段 2：确定目标站点 ----------------
    Write-Stage "[2/6] 目标站点"
    if (-not $BaseUrl) { $BaseUrl = $env:LOCALLINK_CA_URL }
    if (-not $BaseUrl) {
        Fail "缺少 -BaseUrl（例：-BaseUrl https://door.break.ccwu.cc）" 2
    }
    $BaseUrl = $BaseUrl.Trim().TrimEnd("/")
    if ($BaseUrl -notmatch "^https?://") { Fail "BaseUrl 必须以 http(s):// 开头：$BaseUrl" 2 }
    if ($BaseUrl -notmatch "^https://") { Write-Warn "BaseUrl 不是 https，证书信任校验可能不适用：$BaseUrl" }
    $script:Diag.BaseUrl = $BaseUrl
    Write-Ok $BaseUrl

    # ---------------- 阶段 3：取 CA（权威来源优先服务端） ----------------
    Write-Stage "[3/6] 获取 CA 证书"
    $remoteRaw = $null
    $remoteOk = $false
    try {
        $remoteRaw = Get-RemoteText "$BaseUrl/ca.crt"
        $remoteOk = $true
        Add-Log "`$ GET $BaseUrl/ca.crt  (exit=0)"
    } catch {
        Add-Log ("`$ GET $BaseUrl/ca.crt  失败：" + $_.Exception.Message)
        Write-Warn ("从服务端取 CA 失败：" + $_.Exception.Message)
    }

    if ($CaFile) {
        if (-not (Test-Path $CaFile)) { Fail "找不到 CA 文件：$CaFile" 2 }
        Write-Info "CA 来源：本地文件 $CaFile"
        $ca = ConvertTo-Cert ([IO.File]::ReadAllText($CaFile)) $CaFile
        $script:Diag.CaFrom = "本地文件 $CaFile"
        # 本地文件也必须能对上「当前服务端实际在用的 CA」——这正是坑 3 的闸门
        if ($remoteOk) {
            $remoteCa = ConvertTo-Cert $remoteRaw ("GET " + $BaseUrl + "/ca.crt")
            $remoteSha = Get-Sha256Hex $remoteCa.RawData
            $localSha = Get-Sha256Hex $ca.RawData
            if ($remoteSha -ne $localSha) {
                Add-Excluded ("CA 来源核对：本地文件指纹 " + $localSha + " ≠ 服务端 " + $remoteSha)
                Fail ("传入的 CA 文件不是这台服务端正在用的 CA（本地 " + (Format-Fp $localSha) + " vs 服务端 " + (Format-Fp $remoteSha) + "），已拒绝写入") 3
            }
            Add-Excluded "CA 来源核对：本地文件指纹与服务端 /ca.crt 一致"
        }
    } else {
        if (-not $remoteOk) { Fail "既没有 -CaFile，也取不到 $BaseUrl/ca.crt" 2 }
        $ca = ConvertTo-Cert $remoteRaw ("GET " + $BaseUrl + "/ca.crt")
        $script:Diag.CaFrom = "GET $BaseUrl/ca.crt"
        Write-Info "CA 来源：$BaseUrl/ca.crt"
    }

    $caSha = Get-Sha256Hex $ca.RawData
    $script:Diag.CaSubject = $ca.Subject
    $script:Diag.CaSha = $caSha
    $script:Diag.CaNotAfter = $ca.NotAfter.ToString("yyyy-MM-dd HH:mm:ss")
    Write-Ok ("CA: " + $ca.Subject)
    Write-Ok ("CA SHA256: " + (Format-Fp $caSha))
    Write-Ok ("CA 有效期至: " + $script:Diag.CaNotAfter)

    # ---------------- 阶段 4：指纹校验 ----------------
    Write-Stage "[4/6] 指纹校验（防空 / 装错 CA）"
    $expected = ($ExpectedCaSha256 -replace "[^0-9a-fA-F]", "").ToLower()
    if ($expected) {
        if ($expected -ne $caSha) {
            Add-Excluded "指纹闸门：期望 $expected，实际 $caSha"
            Fail ("CA 指纹不匹配（期望 " + (Format-Fp $expected) + "，实际 " + (Format-Fp $caSha) + "），已拒绝写入") 3
        }
        Write-Ok "与期望指纹一致"
        Add-Excluded "CA 指纹与交接包给的期望值一致"
    } else {
        Write-Info "未提供 -ExpectedCaSha256，跳过期望值比对（仍会做链证明）"
    }

    # ---------------- 阶段 5：链证明 ----------------
    Write-Stage "[5/6] 链证明：这份 CA 是否真的签发了当前站点证书"
    $leaf = $null
    try {
        $leaf = Get-RemoteLeaf $BaseUrl
    } catch {
        Add-Log ("抓取 $BaseUrl 叶子证书失败：" + $_.Exception.Message)
        Fail ("抓不到站点证书（" + $_.Exception.Message + "），无法证明 CA 与站点匹配") 2
    }
    $script:Diag.LeafSubject = $leaf.Subject
    $script:Diag.LeafIssuer = $leaf.Issuer
    $script:Diag.LeafSha = (Get-Sha256Hex $leaf.RawData)
    $script:Diag.LeafNotAfter = $leaf.NotAfter.ToString("yyyy-MM-dd HH:mm:ss")
    Write-Info ("叶子证书: " + $leaf.Subject)
    Write-Info ("签发者:   " + $leaf.Issuer)

    $chainProof = Test-ChainWithRoot $leaf $ca
    $script:Diag.ChainCustom = $(if ($chainProof.Ok) { "True" } else { "False" })
    $script:Diag.ChainCustomStatus = ($chainProof.Status -join ",")
    $script:Diag.ChainCustomDetail = $chainProof.Mode + " " + $chainProof.Detail
    if (-not $chainProof.Ok) {
        Add-Excluded ("链证明失败：" + $chainProof.Mode + " status=[" + ($chainProof.Status -join ",") + "]")
        if ($leaf.Issuer -ne $ca.Subject) {
            Add-Excluded ("叶子签发者（" + $leaf.Issuer + "）与待装 CA 主题（" + $ca.Subject + "）不同 → 装错了 CA")
        } else {
            Add-Excluded "主题相同但签名不匹配：同名不同钥（两套 CA 用了同一个 CN），必须以指纹为准"
        }
        Fail ("这份 CA 没有签发当前站点证书（" + $chainProof.Mode + " 构建失败），已拒绝写入") 4
    }
    Write-Ok ("链证明通过（" + $chainProof.Mode + "）")
    Add-Excluded "CA 与当前站点匹配：链证明通过"

    # ---------------- 阶段 6：写入 / 幂等 ----------------
    Write-Stage "[6/6] 写入本机根证书存储（LocalMachine\Root）"
    $existingLM = Find-CaInStore "LocalMachine" $caSha
    $existingCU = Find-CaInStore "CurrentUser" $caSha
    $script:Diag.LmPresent = [bool]$existingLM
    $script:Diag.CuPresent = [bool]$existingCU
    Write-Info ("Root(LocalMachine) 已存在: " + $script:Diag.LmPresent)
    Write-Info ("Root(CurrentUser) 已存在: " + $script:Diag.CuPresent)

    $result = ""
    if ($existingLM) {
        $result = "ALREADY_PRESENT"
        Write-Ok "本机已信任该 CA，无需重复写入"
        Add-Excluded "已安装：Root(LocalMachine) 中存在同指纹证书"
    } elseif ($Check) {
        # -Check 未安装时先采集复验数据再产出交接包：否则「链构建」「HTTPS 实测」全是「(未测)」，
        # AI 拿到块后连「现在通不通」都不知道（trellis-check S1）。这里只读，不写入任何东西。
        Write-Warn "尚未安装该 CA：先采集链构建 + HTTPS 实测，再产出交接包"
        [void](Invoke-Recheck $leaf)
        Add-Excluded "未安装判定：Root(LocalMachine) 与 Root(CurrentUser) 都没有该指纹的证书；本次是 -Check，未做任何写入"
        Fail "尚未安装该 CA（-Check 模式，未做任何写入）" 2
    } else {
        if (-not $isAdmin) { Fail "写入 LocalMachine\Root 需要管理员权限" 2 }
        $store = [Security.Cryptography.X509Certificates.X509Store]::new("Root", [Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)
        try {
            $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
            $store.Add($ca)
        } catch {
            $script:Diag.LmPresent = "(写入失败)"
            Fail ("写入根证书存储失败：" + $_.Exception.Message) 2
        } finally {
            try { $store.Close() } catch { }
        }
        $readBack = Find-CaInStore "LocalMachine" $caSha
        if (-not $readBack) { Fail "写入后读回失败（存储里找不到该证书）" 2 }
        $script:Diag.LmPresent = $true
        $result = "ADDED"
        Write-Ok "已写入 Root(LocalMachine)，并读回校验通过"
        Add-Excluded "写入后读回：Root(LocalMachine) 命中同指纹证书"
    }

    # ---------------- 复验 ----------------
    $webOk = Invoke-Recheck $leaf

    $thumbprint = $ca.Thumbprint
    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Green
    Write-Host ("结果：" + $result) -ForegroundColor Green
    Write-Host ("CA：" + $ca.Subject) -ForegroundColor Green
    Write-Host ("指纹 SHA256：" + (Format-Fp $caSha)) -ForegroundColor Green
    Write-Host ("有效期至：" + $script:Diag.CaNotAfter) -ForegroundColor Green
    Write-Host "=========================================" -ForegroundColor Green
    Write-Host ""
    Write-Host "浏览器现在应不再报警告。若命令行工具仍报错，通常是吊销检查（内部 CA 没有 CRL/OCSP）：" -ForegroundColor Yellow
    Write-Host "  curl 需要加 --ssl-no-revoke；node/PowerShell 一般不受影响。" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "如需卸载（撤销信任）：" -ForegroundColor Gray
    Write-Host ("  certutil -delstore Root " + $thumbprint) -ForegroundColor Gray

    if (-not $webOk) {
        Add-Excluded "安装完成但 HTTPS 实测失败：可能是浏览器/代理缓存，或站点另有前置代理"
        Fail "证书已写入，但真实 HTTPS 请求仍失败，请把交接包给 AI 继续排查" 2
    }

    Exit-With 0
} catch {
    $reason = $_.Exception.Message
    if (-not $reason) { $reason = [string]$_ }
    $code = Emit-Handoff $script:FailCode $reason
    Exit-With $code
}
