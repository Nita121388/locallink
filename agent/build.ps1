$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    throw "未找到 .NET Framework 编译器: $csc"
}

$binDir = Join-Path $root "bin"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$outExe = Join-Path $binDir "LocalLinkAgent.exe"
$srcFiles = Get-ChildItem -Path (Join-Path $root "src") -Filter "*.cs" | ForEach-Object { $_.FullName }

$args = @(
    "/nologo",
    "/target:exe",
    "/platform:anycpu",
    "/optimize+",
    "/utf8output",
    "/out:$outExe",
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.ServiceProcess.dll",
    "/r:System.Web.Extensions.dll",
    "/r:System.Net.Http.dll"
) + $srcFiles

Write-Host "[build] Compiling LocalLinkAgent.exe..."
& $csc @args
if ($LASTEXITCODE -ne 0) {
    throw "csc 编译失败，退出码: $LASTEXITCODE"
}
Write-Host "[build] OK -> $outExe"
