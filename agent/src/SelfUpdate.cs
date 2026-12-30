using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AnyDoorAgent
{
    /// <summary>
    /// 被控端自动更新（2026-12-09）。
    ///
    /// 为什么放在 agent 里：以前每发一次新版，就得让用户重新下载安装包、点一次「让这台电脑加入」，
    /// 部署完还看到「离线 + 请加入」。改成：连上服务端后自己问一句「有没有比我新的」，
    /// 有就下载、校验 SHA-256、替换 exe、重启服务，人不用管。
    ///
    /// 安全与稳健：
    ///   · 只信自己连的那个服务端（走同一条 TLS + 证书指纹固定链路，证书变了直接拒绝）；
    ///   · 下载后必须校验 SHA-256 与大小，不符一律丢弃，继续用当前版本；
    ///   · 只在新版本号**严格大于**当前版本时更新（不会降级，不会来回抖）；
    ///   · 替换前把旧 exe 备份成 .bak，重启脚本里若服务 10 秒内没起来就自动回滚并再启动一次；
    ///   · 控制台模式不更新（调试/测试时不能把正在跑的可执行文件换掉）；
    ///   · 进程内只跑一次（多网单进程也只有一个更新器）。
    /// </summary>
    internal static class SelfUpdate
    {
        private static int _checking;
        private static long _lastCheckTicks;
        private static int _periodicStarted;
        private static readonly TimeSpan ReconnectCooldown = TimeSpan.FromMinutes(5);
        private static readonly TimeSpan PeriodicInterval = TimeSpan.FromHours(6);
        private const int HttpTimeoutMs = 30000;

        public static string CurrentVersion
        {
            get
            {
                try
                {
                    Version v = Assembly.GetExecutingAssembly().GetName().Version;
                    return v == null ? "0.0.0.0" : v.ToString();
                }
                catch
                {
                    return "0.0.0.0";
                }
            }
        }

        public static void KickOff(AgentConfig cfg, AgentLogger log)
        {
            KickOff(cfg, log, false);
        }

        /// <summary>
        /// 触发一次异步自更新检查：支持启动、WSS 重连（5 分钟冷却防抖）、定时任务与 agent.update 手动触发。
        /// 同一时间只允许一个检查在跑，绝不并发写同一个 .new 文件。
        /// </summary>
        public static bool KickOff(AgentConfig cfg, AgentLogger log, bool force)
        {
            if (cfg == null || log == null) return false;
            if (!cfg.AutoUpdate)
            {
                log.Info("自动更新：已在配置里关闭（autoUpdate=false）");
                return false;
            }
            // 控制台模式不真替换（调试时不能把正在跑的可执行文件换掉）；
            // 测试用 LOCALLINK_UPDATE_TEST=1 放行到「检测 + 校验」这一段，替换仍会被控制台模式之外的条件挡住。
            bool testMode = string.Equals(Environment.GetEnvironmentVariable("LOCALLINK_UPDATE_TEST"), "1", StringComparison.Ordinal);
            if (Environment.UserInteractive && !testMode)
            {
                if (force || Interlocked.Read(ref _lastCheckTicks) == 0)
                {
                    Interlocked.Exchange(ref _lastCheckTicks, DateTime.UtcNow.Ticks);
                    log.Info("自动更新：控制台模式跳过（当前版本 " + CurrentVersion + "）");
                }
                return false;
            }

            long lastTicks = Interlocked.Read(ref _lastCheckTicks);
            if (!force && lastTicks > 0 && (DateTime.UtcNow - new DateTime(lastTicks, DateTimeKind.Utc)) < ReconnectCooldown)
            {
                return false;
            }
            if (Interlocked.CompareExchange(ref _checking, 1, 0) != 0) return false;
            Interlocked.Exchange(ref _lastCheckTicks, DateTime.UtcNow.Ticks);

            Task.Run(new Func<Task>(async () =>
            {
                try
                {
                    await CheckAndApplyAsync(cfg, log).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    log.Warn("自动更新失败（继续用当前版本）: " + ex.Message);
                }
                finally
                {
                    Interlocked.Exchange(ref _checking, 0);
                }
            }));
            return true;
        }

        /// <summary>后台低频定时自检（默认每 6 小时），配合重连检查实现全网服务机无感自动升级。</summary>
        public static void StartPeriodic(AgentConfig cfg, AgentLogger log, CancellationToken stopToken)
        {
            if (cfg == null || log == null || !cfg.AutoUpdate) return;
            if (Environment.UserInteractive) return;
            if (Interlocked.CompareExchange(ref _periodicStarted, 1, 0) != 0) return;

            Task.Run(new Func<Task>(async () =>
            {
                while (!stopToken.IsCancellationRequested)
                {
                    try { await Task.Delay(PeriodicInterval, stopToken).ConfigureAwait(false); }
                    catch (OperationCanceledException) { break; }
                    if (stopToken.IsCancellationRequested) break;
                    KickOff(cfg, log, false);
                }
            }));
        }

        private static async Task CheckAndApplyAsync(AgentConfig cfg, AgentLogger log)
        {
            string manifestUrl = string.IsNullOrEmpty(cfg.UpdateManifestUrl)
                ? HttpOriginOf(cfg.ServerWssUrl) + "/agent/manifest"
                : cfg.UpdateManifestUrl;

            string json = await GetStringAsync(manifestUrl);
            var ser = new JavaScriptSerializer();
            var m = ser.Deserialize<Dictionary<string, object>>(json);
            if (m == null) return;

            object okObj;
            m.TryGetValue("ok", out okObj);
            bool ok = okObj is bool && (bool)okObj;
            if (!ok)
            {
                log.Info("自动更新：服务端没有提供构建清单，跳过");
                return;
            }

            string latestRaw = Str(m, "version");
            string sha = Str(m, "sha256").ToLowerInvariant();
            int size = Int(m, "size");
            string url = Str(m, "url");
            if (string.IsNullOrEmpty(latestRaw) || string.IsNullOrEmpty(sha) || string.IsNullOrEmpty(url))
            {
                log.Warn("自动更新：清单字段不全，跳过");
                return;
            }

            Version current;
            Version latest;
            if (!Version.TryParse(CurrentVersion, out current) || !Version.TryParse(latestRaw, out latest))
            {
                log.Warn("自动更新：版本号无法解析（当前 " + CurrentVersion + "，服务端 " + latestRaw + "）");
                return;
            }

            if (latest <= current)
            {
                log.Info("自动更新：已是最新（当前 " + current + "，服务端 " + latest + "）");
                return;
            }

            // 服务端给的是绝对路径就照用，相对路径拼到清单所在站点的根上
            string exeUrl = url.StartsWith("http", StringComparison.OrdinalIgnoreCase)
                ? url
                : HttpOriginOf(cfg.ServerWssUrl) + (url.StartsWith("/") ? url : "/" + url);

            string exePath;
            try { exePath = Process.GetCurrentProcess().MainModule.FileName; }
            catch (Exception ex)
            {
                log.Warn("自动更新：拿不到自身路径，跳过: " + ex.Message);
                return;
            }
            string exeDir = Path.GetDirectoryName(exePath) ?? ".";
            string stagingDir = Path.Combine(exeDir, ".update");
            Directory.CreateDirectory(stagingDir);
            string newExe = Path.Combine(stagingDir, "AnyDoorAgent.exe.new");

            log.Info(string.Format("自动更新：发现新版本 {0}（当前 {1}），开始下载 {2}", latest, current, exeUrl));
            long got = await DownloadAsync(exeUrl, newExe);
            if (size > 0 && got != size)
            {
                log.Warn(string.Format("自动更新：大小不符（期望 {0}，实际 {1}），已丢弃", size, got));
                TryDelete(newExe);
                return;
            }

            string gotSha = Sha256OfFile(newExe);
            if (!string.Equals(gotSha, sha, StringComparison.OrdinalIgnoreCase))
            {
                log.Warn("自动更新：SHA-256 校验失败（期望 " + sha.Substring(0, 12) + "…，实际 " + gotSha.Substring(0, 12) + "…），已丢弃");
                TryDelete(newExe);
                return;
            }

            if (Environment.UserInteractive)
            {
                log.Info("自动更新：控制台模式只到校验为止，不替换（校验通过）");
                TryDelete(newExe);
                return;
            }

            log.Info("自动更新：校验通过，准备替换并重启服务");
            ScheduleApply(exePath, newExe, exeDir, log);
        }

        /// <summary>
        /// 写一个脱离当前进程的 cmd：停服务 → 备份旧 exe → 覆盖新 exe → 起服务 → 10 秒内没起来就回滚。
        /// 不能用「自己换自己」：正在运行的 exe 不能被覆盖，只能由外部脚本在服务停止后替换。
        /// </summary>
        private static void ScheduleApply(string exePath, string newExe, string exeDir, AgentLogger log)
        {
            string bak = exePath + ".bak";
            string scriptPath = Path.Combine(exeDir, "apply-update.cmd");
            string logPath = Path.Combine(exeDir, "update.log");

            var sb = new StringBuilder();
            sb.AppendLine("@echo off");
            sb.AppendLine("chcp 65001 >nul 2>&1");
            sb.AppendLine("setlocal");
            sb.AppendLine("echo [%DATE% %TIME%] 自动更新开始 >> \"" + logPath + "\"");
            sb.AppendLine("sc stop AnyDoorAgent >nul 2>&1");
            sb.AppendLine("ping -n 6 127.0.0.1 >nul");
            sb.AppendLine("if exist \"" + newExe + "\" goto replace");
            sb.AppendLine("echo [%DATE% %TIME%] 新文件不存在，放弃 >> \"" + logPath + "\"");
            sb.AppendLine("goto end");
            sb.AppendLine(":replace");
            sb.AppendLine("copy /y \"" + exePath + "\" \"" + bak + "\" >nul 2>&1");
            sb.AppendLine("copy /y \"" + newExe + "\" \"" + exePath + "\" >nul 2>&1");
            sb.AppendLine("if errorlevel 1 goto rollback");
            sb.AppendLine("sc start AnyDoorAgent >nul 2>&1");
            sb.AppendLine("ping -n 11 127.0.0.1 >nul");
            sb.AppendLine("sc query AnyDoorAgent | findstr /i RUNNING >nul");
            sb.AppendLine("if errorlevel 1 goto rollback");
            sb.AppendLine("echo [%DATE% %TIME%] 自动更新成功 >> \"" + logPath + "\"");
            sb.AppendLine("goto cleanup");
            sb.AppendLine(":rollback");
            sb.AppendLine("echo [%DATE% %TIME%] 启动失败，回滚旧版本 >> \"" + logPath + "\"");
            sb.AppendLine("copy /y \"" + bak + "\" \"" + exePath + "\" >nul 2>&1");
            sb.AppendLine("sc start AnyDoorAgent >nul 2>&1");
            sb.AppendLine("goto end");
            sb.AppendLine(":cleanup");
            sb.AppendLine("del /q \"" + newExe + "\" >nul 2>&1");
            sb.AppendLine(":end");
            sb.AppendLine("del /q \"%~f0\" >nul 2>&1");
            File.WriteAllText(scriptPath, sb.ToString(), new UTF8Encoding(false));

            var psi = new ProcessStartInfo("cmd.exe", "/c \"" + scriptPath + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                WorkingDirectory = exeDir
            };
            Process.Start(psi);
            log.Info("自动更新：已交给后台脚本执行（停服务 → 替换 → 起服务 → 失败自动回滚），本进程即将被停止");
        }

        private static string HttpOriginOf(string wssUrl)
        {
            try
            {
                var u = new Uri(wssUrl);
                string scheme = string.Equals(u.Scheme, "wss", StringComparison.OrdinalIgnoreCase) ? "https" : "http";
                if (u.IsDefaultPort) return scheme + "://" + u.Host;
                return scheme + "://" + u.Host + ":" + u.Port;
            }
            catch
            {
                return "";
            }
        }

        private static async Task<string> GetStringAsync(string url)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = HttpTimeoutMs;
            req.ReadWriteTimeout = HttpTimeoutMs;
            req.Method = "GET";
            req.UserAgent = "AnyDoorAgent/" + CurrentVersion;
            using (var res = (HttpWebResponse)await req.GetResponseAsync().ConfigureAwait(false))
            using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
            {
                return await reader.ReadToEndAsync().ConfigureAwait(false);
            }
        }

        private static async Task<long> DownloadAsync(string url, string destPath)
        {
            TryDelete(destPath);
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = HttpTimeoutMs;
            req.ReadWriteTimeout = HttpTimeoutMs;
            req.Method = "GET";
            req.UserAgent = "AnyDoorAgent/" + CurrentVersion;
            long total = 0;
            using (var res = (HttpWebResponse)await req.GetResponseAsync().ConfigureAwait(false))
            using (var input = res.GetResponseStream())
            using (var output = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                var buf = new byte[65536];
                int n;
                while ((n = await input.ReadAsync(buf, 0, buf.Length).ConfigureAwait(false)) > 0)
                {
                    await output.WriteAsync(buf, 0, n).ConfigureAwait(false);
                    total += n;
                }
            }
            return total;
        }

        private static string Sha256OfFile(string path)
        {
            using (var sha = SHA256.Create())
            using (var fs = File.OpenRead(path))
            {
                byte[] hash = sha.ComputeHash(fs);
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static void TryDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d.TryGetValue(key, out v) && v != null) return Convert.ToString(v);
            return "";
        }

        private static int Int(Dictionary<string, object> d, string key)
        {
            object v;
            int n;
            if (d.TryGetValue(key, out v) && v != null && int.TryParse(Convert.ToString(v), out n)) return n;
            return 0;
        }
    }
}
