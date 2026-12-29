import fs from 'node:fs';
import path from 'node:path';

/**
 * 安装器共享工具：
 *  1. 动态收集 agent-node 全量源码 + 内联纯 JS 依赖 ws（154 KB），避免再漏新文件（如 apps.js）
 *     且让目标机零 npm install 即可运行（离线/内网不再被 npmmirror 卡死）；
 *  2. 提供 PowerShell 5.1/7 通用证书指纹固定校验与安全下载片段（纯 C# ICertificatePolicy /
 *     SslStream，彻底移除会在干净机报 Runspace 异常的 ServerCertificateValidationCallback scriptblock
 *     以及 PS 5.1 不存在的 HttpClientHandler）；
 *  3. 提供跨平台私有 Node 22 运行时自举片段（服务端缓存优先 → npmmirror → nodejs.org + SHA256 校验）。
 */

const WS_ALLOWED_ROOT_FILES = new Set(['package.json', 'index.js', 'wrapper.mjs', 'browser.js', 'LICENSE']);

function findWsModuleDir(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'agent-node', 'node_modules', 'ws'),
    path.join(repoRoot, 'server', 'node_modules', 'ws'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'index.js'))) {
      return dir;
    }
  }
  return null;
}

/**
 * 动态收集 agent-node 运行所需的全部文件（含内联 ws 依赖）。
 * @returns {{ files: Array<{ path: string, content: string, mode: number }>, wsBundled: boolean }}
 */
