#Requires -Version 5.1
<#
.SYNOPSIS
    Make the FTP upload step non-interactive in ChemClin.LICA500.Package.Build.bat.

.DESCRIPTION
    UploadPackageToFtp.ps1 asks two questions on the console:
      "Input target number or option"   -> answer 1 (the only configured target)
      "Overwrite remote file? [Y/N]"    -> driven by LICA500_FTP_OVERWRITE
    This patch feeds both through a temporary answer file, using the same stdin
    redirection technique already used for GetSVN.ps1.

    Manual double-click behavior is unchanged: the patch only rewrites the upload call,
    and the answers file is used in both modes (a human no longer has to type them,
    which is also what you want when running it by hand on the build machine).

    ASCII only. Dry run, backup and rollback included.

.PARAMETER Target
    Path to ChemClin.LICA500.Package.Build.bat. Default: .\ChemClin.LICA500.Package.Build.bat

.PARAMETER DryRun
    Show the planned diff without writing.

.PARAMETER Rollback
    Restore the backup created by the previous run.
#>
[CmdletBinding()]
param(
    [string]$Target = (Join-Path (Get-Location) 'ChemClin.LICA500.Package.Build.bat'),
    [switch]$DryRun,
    [switch]$Rollback
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$m) { Write-Host "[STEP] $m" }
function Write-Ok([string]$m)   { Write-Host "[ OK ] $m" -ForegroundColor Green }
function Write-Warn([string]$m) { Write-Host "[WARN] $m" -ForegroundColor Yellow }
function Write-Err([string]$m)  { Write-Host "[FAIL] $m" -ForegroundColor Red }

$OldBlock = @'
echo [STEP] Upload package to FTP
echo [CMD] powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!"
powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!"
set "RC=!ERRORLEVEL!"
'@

$NewBlock = @'
echo [STEP] Upload package to FTP
set "FTP_OVERWRITE=N"
if /I "%LICA500_FTP_OVERWRITE%"=="1" set "FTP_OVERWRITE=Y"
set "FTP_ANSWERS=%TEMP%\LiCA500_ftp_answers_%RANDOM%_%RANDOM%.tmp"
> "!FTP_ANSWERS!" (
    echo 1
    echo !FTP_OVERWRITE!
)
echo [CMD] powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!" (stdin: target 1, overwrite !FTP_OVERWRITE!)
powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!" < "!FTP_ANSWERS!"
set "RC=!ERRORLEVEL!"
del "!FTP_ANSWERS!" >nul 2>&1
'@

# normalize to LF (the build bat is LF-only) and drop the leading newline of the here-string
$OldBlock = ($OldBlock -replace "`r`n", "`n").TrimStart("`n")
$NewBlock = ($NewBlock -replace "`r`n", "`n").TrimStart("`n")

function Read-TextWithEncoding([string]$path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    $text = if ($hasBom) { [System.Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3) }
            else { [System.Text.Encoding]::UTF8.GetString($bytes) }
    [pscustomobject]@{ Text = $text; HasBom = $hasBom }
}

function Write-TextWithEncoding([string]$path, [string]$text, [bool]$withBom) {
    $enc = New-Object System.Text.UTF8Encoding($withBom)
    [System.IO.File]::WriteAllText($path, $text, $enc)
}

function Get-BackupPath([string]$path) {
    return (Join-Path (Split-Path -Parent $path) ((Split-Path -Leaf $path) + '.ftpstdin.bak'))
}

if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) {
    Write-Err "Target not found: $Target"
    Write-Host "       Run inside deploy\, or pass -Target <path>."
    exit 1
}

if ($Rollback) {
    $bak = Get-BackupPath $Target
    if (-not (Test-Path -LiteralPath $bak -PathType Leaf)) { Write-Err "No backup found: $bak"; exit 1 }
    Copy-Item -LiteralPath $bak -Destination $Target -Force
    Write-Ok "Rolled back from: $bak"
    exit 0
}

$read = Read-TextWithEncoding $Target
$text = $read.Text
Write-Step ("Target: {0} ({1} bytes, BOM={2})" -f $Target, $text.Length, $read.HasBom)

if ($text -match 'FTP_ANSWERS') {
    Write-Warn 'Nothing changed - upload step already uses an answer file.'
    exit 0
}

$count = ([regex]::Matches($text, [regex]::Escape($OldBlock))).Count
if ($count -ne 1) {
    Write-Err ("Upload block matched {0} times, expected exactly 1." -f $count)
    Write-Host '       The bat may have been edited. Inspect the upload section manually:'
    Write-Host '       findstr /n "Upload package to FTP" ChemClin.LICA500.Package.Build.bat'
    exit 1
}

$updated = $text.Replace($OldBlock, $NewBlock)

Write-Step 'Preview:'
foreach ($line in $OldBlock -split "`n") { Write-Host ("  - {0}" -f $line) -ForegroundColor Red }
foreach ($line in $NewBlock -split "`n") { Write-Host ("  + {0}" -f $line) -ForegroundColor Green }

if ($DryRun) { Write-Warn 'DryRun: no file written.'; exit 0 }

$bytes = [System.Text.Encoding]::UTF8.GetBytes($updated)
$nonAscii = ($bytes | Where-Object { $_ -gt 127 }).Count
if ($nonAscii -gt 0) { Write-Err "Result would contain $nonAscii non-ASCII bytes. Aborted."; exit 1 }
Write-Ok 'Encoding check passed (ASCII only).'

$bak = Get-BackupPath $Target
Copy-Item -LiteralPath $Target -Destination $bak -Force
Write-Step "Backup: $bak"

Write-TextWithEncoding $Target $updated $read.HasBom
Write-Ok "Patched: $Target"
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  svn diff ChemClin.LICA500.Package.Build.bat'
Write-Host '  powershell -File apply-upload-stdin.ps1 -Rollback'
