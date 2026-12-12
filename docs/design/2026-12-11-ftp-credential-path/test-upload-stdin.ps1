#Requires -Version 5.1
<#
.SYNOPSIS
    Verify that piping answers into a PowerShell script works for the two interactive
    prompts in UploadPackageToFtp.ps1 (Select-Target number, overwrite Y/N).

.DESCRIPTION
    Builds a stub script that mimics the two Read-Host calls, feeds answers through a
    cmd pipe exactly the way the build bat will, and asserts what the stub received.
    ASCII only. Scratch dir defaults to <repo>\tmp\upload-stdin-test.
#>
[CmdletBinding()]
param([string]$WorkDir)

$ErrorActionPreference = 'Stop'
$script:Pass = 0
$script:Fail = 0

function Check([string]$name, [bool]$ok, [string]$detail) {
    if ($ok) { $script:Pass++; Write-Host ("[PASS] {0}" -f $name) -ForegroundColor Green }
    else { $script:Fail++; Write-Host ("[FAIL] {0}" -f $name) -ForegroundColor Red; if ($detail) { Write-Host ("       {0}" -f $detail) -ForegroundColor DarkYellow } }
}

if (-not $WorkDir) {
    $probe = $PSScriptRoot
    $repoRoot = $null
    while ($probe) {
        if (Test-Path -LiteralPath (Join-Path $probe '.git')) { $repoRoot = $probe; break }
        $parent = Split-Path -Parent $probe
        if ($parent -eq $probe) { break }
        $probe = $parent
    }
    if ($repoRoot) { $WorkDir = Join-Path $repoRoot 'tmp\upload-stdin-test' }
    else { $WorkDir = Join-Path $PSScriptRoot 'tmp-test-stdin' }
}
if (Test-Path -LiteralPath $WorkDir) { Remove-Item -LiteralPath $WorkDir -Recurse -Force }
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
Write-Host ("WorkDir: {0}`n" -f $WorkDir)

# ---------- stub that mimics the two prompts ----------
$stub = Join-Path $WorkDir 'StubUpload.ps1'
$stubSource = @'
param([string]$LocalFilePath = "")
$ErrorActionPreference = "Stop"
# mimics Select-Target
Write-Host "A. Add target"
Write-Host "E. Edit target"
Write-Host "S. Skip upload"
$choice = Read-Host "Input target number or option"
Write-Host ("GOT_TARGET=[{0}]" -f $choice)
# mimics the overwrite confirmation (only asked when the remote file exists)
Write-Host "[WARN] Remote file already exists"
$ow = Read-Host "Overwrite remote file? [Y/N]"
Write-Host ("GOT_OVERWRITE=[{0}]" -f $ow)
Write-Host "[STEP] upload done"
'@
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($stub, $stubSource, $utf8)

# ---------- runner bat, exactly the shape the build bat will use ----------
$runner = Join-Path $WorkDir 'run-answers.cmd'
$runnerSource = @'
@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
set "FTP_OVERWRITE=%~1"
if "%FTP_OVERWRITE%"=="" set "FTP_OVERWRITE=N"
set "ANSWERS=%TEMP%\LiCA500_ftp_answers_%RANDOM%_%RANDOM%.tmp"
> "!ANSWERS!" (
    echo 1
    echo !FTP_OVERWRITE!
)
powershell -NoProfile -ExecutionPolicy Bypass -File .\StubUpload.ps1 -LocalFilePath "pkg.exe" < "!ANSWERS!"
echo RC=!ERRORLEVEL!
del "!ANSWERS!" >nul 2>&1
'@
[System.IO.File]::WriteAllText($runner, $runnerSource, (New-Object System.Text.ASCIIEncoding))

# ---------- case 1: overwrite N ----------
$outN = & cmd.exe /c ('"' + $runner + '" N') *>&1 | Out-String
Check 'target number reaches the script' ($outN -match 'GOT_TARGET=\[1\]') $outN
Check 'overwrite answer N reaches the script' ($outN -match 'GOT_OVERWRITE=\[N\]') $outN
Check 'exit code propagated' ($outN -match 'RC=0') $outN

# ---------- case 2: overwrite Y ----------
$outY = & cmd.exe /c ('"' + $runner + '" Y') *>&1 | Out-String
Check 'overwrite answer Y reaches the script' ($outY -match 'GOT_OVERWRITE=\[Y\]') $outY

# ---------- case 3: no answers at all must not hang forever ----------
$outEmpty = & cmd.exe /c ('echo. | powershell -NoProfile -ExecutionPolicy Bypass -File "' + $stub + '" ') *>&1 | Out-String
Check 'closed stdin does not crash the script' ($outEmpty -match 'GOT_TARGET=') $outEmpty

