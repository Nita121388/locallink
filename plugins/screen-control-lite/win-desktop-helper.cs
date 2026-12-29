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
        public struct INPUT
        {
            public uint type;
            public MOUSEINPUT mi;
        }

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

        public const uint INPUT_MOUSE = 0;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        // ---- Session 0 -> 活动控制台桌面会话投递（用于 SYSTEM 服务态被控端） ----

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
            IntPtr hExistingToken,
            uint dwDesiredAccess,
            IntPtr lpTokenAttributes,
            int impersonationLevel,
            int tokenType,
            out IntPtr phNewToken);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUser(
            IntPtr hToken,
            string lpApplicationName,
            string lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO si,
            out PROCESS_INFORMATION pi);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        public static void ClickMouse(uint downFlag, uint upFlag)
        {
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].mi.dwFlags = downFlag;
            inputs[1].type = INPUT_MOUSE;
            inputs[1].mi.dwFlags = upFlag;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void WheelMouse(int delta)
        {
            var inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].mi.dwFlags = MOUSEEVENTF_WHEEL;
            inputs[0].mi.mouseData = delta;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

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
            si.dwFlags = 0x00000001; // STARTF_USESHOWWINDOW
            si.wShowWindow = 0;      // SW_HIDE

            var pi = new PROCESS_INFORMATION();
            const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
            const uint CREATE_NO_WINDOW = 0x08000000;
            string cmdLine = "\"" + exePath + "\" " + arguments;
            bool ok = CreateProcessAsUser(
                dupToken,
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                env,
                Path.GetDirectoryName(exePath),
                ref si,
                out pi);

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

    internal static class Program
    {
        private static ImageCodecInfo _jpegCodec;

        private static ImageCodecInfo GetJpegCodec()
        {
            if (_jpegCodec != null) return _jpegCodec;
            foreach (var c in ImageCodecInfo.GetImageEncoders())
            {
                if (string.Equals(c.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase))
                {
                    _jpegCodec = c;
                    break;
                }
            }
            return _jpegCodec;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
            try { Native.SetProcessDPIAware(); } catch { }

            // 子模式：由 Session 0 服务投递到活动控制台桌面后，连接本地认证回环端口执行采集与输入
            if (args.Length >= 3 && string.Equals(args[0], "--desktop-client", StringComparison.OrdinalIgnoreCase))
            {
                int port;
                if (!int.TryParse(args[1], out port) || port <= 0) return 2;
                return RunDesktopClient(port, args[2]);
            }

            // Session 0（Windows SYSTEM 服务）：通过认证 127.0.0.1 回环桥接至交互式桌面会话
            int sid = Process.GetCurrentProcess().SessionId;
            if (sid == 0)
            {
                return RunSession0Bridge();
            }

            // 交互式桌面会话（Session > 0）：直接处理 stdin/stdout 协议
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

            // 预热一次（即使当前锁屏也不致命，仍报 HELPER_READY，单帧请求时按需重连）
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
                        writer.WriteLine(HandleCapture(reqId, maxW, quality));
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
            return 0;
        }

        private static string HandleCapture(string reqId, int maxWidth, long quality)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            if (vs.Width <= 0 || vs.Height <= 0)
            {
                throw new Exception("无法获取有效屏幕区域（可能锁屏或无桌面）");
            }
            Bitmap bmp = new Bitmap(vs.Width, vs.Height, PixelFormat.Format24bppRgb);
            try
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(vs.Left, vs.Top, 0, 0, bmp.Size, CopyPixelOperation.SourceCopy);
                }
                int tw = vs.Width;
                int th = vs.Height;
                if (maxWidth > 0 && tw > maxWidth)
                {
                    double scale = maxWidth / (double)tw;
                    tw = maxWidth;
                    th = Math.Max(1, (int)Math.Round(th * scale));
                    Bitmap resized = new Bitmap(tw, th, PixelFormat.Format24bppRgb);
                    using (Graphics rg = Graphics.FromImage(resized))
                    {
                        rg.InterpolationMode = InterpolationMode.Bilinear;
                        rg.DrawImage(bmp, 0, 0, tw, th);
                    }
                    bmp.Dispose();
                    bmp = resized;
                }
                using (var ms = new MemoryStream())
                using (var ep = new EncoderParameters(1))
                {
                    long q = Math.Min(Math.Max(quality, 20), 95);
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                    bmp.Save(ms, GetJpegCodec(), ep);
                    string b64 = Convert.ToBase64String(ms.ToArray());
                    return string.Format("OK|{0}|{1}|{2}|{3}|{4}|{5}", reqId, tw, th, vs.Width, vs.Height, b64);
                }
            }
            finally
            {
                if (bmp != null) bmp.Dispose();
            }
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
                    SendKeys.SendWait(txt);
                    break;
                case "key":
                    SendKeys.SendWait(arg ?? "");
                    break;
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
