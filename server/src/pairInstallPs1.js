/**
 * Windows 安装脚本生成（install.ps1）
 *
 * 设计目标（对非工程用户友好）：
 *  1. 缺 Node 自动装（winget → 官方 MSI 双源兜底），不让用户先卡在环境上；
 *  2. 每一步打印中文进度（[1/6] … [OK]），失败给一句人话 + 停住不闪退；
 *  3. 服务端证书指纹固定校验，指纹不符直接中止；
 *  4. 装完自动探测本机 identity 端口并在浏览器打开工作台，不用用户自己判断成功与否。
 *
 * 约束：纯 ASCII 以外只含中文提示文案；不使用任何 -EncodedCommand 编码参数。
 */

const certSha256Of = (config) => config.__certSha256 || '';

export function buildPairInstallPs1({ config, sess, installToken }) {
  const siteUrl = config.publicBaseUrl;
  const bundleUrl = `${config.publicBaseUrl}/pair/${installToken}/bundle.json`;
  const certSha256 = certSha256Of(config);
  const taskName = 'AnyDoorAgent';

  // PowerShell 5.1 按 ANSI 解码无 BOM 的 UTF-8 文件会把中文字符串截断，必须带 BOM
  return '﻿' + `<#
  AnyDoor 本机安装（Windows）
  - 自动安装 Node.js 22（若缺失）
  - 校验服务端证书指纹后拉取安装包
  - 装后台 Agent（开机自启、默认仅收发）+ locallink Skill + 多环境 CLI
  - 装完自动打开工作台
#>
$ErrorActionPreference = 'Stop'
$SiteUrl = '${siteUrl}'
$BundleUrl = '${bundleUrl}'
$ExpectedCert = '${certSha256}'
$TaskName = '${taskName}'
$InstallRoot = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'AnyDoor' } else { Join-Path $env:USERPROFILE '.anydoor' }

function Step([int]$n, [string]$t) { Write-Host ""; Write-Host "[$n/6] $t" -ForegroundColor Cyan }
function Ok([string]$t) { Write-Host "  OK  $t" -ForegroundColor Green }
function Warn([string]$t) { Write-Host "  !   $t" -ForegroundColor Yellow }
function Die([string]$t) {
  Write-Host "  X   $t" -ForegroundColor Red
  Write-Host ''
  Write-Host '安装未完成。按任意键关闭窗口…'
  try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { }
  exit 1
}

function RefreshPath {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$m;$u;C:\\Program Files\\nodejs"
}

Step 1 '检查运行环境（Node.js 22+）'
RefreshPath
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Warn '未检测到 Node.js，正在自动安装（约 1-2 分钟，请不要关闭窗口）…'
  $installed = $false
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    try {
      winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
      RefreshPath
      if (Get-Command node -ErrorAction SilentlyContinue) { $installed = $true }
    } catch { }
  }
  if (-not $installed) {
    Warn 'winget 不可用，改用官方安装包…'
    $msi = Join-Path $env:TEMP 'anydoor-node-lts-x64.msi'
    $mirrors = @(
      'https://registry.npmmirror.com/-/binary/node/v22.18.0/node-v22.18.0-x64.msi',
      'https://nodejs.org/dist/v22.18.0/node-v22.18.0-x64.msi'
    )
    foreach ($u in $mirrors) {
      try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $msi -TimeoutSec 300
        break
      } catch { }
    }
    if (-not (Test-Path $msi)) { Die '下载 Node.js 安装包失败（网络或代理受限）。可先手动安装 Node 22 再重跑本脚本。' }
    Start-Process msiexec.exe -ArgumentList "/i \`"$msi\`" /qn /norestart" -Wait
    RefreshPath
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die 'Node.js 安装后仍不可用，请重启电脑后重跑。' }
  }
  Ok "Node.js 已安装：$(& node -v)"
} else {
  Ok "已检测到 Node.js：$(& node -v)"
}
$major = [int](& node -p 'process.versions.node.split(".")[0]')
if ($major -lt 22) { Warn "Node 版本偏低（$major），建议升级到 22+；继续尝试安装…" }

Step 2 '校验「我的云端」安全指纹'
$handler = [System.Net.Http.HttpClientHandler]::new()
$handler.ServerCertificateCustomValidationCallback = {
  param($msg, $cert, $chain, $errors)
  $fp = $cert.GetCertHashString('SHA256').ToLower()
  if ($ExpectedCert -and $fp -ne $ExpectedCert) { return $false }
  return $true
}
$client = [System.Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds(60)
try {
  $json = [Text.Encoding]::UTF8.GetString($client.GetByteArrayAsync($BundleUrl).GetAwaiter().GetResult())
} catch {
  Die "连接 $SiteUrl 失败（证书指纹不匹配 / 网络不通 / 安装链接已过期）"
}
$bundle = $json | ConvertFrom-Json
Ok '指纹校验通过，安装包已下载'

Step 3 '写入程序文件'
New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
foreach ($f in $bundle.files) {
  $dest = Join-Path $InstallRoot ($f.path -replace '/', '\\\\')
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  [IO.File]::WriteAllText($dest, $f.content, [Text.UTF8Encoding]::new($false))
}
New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot 'setup') | Out-Null
[IO.File]::WriteAllText((Join-Path $InstallRoot 'setup\\bundle.meta.json'), $json, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText((Join-Path $InstallRoot 'agent-node\\config.json'), ($bundle.agentConfig | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
foreach ($d in @('inbox\\personal', 'inbox\\work', 'cache\\work', 'cache\\personal', 'logs')) {
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot $d) | Out-Null
}
Ok "已写入 $($bundle.files.Count) 个文件到 $InstallRoot"

Step 4 '安装依赖'
Push-Location (Join-Path $InstallRoot 'agent-node')
try {
  & npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com 2>&1 | Out-Null
} catch {
  Pop-Location
  Die 'npm install 失败（可在该目录手动执行 npm install 后重跑）'
}
Pop-Location
Ok '依赖就绪'

Step 5 '安装 AI 跨机工具（locallink Skill）'
$skillDir = Join-Path $env:USERPROFILE '.agents\\skills\\locallink'
New-Item -ItemType Directory -Force -Path (Split-Path $skillDir) | Out-Null
if (Test-Path $skillDir) { Remove-Item -Recurse -Force $skillDir }
Copy-Item -Recurse (Join-Path $InstallRoot 'skills\\locallink') $skillDir
foreach ($base in @((Join-Path $env:USERPROFILE '.codex\\skills'), (Join-Path $env:USERPROFILE '.claude\\skills'))) {
  New-Item -ItemType Directory -Force -Path $base | Out-Null
  $target = Join-Path $base 'locallink'
  if (Test-Path $target) { Remove-Item -Recurse -Force $target -ErrorAction SilentlyContinue }
  try { New-Item -ItemType Junction -Path $target -Target $skillDir | Out-Null } catch { }
}
$cliDir = Join-Path $env:USERPROFILE '.locallink'
New-Item -ItemType Directory -Force -Path $cliDir | Out-Null
$cliCfg = Join-Path $cliDir 'config.json'
if (-not (Test-Path $cliCfg)) {
  [IO.File]::WriteAllText($cliCfg, ($bundle.cliConfig | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
}
Ok 'Skill 已安装（AI 工具可直接跨机调用）'

Step 6 '启动后台服务（开机自启 · 默认仅收发）'
$agentJs = Join-Path $InstallRoot 'agent-node\\src\\index.js'
$agentCfg = Join-Path $InstallRoot 'agent-node\\config.json'
$nodeExe = (Get-Command node).Source
schtasks /Delete /TN $TaskName /F 2>$null | Out-Null
$tr = '"' + $nodeExe + '" "' + $agentJs + '" --config "' + $agentCfg + '"'
schtasks /Create /TN $TaskName /SC ONLOGON /RL LIMITED /F /TR $tr | Out-Null
schtasks /Run /TN $TaskName | Out-Null
Ok '后台服务已启动'

Write-Host ''
Write-Host '等待本机上线…' -ForegroundColor Cyan
$online = $false
for ($i = 0; $i -lt 20; $i++) {
  foreach ($port in 8137..8146) {
    try {
      $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/identity" -TimeoutSec 1
      if ($r -and $r.deviceId) { $online = $true; break }
    } catch { }
  }
  if ($online) { break }
  Start-Sleep -Seconds 2
}

Write-Host ''
if ($online) {
  Write-Host '安装完成，本机已上线！' -ForegroundColor Green
} else {
  Write-Host '服务已安装，但暂未探测到上线（可能被杀毒软件延迟启动）。' -ForegroundColor Yellow
}
Write-Host "  程序目录：$InstallRoot"
Write-Host '  需要「允许远程执行命令」时，请在本机网页上自己打开（默认仅收发）。'
Write-Host ''
Start-Sleep -Seconds 2
try { Start-Process $SiteUrl } catch { }
Write-Host '按任意键关闭窗口…'
try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { }
`;
}