export function collectAgentNodeBundleFiles(repoRoot) {
  const files = [];

  const pkgPath = path.join(repoRoot, 'agent-node', 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error('安装包缺少文件: agent-node/package.json（仓库不完整）');
  }
  files.push({
    path: 'agent-node/package.json',
    content: fs.readFileSync(pkgPath, 'utf8'),
    mode: 0o644,
  });

  // 动态扫描 agent-node/src/*.js：以后新增模块自动入包，永不再出现漏打 identityStore.js / apps.js 的事故
  const srcDir = path.join(repoRoot, 'agent-node', 'src');
  if (!fs.existsSync(srcDir)) {
    throw new Error('安装包缺少目录: agent-node/src（仓库不完整）');
  }
  const srcFiles = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.js'))
    .map((d) => d.name)
    .sort();
  if (srcFiles.length === 0 || !srcFiles.includes('index.js')) {
    throw new Error('安装包缺少 agent-node/src/index.js（仓库不完整）');
  }
  for (const name of srcFiles) {
    files.push({
      path: `agent-node/src/${name}`,
      content: fs.readFileSync(path.join(srcDir, name), 'utf8'),
      mode: 0o644,
    });
  }

  // 内联打包纯 JS 依赖 ws（零传递依赖、~140 KB）：目标机彻底免 npm install
  const wsDir = findWsModuleDir(repoRoot);
  let wsBundled = false;
  if (wsDir) {
    for (const name of fs.readdirSync(wsDir).sort()) {
      if (!WS_ALLOWED_ROOT_FILES.has(name)) continue;
      const full = path.join(wsDir, name);
      if (!fs.statSync(full).isFile()) continue;
      files.push({
        path: `agent-node/node_modules/ws/${name}`,
        content: fs.readFileSync(full, 'utf8'),
        mode: 0o644,
      });
    }
    const libDir = path.join(wsDir, 'lib');
    if (fs.existsSync(libDir)) {
      for (const entry of fs.readdirSync(libDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        files.push({
          path: `agent-node/node_modules/ws/lib/${entry.name}`,
          content: fs.readFileSync(path.join(libDir, entry.name), 'utf8'),
          mode: 0o644,
        });
      }
      wsBundled = true;
    }
  }

  return { files, wsBundled };
}

/**
 * 纯 ASCII、零双引号的 C# 证书指纹固定策略（供 .cmd / 单行 PowerShell 命令使用）。
 * 不使用 PowerShell scriptblock 回调（干净机 TLS 线程无 Runspace 会必败），也不使用 -EncodedCommand。
 */
export const PS_BOOT_PIN_CLASS_DEF =
  'public class AnyDoorBootPin:System.Net.ICertificatePolicy{' +
  'public static string E;' +
  'public bool CheckValidationResult(System.Net.ServicePoint s,System.Security.Cryptography.X509Certificates.X509Certificate c,System.Net.WebRequest r,int p){' +
  'if(c==null||E==null||E.Length!=64)return false;' +
  'var h=System.Security.Cryptography.SHA256.Create().ComputeHash(c.GetRawCertData());' +
  'for(int i=0;i<32;i++){if(h[i]!=System.Convert.ToInt32(E.Substring(i*2,2),16))return false;}' +
  'return true;}}';

/**
 * 生成单行纯 ASCII 语句：为后续 Net.WebClient 启用证书指纹固定校验（零双引号、兼容 PS 5.1/7）。
 * 调用前脚本内应已定义 `$fp='<64位hex>'`。
 */
export function buildPsBootPinStatements() {
  return [
    `[Net.ServicePointManager]::SecurityProtocol=3072`,
    `$pinCode='${PS_BOOT_PIN_CLASS_DEF}'`,
    `if(-not ('AnyDoorBootPin' -as [type])){ Add-Type -TypeDefinition $pinCode }`,
    `[AnyDoorBootPin]::E=$fp`,
    `[Net.ServicePointManager]::CertificatePolicy=New-Object AnyDoorBootPin`,
  ];
}

/**
 * 完整 PowerShell 安装脚本用的 TLS 指纹固定 + 下载函数定义（兼容 Win7/10/11 + PS 5.1/7）。
 * - Verify-AnyDoorTlsPin：纯 C# SslStream 校验服务端证书 SHA256；
 * - Invoke-AnyDoorPinnedDownload：先验指纹，再用 curl.exe -fsSk（首选）或 C# ICertificatePolicy + WebClient（回退）下载；
 * - Invoke-AnyDoorPinnedText：同上，返回 UTF-8 文本；
 * - Invoke-AnyDoorPublicDownload：下载公网/镜像文件（使用系统正常 TLS 校验，不绕过证书）。
 */
export function buildPsTlsHelpersBlock() {
  return `# ---- 证书指纹固定与安全下载（纯 C#，兼容 PS 5.1/7，规避 TLS 线程无 Runspace 问题） ----
if (-not ('AnyDoorTlsHelper' -as [type])) {
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

public static class AnyDoorTlsHelper {
  public static string GetRemoteSha256(string url) {
    Uri u = new Uri(url);
    if (!string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return "";
    using (TcpClient tcp = new TcpClient()) {
      tcp.ReceiveTimeout = 15000;
      tcp.SendTimeout = 15000;
      tcp.Connect(u.Host, u.Port);
      string fp = "";
      using (SslStream ssl = new SslStream(tcp.GetStream(), false, delegate(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) {
        if (c != null) {
          using (SHA256 sha = SHA256.Create()) {
            fp = BitConverter.ToString(sha.ComputeHash(c.GetRawCertData())).Replace("-", "").ToLowerInvariant();
          }
        }
        return true;
      })) {
        try { ssl.AuthenticateAsClient(u.Host, null, SslProtocols.Tls12, false); }
        catch { ssl.AuthenticateAsClient(u.Host); }
      }
      return fp;
    }
  }

  public static void VerifyPin(string url, string expectedSha256) {
    if (string.IsNullOrEmpty(expectedSha256)) return;
    Uri u = new Uri(url);
    if (!string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return;
    string want = expectedSha256.Trim().ToLowerInvariant();
    string actual = GetRemoteSha256(url);
    if (!string.Equals(actual, want, StringComparison.Ordinal)) {
      string a = actual.Length > 16 ? actual.Substring(0, 16) : actual;
      string w = want.Length > 16 ? want.Substring(0, 16) : want;
      throw new Exception("服务端证书指纹不匹配（期望 " + w + "...，实际 " + a + "...）");
    }
  }
}

public class AnyDoorPinnedPolicy : ICertificatePolicy {
  public static string ExpectedSha256 = "";
  public bool CheckValidationResult(ServicePoint sp, X509Certificate cert, WebRequest req, int problem) {
    if (string.IsNullOrEmpty(ExpectedSha256)) return true;
    if (cert == null) return false;
    using (SHA256 sha = SHA256.Create()) {
      string actual = BitConverter.ToString(sha.ComputeHash(cert.GetRawCertData())).Replace("-", "").ToLowerInvariant();
      return string.Equals(actual, ExpectedSha256, StringComparison.OrdinalIgnoreCase);
    }
  }
}
'@
}

function Invoke-AnyDoorPinnedDownload([string]$Url, [string]$OutFile, [string]$ExpectedFp, [int]$TimeoutSec = 180) {
  [AnyDoorTlsHelper]::VerifyPin($Url, $ExpectedFp)
  $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curlCmd) {
    $httpCode = (& curl.exe --silent --show-error --insecure --ssl-no-revoke --max-time $TimeoutSec --output $OutFile --write-out '%{http_code}' $Url 2>$null)
    $ec = $LASTEXITCODE
    $codeStr = if ($httpCode) { ($httpCode | Out-String).Trim() } else { '' }
    if ($ec -eq 0 -and $codeStr -eq '200' -and (Test-Path -LiteralPath $OutFile)) {
      return 200
    }
    try { Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue } catch { }
    if ($codeStr -match '^\\d{3}$') { return [int]$codeStr }
    throw "下载失败（curl 退出码 $ec）：$Url"
  }

  $oldPolicy = [Net.ServicePointManager]::CertificatePolicy
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
    [AnyDoorPinnedPolicy]::ExpectedSha256 = $ExpectedFp
    [Net.ServicePointManager]::CertificatePolicy = New-Object AnyDoorPinnedPolicy
    $wc = New-Object Net.WebClient
    $wc.Headers.Add('Cache-Control', 'no-store')
    $wc.DownloadFile($Url, $OutFile)
    return 200
  } catch [Net.WebException] {
    try { Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue } catch { }
    if ($_.Exception.Response) {
      return [int]$_.Exception.Response.StatusCode
    }
    throw
  } finally {
    try { [Net.ServicePointManager]::CertificatePolicy = $oldPolicy } catch { }
  }
}

function Invoke-AnyDoorPinnedText([string]$Url, [string]$ExpectedFp, [int]$TimeoutSec = 60) {
  $tmp = [IO.Path]::GetTempFileName()
  try {
    $status = Invoke-AnyDoorPinnedDownload -Url $Url -OutFile $tmp -ExpectedFp $ExpectedFp -TimeoutSec $TimeoutSec
    if ($status -ne 200) { throw "请求失败（HTTP $status）：$Url" }
    return [IO.File]::ReadAllText($tmp, [Text.Encoding]::UTF8)
  } finally {
    try { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } catch { }
  }
}

function Invoke-AnyDoorPublicDownload([string]$Url, [string]$OutFile, [int]$TimeoutSec = 300) {
  $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curlCmd) {
    & curl.exe --fail --silent --show-error --location --max-time $TimeoutSec --output $OutFile $Url 2>$null
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $OutFile)) { return $true }
    try { Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue } catch { }
    return $false
  }
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
    $wc = New-Object Net.WebClient
    $wc.DownloadFile($Url, $OutFile)
    return (Test-Path -LiteralPath $OutFile)
  } catch {
    try { Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue } catch { }
    return $false
  }
}

function Get-AnyDoorFileSha256([string]$FilePath) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $fs = [IO.File]::OpenRead($FilePath)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-', '').ToLowerInvariant()
  } finally {
    $fs.Dispose()
    $sha.Dispose()
  }
}

function Invoke-AnyDoorUploadDiag([string]$DiagUrl, [string]$DiagFile, [string]$ExpectedFp, [string]$Source = 'win', [string]$Stage = 'install', [string]$Reason = '') {
  if (-not $DiagUrl -or -not (Test-Path -LiteralPath $DiagFile)) { return $null }
  try {
    if ($ExpectedFp) { [AnyDoorTlsHelper]::VerifyPin($DiagUrl, $ExpectedFp) }
    $qs = 'source=' + [Uri]::EscapeDataString($Source) +
          '&hostname=' + [Uri]::EscapeDataString($env:COMPUTERNAME) +
          '&platform=windows' +
          '&stage=' + [Uri]::EscapeDataString($Stage) +
          '&reason=' + [Uri]::EscapeDataString(($Reason.Substring(0, [Math]::Min(200, $Reason.Length))))
    $sep = if ($DiagUrl.Contains('?')) { '&' } else { '?' }
    $fullUrl = $DiagUrl + $sep + $qs
    $respText = ''
    $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curlCmd) {
      $respText = (& curl.exe --silent --show-error --insecure --ssl-no-revoke --max-time 10 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary ('@' + $DiagFile) $fullUrl 2>$null | Out-String).Trim()
    } else {
      $oldPolicy = [Net.ServicePointManager]::CertificatePolicy
      try {
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
        [AnyDoorPinnedPolicy]::ExpectedSha256 = $ExpectedFp
        [Net.ServicePointManager]::CertificatePolicy = New-Object AnyDoorPinnedPolicy
        $wc = New-Object Net.WebClient
        $wc.Headers.Add('Content-Type', 'text/plain; charset=utf-8')
        $bytes = [IO.File]::ReadAllBytes($DiagFile)
        $outBytes = $wc.UploadData($fullUrl, 'POST', $bytes)
        $respText = [Text.Encoding]::UTF8.GetString($outBytes)
      } finally {
        try { [Net.ServicePointManager]::CertificatePolicy = $oldPolicy } catch { }
      }
    }
    if ($respText) {
      $obj = $respText | ConvertFrom-Json
      if ($obj -and $obj.ok -and $obj.id) { return [string]$obj.id }
    }
  } catch {
    # 上报失败绝不掩盖原始安装错误
  }
  return $null
}`;
}

/**
 * POSIX（macOS / Linux）诊断自动回传片段：在 die() 时把步骤日志 + 环境信息 POST 到服务端。
 */
export function buildShUploadDiagBlock({ source = 'unix' } = {}) {
  return `# ---- 安装失败自动回传诊断报告（网络不通时静默回退本地保存，绝不掩盖原错） ----
DIAG_LOG=""
diag_add() { DIAG_LOG="$DIAG_LOG
$1"; }
upload_diag_on_fail() {
  FAIL_REASON="$1"
  mkdir -p "$INSTALL_ROOT/logs" 2>/dev/null || true
  DIAG_FILE="$INSTALL_ROOT/logs/install-last-diag.txt"
  {
    echo "===== AnyDoor Unix 安装诊断报告 ====="
    echo "时间: $(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || true)"
    echo "主机: $(hostname 2>/dev/null || echo unknown)  用户: $(id -un 2>/dev/null || echo unknown)"
    echo "系统: $(uname -a 2>/dev/null || true)"
    echo "目录: $INSTALL_ROOT"
    echo "结论: $FAIL_REASON"
    echo ""
    echo "--- 执行日志 ---"
    printf '%s\\n' "$DIAG_LOG"
  } > "$DIAG_FILE" 2>/dev/null || return 0
  if [ -n "\${DIAG_URL:-}" ] && command -v curl >/dev/null 2>&1; then
    HOST_ENC="$(hostname 2>/dev/null | tr -cd 'A-Za-z0-9._-' || echo unknown)"
    RESP="$(curl -fsSk --connect-timeout 5 --max-time 10 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary "@$DIAG_FILE" "$DIAG_URL?source=${source}&platform=$(uname -s | tr 'A-Z' 'a-z')&hostname=$HOST_ENC&stage=install" 2>/dev/null || true)"
    DIAG_ID="$(printf '%s' "$RESP" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')"
    if [ -n "$DIAG_ID" ]; then
      printf '\\033[1;33m  [i] 已自动上传诊断报告到服务端（编号: %s）\\033[0m\\n' "$DIAG_ID" >&2
      printf '\\033[1;33m      管理员/AI 可直接运行: ad.mjs diags %s\\033[0m\\n' "$DIAG_ID" >&2
      return 0
    fi
  fi
  printf '\\033[1;33m  [i] 诊断报告已保存到本地: %s\\033[0m\\n' "$DIAG_FILE" >&2
}`;
}

/**
 * Windows .NET Framework >= 4.7.2 预检（可选从服务端缓存拉取 .NET 4.8 离线包自动静默安装）。
 * 用于 deploy/install-agent.ps1 与 agentPackager.js 在线安装脚本。
 */
export function buildPsDotNetPrecheckBlock({ runtimeBaseUrlExpr = '', expectedFpExpr = '$ExpectedFp', dotnetFilename = 'ndp48-x86-x64-allos-enu.exe' } = {}) {
  const autoInstallBranch = runtimeBaseUrlExpr
    ? `
    Write-Diag "正在尝试从服务端拉取 .NET Framework 4.8 离线安装包..." "Yellow"
    $dnFile = Join-Path $env:TEMP '${dotnetFilename}'
    $dnUrl = (${runtimeBaseUrlExpr}) + '/${dotnetFilename}'
    $dnStatus = 0
    try {
      $dnStatus = Invoke-AnyDoorPinnedDownload -Url $dnUrl -OutFile $dnFile -ExpectedFp ${expectedFpExpr} -TimeoutSec 300
    } catch {
      Write-Diag ("  从服务端拉取 .NET 4.8 失败: " + $_.Exception.Message) "Yellow"
    }
    if ($dnStatus -eq 200 -and (Test-Path -LiteralPath $dnFile)) {
      Write-Diag "已下载 .NET 4.8 安装包，正在静默安装（可能需要 2-5 分钟）..." "Cyan"
      $p = Start-Process -FilePath $dnFile -ArgumentList '/q /norestart' -Wait -PassThru
      try { Remove-Item -LiteralPath $dnFile -Force -ErrorAction SilentlyContinue } catch { }
      if ($p.ExitCode -eq 3010) {
        Write-Diag ".NET Framework 4.8 已安装，系统要求重启后生效。请重启电脑后重新运行本安装程序。" "Yellow"
        Export-Diagnostic $logsDir "已安装 .NET Framework 4.8，需重启电脑后重跑安装脚本（退出码 3010）"
        Pause-Exit 2
      } elseif ($p.ExitCode -ne 0) {
        throw ".NET Framework 4.8 安装失败（退出码 $($p.ExitCode)），请手动安装 .NET Framework 4.8 后重试。"
      }
      Write-Diag ".NET Framework 4.8 安装完成！" "Green"
    } else {
      throw "本机 .NET Framework 版本过低（Release=$ndpRelease，需要 >= 4.7.2 / 461808），且服务端未缓存 ${dotnetFilename}。请先手动安装 .NET Framework 4.8 离线包，或在服务端运行 npm run fetch-runtime -- --platforms dotnet48 后重试。"
    }`
    : `
    throw "本机 .NET Framework 版本过低（Release=$ndpRelease，需要 >= 4.7.2 / 461808）。请先安装 .NET Framework 4.8 离线包后重新运行本安装程序。"`;

  return `    Write-Diag "[0/6] 检查 .NET Framework 运行环境（需要 >= 4.7.2）..." "White"
    $ndpRelease = 0
    try {
      $ndpKey = Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full' -Name Release -ErrorAction Stop
      $ndpRelease = [int]$ndpKey.Release
    } catch {
      $ndpRelease = 0
    }
    if ($ndpRelease -lt 461808) {
      Write-Diag "检测到本机 .NET Framework 版本不足（Release=$ndpRelease，要求 >= 461808 即 4.7.2）" "Yellow"${autoInstallBranch}
    } else {
      Write-Diag "  .NET Framework 就绪（Release=$ndpRelease）" "DarkGray"
    }`;
}

/**
 * POSIX（macOS / Linux）私有 Node 22 运行时自举脚本块。
 * 优先级：本机 node >= 22 → 已有私有运行时 → 服务端缓存（带一次性 token）→ npmmirror → nodejs.org。
 * 下载后强校验官方 SHA256，解压到 `$INSTALL_ROOT/runtime/node`，并立即运行 `"$NODE_BIN" -v` 自检（捕老 glibc/musl）。
 */
export function buildShEnsureNodeBlock({ runtimeBaseUrlExpr, packages }) {
  const p = packages;
  return `# ---- 运行时自检与私有 Node 22 自举（服务端缓存优先 → 国内镜像 → 官方源，免 sudo、不污染全局） ----
node_major_of() {
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print tolower($NF)}'
  else
    echo ""
  fi
}

ensure_node22() {
  # 1) 优先复用本机已有 Node >= 22
  if command -v node >/dev/null 2>&1; then
    SYS_NODE="$(command -v node)"
    SYS_MAJOR="$(node_major_of "$SYS_NODE")"
    if [ "\${SYS_MAJOR:-0}" -ge 22 ]; then
      NODE_BIN="$SYS_NODE"
      ok "Node $("$NODE_BIN" -v)（系统已有）"
      return 0
    fi
    say "  系统 Node 版本偏低（$("$SYS_NODE" -v 2>/dev/null || echo unknown)），准备私有 Node 22 运行时（不影响系统环境）…"
  fi

  # 2) 检查安装目录里是否已装好私有 Node 22
  PRIV_NODE="$INSTALL_ROOT/runtime/node/bin/node"
  if [ -x "$PRIV_NODE" ]; then
    PRIV_MAJOR="$(node_major_of "$PRIV_NODE")"
    if [ "\${PRIV_MAJOR:-0}" -ge 22 ]; then
      NODE_BIN="$PRIV_NODE"
      ok "Node $("$NODE_BIN" -v)（已有私有运行时）"
      return 0
    fi
  fi

  # 3) 识别平台与架构
  OS_NAME="$(uname -s)"
  ARCH_NAME="$(uname -m)"
  RT_KEY=""
  case "$OS_NAME:$ARCH_NAME" in
    Darwin:arm64|Darwin:aarch64) RT_KEY="darwin-arm64"; RT_FILE='${p['darwin-arm64'].filename}'; RT_SHA='${p['darwin-arm64'].sha256}'; RT_MIRROR='${p['darwin-arm64'].mirrorUrl}'; RT_OFFICIAL='${p['darwin-arm64'].officialUrl}' ;;
    Darwin:x86_64)               RT_KEY="darwin-x64";   RT_FILE='${p['darwin-x64'].filename}';   RT_SHA='${p['darwin-x64'].sha256}';   RT_MIRROR='${p['darwin-x64'].mirrorUrl}';   RT_OFFICIAL='${p['darwin-x64'].officialUrl}' ;;
    Linux:x86_64|Linux:amd64)    RT_KEY="linux-x64";    RT_FILE='${p['linux-x64'].filename}';    RT_SHA='${p['linux-x64'].sha256}';    RT_MIRROR='${p['linux-x64'].mirrorUrl}';    RT_OFFICIAL='${p['linux-x64'].officialUrl}' ;;
    Linux:aarch64|Linux:arm64)   RT_KEY="linux-arm64";  RT_FILE='${p['linux-arm64'].filename}';  RT_SHA='${p['linux-arm64'].sha256}';  RT_MIRROR='${p['linux-arm64'].mirrorUrl}';  RT_OFFICIAL='${p['linux-arm64'].officialUrl}' ;;
    *) die "当前平台 ($OS_NAME/$ARCH_NAME) 暂不支持自动下载 Node，请先手动安装 Node.js 22+（https://nodejs.org）" ;;
  esac

  command -v tar >/dev/null 2>&1 || die "缺少 tar 命令，无法解压 Node 运行时，请手动安装 Node.js 22+"
  mkdir -p "$INSTALL_ROOT/runtime"
  RT_ARCHIVE="$INSTALL_ROOT/runtime/$RT_FILE"
  RT_SERVER_URL="${runtimeBaseUrlExpr}/$RT_FILE"
  DOWNLOADED=0

  # 3a) 首选从 AnyDoor 服务端本地缓存下载（内网/无外网可用；证书指纹已在前面校验）
  say "  未检测到 Node 22+，正在获取私有运行时（$RT_KEY，免 sudo，不改全局环境）…"
  if curl -fsSk --connect-timeout 10 --max-time 300 "$RT_SERVER_URL" -o "$RT_ARCHIVE" 2>/dev/null && [ -s "$RT_ARCHIVE" ]; then
    say "  已从服务端缓存下载：$RT_FILE"
    DOWNLOADED=1
  else
    rm -f "$RT_ARCHIVE"
    say "  服务端未缓存 $RT_FILE，尝试从公网镜像下载…"
    for RT_URL in "$RT_MIRROR" "$RT_OFFICIAL"; do
      [ -n "$RT_URL" ] || continue
      if curl -fsSL --connect-timeout 15 --max-time 300 "$RT_URL" -o "$RT_ARCHIVE" 2>/dev/null && [ -s "$RT_ARCHIVE" ]; then
        say "  已从镜像下载：$RT_FILE"
        DOWNLOADED=1
        break
      fi
      rm -f "$RT_ARCHIVE"
    done
  fi

  [ "$DOWNLOADED" = "1" ] || die "下载 Node 22 运行时失败（无外网且服务端未缓存 $RT_FILE）。可在服务端执行 npm run fetch-runtime -- --platforms $RT_KEY 后重试，或在本机手动安装 Node.js 22+"

  # 4) 强制校验 SHA256（防镜像污染/半截包）
  if [ -n "$RT_SHA" ]; then
    ACTUAL_SHA="$(sha256_of_file "$RT_ARCHIVE")"
    if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$RT_SHA" ]; then
      rm -f "$RT_ARCHIVE"
      die "Node 运行时包 SHA256 校验失败（期望 \${RT_SHA}, 实际 \${ACTUAL_SHA}），已中止安装"
    fi
  fi

  # 5) 解压到私有目录并自检可执行（提前发现 Linux glibc < 2.28 / musl 不兼容）
  RT_STAGE="$INSTALL_ROOT/runtime/.extract-$$"
  rm -rf "$RT_STAGE"
  mkdir -p "$RT_STAGE"
  tar -xzf "$RT_ARCHIVE" -C "$RT_STAGE" || { rm -rf "$RT_STAGE" "$RT_ARCHIVE"; die "解压 $RT_FILE 失败"; }
  rm -f "$RT_ARCHIVE"
  EXTRACTED_DIR="$(find "$RT_STAGE" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$EXTRACTED_DIR" ] && [ -x "$EXTRACTED_DIR/bin/node" ] || { rm -rf "$RT_STAGE"; die "解压后的 Node 运行时结构异常"; }
  rm -rf "$INSTALL_ROOT/runtime/node"
  mv "$EXTRACTED_DIR" "$INSTALL_ROOT/runtime/node"
  rm -rf "$RT_STAGE"

  NODE_BIN="$INSTALL_ROOT/runtime/node/bin/node"
  VER="$("$NODE_BIN" -v 2>&1)" || die "私有 Node 无法在本机运行（可能是 Linux glibc 版本低于 2.28 或 Alpine/musl 环境）：$VER。请通过系统包管理器安装 Node.js 22+ 后重试"
  ok "私有 Node $VER 已就绪（$NODE_BIN）"
}`;
}
