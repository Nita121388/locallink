import { buildPsTlsHelpersBlock } from './installerCommon.js';
import { getRuntimePackages } from './runtimeDistributor.js';

/**
 * Windows 合体安装脚本生成（install.ps1）
 *
 * 设计目标（干净机器零依赖、免管理员装 Node）：
 *  1. 缺 Node 22+ 自动获取私有便携运行时（服务端本地缓存优先 → npmmirror → nodejs.org），
 *     按架构选 x64/arm64、强校验 SHA256、解压到安装目录私用（不改全局 PATH、免 UAC、不撞已有 Node）；
 *  2. 证书指纹固定校验使用纯 C#（AnyDoorTlsHelper），彻底规避 PowerShell 5.1 找不到
 *     HttpClientHandler 以及 TLS 线程无 Runspace 的问题；
 *  3. ws 已内联在 bundle.json 里，安装期免 npm install（离线/内网可用）；
 *  4. 写 config.json 后收紧 ACL，失败自动保存并复制诊断日志到剪贴板；
 *  5. 装完生成 %USERPROFILE%\.anydoor\bin\ad.cmd 包装脚本，即使系统没装全局 Node 也能跑 CLI。
 *
 * 约束：UTF-8 BOM；不使用任何 -EncodedCommand。
 */

const certSha256Of = (config) => config.__certSha256 || '';

