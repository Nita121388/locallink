param(
    [switch]$Capture,
    [string]$OutPath = ''
)

$InboxDir = 'C:\primary\project\locallink\inbox'
if (-not $OutPath) {
    $OutPath = Join-Path $InboxDir ('screenshot-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.png')
}

# ============ 第二段：在交互式会话里真正截图 ============
if ($Capture) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
    Write-Output ('CAPTURED|' + $OutPath + '|' + $vs.Width + 'x' + $vs.Height)
    exit 0
}

# ============ 第一段：把自己投递到控制台会话（Session 0 -> 用户桌面） ============
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class LLSession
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
        uint sessionId = WTSGetActiveConsoleSessionId();
        if (sessionId == 0xFFFFFFFF) { error = "没有活动的控制台会话"; return -1; }

        IntPtr userToken = IntPtr.Zero;
        if (!WTSQueryUserToken(sessionId, out userToken))
        { error = "WTSQueryUserToken 失败: " + Marshal.GetLastWin32Error(); return -2; }

        IntPtr dupToken = IntPtr.Zero;
        // TOKEN_ALL_ACCESS
        if (!DuplicateTokenEx(userToken, 0xF01FF, IntPtr.Zero, 2, 1, out dupToken))
        { error = "DuplicateTokenEx 失败: " + Marshal.GetLastWin32Error(); return -3; }

        IntPtr env = IntPtr.Zero;
        CreateEnvironmentBlock(out env, dupToken, false);

        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        si.lpDesktop = "winsta0\\default"; // 关键：投递到交互式桌面

        var pi = new PROCESS_INFORMATION();
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        const uint CREATE_NO_WINDOW = 0x08000000;

        bool ok = CreateProcessAsUser(dupToken, null, commandLine, IntPtr.Zero, IntPtr.Zero, false,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env, null, ref si, out pi);

        if (!ok)
        { error = "CreateProcessAsUser 失败: " + Marshal.GetLastWin32Error(); return -4; }

        WaitForSingleObject(pi.hProcess, 30000);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(dupToken);
        CloseHandle(userToken);
        return (int)sessionId;
    }
}
'@

$self = $PSCommandPath
if (-not $self) { throw '无法定位脚本自身路径（需以 -File 方式运行）' }

if (Test-Path $OutPath) { Remove-Item -Force $OutPath }

$cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $self + '" -Capture -OutPath "' + $OutPath + '"'
$err = ''
$sessionId = [LLSession]::LaunchInConsoleSession($cmd, [ref]$err)
if ($sessionId -lt 0) {
    Write-Output ('LAUNCH_FAILED|' + $err)
    exit 2
}
Write-Output ('LAUNCHED_IN_SESSION|' + $sessionId)

# 等图片落盘（最多 20 秒）
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path $OutPath) {
        $fi = Get-Item $OutPath
        if ($fi.Length -gt 4096) {
            Write-Output ('OK|' + $fi.FullName + '|' + $fi.Length + ' bytes')
            exit 0
        }
    }
}

Write-Output ('TIMEOUT|图片未生成: ' + $OutPath)
exit 3