# ==========================================================
# Section 2: bat patch mechanics on a synthetic target
# ==========================================================
Write-Host "`n=== Section 2: bat patch mechanics ===" -ForegroundColor Cyan

$applyBat = Join-Path $PSScriptRoot 'apply-upload-stdin.ps1'
if (-not (Test-Path -LiteralPath $applyBat)) { throw "Missing $applyBat" }

$fakeBat = Join-Path $WorkDir 'ChemClin.LICA500.Package.Build.bat'
$fakeBatSource = @'
@echo off
setlocal enabledelayedexpansion
set "MODE=%~1"
echo [STEP] Packaging mode: %MODE%
set "DO_UPLOAD=0"
if "%AUTOBUILD%"=="1" (
    if "%LICA500_UPLOAD_FTP%"=="1" set "DO_UPLOAD=1"
)
if "!DO_UPLOAD!"=="0" (
    echo [STEP] FTP upload skipped.
    exit /b 0
)

echo [STEP] Upload package to FTP
echo [CMD] powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!"
powershell -NoProfile -ExecutionPolicy Bypass -File .\UploadPackageToFtp.ps1 -LocalFilePath "!PACKAGE_FILE!"
set "RC=!ERRORLEVEL!"
if not "!RC!"=="0" (
    echo [ERROR] FTP upload failed. ErrorLevel=!RC!
    exit /b !RC!
)
echo [DONE] FTP upload step completed.
'@
$ascii = New-Object System.Text.ASCIIEncoding
[System.IO.File]::WriteAllText($fakeBat, ($fakeBatSource -replace "`r`n", "`n"), $ascii)
$batHashBefore = (Get-FileHash -LiteralPath $fakeBat -Algorithm SHA256).Hash

$dryOut = & $applyBat -Target $fakeBat -DryRun *>&1 | Out-String
Check 'bat dry run leaves file unchanged' ((Get-FileHash -LiteralPath $fakeBat -Algorithm SHA256).Hash -eq $batHashBefore) ''
Check 'bat dry run reports the preview' ($dryOut -match 'FTP_ANSWERS') ''

$batOut = & $applyBat -Target $fakeBat *>&1 | Out-String
$batText = Get-Content -Raw -LiteralPath $fakeBat
Check 'bat patch reports encoding check passed' ($batOut -match 'Encoding check passed') $batOut
Check 'answer file block injected' ($batText -match 'LiCA500_ftp_answers_') ''
Check 'stdin redirect applied' ($batText -match 'UploadPackageToFtp\.ps1 -LocalFilePath "!PACKAGE_FILE!" < "!FTP_ANSWERS!"') ''
Check 'overwrite env switch present' ($batText -match 'LICA500_FTP_OVERWRITE') ''
Check 'answers file cleaned up' ($batText -match 'del "!FTP_ANSWERS!"') ''
Check 'existing lines untouched' ($batText -match 'if "!DO_UPLOAD!"=="0"') ''
Check 'error branch preserved' ($batText -match 'FTP upload failed\. ErrorLevel=') ''
Check 'bat is still pure ASCII' ((([System.Text.Encoding]::UTF8.GetBytes($batText)) | Where-Object { $_ -gt 127 }).Count -eq 0) ''
Check 'bat still uses LF endings' (-not ($batText -match "`r`n")) ''
Check 'bat backup created' (Test-Path -LiteralPath ($fakeBat + '.ftpstdin.bak')) ''

$againOut = & $applyBat -Target $fakeBat *>&1 | Out-String
Check 'bat second run is a no-op' ($againOut -match 'Nothing changed') $againOut

& $applyBat -Target $fakeBat -Rollback *>&1 | Out-Null
Check 'bat rollback restores original bytes' ((Get-FileHash -LiteralPath $fakeBat -Algorithm SHA256).Hash -eq $batHashBefore) ''

$mismatch = Join-Path $WorkDir 'Mismatch.bat'
[System.IO.File]::WriteAllText($mismatch, "@echo off`necho nothing to patch`n", $ascii)
$badOut = & $applyBat -Target $mismatch *>&1 | Out-String
Check 'bat patch refuses when block is absent' ($badOut -match 'expected exactly 1') $badOut

Write-Host ''
Write-Host ('Result: {0} passed, {1} failed' -f $script:Pass, $script:Fail) -ForegroundColor Cyan
if ($script:Fail -gt 0) { exit 1 }
Remove-Item -LiteralPath $WorkDir -Recurse -Force
Write-Host 'Scratch directory removed.'
exit 0