export function buildPairInstallPs1({ config, sess, installToken }) {
  const siteUrl = config.publicBaseUrl;
  const bundleUrl = `${config.publicBaseUrl}/pair/${installToken}/bundle.json`;
  const runtimeBaseUrl = `${config.publicBaseUrl}/pair/${installToken}/runtime`;
  const diagUploadUrl = `${config.publicBaseUrl}/pair/${installToken}/diag`;
  const certSha256 = certSha256Of(config);
  const taskName = 'AnyDoorAgent';
  const packages = getRuntimePackages(config);
  const winX64 = packages['win-x64'];
  const winArm64 = packages['win-arm64'];
  const tlsHelpers = buildPsTlsHelpersBlock();

  // PowerShell 5.1 按 ANSI 解码无 BOM 的 UTF-8 文件会把中文字符串截断，必须带 BOM
  return '\ufeff' + `<#
  AnyDoor 本机安装（Windows）
  - 自动准备私有 Node.js 22 运行时（服务端缓存优先 → 国内镜像 → 官方源，免管理员、不改全局环境）
  - 校验服务端证书指纹后拉取安装包（已内置 ws 依赖，免 npm install）
  - 装后台 Agent（开机自启、默认仅收发）+ anydoor Skill + 多环境 CLI
  - 装完自动打开工作台
#>
param(
  [string]$InstallDir = '',
  [switch]$NoPause,
  [switch]$SkipBrowser,
  [switch]$SkipTask
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$SiteUrl = '${siteUrl}'
$BundleUrl = '${bundleUrl}'
$RuntimeBaseUrl = '${runtimeBaseUrl}'
$DiagUploadUrl = '${diagUploadUrl}'
$ExpectedCert = '${certSha256}'
$TaskName = '${taskName}'
$InstallRoot = if ($InstallDir) {
  [Environment]::ExpandEnvironmentVariables($InstallDir).Trim().TrimEnd('\\')
} elseif ($env:LOCALAPPDATA) {
  Join-Path $env:LOCALAPPDATA 'AnyDoor'
} else {
  Join-Path $env:USERPROFILE '.anydoor'
}

$script:DiagLines = New-Object System.Collections.Generic.List[string]
function Add-Diag([string]$t) { $script:DiagLines.Add(("{0} {1}" -f (Get-Date -Format 'HH:mm:ss'), $t)) | Out-Null }
function Step([int]$n, [string]$t) { Write-Host ''; Write-Host "[$n/6] $t" -ForegroundColor Cyan; Add-Diag "[$n/6] $t" }
function Ok([string]$t) { Write-Host "  OK  $t" -ForegroundColor Green; Add-Diag "OK $t" }
function Warn([string]$t) { Write-Host "  !   $t" -ForegroundColor Yellow; Add-Diag "WARN $t" }
function Die([string]$t) {
  Write-Host "  X   $t" -ForegroundColor Red
  Add-Diag "FAIL $t"
  $diagPath = Join-Path $env:TEMP 'locallink-install-diag.txt'
  try {
    $report = @(
      '===== AnyDoor Windows 合体安装诊断 =====',
      "时间: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')",
      "系统: $([Environment]::OSVersion.VersionString)  架构: $env:PROCESSOR_ARCHITECTURE  PS: $($PSVersionTable.PSVersion)",
      "站点: $SiteUrl",
      "目录: $InstallRoot",
      "结论: $t",
      '',
      '--- 步骤日志 ---'
    ) + $script:DiagLines.ToArray()
    $text = $report -join "\`r\`n"
    [IO.File]::WriteAllText($diagPath, $text, [Text.UTF8Encoding]::new($false))
    $uploadedId = $null
    if (Get-Command Invoke-AnyDoorUploadDiag -ErrorAction SilentlyContinue) {
      $uploadedId = Invoke-AnyDoorUploadDiag -DiagUrl $DiagUploadUrl -DiagFile $diagPath -ExpectedFp $ExpectedCert -Source 'pair-win' -Stage 'install' -Reason $t
    }
    if ($uploadedId) {
      Write-Host "  OK  已自动上传诊断报告到服务端（编号: $uploadedId，可直接用 ad.mjs diags $uploadedId 查看）" -ForegroundColor Green
    }
    try { $text | clip.exe } catch { }
    Write-Host "  诊断日志已保存到: $diagPath（已尝试复制到剪贴板）" -ForegroundColor Yellow
  } catch { }
  if (-not $NoPause) {
    Write-Host ''
    Write-Host '安装未完成。按任意键关闭窗口…'
    try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { }
  }
  exit 1
}

${tlsHelpers}

function Get-NodeMajor([string]$ExePath) {
  try {
    $v = (& $ExePath -v 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $v -match '^v(\\d+)') { return [int]$Matches[1] }
  } catch { }
  return 0
}

function Expand-ZipClean([string]$ZipPath, [string]$DestDir) {
  if (Test-Path -LiteralPath $DestDir) { Remove-Item -Recurse -Force -LiteralPath $DestDir }
  New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $DestDir)
}

function Ensure-PrivateNode22 {
  # 1) 优先复用系统已有 Node >= 22
  $sysCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $sysCmd) { $sysCmd = Get-Command node -ErrorAction SilentlyContinue }
  if ($sysCmd) {
    $m = Get-NodeMajor $sysCmd.Source
    if ($m -ge 22) {
      Ok "已检测到系统 Node.js：$(& $sysCmd.Source -v)"
      return $sysCmd.Source
    }
    Warn "系统 Node 版本偏低（$(& $sysCmd.Source -v)），将自动准备私有 Node 22（不影响系统环境）"
  }

  # 2) 检查安装目录是否已有私有 Node 22
  $privExe = Join-Path $InstallRoot 'runtime\\node\\node.exe'
  if (Test-Path -LiteralPath $privExe) {
    if ((Get-NodeMajor $privExe) -ge 22) {
      Ok "已复用私有 Node.js：$(& $privExe -v)"
      return $privExe
    }
  }

  # 3) 按架构选择便携压缩包
  $isArm64 = ($env:PROCESSOR_ARCHITECTURE -match 'ARM64') -or ($env:PROCESSOR_ARCHITEW6432 -match 'ARM64')
  if ($isArm64) {
    $rtKey = 'win-arm64'
    $rtFile = '${winArm64.filename}'
    $rtSha = '${winArm64.sha256}'
    $rtMirror = '${winArm64.mirrorUrl}'
    $rtOfficial = '${winArm64.officialUrl}'
  } else {
    $rtKey = 'win-x64'
    $rtFile = '${winX64.filename}'
    $rtSha = '${winX64.sha256}'
    $rtMirror = '${winX64.mirrorUrl}'
    $rtOfficial = '${winX64.officialUrl}'
  }

  $rtRoot = Join-Path $InstallRoot 'runtime'
  New-Item -ItemType Directory -Force -Path $rtRoot | Out-Null
  $zipPath = Join-Path $rtRoot $rtFile
  $downloaded = $false

  Warn "未检测到 Node.js 22+，正在获取私有运行时（$rtKey，免管理员、不改全局环境）…"

  # 3a) 首选从 AnyDoor 服务端本地缓存拉取（内网/断外网可用）
  $serverUrl = "$RuntimeBaseUrl/$rtFile"
  try {
    $status = Invoke-AnyDoorPinnedDownload -Url $serverUrl -OutFile $zipPath -ExpectedFp $ExpectedCert -TimeoutSec 300
    if ($status -eq 200 -and (Test-Path -LiteralPath $zipPath) -and (Get-Item -LiteralPath $zipPath).Length -gt 0) {
      Ok "已从服务端本地缓存下载：$rtFile"
      $downloaded = $true
    }
  } catch {
    Warn ("从服务端获取运行时失败：" + $_.Exception.Message)
  }

  # 3b) 服务端未缓存（404）时回退国内镜像 → 官方源
  if (-not $downloaded) {
    try { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue } catch { }
    Warn "服务端未缓存 $rtFile，尝试从公网镜像下载…"
    foreach ($u in @($rtMirror, $rtOfficial)) {
      if (-not $u) { continue }
      if (Invoke-AnyDoorPublicDownload -Url $u -OutFile $zipPath -TimeoutSec 300) {
        Ok "已从镜像下载：$rtFile"
        $downloaded = $true
        break
      }
    }
  }

  if (-not $downloaded) {
    Die "无法下载 Node.js 22 运行时（无外网且服务端未缓存 $rtFile）。可在服务端运行 npm run fetch-runtime -- --platforms $rtKey 后重试，或手动安装 Node 22。"
  }

  # 4) 强校验 SHA256
  if ($rtSha) {
    $actualSha = Get-AnyDoorFileSha256 $zipPath
    if ($actualSha -ne $rtSha.ToLowerInvariant()) {
      try { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue } catch { }
      Die "Node 运行时 SHA256 校验失败（期望 $rtSha，实际 $actualSha），已拒绝解压。"
    }
    Ok '运行时 SHA256 校验通过'
  }

  # 5) 解压到私有目录并验证可执行
  $stageDir = Join-Path $rtRoot ('.extract-' + $PID)
  try {
    Expand-ZipClean -ZipPath $zipPath -DestDir $stageDir
  } catch {
    Die ("解压 $rtFile 失败：" + $_.Exception.Message)
  } finally {
    try { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue } catch { }
  }

  $nodeFound = Get-ChildItem -Path $stageDir -Filter 'node.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $nodeFound) {
    try { Remove-Item -Recurse -Force -LiteralPath $stageDir -ErrorAction SilentlyContinue } catch { }
    Die "解压后的压缩包中未找到 node.exe：$rtFile"
  }
  $targetNodeDir = Join-Path $rtRoot 'node'
  if (Test-Path -LiteralPath $targetNodeDir) { Remove-Item -Recurse -Force -LiteralPath $targetNodeDir }
  Move-Item -LiteralPath $nodeFound.Directory.FullName -Destination $targetNodeDir
  try { Remove-Item -Recurse -Force -LiteralPath $stageDir -ErrorAction SilentlyContinue } catch { }

  $privExe = Join-Path $targetNodeDir 'node.exe'
  if ((Get-NodeMajor $privExe) -lt 22) {
    Die "私有 Node 运行时启动自检失败：$privExe"
  }
  Ok "私有 Node.js 已就绪：$(& $privExe -v)（$privExe）"
  return $privExe
}

try {
  Step 1 '校验「我的云端」安全指纹并检查运行环境（Node.js 22+）'
  try {
    [AnyDoorTlsHelper]::VerifyPin($SiteUrl, $ExpectedCert)
  } catch {
    Die ("服务端安全指纹校验失败：" + $_.Exception.Message)
  }
  Ok '服务端证书指纹校验通过'
  $NodeExe = Ensure-PrivateNode22

  Step 2 '下载安装包'
  try {
    $json = Invoke-AnyDoorPinnedText -Url $BundleUrl -ExpectedFp $ExpectedCert -TimeoutSec 60
  } catch {
    Die ("下载安装包失败（网络不通或安装链接已过期）：" + $_.Exception.Message)
  }
  $bundle = $json | ConvertFrom-Json
  Ok '安装包已下载'

  Step 3 '写入程序文件'
  New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
  foreach ($f in $bundle.files) {
    $dest = Join-Path $InstallRoot ($f.path -replace '/', '\\')
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
    [IO.File]::WriteAllText($dest, $f.content, [Text.UTF8Encoding]::new($false))
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot 'setup') | Out-Null
  [IO.File]::WriteAllText((Join-Path $InstallRoot 'setup\\bundle.meta.json'), $json, [Text.UTF8Encoding]::new($false))
  $agentCfgPath = Join-Path $InstallRoot 'agent-node\\config.json'
  [IO.File]::WriteAllText($agentCfgPath, ($bundle.agentConfig | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
  try {
    $grantSelf = "$env:USERNAME" + ':(F)'
    icacls $agentCfgPath /inheritance:r /grant:r $grantSelf 'SYSTEM:(F)' | Out-Null
  } catch {
    Warn '收紧 config.json 权限失败（不影响运行）'
  }
  foreach ($d in @('inbox\\personal', 'inbox\\work', 'cache\\work', 'cache\\personal', 'logs')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot $d) | Out-Null
  }
  Ok "已写入 $($bundle.files.Count) 个文件到 $InstallRoot"

  Step 4 '检查运行依赖（ws）'
  $wsPkg = Join-Path $InstallRoot 'agent-node\\node_modules\\ws\\package.json'
  if (Test-Path -LiteralPath $wsPkg) {
    Ok '依赖已内置（免 npm install，离线可用）'
  } else {
    $npmCmd = Join-Path (Split-Path -Parent $NodeExe) 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npmCmd)) { $npmCmd = 'npm' }
    Push-Location (Join-Path $InstallRoot 'agent-node')
    try {
      $npmOut = (& $npmCmd install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com 2>&1 | Out-String)
      if ($LASTEXITCODE -ne 0) { throw "npm 退出码 $LASTEXITCODE：$npmOut" }
    } finally {
      Pop-Location
    }
    Ok '依赖就绪'
  }

  Step 5 '安装 AI 跨机工具（anydoor Skill）'
  $skillDir = Join-Path $env:USERPROFILE '.agents\\skills\\anydoor'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $skillDir) | Out-Null
  if (Test-Path -LiteralPath $skillDir) { Remove-Item -Recurse -Force -LiteralPath $skillDir }
  $oldSkillDir = Join-Path $env:USERPROFILE '.agents\\skills\\locallink'
  if (Test-Path -LiteralPath $oldSkillDir) { Remove-Item -Recurse -Force -LiteralPath $oldSkillDir -ErrorAction SilentlyContinue }
  Copy-Item -Recurse (Join-Path $InstallRoot 'skills\\anydoor') $skillDir
  foreach ($base in @((Join-Path $env:USERPROFILE '.codex\\skills'), (Join-Path $env:USERPROFILE '.claude\\skills'))) {
    New-Item -ItemType Directory -Force -Path $base | Out-Null
    $oldTarget = Join-Path $base 'locallink'
    if (Test-Path -LiteralPath $oldTarget) { Remove-Item -Recurse -Force -LiteralPath $oldTarget -ErrorAction SilentlyContinue }
    $target = Join-Path $base 'anydoor'
    if (Test-Path -LiteralPath $target) { Remove-Item -Recurse -Force -LiteralPath $target -ErrorAction SilentlyContinue }
    try { New-Item -ItemType Junction -Path $target -Target $skillDir | Out-Null } catch { }
  }
  $cliDir = Join-Path $env:USERPROFILE '.anydoor'
  $cliBinDir = Join-Path $cliDir 'bin'
  New-Item -ItemType Directory -Force -Path $cliBinDir | Out-Null
  $adCmd = "@echo off\`r\`n\`"$NodeExe\`" \`"$skillDir\\scripts\\ad.mjs\`" %*\`r\`n"
  [IO.File]::WriteAllText((Join-Path $cliBinDir 'ad.cmd'), $adCmd, [Text.Encoding]::ASCII)
  $cliCfg = Join-Path $cliDir 'config.json'
  if (-not (Test-Path -LiteralPath $cliCfg)) {
    $oldCliCfg = Join-Path $env:USERPROFILE '.locallink\\config.json'
    if (Test-Path -LiteralPath $oldCliCfg) {
      Copy-Item -LiteralPath $oldCliCfg -Destination $cliCfg
    } else {
      [IO.File]::WriteAllText($cliCfg, ($bundle.cliConfig | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
    }
  }
  Ok 'Skill 与 CLI 包装脚本已安装'

  Step 6 '启动后台服务（开机自启 · 默认仅收发）'
  $agentJs = Join-Path $InstallRoot 'agent-node\\src\\index.js'
  if (-not $SkipTask) {
    schtasks /Delete /TN $TaskName /F 2>$null | Out-Null
    $tr = '"' + $NodeExe + '" "' + $agentJs + '" --config "' + $agentCfgPath + '"'
    $stOut = (schtasks /Create /TN $TaskName /SC ONLOGON /RL LIMITED /F /TR $tr 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { Die "注册开机自启失败：$stOut" }
    schtasks /Run /TN $TaskName 2>$null | Out-Null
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
  } else {
    Ok '已跳过计划任务注册（-SkipTask）'
  }

  Write-Host "  程序目录：$InstallRoot"
  Write-Host "  运行时  ：$NodeExe"
  Write-Host "  CLI 命令：$cliBinDir\\ad.cmd doctor"
  Write-Host '  需要「允许远程执行命令」时，请在本机网页上自己打开（默认仅收发）。'
  Write-Host ''
  if (-not $SkipBrowser) {
    Start-Sleep -Seconds 2
    try { Start-Process $SiteUrl } catch { }
  }
  if (-not $NoPause) {
    Write-Host '按任意键关闭窗口…'
    try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { }
  }
  exit 0
} catch {
  Die $_.Exception.Message
}
`;
}
