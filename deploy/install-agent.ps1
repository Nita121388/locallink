# 傻瓜式安装脚本：支持直接双击配套的“一键安装.bat”，自动提权、全程落盘日志、失败自动复制诊断信息到剪贴板
param(
    [string]$BaseDir = "%LOCALAPPDATA%\AnyDoor",
    [string]$ServiceName = "AnyDoorAgent",
    [switch]$NoPause
)
$ErrorActionPreference = "Stop"
$BaseDir = [Environment]::ExpandEnvironmentVariables($BaseDir).Trim().TrimEnd('\')

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "正在请求管理员权限（UAC）..." -ForegroundColor Cyan
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-BaseDir", "`"$BaseDir`"", "-ServiceName", "`"$ServiceName`"")
    if ($NoPause) { $argList += "-NoPause" }
    Start-Process powershell -Verb RunAs -ArgumentList $argList -Wait
    exit $LASTEXITCODE
}

$script:DiagLines = New-Object System.Collections.Generic.List[string]
function Write-Diag([string]$msg, [string]$color = "Gray") {
    $line = ("{0} {1}" -f (Get-Date -Format "HH:mm:ss"), $msg)
    $script:DiagLines.Add($line) | Out-Null
    Write-Host $msg -ForegroundColor $color
}

function Export-Diagnostic([string]$logsDir, [string]$reason) {
    $diagPath = Join-Path $env:TEMP "locallink-install-diag.txt"
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine("===== LocalLink 安装/上线诊断报告 =====")
    [void]$sb.AppendLine("时间: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
    [void]$sb.AppendLine("机器: $env:COMPUTERNAME  用户: $env:USERNAME  管理员: True")
    [void]$sb.AppendLine("系统: $([Environment]::OSVersion.VersionString)  PS: $($PSVersionTable.PSVersion)")
    [void]$sb.AppendLine("目录: $BaseDir")
    [void]$sb.AppendLine("结果: $reason")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("--- 执行步骤日志 ---")
    foreach ($l in $script:DiagLines) { [void]$sb.AppendLine($l) }
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("--- 服务状态 (sc query) ---")
    try {
        $scOut = (sc.exe query $ServiceName 2>&1 | Out-String).Trim()
        [void]$sb.AppendLine($scOut)
    } catch {
        [void]$sb.AppendLine("sc query 失败: $($_.Exception.Message)")
    }
    $todayLog = Join-Path $logsDir ("agent-" + (Get-Date -Format "yyyy-MM-dd") + ".log")
    if (Test-Path $todayLog) {
        [void]$sb.AppendLine("")
        [void]$sb.AppendLine("--- Agent 日志 ($todayLog 最后 30 行) ---")
        $tail = (Get-Content -Path $todayLog -Tail 30 -Encoding UTF8 -ErrorAction SilentlyContinue) -join "`r`n"
        [void]$sb.AppendLine($tail)
    }
    $fatalLog = Join-Path $logsDir "service-fatal.log"
    if (Test-Path $fatalLog) {
        [void]$sb.AppendLine("")
        [void]$sb.AppendLine("--- 服务崩溃日志 ($fatalLog) ---")
        [void]$sb.AppendLine((Get-Content -Path $fatalLog -Tail 20 -Encoding UTF8 -ErrorAction SilentlyContinue) -join "`r`n")
    }
    $report = $sb.ToString()
    [IO.File]::WriteAllText($diagPath, $report, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path $logsDir) {
        try { [IO.File]::WriteAllText((Join-Path $logsDir "install-last-diag.txt"), $report, (New-Object System.Text.UTF8Encoding($false))) } catch {}
    }
    # 离线包场景：若能从 config.json 读到服务端地址且内网可达，顺手自动回传诊断报告（失败不影响原错误）
    $uploadedId = $null
    try {
        $cfgProbe = Join-Path $PSScriptRoot "config.json"
        if (-not (Test-Path $cfgProbe)) { $cfgProbe = Join-Path $BaseDir "agent\config.json" }
        if (Test-Path $cfgProbe) {
            $cObj = (Get-Content -Path $cfgProbe -Raw -Encoding UTF8) | ConvertFrom-Json
            $wss = if ($cObj.serverWssUrl) { [string]$cObj.serverWssUrl } elseif ($cObj.baseUrl) { [string]$cObj.baseUrl } else { "" }
            if ($wss) {
                $baseHttp = ($wss -replace '^wss://','https://' -replace '^ws://','http://' -replace '/agent/?$','').TrimEnd('/')
                $qs = "source=offline-win&hostname=" + [Uri]::EscapeDataString($env:COMPUTERNAME) + "&platform=windows&stage=install&reason=" + [Uri]::EscapeDataString($reason.Substring(0, [Math]::Min(200, $reason.Length)))
                $diagUrl = "$baseHttp/api/diag/report?$qs"
                $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
                if ($curlCmd) {
                    $respText = (& curl.exe --silent --show-error --insecure --ssl-no-revoke --max-time 10 -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary ('@' + $diagPath) $diagUrl 2>$null | Out-String).Trim()
                    if ($respText) {
                        $j = $respText | ConvertFrom-Json
                        if ($j -and $j.ok -and $j.id) { $uploadedId = [string]$j.id }
                    }
                }
            }
        }
    } catch {}
    if ($uploadedId) {
        Write-Host ""
        Write-Host "-----------------------------------------" -ForegroundColor Green
        Write-Host "已自动上传诊断报告到服务端（编号: $uploadedId）" -ForegroundColor Green
        Write-Host "排查命令: ad.mjs diags $uploadedId" -ForegroundColor Green
        Write-Host "-----------------------------------------" -ForegroundColor Green
    }
    try {
        $report | clip.exe
        Write-Host ""
        Write-Host "-----------------------------------------" -ForegroundColor Yellow
        Write-Host "已自动将完整诊断日志复制到剪贴板，并保存到:" -ForegroundColor Yellow
        Write-Host "  $diagPath" -ForegroundColor Yellow
        if (-not $uploadedId) {
            Write-Host "请直接 Ctrl+V 粘贴发给 Agent 诊断！" -ForegroundColor Yellow
        }
        Write-Host "-----------------------------------------" -ForegroundColor Yellow
    } catch {
        Write-Host "诊断报告已保存到: $diagPath" -ForegroundColor Yellow
    }
}

function Pause-Exit([int]$code) {
    if (-not $NoPause) {
        Write-Host ""
        Read-Host "按回车键关闭窗口" | Out-Null
    }
    exit $code
}

$logsDir = Join-Path $BaseDir "logs"

try {
    $localExe = Join-Path $PSScriptRoot "AnyDoorAgent.exe"
    $localCfg = Join-Path $PSScriptRoot "config.json"
    $srcBin = if (Test-Path $localExe) { $localExe } else { Join-Path $PSScriptRoot "..\agent\bin\AnyDoorAgent.exe" }
    $srcCfg = if (Test-Path $localCfg) { $localCfg } else { Join-Path $PSScriptRoot "..\agent\config.json" }

    if (-not (Test-Path $srcBin)) { throw "未找到 AnyDoorAgent.exe（查找路径: $srcBin）" }
    if (-not (Test-Path $srcCfg)) { throw "未找到 config.json（查找路径: $srcCfg）" }

    $agentDir   = Join-Path $BaseDir "agent"
    $inboxDir   = Join-Path $BaseDir "inbox"
    $scriptsDir = Join-Path $BaseDir "scripts"

    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host "  LocalLink 被控端一键安装" -ForegroundColor Cyan
    Write-Host "  安装目录: $BaseDir" -ForegroundColor Cyan
    Write-Host "=========================================" -ForegroundColor Cyan

    Write-Diag "[0/6] 检查 .NET Framework 运行环境（需要 >= 4.7.2）..." "White"
    $ndpRelease = 0
    try {
        $ndpKey = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release -ErrorAction Stop
        $ndpRelease = [int]$ndpKey.Release
    } catch {
        $ndpRelease = 0
    }
    if ($ndpRelease -lt 461808) {
        $localDotNet = Join-Path $PSScriptRoot "ndp48-x86-x64-allos-enu.exe"
        if (Test-Path -LiteralPath $localDotNet) {
            Write-Diag "检测到 .NET Framework 版本不足（Release=$ndpRelease），正在使用同目录离线包安装 .NET 4.8..." "Yellow"
            $dnProc = Start-Process -FilePath $localDotNet -ArgumentList '/q /norestart' -Wait -PassThru
            if ($dnProc.ExitCode -eq 3010) {
                Write-Diag ".NET Framework 4.8 已安装，系统要求重启后生效。请重启电脑后再次运行本安装程序。" "Yellow"
                Export-Diagnostic $logsDir "已安装 .NET Framework 4.8，需重启电脑后重跑安装（退出码 3010）"
                Pause-Exit 2
            } elseif ($dnProc.ExitCode -ne 0) {
                throw ".NET Framework 4.8 离线包安装失败（退出码 $($dnProc.ExitCode)）"
            }
            Write-Diag ".NET Framework 4.8 安装完成！" "Green"
        } else {
            Write-Diag "本机 .NET Framework 版本过低（Release=$ndpRelease，需要 >= 4.7.2 / 461808）" "Red"
            Export-Diagnostic $logsDir "缺少 .NET Framework 4.7.2+（当前 Release=$ndpRelease），请先安装 .NET Framework 4.8 离线包（ndp48-x86-x64-allos-enu.exe）后重跑"
            Pause-Exit 2
        }
    } else {
        Write-Diag "  .NET Framework 就绪（Release=$ndpRelease）" "DarkGray"
    }

    Write-Diag "[1/6] 准备目录 $BaseDir..." "White"
    New-Item -ItemType Directory -Force -Path $agentDir, $inboxDir, $scriptsDir, $logsDir | Out-Null

    Write-Diag "[2/6] 停止旧服务（如有）..." "White"
    # ---- 升级兼容：清理旧服务名 LocalLinkAgent（2026-12-08 改名）----
    # 不清理的话，同一台机器会同时存在两个服务、两个进程抢同一个 config / 同一个 deviceId。
    $legacyService = "LocalLinkAgent"
    if ($ServiceName -ne $legacyService) {
        $q = (sc.exe query $legacyService 2>&1 | Out-String)
        if ($q -match "SERVICE_NAME") {
            Write-Host "  [i] 检测到旧服务 $legacyService，先停止并删除..." "Yellow"
            sc.exe stop $legacyService 2>&1 | Out-Null
            for ($i = 0; $i -lt 15; $i++) {
                $q2 = (sc.exe query $legacyService 2>&1 | Out-String)
                if ($q2 -notmatch "RUNNING") { break }
                Start-Sleep -Milliseconds 1000
            }
            sc.exe delete $legacyService 2>&1 | Out-Null
            Start-Sleep -Milliseconds 800
            Write-Host "  [i] 旧服务已清理" "DarkGray"
        }
    }
    # 清理可能残留的旧防火墙规则
    try { Remove-NetFirewallRule -DisplayName "*LocalLink*" -ErrorAction SilentlyContinue } catch {}

    sc.exe stop $ServiceName 2>&1 | Out-Null
    Start-Sleep -Seconds 1

    Write-Diag "[3/6] 部署程序与配置..." "White"
    $dstExe = Join-Path $agentDir "AnyDoorAgent.exe"
    $dstCfg = Join-Path $agentDir "config.json"
    Copy-Item -Force $srcBin $dstExe
    $cfgObj = (Get-Content -Path $srcCfg -Raw -Encoding UTF8) | ConvertFrom-Json
    $cfgObj.inboxDir = $inboxDir
    $cfgObj.logsDir = $logsDir
    $cfgObj.allowedRoots = @($inboxDir, $scriptsDir)
    [IO.File]::WriteAllText($dstCfg, ($cfgObj | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))

    Write-Diag "[4/6] 收紧 config.json 权限（仅 SYSTEM 与 Administrators 可读）..." "White"
    $aclOut = (icacls $dstCfg /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "icacls 失败: $aclOut" }

    Write-Diag "[5/6] 关闭接通电源自动休眠（保留 15 分钟息屏）..." "White"
    powercfg /change standby-timeout-ac 0 2>&1 | Out-Null
    powercfg /change monitor-timeout-ac 15 2>&1 | Out-Null

    Write-Diag "[6/6] 注册开机自启与崩溃恢复服务..." "White"
    sc.exe delete $ServiceName 2>&1 | Out-Null
    Start-Sleep -Milliseconds 600

    $binPath = "`"$dstExe`" --config `"$dstCfg`""
    $scCreate = (sc.exe create $ServiceName binPath= $binPath start= auto DisplayName= "AnyDoor Device Agent" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "sc create 失败 ($LASTEXITCODE): $scCreate" }
    sc.exe description $ServiceName "AnyDoor 内网出站自连通道被控端服务" 2>&1 | Out-Null
    sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 2>&1 | Out-Null
    $scStart = (sc.exe start $ServiceName 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "sc start 失败 ($LASTEXITCODE): $scStart" }

    Write-Diag "等待与中心服务器实时握手（最多 15 秒）..." "Yellow"
    $todayLog = Join-Path $logsDir ("agent-" + (Get-Date -Format "yyyy-MM-dd") + ".log")
    $online = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Path $todayLog) {
            $tail = Get-Content -Path $todayLog -Tail 25 -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($tail -match "握手成功") {
                $online = $true
                break
            }
        }
    }

    if ($online) {
        Write-Diag "握手成功！设备已在线。" "Green"
        Write-Host ""
        Write-Host "=========================================" -ForegroundColor Green
        Write-Host "  安装并上线成功！现在可在浏览器中看到本机" -ForegroundColor Green
        Write-Host "  默认收件箱: $inboxDir" -ForegroundColor Green
        Write-Host "=========================================" -ForegroundColor Green
        Pause-Exit 0
    } else {
        Write-Diag "15 秒内未检测到握手成功日志，输出当前日志排查..." "Yellow"
        if (Test-Path $todayLog) {
            Get-Content -Path $todayLog -Tail 15 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkYellow }
        }
        Export-Diagnostic $logsDir "服务已启动，但 15 秒内未完成在线握手"
        Pause-Exit 1
    }
}
catch {
    Write-Diag "[安装失败] $($_.Exception.Message)" "Red"
    Export-Diagnostic $logsDir ("安装异常: " + $_.Exception.Message)
    Pause-Exit 1
}
