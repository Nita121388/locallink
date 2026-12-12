#Requires -Version 5.1
<#
.SYNOPSIS
    Local simulation tests for the FTP credential path patch. No company environment needed.

.DESCRIPTION
    Section 1 - resolve logic: exercises the new Get-CredentialStorePath against 3 situations.
    Section 2 - patch mechanics: builds a synthetic UploadPackageToFtp.ps1, applies the patch,
                verifies the function was replaced, other functions untouched, syntax valid,
                and rollback restores the file byte for byte.

    ASCII only. Temporary files go to <repo>\tmp\credpath-test (never the system temp folder).

.PARAMETER WorkDir
    Scratch directory. Default: <repo>\tmp\credpath-test when a .git folder is found upward,
    otherwise <this script's folder>\tmp-test.
#>
[CmdletBinding()]
param([string]$WorkDir)

$ErrorActionPreference = 'Stop'
$script:Pass = 0
$script:Fail = 0

function Check([string]$name, [bool]$ok, [string]$detail) {
    if ($ok) {
        $script:Pass++
        Write-Host ("[PASS] {0}" -f $name) -ForegroundColor Green
    } else {
        $script:Fail++
        Write-Host ("[FAIL] {0}" -f $name) -ForegroundColor Red
        if ($detail) { Write-Host ("       {0}" -f $detail) -ForegroundColor DarkYellow }
    }
}

# ---------- resolve work dir ----------
if (-not $WorkDir) {
    $probe = $PSScriptRoot
    $repoRoot = $null
    while ($probe) {
        if (Test-Path -LiteralPath (Join-Path $probe '.git')) { $repoRoot = $probe; break }
        $parent = Split-Path -Parent $probe
        if ($parent -eq $probe) { break }
        $probe = $parent
    }
    if ($repoRoot) { $WorkDir = Join-Path $repoRoot 'tmp\credpath-test' }
    else { $WorkDir = Join-Path $PSScriptRoot 'tmp-test' }
}

if (Test-Path -LiteralPath $WorkDir) { Remove-Item -LiteralPath $WorkDir -Recurse -Force }
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
Write-Host ("WorkDir: {0}`n" -f $WorkDir)

$newFuncFile = Join-Path $PSScriptRoot 'Get-CredentialStorePath.new.ps1'
$applyScript = Join-Path $PSScriptRoot 'apply-credential-path.ps1'
if (-not (Test-Path -LiteralPath $newFuncFile)) { throw "Missing $newFuncFile" }
if (-not (Test-Path -LiteralPath $applyScript)) { throw "Missing $applyScript" }

# ==========================================================
# Section 1: resolve logic
# ==========================================================
Write-Host '=== Section 1: credential path resolution ===' -ForegroundColor Cyan

$fixedDir   = Join-Path $WorkDir 'admin-profile\LiCA500'
$fixedFile  = Join-Path $fixedDir 'FtpCredentials.json'
$appDataDir = Join-Path $WorkDir 'systemprofile\AppData\Roaming'
$origAppData = $env:APPDATA

try {
    # Load the new function, redirecting the hardcoded path into the sandbox.
    $src = Get-Content -Raw -LiteralPath $newFuncFile
    # point the hardcoded path at the sandbox so the real admin profile is never touched
    $srcSandbox = $src -replace [regex]::Escape('C:\Users\Administrator\AppData\Roaming\LiCA500\FtpCredentials.json'), $fixedFile
    Invoke-Expression $srcSandbox

    # --- case 1: fixed file present ---
    New-Item -ItemType Directory -Path $fixedDir -Force | Out-Null
    Set-Content -LiteralPath $fixedFile -Value '{"Targets":[]}' -Encoding ASCII
    $env:APPDATA = $appDataDir
    $got = Get-CredentialStorePath
    Check 'case1 fixed file present -> returns fixed path' ($got -eq $fixedFile) "got: $got"

    # --- case 2: fixed absent, %APPDATA% has the file ---
    Remove-Item -LiteralPath $fixedFile -Force
    $appDataLl = Join-Path $appDataDir 'LiCA500'
    New-Item -ItemType Directory -Path $appDataLl -Force | Out-Null
    $appDataFile = Join-Path $appDataLl 'FtpCredentials.json'
    Set-Content -LiteralPath $appDataFile -Value '{"Targets":[]}' -Encoding ASCII
    $got = Get-CredentialStorePath
    Check 'case2 fixed absent -> falls back to %APPDATA% file' ($got -eq $appDataFile) "got: $got"

    # --- case 3: both absent -> creates folder and returns path ---
    Remove-Item -LiteralPath $appDataFile -Force
    Remove-Item -LiteralPath $appDataLl -Recurse -Force
    $got = Get-CredentialStorePath
    $dirCreated = Test-Path -LiteralPath $appDataLl -PathType Container
    Check 'case3 nothing present -> returns %APPDATA% path' ($got -eq $appDataFile) "got: $got"
    Check 'case3 folder was created' $dirCreated "dir: $appDataLl"

    # --- case 4: fixed present again, folder path wins over %APPDATA% ---
    New-Item -ItemType Directory -Path $fixedDir -Force | Out-Null
    Set-Content -LiteralPath $fixedFile -Value '{"Targets":[]}' -Encoding ASCII
    $appDataFile2 = Join-Path $appDataLl 'FtpCredentials.json'
    Set-Content -LiteralPath $appDataFile2 -Value '{"Targets":[]}' -Encoding ASCII
    $got = Get-CredentialStorePath
    Check 'case4 both present -> fixed path has priority' ($got -eq $fixedFile) "got: $got"
}
finally {
    $env:APPDATA = $origAppData
}

