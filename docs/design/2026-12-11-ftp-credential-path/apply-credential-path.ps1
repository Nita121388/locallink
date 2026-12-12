#Requires -Version 5.1
<#
.SYNOPSIS
    Replace Get-CredentialStorePath in UploadPackageToFtp.ps1 so that Administrator
    (manual run) and LocalSystem (AnyDoor service) resolve the same credential file.

.DESCRIPTION
    Pure ASCII output to avoid console encoding issues on zh-CN Windows.
    Steps: backup -> brace-matched replacement -> syntax validation -> optional rollback.

.PARAMETER Target
    Path to UploadPackageToFtp.ps1. Default: .\UploadPackageToFtp.ps1 (run inside deploy\).

.PARAMETER DryRun
    Show what would change without writing anything.

.PARAMETER Rollback
    Restore the most recent backup.

.PARAMETER Source
    Path to the new function file. Default: Get-CredentialStorePath.new.ps1 next to this script.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File apply-credential-path.ps1 -DryRun
#>
[CmdletBinding()]
param(
    [string]$Target = (Join-Path (Get-Location) 'UploadPackageToFtp.ps1'),
    [string]$Source = (Join-Path $PSScriptRoot 'Get-CredentialStorePath.new.ps1'),
    [switch]$DryRun,
    [switch]$Rollback
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$msg) { Write-Host "[STEP] $msg" }
function Write-Ok([string]$msg)   { Write-Host "[ OK ] $msg" -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host "[WARN] $msg" -ForegroundColor Yellow }
function Write-Err([string]$msg)  { Write-Host "[FAIL] $msg" -ForegroundColor Red }

# ---------- read file preserving encoding ----------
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

# ---------- locate function block by brace matching ----------
function Find-FunctionBlock([string]$text, [string]$name) {
    $pattern = 'function\s+' + [regex]::Escape($name) + '\s*\{'
    $m = [regex]::Match($text, $pattern)
    if (-not $m.Success) { throw "Function '$name' not found in target file." }

    $start = $m.Index
    $open = $text.IndexOf('{', $m.Index)
    if ($open -lt 0) { throw "Opening brace not found for '$name'." }

    $depth = 0
    $inSingle = $false
    $inDouble = $false
    $i = $open
    while ($i -lt $text.Length) {
        $c = $text[$i]
        if ($inSingle) {
            if ($c -eq "'") {
                # '' is an escaped quote inside a single-quoted string
                if ($i + 1 -lt $text.Length -and $text[$i + 1] -eq "'") { $i += 2; continue }
                $inSingle = $false
            }
        }
        elseif ($inDouble) {
            if ($c -eq '`') { $i += 2; continue }
            if ($c -eq '"') { $inDouble = $false }
        }
        elseif ($c -eq '<' -and $i + 1 -lt $text.Length -and $text[$i + 1] -eq '#') {
            # block comment: <# ... #>
            $endc = $text.IndexOf('#>', $i + 2)
            if ($endc -lt 0) { break }
            $i = $endc + 2
            continue
        }
        elseif ($c -eq '#' -and ($i -eq 0 -or [char]::IsWhiteSpace($text[$i - 1]))) {
            # line comment: skip to end of line (apostrophes in comments must not open a string)
            $nl = $text.IndexOf("`n", $i)
            if ($nl -lt 0) { break }
            $i = $nl + 1
            continue
        }
        elseif ($c -eq "'") { $inSingle = $true }
        elseif ($c -eq '"') { $inDouble = $true }
        elseif ($c -eq '{') { $depth++ }
        elseif ($c -eq '}') {
            $depth--
            if ($depth -eq 0) {
                $end = $i + 1
                $wsStart = $end
                while ($end -lt $text.Length -and ($text[$end] -eq "`r" -or $text[$end] -eq "`n")) { $end++ }
                $trailing = $text.Substring($wsStart, $end - $wsStart)
                return [pscustomobject]@{ Start = $start; End = $end; Body = $text.Substring($start, $i + 1 - $start); Trailing = $trailing }
            }
        }
        $i++
    }
    throw "Unbalanced braces while scanning '$name'."
}

function Get-BackupPath([string]$path) {
    $dir = Split-Path -Parent $path
    $leaf = Split-Path -Leaf $path
    return (Join-Path $dir ($leaf + '.credpath.bak'))
}

# ---------- main ----------
if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) {
    Write-Err "Target not found: $Target"
    Write-Host "       Run this script from the deploy folder, or pass -Target <path>."
    exit 1
}

if ($Rollback) {
    $bak = Get-BackupPath $Target
    if (-not (Test-Path -LiteralPath $bak -PathType Leaf)) {
        Write-Err "No backup found: $bak"
        exit 1
    }
    Copy-Item -LiteralPath $bak -Destination $Target -Force
    Write-Ok "Rolled back from: $bak"
    exit 0
}

if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    Write-Err "New function file not found: $Source"
    exit 1
}

$read = Read-TextWithEncoding $Target
$original = $read.Text
Write-Step ("Target: {0} ({1} bytes, BOM={2})" -f $Target, $original.Length, $read.HasBom)

$block = $null
try { $block = Find-FunctionBlock $original 'Get-CredentialStorePath' }
catch { Write-Err $_.Exception.Message; exit 1 }
Write-Step ("Found existing function at offset {0}, {1} chars" -f $block.Start, $block.Body.Length)

$newFunc = (Read-TextWithEncoding $Source).Text.TrimEnd("`r", "`n")
# reuse the original trailing whitespace: minimal diff, idempotent re-runs
$trailing = if ($block.Trailing) { $block.Trailing } else { "`r`n" }
$replacement = $newFunc + $trailing
$updated = $original.Substring(0, $block.Start) + $replacement + $original.Substring($block.End)

if ($updated -eq $original) {
    Write-Warn "Nothing changed - file already contains the new implementation."
    exit 0
}

# ---------- diff preview ----------
Write-Step 'Preview (removed lines start with -, added with +):'
$oldLines = $block.Body -split "`r?`n"
$newLines = $newFunc -split "`r?`n"
$max = [Math]::Max($oldLines.Count, $newLines.Count)
for ($i = 0; $i -lt $max; $i++) {
    $o = if ($i -lt $oldLines.Count) { $oldLines[$i] } else { $null }
    $n = if ($i -lt $newLines.Count) { $newLines[$i] } else { $null }
    if ($o -eq $n) { continue }
    if ($null -ne $o) { Write-Host ("  - {0}" -f $o) -ForegroundColor Red }
    if ($null -ne $n) { Write-Host ("  + {0}" -f $n) -ForegroundColor Green }
}

if ($DryRun) {
    Write-Warn 'DryRun: no file written.'
    exit 0
}

# ---------- syntax validation before writing ----------
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($updated, [ref]$null, [ref]$parseErrors)
if ($parseErrors -and $parseErrors.Count -gt 0) {
    Write-Err 'Syntax validation failed, nothing written:'
    $parseErrors | ForEach-Object { Write-Host ("       line {0}: {1}" -f $_.Extent.StartLineNumber, $_.Message) }
    exit 1
}
Write-Ok 'Syntax validation passed.'

# ---------- backup + write ----------
$bak = Get-BackupPath $Target
Copy-Item -LiteralPath $Target -Destination $bak -Force
Write-Step "Backup: $bak"

Write-TextWithEncoding $Target $updated $read.HasBom
Write-Ok "Patched: $Target"
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  svn diff UploadPackageToFtp.ps1     # review before you commit'
Write-Host '  powershell -File apply-credential-path.ps1 -Rollback   # undo'
