# system-pulse
$ErrorActionPreference = 'SilentlyContinue'
$filter = ($env:LL_APP_FILTER + '').Trim()

$os = Get-CimInstance Win32_OperatingSystem
$uptime = (Get-Date) - $os.LastBootUpTime
$totalMemGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
$freeMemGB = [math]::Round($os.FreePhysicalMemory / 1MB, 2)
$usedMemGB = [math]::Round($totalMemGB - $freeMemGB, 2)
$memPct = if ($totalMemGB -gt 0) { [math]::Round(($usedMemGB / $totalMemGB) * 100, 1) } else { 0 }

Write-Output "=== 系统概览 ==="
Write-Output ("主机: " + $env:COMPUTERNAME + " | 运行时长: " + [math]::Floor($uptime.TotalHours) + "h " + $uptime.Minutes + "m")
Write-Output ("内存: " + $usedMemGB + " / " + $totalMemGB + " GB (" + $memPct + "%)")

Write-Output ""
Write-Output "=== 磁盘占用 ==="
Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -and ($_.Used + $_.Free) -gt 0 } | ForEach-Object {
    $tot = [math]::Round(($_.Used + $_.Free) / 1GB, 1)
    $free = [math]::Round($_.Free / 1GB, 1)
    Write-Output ("  " + $_.Name + ": 可用 " + $free + " GB / 总计 " + $tot + " GB")
}

Write-Output ""
if ($filter) {
    Write-Output ("=== 匹配进程 (" + $filter + ") ===")
    $procs = Get-Process | Where-Object { $_.ProcessName -like "*$filter*" } | Sort-Object WorkingSet64 -Descending | Select-Object -First 20
    if (-not $procs) {
        Write-Output "  (无匹配进程)"
    } else {
        $procs | ForEach-Object {
            $mb = [math]::Round($_.WorkingSet64 / 1MB, 1)
            Write-Output ("  PID=" + $_.Id + "  " + $_.ProcessName + "  MEM=" + $mb + "MB")
        }
    }
} else {
    Write-Output "=== 内存占用 Top 10 进程 ==="
    Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10 | ForEach-Object {
        $mb = [math]::Round($_.WorkingSet64 / 1MB, 1)
        Write-Output ("  PID=" + $_.Id + "  " + $_.ProcessName + "  MEM=" + $mb + "MB")
    }
}

Write-Output ""
Write-Output "=== 活跃监听端口 (TCP) ==="
$conns = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort -Unique
if ($filter) {
    $conns = $conns | Where-Object { ($_.LocalPort -as [string]) -like "*$filter*" -or (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName -like "*$filter*" }
}
$conns | Select-Object -First 15 | ForEach-Object {
    $pname = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    Write-Output ("  :" + $_.LocalPort + "  (" + $_.LocalAddress + ")  PID=" + $_.OwningProcess + " " + $pname)
}
