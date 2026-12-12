function Get-CredentialStorePath {
    # Fixed location: the build machine's admin profile.
    # Verified: a LocalSystem process can read this file; the old code only failed because
    # it built the path from $env:APPDATA, which points at the SYSTEM profile.
    $fixedPath = 'C:\Users\Administrator\AppData\Roaming\LiCA500\FtpCredentials.json'
    if (Test-Path -LiteralPath $fixedPath -PathType Leaf) {
        return $fixedPath
    }

    # Fallback: fixed path absent (account renamed, OS reinstalled) -> original behavior.
    $dir = Join-Path $env:APPDATA 'LiCA500'
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        New-Item -Path $dir -ItemType Directory | Out-Null
    }
    return Join-Path $dir 'FtpCredentials.json'
}
