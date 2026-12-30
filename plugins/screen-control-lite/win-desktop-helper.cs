using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AnyDoorDesktopHelper
{
    internal static class Native
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int x, int y);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct ICONINFO
        {
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
        }

        public const int CURSOR_SHOWING = 0x00000001;
        public const int DI_NORMAL = 0x0003;

        [DllImport("user32.dll")]
        public static extern bool GetCursorInfo(ref CURSORINFO pci);

        [DllImport("user32.dll")]
        public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);

        [DllImport("user32.dll")]
        public static extern bool DrawIconEx(
            IntPtr hdc, int xLeft, int yTop, IntPtr hIcon,
            int cxWidth, int cyWidth, int istepIfAniCur, IntPtr hbrFlickerFreeDraw, int diFlags);

        [DllImport("gdi32.dll")]
        public static extern bool DeleteObject(IntPtr hObject);

        // ---- Win32 SendInput 联合体布局（兼容 x64=40B 与 x86=28B） ----

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public int mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const ushort VK_BACK = 0x08;
        public const ushort VK_TAB = 0x09;
        public const ushort VK_RETURN = 0x0D;
        public const ushort VK_CONTROL = 0x11;
        public const ushort VK_MENU = 0x12;
        public const ushort VK_ESCAPE = 0x1B;
        public const ushort VK_SPACE = 0x20;
        public const ushort VK_PRIOR = 0x21; // PageUp
        public const ushort VK_NEXT = 0x22;  // PageDown
        public const ushort VK_END = 0x23;
        public const ushort VK_HOME = 0x24;
        public const ushort VK_LEFT = 0x25;
        public const ushort VK_UP = 0x26;
        public const ushort VK_RIGHT = 0x27;
        public const ushort VK_DOWN = 0x28;
        public const ushort VK_DELETE = 0x2E;
        public const ushort VK_LWIN = 0x5B;
        public const ushort VK_F2 = 0x71;
        public const ushort VK_F4 = 0x73;
        public const ushort VK_F5 = 0x74;
        public const ushort VK_F11 = 0x7A;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        public static void ClickMouse(uint downFlag, uint upFlag)
        {
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = downFlag;
            inputs[1].type = INPUT_MOUSE;
            inputs[1].u.mi.dwFlags = upFlag;
            uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0) throw new Exception("SendInput(mouse) 失败 Win32=" + Marshal.GetLastWin32Error());
        }

        public static void WheelMouse(int delta)
        {
            var inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_WHEEL;
            inputs[0].u.mi.mouseData = delta;
            uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0) throw new Exception("SendInput(wheel) 失败 Win32=" + Marshal.GetLastWin32Error());
        }

        public static void SendVk(ushort vk, bool extended = false)
        {
            var inputs = new INPUT[2];
            uint ext = extended ? KEYEVENTF_EXTENDEDKEY : 0u;
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wVk = vk;
            inputs[0].u.ki.dwFlags = ext;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wVk = vk;
            inputs[1].u.ki.dwFlags = ext | KEYEVENTF_KEYUP;
            uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0) throw new Exception("SendInput(vk) 失败 Win32=" + Marshal.GetLastWin32Error());
        }

        public static void SendCombo(ushort modifierVk, ushort keyVk)
        {
            var inputs = new INPUT[4];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wVk = modifierVk;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wVk = keyVk;
            inputs[2].type = INPUT_KEYBOARD;
            inputs[2].u.ki.wVk = keyVk;
            inputs[2].u.ki.dwFlags = KEYEVENTF_KEYUP;
            inputs[3].type = INPUT_KEYBOARD;
            inputs[3].u.ki.wVk = modifierVk;
            inputs[3].u.ki.dwFlags = KEYEVENTF_KEYUP;
            uint sent = SendInput(4, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0) throw new Exception("SendInput(combo) 失败 Win32=" + Marshal.GetLastWin32Error());
        }

        public static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            var list = new System.Collections.Generic.List<INPUT>(text.Length * 2);
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    var kd = new INPUT { type = INPUT_KEYBOARD };
                    kd.u.ki.wVk = VK_RETURN;
                    var ku = new INPUT { type = INPUT_KEYBOARD };
                    ku.u.ki.wVk = VK_RETURN;
                    ku.u.ki.dwFlags = KEYEVENTF_KEYUP;
                    list.Add(kd);
                    list.Add(ku);
                    continue;
                }
                var down = new INPUT { type = INPUT_KEYBOARD };
                down.u.ki.wScan = ch;
                down.u.ki.dwFlags = KEYEVENTF_UNICODE;
                var up = new INPUT { type = INPUT_KEYBOARD };
                up.u.ki.wScan = ch;
                up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                list.Add(down);
                list.Add(up);
            }
            if (list.Count == 0) return;
            INPUT[] arr = list.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0) throw new Exception("SendInput(unicode) 失败 Win32=" + Marshal.GetLastWin32Error());
        }

        public static void DrawCursorOnGraphics(Graphics g, int originX, int originY)
        {
            try
            {
                var ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                if (!GetCursorInfo(ref ci)) return;
                if ((ci.flags & CURSOR_SHOWING) == 0 || ci.hCursor == IntPtr.Zero) return;

                int hotX = ci.ptScreenPos.x - originX;
                int hotY = ci.ptScreenPos.y - originY;
                int x = hotX;
                int y = hotY;
                ICONINFO ii;
                if (GetIconInfo(ci.hCursor, out ii))
                {
                    x -= ii.xHotspot;
                    y -= ii.yHotspot;
                    if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                    if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                }
                // 高对比度双色光标光环（深色外环 + 亮青内环），避免白色光标在纯白窗口上融合丢失
                var prevSmooth = g.SmoothingMode;
                try
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    const int r = 11;
                    using (var fill = new SolidBrush(Color.FromArgb(32, 15, 23, 42)))
                    using (var outerPen = new Pen(Color.FromArgb(215, 15, 23, 42), 3.6f))
                    using (var innerPen = new Pen(Color.FromArgb(235, 56, 189, 248), 1.8f))
                    {
                        g.FillEllipse(fill, hotX - r, hotY - r, r * 2, r * 2);
                        g.DrawEllipse(outerPen, hotX - r, hotY - r, r * 2, r * 2);
                        g.DrawEllipse(innerPen, hotX - r, hotY - r, r * 2, r * 2);
                    }
                }
                finally
                {
                    g.SmoothingMode = prevSmooth;
                }
                IntPtr hdc = g.GetHdc();
                try
                {
                    DrawIconEx(hdc, x, y, ci.hCursor, 0, 0, 0, IntPtr.Zero, DI_NORMAL);
                }
                finally
                {
                    g.ReleaseHdc(hdc);
                }
            }
            catch { }
        }

        // ---- Session 0 -> 活动控制台桌面会话投递 ----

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
        public static extern bool DuplicateTokenEx(
            IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes,
            int impersonationLevel, int tokenType, out IntPtr phNewToken);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUser(
            IntPtr hToken, string lpApplicationName, string lpCommandLine,
            IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags,
            IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        public static Process LaunchInConsoleSession(string exePath, string arguments, out string error)
        {
            error = "";
            uint sid = WTSGetActiveConsoleSessionId();
            if (sid == 0xFFFFFFFF)
            {
                error = "没有活动的控制台桌面会话（可能无人登录或处于断开状态）";
                return null;
            }
            IntPtr userToken = IntPtr.Zero;
            if (!WTSQueryUserToken(sid, out userToken))
            {
                error = "WTSQueryUserToken 失败 (Win32=" + Marshal.GetLastWin32Error() + ")";
                return null;
            }
            IntPtr dupToken = IntPtr.Zero;
            if (!DuplicateTokenEx(userToken, 0xF01FF, IntPtr.Zero, 2, 1, out dupToken))
            {
                int err = Marshal.GetLastWin32Error();
                CloseHandle(userToken);
                error = "DuplicateTokenEx 失败 (Win32=" + err + ")";
                return null;
            }
            IntPtr env = IntPtr.Zero;
            CreateEnvironmentBlock(out env, dupToken, false);

            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(si);
            si.lpDesktop = "winsta0\\default";
            si.dwFlags = 0x00000001;
            si.wShowWindow = 0;

            var pi = new PROCESS_INFORMATION();
            const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
            const uint CREATE_NO_WINDOW = 0x08000000;
            string cmdLine = "\"" + exePath + "\" " + arguments;
            bool ok = CreateProcessAsUser(
                dupToken, null, cmdLine, IntPtr.Zero, IntPtr.Zero, false,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                env, Path.GetDirectoryName(exePath), ref si, out pi);

            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            CloseHandle(dupToken);
            CloseHandle(userToken);

            if (!ok)
            {
                error = "CreateProcessAsUser 失败 (Win32=" + Marshal.GetLastWin32Error() + ")";
                return null;
            }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            try { return Process.GetProcessById(pi.dwProcessId); }
            catch { return null; }
        }
    }

    /// <summary>
    /// 可复用缓冲区的增量脏矩形截屏编码器：
    /// - 复用全屏/缩放 Bitmap 与字节缓冲区，避免每帧分配释放引发 GC 抖动；
    /// - 通过 LockBits 像素块比对实现零变化跳过（0B）与脏矩形局部编码（2-8KB，比全屏缩小 15-50 倍）；
    /// - 退出时显式 Dispose 所有 GDI 句柄与缓冲区，零残留中间数据。
    /// </summary>
    internal sealed class FrameDiffer : IDisposable
    {
        private readonly ImageCodecInfo _jpegCodec;
        private Bitmap _fullBmp;
        private Graphics _fullG;
        private Bitmap _scaledBmp;
        private Graphics _scaledG;
        private byte[] _currBytes;
        private byte[] _prevBytes;
        private int _prevW;
        private int _prevH;
        private int _prevStride;
        private readonly MemoryStream _jpegStream = new MemoryStream(131072);

        public FrameDiffer()
        {
            foreach (var c in ImageCodecInfo.GetImageEncoders())
            {
                if (string.Equals(c.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase))
                {
                    _jpegCodec = c;
                    break;
                }
            }
        }

        private void EnsureBuffers(int sw, int sh, int tw, int th)
        {
            if (_fullBmp == null || _fullBmp.Width != sw || _fullBmp.Height != sh)
            {
                if (_fullG != null) { _fullG.Dispose(); _fullG = null; }
                if (_fullBmp != null) { _fullBmp.Dispose(); _fullBmp = null; }
                _fullBmp = new Bitmap(sw, sh, PixelFormat.Format24bppRgb);
                _fullG = Graphics.FromImage(_fullBmp);
            }
            if (_scaledBmp == null || _scaledBmp.Width != tw || _scaledBmp.Height != th)
            {
                if (_scaledG != null) { _scaledG.Dispose(); _scaledG = null; }
                if (_scaledBmp != null) { _scaledBmp.Dispose(); _scaledBmp = null; }
                _scaledBmp = new Bitmap(tw, th, PixelFormat.Format24bppRgb);
                _scaledG = Graphics.FromImage(_scaledBmp);
                _scaledG.CompositingMode = CompositingMode.SourceCopy;
                _scaledG.CompositingQuality = CompositingQuality.HighSpeed;
                _scaledG.InterpolationMode = InterpolationMode.Bilinear;
                _prevBytes = null;
                _currBytes = null;
                _prevW = 0;
                _prevH = 0;
            }
        }

        private string EncodeJpegBase64(Bitmap bmp, long quality)
        {
            _jpegStream.SetLength(0);
            using (var ep = new EncoderParameters(1))
            {
                long q = Math.Min(Math.Max(quality, 20), 95);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                bmp.Save(_jpegStream, _jpegCodec, ep);
            }
            return Convert.ToBase64String(_jpegStream.GetBuffer(), 0, (int)_jpegStream.Length);
        }

        public string Capture(string reqId, int maxWidth, long quality, bool enableDiff, bool forceKey)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            if (vs.Width <= 0 || vs.Height <= 0)
            {
                throw new Exception("无法获取有效屏幕区域（可能锁屏或无桌面）");
            }

            int tw = vs.Width;
            int th = vs.Height;
            if (maxWidth > 0 && tw > maxWidth)
            {
                double scale = maxWidth / (double)tw;
                tw = maxWidth;
                th = Math.Max(1, (int)Math.Round(th * scale));
            }

            EnsureBuffers(vs.Width, vs.Height, tw, th);

            _fullG.CopyFromScreen(vs.Left, vs.Top, 0, 0, _fullBmp.Size, CopyPixelOperation.SourceCopy);
            Native.DrawCursorOnGraphics(_fullG, vs.Left, vs.Top);

            Bitmap targetBmp;
            if (tw == vs.Width && th == vs.Height)
            {
                targetBmp = _fullBmp;
            }
            else
            {
                _scaledG.DrawImage(_fullBmp, 0, 0, tw, th);
                targetBmp = _scaledBmp;
            }

            if (!enableDiff)
            {
                string fullB64 = EncodeJpegBase64(targetBmp, quality);
                return string.Format("OK|{0}|{1}|{2}|{3}|{4}|{5}", reqId, tw, th, vs.Width, vs.Height, fullB64);
            }

            // 锁像素提取字节数组进行快速脏矩形扫描（步长 2px，1280x720 耗时 <2ms）
            var rect = new Rectangle(0, 0, tw, th);
            BitmapData bd = targetBmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            int stride = Math.Abs(bd.Stride);
            int totalBytes = stride * th;
            try
            {
                if (_currBytes == null || _currBytes.Length != totalBytes)
                {
                    _currBytes = new byte[totalBytes];
                }
                Marshal.Copy(bd.Scan0, _currBytes, 0, totalBytes);
            }
            finally
            {
                targetBmp.UnlockBits(bd);
            }

            bool needFull = forceKey || _prevBytes == null || _prevW != tw || _prevH != th || _prevStride != stride;
            int minX = tw, minY = th, maxX = -1, maxY = -1;

            if (!needFull)
            {
                byte[] prev = _prevBytes;
                byte[] curr = _currBytes;
                for (int y = 0; y < th; y += 2)
                {
                    int rowOff = y * stride;
                    int rowMinX = -1;
                    int rowMaxX = -1;
                    for (int x = 0; x < tw; x += 2)
                    {
                        int o = rowOff + x * 3;
                        int db = curr[o] - prev[o];
                        int dg = curr[o + 1] - prev[o + 1];
                        int dr = curr[o + 2] - prev[o + 2];
                        if (db > 6 || db < -6 || dg > 6 || dg < -6 || dr > 6 || dr < -6)
                        {
                            if (rowMinX < 0) rowMinX = x;
                            rowMaxX = x;
                        }
                    }
                    if (rowMinX >= 0)
                    {
                        if (y < minY) minY = y;
                        if (y > maxY) maxY = y;
                        if (rowMinX < minX) minX = rowMinX;
                        if (rowMaxX > maxX) maxX = rowMaxX;
                    }
                }
            }

            // 交换前后帧缓冲区（零内存分配）
            if (_prevBytes == null || _prevBytes.Length != totalBytes)
            {
                _prevBytes = new byte[totalBytes];
                Buffer.BlockCopy(_currBytes, 0, _prevBytes, 0, totalBytes);
            }
            else
            {
                byte[] tmp = _prevBytes;
                _prevBytes = _currBytes;
                _currBytes = tmp;
            }
            _prevW = tw;
            _prevH = th;
            _prevStride = stride;

            if (!needFull && maxX < 0)
            {
                // 画面完全静止：零字节返回
                return string.Format("NOCHANGE|{0}|{1}|{2}|{3}|{4}", reqId, tw, th, vs.Width, vs.Height);
            }

            if (!needFull)
            {
                int dx = Math.Max(0, minX - 8);
                int dy = Math.Max(0, minY - 8);
                int rx = Math.Min(tw, maxX + 10);
                int ry = Math.Min(th, maxY + 10);
                int dw = rx - dx;
                int dh = ry - dy;

                // 变化面积 <= 55% 时走增量脏矩形，通常体积缩小 10-50 倍
                if (dw > 0 && dh > 0 && (long)dw * dh * 100L <= (long)tw * th * 55L)
                {
                    using (var crop = targetBmp.Clone(new Rectangle(dx, dy, dw, dh), PixelFormat.Format24bppRgb))
                    {
                        string tileB64 = EncodeJpegBase64(crop, quality);
                        return string.Format("DELTA|{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}|{8}|{9}",
                            reqId, tw, th, vs.Width, vs.Height, dx, dy, dw, dh, tileB64);
                    }
                }
            }

            string b64 = EncodeJpegBase64(targetBmp, quality);
            return string.Format("OK|{0}|{1}|{2}|{3}|{4}|{5}", reqId, tw, th, vs.Width, vs.Height, b64);
        }

        public void Dispose()
        {
            if (_fullG != null) { _fullG.Dispose(); _fullG = null; }
            if (_fullBmp != null) { _fullBmp.Dispose(); _fullBmp = null; }
            if (_scaledG != null) { _scaledG.Dispose(); _scaledG = null; }
            if (_scaledBmp != null) { _scaledBmp.Dispose(); _scaledBmp = null; }
            _currBytes = null;
            _prevBytes = null;
            _jpegStream.Dispose();
        }
    }

    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
            try { Native.SetProcessDPIAware(); } catch { }

            if (args.Length >= 3 && string.Equals(args[0], "--desktop-client", StringComparison.OrdinalIgnoreCase))
            {
                int port;
                if (!int.TryParse(args[1], out port) || port <= 0) return 2;
                return RunDesktopClient(port, args[2]);
            }

            int sid = Process.GetCurrentProcess().SessionId;
            if (sid == 0)
            {
                return RunSession0Bridge();
            }

            Console.Out.WriteLine("HELPER_READY");
            Console.Out.Flush();
            return ServeLoop(Console.In, Console.Out);
        }

        private static int RunDesktopClient(int port, string token)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    client.NoDelay = true;
                    client.Connect(IPAddress.Loopback, port);
                    using (var ns = client.GetStream())
                    using (var reader = new StreamReader(ns, new UTF8Encoding(false)))
                    using (var writer = new StreamWriter(ns, new UTF8Encoding(false)) { AutoFlush = true })
                    {
                        writer.WriteLine("AUTH|" + token);
                        string ack = reader.ReadLine();
                        if (ack != "AUTH_OK") return 3;
                        writer.WriteLine("HELPER_READY");
                        return ServeLoop(reader, writer);
                    }
                }
            }
            catch
            {
                return 4;
            }
        }

        private static int RunSession0Bridge()
        {
            string exePath = Process.GetCurrentProcess().MainModule.FileName;
            byte[] tokBytes = new byte[24];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(tokBytes);
            string token = BitConverter.ToString(tokBytes).Replace("-", "").ToLowerInvariant();

            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start(4);
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;

            TcpClient desktopClient = null;
            StreamReader desktopReader = null;
            StreamWriter desktopWriter = null;
            Process childProc = null;

            Func<string> ensureDesktop = () =>
            {
                if (desktopClient != null && desktopClient.Connected && desktopReader != null && desktopWriter != null)
                {
                    return null;
                }
                CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);

                string launchErr;
                childProc = Native.LaunchInConsoleSession(exePath, "--desktop-client " + port + " " + token, out launchErr);
                if (!string.IsNullOrEmpty(launchErr)) return launchErr;

                var acceptTask = listener.AcceptTcpClientAsync();
                if (!acceptTask.Wait(8000))
                {
                    CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                    return "桌面会话助手连接超时（可能处于锁屏或权限不足）";
                }
                desktopClient = acceptTask.Result;
                desktopClient.NoDelay = true;
                var ns = desktopClient.GetStream();
                ns.ReadTimeout = 12000;
                ns.WriteTimeout = 12000;
                desktopReader = new StreamReader(ns, new UTF8Encoding(false));
                desktopWriter = new StreamWriter(ns, new UTF8Encoding(false)) { AutoFlush = true };

                string authLine = desktopReader.ReadLine();
                if (authLine != "AUTH|" + token)
                {
                    CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                    return "桌面会话助手令牌校验失败";
                }
                desktopWriter.WriteLine("AUTH_OK");
                string readyLine = desktopReader.ReadLine();
                if (readyLine != "HELPER_READY")
                {
                    CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                    return "桌面会话助手未就绪";
                }
                return null;
            };

            string warmupErr = ensureDesktop();
            if (!string.IsNullOrEmpty(warmupErr))
            {
                Console.Error.WriteLine("[session0-bridge] 预热桌面会话提示: " + warmupErr);
            }

            Console.Out.WriteLine("HELPER_READY");
            Console.Out.Flush();

            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    string[] parts = line.Split(new[] { '|' }, 3);
                    string op = parts.Length > 0 ? parts[0] : "";
                    string reqId = parts.Length > 1 ? parts[1] : "0";
                    if (op == "QUIT") break;

                    string err = ensureDesktop();
                    if (!string.IsNullOrEmpty(err))
                    {
                        Console.Out.WriteLine("ERR|" + reqId + "|" + Sanitize(err));
                        Console.Out.Flush();
                        continue;
                    }
                    try
                    {
                        desktopWriter.WriteLine(line);
                        string resp = desktopReader.ReadLine();
                        if (resp == null)
                        {
                            CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                            Console.Out.WriteLine("ERR|" + reqId + "|桌面会话连接已断开（可能锁屏或切换用户）");
                        }
                        else
                        {
                            Console.Out.WriteLine(resp);
                        }
                        Console.Out.Flush();
                    }
                    catch (Exception ex)
                    {
                        CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                        Console.Out.WriteLine("ERR|" + reqId + "|" + Sanitize(ex.Message));
                        Console.Out.Flush();
                    }
                }
            }
            finally
            {
                CleanupDesktop(ref desktopClient, ref desktopReader, ref desktopWriter, ref childProc);
                try { listener.Stop(); } catch { }
            }
            return 0;
        }

        private static void CleanupDesktop(ref TcpClient client, ref StreamReader reader, ref StreamWriter writer, ref Process proc)
        {
            try { if (writer != null) writer.WriteLine("QUIT|0"); } catch { }
            try { if (writer != null) writer.Dispose(); } catch { }
            try { if (reader != null) reader.Dispose(); } catch { }
            try { if (client != null) client.Close(); } catch { }
            try { if (proc != null && !proc.HasExited) proc.Kill(); } catch { }
            writer = null;
            reader = null;
            client = null;
            proc = null;
        }

        private static int ServeLoop(TextReader reader, TextWriter writer)
        {
            using (var differ = new FrameDiffer())
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    string[] parts = line.Split(new[] { '|' }, 6);
                    string op = parts.Length > 0 ? parts[0] : "";
                    string reqId = parts.Length > 1 ? parts[1] : "0";
                    try
                    {
                        if (op == "QUIT") break;
                        if (op == "CAP")
                        {
                            int maxW = parts.Length > 2 ? ParseInt(parts[2], 1280) : 1280;
                            long quality = parts.Length > 3 ? ParseInt(parts[3], 60) : 60;
                            writer.WriteLine(differ.Capture(reqId, maxW, quality, false, true));
                            writer.Flush();
                        }
                        else if (op == "CAPD")
                        {
                            int maxW = parts.Length > 2 ? ParseInt(parts[2], 1280) : 1280;
                            long quality = parts.Length > 3 ? ParseInt(parts[3], 60) : 60;
                            bool forceKey = parts.Length > 4 && parts[4] == "1";
                            writer.WriteLine(differ.Capture(reqId, maxW, quality, true, forceKey));
                            writer.Flush();
                        }
                        else if (op == "INP")
                        {
                            string act = parts.Length > 2 ? parts[2] : "";
                            double xn = parts.Length > 3 ? ParseDouble(parts[3], 0) : 0;
                            double yn = parts.Length > 4 ? ParseDouble(parts[4], 0) : 0;
                            string arg = parts.Length > 5 ? parts[5] : "";
                            HandleInput(act, xn, yn, arg);
                            writer.WriteLine("OK|" + reqId + "|INP_DONE");
                            writer.Flush();
                        }
                        else
                        {
                            writer.WriteLine("ERR|" + reqId + "|未知指令: " + Sanitize(op));
                            writer.Flush();
                        }
                    }
                    catch (Exception ex)
                    {
                        writer.WriteLine("ERR|" + reqId + "|" + Sanitize(ex.Message));
                        writer.Flush();
                    }
                }
            }
            return 0;
        }

        private static void HandleInput(string act, double xn, double yn, string arg)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            int x = vs.Left + (int)Math.Round(vs.Width * Math.Min(Math.Max(xn, 0.0), 1.0));
            int y = vs.Top + (int)Math.Round(vs.Height * Math.Min(Math.Max(yn, 0.0), 1.0));
            switch (act)
            {
                case "move":
                    Native.SetCursorPos(x, y);
                    break;
                case "click":
                    Native.SetCursorPos(x, y);
                    Native.ClickMouse(Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP);
                    break;
                case "dblclick":
                    Native.SetCursorPos(x, y);
                    Native.ClickMouse(Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP);
                    Thread.Sleep(35);
                    Native.ClickMouse(Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP);
                    break;
                case "rclick":
                    Native.SetCursorPos(x, y);
                    Native.ClickMouse(Native.MOUSEEVENTF_RIGHTDOWN, Native.MOUSEEVENTF_RIGHTUP);
                    break;
                case "scroll":
                    Native.SetCursorPos(x, y);
                    Native.WheelMouse(ParseInt(arg, 0));
                    break;
                case "text":
                    string txt = Encoding.UTF8.GetString(Convert.FromBase64String(arg ?? ""));
                    Native.SendUnicodeText(txt);
                    break;
                case "key":
                    HandleKeyToken(arg ?? "");
                    break;
            }
        }

        private static void HandleKeyToken(string token)
        {
            string k = (token ?? "").Trim();
            switch (k.ToUpperInvariant())
            {
                case "{ESC}":
                case "ESC": Native.SendVk(Native.VK_ESCAPE); return;
                case "{TAB}":
                case "TAB": Native.SendVk(Native.VK_TAB); return;
                case "{ENTER}":
                case "ENTER": Native.SendVk(Native.VK_RETURN); return;
                case "{BACKSPACE}":
                case "{BS}":
                case "BACKSPACE": Native.SendVk(Native.VK_BACK); return;
                case "{DELETE}":
                case "{DEL}":
                case "DELETE": Native.SendVk(Native.VK_DELETE, true); return;
                case "{SPACE}":
                case "SPACE": Native.SendVk(Native.VK_SPACE); return;
                case "{HOME}":
                case "HOME": Native.SendVk(Native.VK_HOME, true); return;
                case "{END}":
                case "END": Native.SendVk(Native.VK_END, true); return;
                case "{PGUP}":
                case "PGUP": Native.SendVk(Native.VK_PRIOR, true); return;
                case "{PGDN}":
                case "PGDN": Native.SendVk(Native.VK_NEXT, true); return;
                case "{F2}":
                case "F2": Native.SendVk(Native.VK_F2); return;
                case "{F5}":
                case "F5": Native.SendVk(Native.VK_F5); return;
                case "{F11}":
                case "F11": Native.SendVk(Native.VK_F11); return;
                case "{UP}":
                case "UP": Native.SendVk(Native.VK_UP, true); return;
                case "{DOWN}":
                case "DOWN": Native.SendVk(Native.VK_DOWN, true); return;
                case "{LEFT}":
                case "LEFT": Native.SendVk(Native.VK_LEFT, true); return;
                case "{RIGHT}":
                case "RIGHT": Native.SendVk(Native.VK_RIGHT, true); return;
                case "{WIN}":
                case "WIN": Native.SendVk(Native.VK_LWIN, true); return;
                case "^C":
                case "CTRL+C": Native.SendCombo(Native.VK_CONTROL, (ushort)'C'); return;
                case "^V":
                case "CTRL+V": Native.SendCombo(Native.VK_CONTROL, (ushort)'V'); return;
                case "^A":
                case "CTRL+A": Native.SendCombo(Native.VK_CONTROL, (ushort)'A'); return;
                case "^Z":
                case "CTRL+Z": Native.SendCombo(Native.VK_CONTROL, (ushort)'Z'); return;
                case "^Y":
                case "CTRL+Y": Native.SendCombo(Native.VK_CONTROL, (ushort)'Y'); return;
                case "^X":
                case "CTRL+X": Native.SendCombo(Native.VK_CONTROL, (ushort)'X'); return;
                case "^S":
                case "CTRL+S": Native.SendCombo(Native.VK_CONTROL, (ushort)'S'); return;
                case "^W":
                case "CTRL+W": Native.SendCombo(Native.VK_CONTROL, (ushort)'W'); return;
                case "^F":
                case "CTRL+F": Native.SendCombo(Native.VK_CONTROL, (ushort)'F'); return;
                case "%{TAB}":
                case "ALT+TAB": Native.SendCombo(Native.VK_MENU, Native.VK_TAB); return;
                case "%{F4}":
                case "ALT+F4": Native.SendCombo(Native.VK_MENU, Native.VK_F4); return;
                case "#{D}":
                case "WIN+D": Native.SendCombo(Native.VK_LWIN, (ushort)'D'); return;
                case "#{E}":
                case "WIN+E": Native.SendCombo(Native.VK_LWIN, (ushort)'E'); return;
                default: Native.SendUnicodeText(k); return;
            }
        }

        private static int ParseInt(string s, int def)
        {
            int n;
            return int.TryParse(s, out n) ? n : def;
        }

        private static double ParseDouble(string s, double def)
        {
            double d;
            return double.TryParse(s, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out d) ? d : def;
        }

        private static string Sanitize(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\r', ' ').Replace('\n', ' ').Replace('|', ' ');
        }
    }
}
