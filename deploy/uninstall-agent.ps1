param(
    [string]$BaseDir = "%LOCALAPPDATA%\AnyDoor",
    [string]$ServiceName = "AnyDoorAgent",
    [switch]$NoPause
)
$ErrorActionPreference = "Continue"
$BaseDir = [Environment]::ExpandEnvironmentVariables($BaseDir).Trim().TrimEnd('\')

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-BaseDir", "`"$BaseDir`"", "-ServiceName", "`"$ServiceName`"")
    if ($NoPause) { $argList += "-NoPause" }
    Start-Process powershell -Verb RunAs -ArgumentList $argList
    exit 0
}

Write-Host "正在停止并移除服务 $ServiceName ..."
sc.exe stop $ServiceName | Out-Null
Start-Sleep -Seconds 2
sc.exe delete $ServiceName | Out-Null
Write-Host "服务已卸载。为保护已传输文件，未删除目录 $BaseDir（如需彻底清理请手动删除）。" -ForegroundColor Green
if (-not $NoPause) {
    Write-Host ""
    Read-Host "按回车键关闭窗口" | Out-Null
}