# ==========================================================
# Section 2: patch mechanics on a synthetic file
# ==========================================================
Write-Host "`n=== Section 2: patch mechanics (synthetic target) ===" -ForegroundColor Cyan

$fakeDir = Join-Path $WorkDir 'deploy'
New-Item -ItemType Directory -Path $fakeDir -Force | Out-Null
$fake = Join-Path $fakeDir 'UploadPackageToFtp.ps1'

$fakeSource = @'
#Requires -Version 5.1
param(
    [Parameter(Mandatory=$true)]
    [string]$LocalFilePath,
    [string]$ConfigPath = ""
)

$ErrorActionPreference = "Stop"

function Get-CredentialStorePath {
    $dir = Join-Path $env:APPDATA "LiCA500"
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        New-Item -Path $dir -ItemType Directory | Out-Null
    }
    return Join-Path $dir "FtpCredentials.json"
}

function Get-FtpCredential {
    param([object]$Target)
    $path = Get-CredentialStorePath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "credential store missing: $path"
    }
    return $path
}

function Save-Config {
    param([object]$Config, [string]$Path)
    $json = $Config | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText($Path, $json, [System.Text.Encoding]::UTF8)
}

Write-Host "fake script end"
'@

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($fake, $fakeSource, $utf8NoBom)
$bytesBefore = [System.IO.File]::ReadAllBytes($fake)
$hashBefore = (Get-FileHash -LiteralPath $fake -Algorithm SHA256).Hash

# --- dry run must not modify the file ---
& $applyScript -Target $fake -Source $newFuncFile -DryRun | Out-Null
$hashAfterDry = (Get-FileHash -LiteralPath $fake -Algorithm SHA256).Hash
Check 'dry run leaves file unchanged' ($hashBefore -eq $hashAfterDry) "before=$hashBefore after=$hashAfterDry"

# --- real patch ---
$patchOut = & $applyScript -Target $fake -Source $newFuncFile *>&1 | Out-String
$patched = Get-Content -Raw -LiteralPath $fake
Check 'patch reports syntax validation passed' ($patchOut -match 'Syntax validation passed') ''
Check 'fixed path injected' ($patched -match 'C:\\Users\\Administrator\\AppData\\Roaming\\LiCA500\\FtpCredentials\.json') ''
Check 'fallback branch preserved' ($patched -match "Join-Path \`$env:APPDATA 'LiCA500'") ''
Check 'other function Get-FtpCredential intact' ($patched -match 'function Get-FtpCredential') ''
Check 'other function Save-Config intact' ($patched -match 'function Save-Config') ''
Check 'param block intact' ($patched -match '\[Parameter\(Mandatory=\$true\)\]') ''
Check 'old fallback duplication removed' (([regex]::Matches($patched, 'function Get-CredentialStorePath')).Count -eq 1) ''
Check 'backup file created' (Test-Path -LiteralPath ($fake + '.credpath.bak')) ''

# --- patched file still parses ---
$perr = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($patched, [ref]$null, [ref]$perr)
Check 'patched file parses cleanly' (($perr -eq $null) -or ($perr.Count -eq 0)) ''

# --- patched file still runs (dry) ---
$runOk = $true
try { $null = & $fake -LocalFilePath 'dummy.exe' } catch { $runOk = $false }
Check 'patched script still executes' $runOk ''

# --- idempotent second run ---
$patchOut2 = & $applyScript -Target $fake -Source $newFuncFile *>&1 | Out-String
Check 'second run is a no-op' ($patchOut2 -match 'Nothing changed') ''

# --- rollback restores original bytes ---
& $applyScript -Target $fake -Rollback | Out-Null
$bytesAfter = [System.IO.File]::ReadAllBytes($fake)
$hashAfter = (Get-FileHash -LiteralPath $fake -Algorithm SHA256).Hash
Check 'rollback restores original bytes' ($hashBefore -eq $hashAfter) "before=$hashBefore after=$hashAfter"

# ==========================================================
# Section 3: missing function must fail loudly
# ==========================================================
Write-Host "`n=== Section 3: guard rails ===" -ForegroundColor Cyan

$noFunc = Join-Path $fakeDir 'NoFunc.ps1'
Set-Content -LiteralPath $noFunc -Value 'Write-Host "no function here"' -Encoding ASCII
$outNoFunc = & $applyScript -Target $noFunc -Source $newFuncFile *>&1 | Out-String
Check 'missing function is rejected' ($outNoFunc -match 'not found in target file') ''

$outMissingTarget = & $applyScript -Target (Join-Path $fakeDir 'does-not-exist.ps1') -Source $newFuncFile *>&1 | Out-String
Check 'missing target is rejected' ($outMissingTarget -match 'Target not found') ''

$outNoBackup = & $applyScript -Target $fake -Rollback *>&1 | Out-String
if (Test-Path -LiteralPath ($fake + '.credpath.bak')) { Remove-Item -LiteralPath ($fake + '.credpath.bak') -Force }
$outNoBackup = & $applyScript -Target $fake -Rollback *>&1 | Out-String
Check 'rollback without backup is rejected' ($outNoBackup -match 'No backup found') "output: $outNoBackup"

# ==========================================================
# summary
# ==========================================================
Write-Host ''
Write-Host ('Result: {0} passed, {1} failed' -f $script:Pass, $script:Fail) -ForegroundColor Cyan
if ($script:Fail -gt 0) { exit 1 }

Remove-Item -LiteralPath $WorkDir -Recurse -Force
Write-Host 'Scratch directory removed.'
exit 0
