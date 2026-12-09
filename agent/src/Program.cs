using System;
using System.IO;
using System.ServiceProcess;
using System.Threading;
using System.Threading.Tasks;

namespace AnyDoorAgent
{
    public class LocalLinkService : ServiceBase
    {
        private readonly string _configPath;
        private CancellationTokenSource _cts;
        private Task _runner;
        private AgentLogger _log;

        public LocalLinkService(string configPath)
        {
            ServiceName = "AnyDoorAgent";
            _configPath = configPath;
        }

        protected override void OnStart(string[] args)
        {
            try
            {
                // 2026-12-09：多网单进程——一个服务同时连多个设备网（profiles）
                var host = new AgentHost(_configPath, false);
                AgentConfig cfg = AgentConfig.Load(_configPath);
                _log = new AgentLogger(cfg.LogsDir, false);
                _log.Info(string.Format(
                    "AnyDoorAgent Windows 服务启动，版本 {0}，配置: {1}，设备网: {2}",
                    AgentCore.AgentVersion, _configPath, host.ProfileNames));
                _cts = new CancellationTokenSource();
                _runner = Task.Run(() => host.Run(_cts.Token));
            }
            catch (Exception ex)
            {
                WriteFatalFallback("OnStart 异常: " + ex.ToString());
                throw;
            }
        }

        private static void WriteFatalFallback(string text)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " [FATAL] " + text + Environment.NewLine;
            try
            {
                string dir = @"C:\primary\project\locallink\logs";
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "service-fatal.log"), line, System.Text.Encoding.UTF8);
            }
            catch { }
            try
            {
                File.AppendAllText(Path.Combine(Path.GetTempPath(), "locallink-service-fatal.log"), line, System.Text.Encoding.UTF8);
            }
            catch { }
        }

        protected override void OnStop()
        {
            if (_log != null) _log.Info("AnyDoorAgent Windows 服务收到停止指令");
            if (_cts != null)
            {
                _cts.Cancel();
                try { if (_runner != null) _runner.Wait(5000); } catch { }
            }
        }
    }

    public static class Program
    {
        public static int Main(string[] args)
        {
            bool consoleMode = false;
            string configPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "config.json");
            string mutexName = @"Global\AnyDoorAgentSingleInstance";

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--console", StringComparison.OrdinalIgnoreCase))
                {
                    consoleMode = true;
                }
                else if (string.Equals(a, "--config", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    configPath = args[++i];
                }
                else if (string.Equals(a, "--mutex", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    mutexName = args[++i];
                }
            }

            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (consoleMode) Console.Error.WriteLine("AnyDoorAgent 已在运行（单实例互斥锁冲突）");
                    return 2;
                }

                if (consoleMode || Environment.UserInteractive)
                {
                    using (var cts = new CancellationTokenSource())
                    {
                        Console.CancelKeyPress += (s, e) =>
                        {
                            e.Cancel = true;
                            cts.Cancel();
                        };
                        // 多网单进程：AgentHost 内部按 profiles 起多条连接，共享一个 identity 端口
                        var host = new AgentHost(configPath, true);
                        Console.WriteLine(string.Format(
                            "AnyDoorAgent 控制台模式启动，配置: {0}，设备网: {1}", configPath, host.ProfileNames));
                        host.Run(cts.Token);
                    }
                    return 0;
                }

                ServiceBase.Run(new ServiceBase[] { new LocalLinkService(configPath) });
                return 0;
            }
        }
    }
}
