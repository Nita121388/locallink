param(
    [switch]$Capture,
    [string]$OutPath = '',
    [string]$Format = 'png'
)

$ErrorActionPreference = 'Stop'

function Save-DesktopScreen {
    param(
        [string]$TargetPath,
        [string]$ImgFormat
    )
    # 声明 DPI 感知，避免高分屏（125%/150%/200%）截出来被裁切
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AnyDoorDpi {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();
}
'@ -ErrorAction SilentlyContinue
    try { [void][AnyDoorDpi]::SetProcessDPIAware() } catch {}

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    if ($vs.Width -le 0 -or $vs.Height -le 0) {
        throw "无法获取有效屏幕尺寸 ($($vs.Width)x$($vs.Height))"
    }
    $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
        $fmtObj = if ($ImgFormat -eq 'jpg') {
            [System.Drawing.Imaging.ImageFormat]::Jpeg
        } else {
            [System.Drawing.Imaging.ImageFormat]::Png
        }
        $bmp.Save($TargetPath, $fmtObj)
    } finally {
        $g.Dispose()
        $bmp.Dispose()
    }
    $fi = Get-Item $TargetPath
    Write-Output ("CAPTURED|" + $fi.Name + "|" + $vs.Width + "x" + $vs.Height + "|" + $fi.Length + " bytes")
}

# ============ 内部回调：在交互式桌面会话直接截屏 ============
if ($Capture) {
    if (-not $OutPath) { throw '内部调用缺少 -OutPath' }
    Save-DesktopScreen -TargetPath $OutPath -ImgFormat $Format
    exit 0
}

# ============ 主入口：解析产物目录与格式 ============
$artDir = $env:LL_ARTIFACT_DIR
if (-not $artDir) {
    Write-Error '缺少 LL_ARTIFACT_DIR 环境变量（请确认服务端与 agent-node 已启用产物回传）'
    exit 2
}
if (-not (Test-Path $artDir)) {
    New-Item -ItemType Directory -Force -Path $artDir | Out-Null
}

$fmt = ($env:LL_APP_FORMAT + '').Trim().ToLower()
if ($fmt -ne 'jpg') { $fmt = 'png' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outFile = Join-Path $artDir ("screenshot-$stamp.$fmt")

# 检测当前进程所在 Windows 会话：
# - SessionId > 0：普通用户交互桌面（如用户态 agent-node）-> 直接截屏
# - SessionId == 0：Windows 服务会话（如 LocalSystem）-> 投递到活动控制台桌面
$sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
if ($sessionId -gt 0) {
    Save-DesktopScreen -TargetPath $outFile -ImgFormat $fmt
    exit 0
}

# ============ Session 0 (SYSTEM) 投递到交互式控制台桌面 ============
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AnyDoorSessionCapture
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSQueryUserToken(uint sessionId, out IntPtr phToken);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes,
        int impersonationLevel, int tokenType, out IntPtr phNewToken);

    [DllImport("userenv.dll", SetLastError = true)]
    public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);

    [DllImport("userenv.dll", SetLastError = true)]
    public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessAsUser(IntPtr hToken, string lpApplicationName, string lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags,
        IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    public static int LaunchInConsoleSession(string commandLine, out string error)
    {
        error = "";
        uint sid = WTSGetActiveConsoleSessionId();
        if (sid == 0xFFFFFFFF) { error = "没有活动的控制台桌面会话（可能无人登录或已断开）"; return -1; }

        IntPtr userToken = IntPtr.Zero;
        if (!WTSQueryUserToken(sid, out userToken))
        { error = "WTSQueryUserToken 失败 (Win32=" + Marshal.GetLastWin32Error() + "，仅 SYSTEM 服务会话可用)"; return -2; }

        IntPtr dupToken = IntPtr.Zero;
        if (!DuplicateTokenEx(userToken, 0xF01FF, IntPtr.Zero, 2, 1, out dupToken))
        {
            int err = Marshal.GetLastWin32Error();
            CloseHandle(userToken);
            error = "DuplicateTokenEx 失败 (Win32=" + err + ")";
            return -3;
        }

        IntPtr env = IntPtr.Zero;
        CreateEnvironmentBlock(out env, dupToken, false);

        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        si.lpDesktop = "winsta0\\default";

        var pi = new PROCESS_INFORMATION();
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        const uint CREATE_NO_WINDOW = 0x08000000;

        bool ok = CreateProcessAsUser(dupToken, null, commandLine, IntPtr.Zero, IntPtr.Zero, false,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env, null, ref si, out pi);
        int lastErr = ok ? 0 : Marshal.GetLastWin32Error();

        if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
        if (!ok)
        {
            CloseHandle(dupToken);
            CloseHandle(userToken);
            error = "CreateProcessAsUser 失败 (Win32=" + lastErr + ")";
            return -4;
        }

        WaitForSingleObject(pi.hProcess, 25000);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(dupToken);
        CloseHandle(userToken);
        return (int)sid;
    }
}
'@

$self = $PSCommandPath
if (-not $self) { throw '无法定位脚本自身路径（需以 -File 方式运行）' }

# Session 0 下 SYSTEM 创建的临时目录普通用户可能无写权限：放宽该独占临时目录的 Users 写权限（执行完即由 Agent 删除）
try { & icacls $artDir /grant '*S-1-5-32-545:(OI)(CI)M' /Q | Out-Null } catch {}

$cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $self + '" -Capture -OutPath "' + $outFile + '" -Format "' + $fmt + '"'
$err = ''
$activeSid = [AnyDoorSessionCapture]::LaunchInConsoleSession($cmd, [ref]$err)
if ($activeSid -lt 0) {
    Write-Error ("Session 0 投递截屏失败: " + $err)
    exit 3
}

for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-Path $outFile) {
        $fi = Get-Item $outFile
        if ($fi.Length -gt 1024) {
            Write-Output ("CAPTURED|" + $fi.Name + "|session=" + $activeSid + "|" + $fi.Length + " bytes")
            exit 0
        }
    }
}

Write-Error ("截屏超时，未生成图片: " + $outFile)
exit 4
