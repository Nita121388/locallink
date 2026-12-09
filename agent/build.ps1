$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    throw "未找到 .NET Framework 编译器: $csc"
}

$binDir = Join-Path $root "bin"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$outExe = Join-Path $binDir "AnyDoorAgent.exe"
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

Write-Host "[build] Compiling AnyDoorAgent.exe..."
& $csc @args
if ($LASTEXITCODE -ne 0) {
    throw "csc 编译失败，退出码: $LASTEXITCODE"
}
Write-Host "[build] OK -> $outExe"

# 自更新清单（2026-12-09）：服务端 /agent/manifest 直接读它，
# 被控端连上后按版本号比较，比自己新才下载替换。服务器是 Linux，无法解析 exe 的 PE 版本资源，
# 所以版本号在构建时就写进 JSON。
$fileVersion = (Get-Item $outExe).VersionInfo.FileVersion
$exeBytes = [IO.File]::ReadAllBytes($outExe)
$sha = [Security.Cryptography.SHA256]::Create()
$shaHex = -join ($sha.ComputeHash($exeBytes) | ForEach-Object { $_.ToString('x2') })
$manifest = [ordered]@{
    version = $fileVersion
    sha256  = $shaHex
    size    = $exeBytes.Length
    builtAt = (Get-Item $outExe).LastWriteTimeUtc.ToString('o')
    platform = 'win-x64'
}
$manifestPath = Join-Path $binDir 'agent-manifest.json'
# 注意：必须写**无 BOM** 的 UTF-8。PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM，
# 服务端 JSON.parse 会因此报 "Unexpected token"，自更新直接失效。
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
Write-Host "[build] manifest -> $manifestPath (version $fileVersion, sha256 $($shaHex.Substring(0,16))...)"
