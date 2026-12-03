using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace LocalLinkAgent
{
    public class AgentCore
    {
        public const string AgentVersion = "0.1.0";
        private const int BufferSize = 65536; // 64KB，低于 .NET 85KB LOH 阈值

        private readonly AgentConfig _config;
        private readonly PathGuard _pathGuard;
        private readonly AgentLogger _log;
        private readonly DateTime _startedAtUtc = DateTime.UtcNow;
        private readonly SemaphoreSlim _sendLock = new SemaphoreSlim(1, 1);
        private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeTransfers =
            new ConcurrentDictionary<string, CancellationTokenSource>();
        private readonly Random _rng = new Random();

        private ClientWebSocket _ws;
        private int _heartbeatSec = 15;
        private DateTime _lastServerActivityUtc = DateTime.UtcNow;

        // inbox 变更监听（防抖 500ms，向服务端上报 inbox.inbound，聊天视图即出现"收到文件"气泡）
        private FileSystemWatcher _inboxWatcher;
        private readonly object _inboxLock = new object();
        private readonly HashSet<string> _inboxPending = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private Timer _inboxDebounce;

        public AgentCore(AgentConfig config, AgentLogger log)
        {
            _config = config;
            _log = log;
            _pathGuard = new PathGuard(config.InboxDir, config.AllowedRoots);

            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            ServicePointManager.DefaultConnectionLimit = 16;
            ServicePointManager.ServerCertificateValidationCallback = ValidateServerCertificate;
        }

        private bool ValidateServerCertificate(
            object sender,
            X509Certificate certificate,
            X509Chain chain,
            SslPolicyErrors sslPolicyErrors)
        {
            // 若系统信任该证书（如已导入企业/自建内网 Root CA），直接放行
            if (sslPolicyErrors == SslPolicyErrors.None)
            {
                return true;
            }
            if (certificate == null || _config.PinnedCertSha256 == null || _config.PinnedCertSha256.Count == 0)
            {
                _log.Warn("TLS 证书校验失败：未通过系统信任且未配置固定指纹");
                return false;
            }

            string actualFp = ComputeCertSha256(certificate);
            for (int i = 0; i < _config.PinnedCertSha256.Count; i++)
            {
                if (!string.IsNullOrEmpty(_config.PinnedCertSha256[i]) &&
                    string.Equals(actualFp, _config.PinnedCertSha256[i], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }

            _log.Warn("TLS 证书指纹不匹配，实际 SHA-256: " + actualFp);
            return false;
        }

        private static string FormatExceptionChain(Exception ex)
        {
            var sb = new StringBuilder();
            Exception cur = ex;
            int depth = 0;
            while (cur != null && depth < 5)
            {
                if (depth > 0) sb.Append(" -> ");
                sb.Append(cur.GetType().Name).Append(": ").Append(cur.Message);
                cur = cur.InnerException;
                depth++;
            }
            return sb.ToString();
        }

        private static string ComputeCertSha256(X509Certificate cert)
        {
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(cert.GetRawCertData());
                return BytesToHex(hash);
            }
        }

        private static string BytesToHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            for (int i = 0; i < bytes.Length; i++)
            {
                sb.Append(bytes[i].ToString("x2"));
            }
            return sb.ToString();
        }

        private static long UnixNowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static JavaScriptSerializer CreateSerializer()
        {
            var s = new JavaScriptSerializer();
            s.MaxJsonLength = 4 * 1024 * 1024;
            return s;
        }

        public async Task RunAsync(CancellationToken stopToken)
        {
            int backoffSec = 1;
            var cleanupTask = Task.Run(() => StalePartCleanupLoopAsync(stopToken), stopToken);

            while (!stopToken.IsCancellationRequested)
            {
                try
                {
                    await ConnectAndServeOnceAsync(stopToken);
                    backoffSec = 1;
                }
                catch (OperationCanceledException)
                {
                    if (stopToken.IsCancellationRequested) break;
                }
                catch (Exception ex)
                {
                    _log.Warn("连接中断/失败: " + FormatExceptionChain(ex));
                }

                if (stopToken.IsCancellationRequested) break;

                int jitterMs = _rng.Next(0, 1000);
                int delayMs = backoffSec * 1000 + jitterMs;
                _log.Info(string.Format("将在 {0:F1}s 后重连 {1}", delayMs / 1000.0, _config.ServerWssUrl));
                try
                {
                    await Task.Delay(delayMs, stopToken);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                backoffSec = Math.Min(backoffSec * 2, 30);
            }

            try { await cleanupTask; } catch { }
        }

        private async Task ConnectAndServeOnceAsync(CancellationToken stopToken)
        {
            using (var ws = new ClientWebSocket())
            using (var connCts = CancellationTokenSource.CreateLinkedTokenSource(stopToken))
            {
                _ws = ws;
                _log.Info("正在连接服务端: " + _config.ServerWssUrl);
                await ws.ConnectAsync(new Uri(_config.ServerWssUrl), connCts.Token);
                _lastServerActivityUtc = DateTime.UtcNow;

                var caps = new List<string> { "file", "text" };
                if (_config.ExecEnabled) caps.Add("exec");
                var helloData = new Dictionary<string, object>
                {
                    { "deviceId", _config.DeviceId },
                    { "hostname", Environment.MachineName },
                    { "os", Environment.OSVersion.VersionString },
                    { "arch", Environment.Is64BitOperatingSystem ? "x64" : "x86" },
                    { "agentVer", AgentVersion },
                    { "capabilities", caps.ToArray() },
                    { "localIps", CollectLocalIps().ToArray() },
                    { "token", _config.DeviceToken }
                };

                await SendEnvelopeAsync(ws, "hello-" + Guid.NewGuid().ToString("N").Substring(0, 8), "hello", helloData, connCts.Token);

                EnsureInboxWatcher(ws);

                // 启动读超时看门狗（3 次心跳无任何消息主动断连重连）
                var watchdogTask = Task.Run(async () =>
                {
                    while (!connCts.IsCancellationRequested)
                    {
                        try { await Task.Delay(5000, connCts.Token); } catch { break; }
                        double idleSec = (DateTime.UtcNow - _lastServerActivityUtc).TotalSeconds;
                        if (idleSec > _heartbeatSec * 3 + 5)
                        {
                            _log.Warn(string.Format("服务端静默 {0:F0}s，主动触发重连", idleSec));
                            connCts.Cancel();
                            break;
                        }
                    }
                });

                try
                {
                    await ReceiveLoopAsync(ws, connCts.Token);
                }
                finally
                {
                    connCts.Cancel();
                    _ws = null;
                }
                try { await watchdogTask; } catch { }
            }
        }

        private async Task ReceiveLoopAsync(ClientWebSocket ws, CancellationToken ct)
        {
            var buf = new byte[BufferSize];
            var ms = new MemoryStream();

            while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                ms.SetLength(0);
                WebSocketReceiveResult result;
                do
                {
                    result = await ws.ReceiveAsync(new ArraySegment<byte>(buf), ct);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        _log.Info("服务端关闭连接: " + result.CloseStatus + " " + result.CloseStatusDescription);
                        return;
                    }
                    if (result.MessageType == WebSocketMessageType.Binary)
                    {
                        _log.Warn("控制面收到非法二进制帧，断开连接");
                        return;
                    }
                    ms.Write(buf, 0, result.Count);
                    if (ms.Length > 2 * 1024 * 1024)
                    {
                        _log.Warn("控制面单帧超过 2MB 上限，断开连接");
                        return;
                    }
                }
                while (!result.EndOfMessage);

                _lastServerActivityUtc = DateTime.UtcNow;
                string json = Encoding.UTF8.GetString(ms.ToArray());
                await HandleIncomingMessageAsync(ws, json, ct);
            }
        }

        private async Task HandleIncomingMessageAsync(ClientWebSocket ws, string json, CancellationToken ct)
        {
            Dictionary<string, object> msg;
            try
            {
                msg = CreateSerializer().Deserialize<Dictionary<string, object>>(json);
            }
            catch (Exception ex)
            {
                _log.Warn("解析服务端 JSON 失败: " + ex.Message);
                return;
            }

            if (msg == null) return;
            string id = GetStr(msg, "id", "");
            string type = GetStr(msg, "type", "");
            var data = GetDict(msg, "data");

            if (type == "hello.ok")
            {
                _heartbeatSec = GetInt(data, "heartbeatSec", 15);
                string connId = GetStr(data, "connId", "");
                _log.Info("握手成功，connId=" + connId + " heartbeatSec=" + _heartbeatSec);
                return;
            }

            if (type == "err" && id.StartsWith("hello-", StringComparison.Ordinal))
            {
                _log.Error("设备鉴权失败: " + GetStr(data, "msg", ""));
                throw new UnauthorizedAccessException("设备鉴权失败");
            }

            if (type == "ping")
            {
                var pong = new Dictionary<string, object>
                {
                    { "uptimeSec", (long)(DateTime.UtcNow - _startedAtUtc).TotalSeconds },
                    { "activeTasks", _activeTransfers.Count }
                };
                await SendEnvelopeAsync(ws, id, "pong", pong, ct);
                return;
            }

            // 业务信令分发
            var sw = Stopwatch.StartNew();
            string errCode = null;
            string errMsg = null;
            Dictionary<string, object> okData = null;

            try
            {
                if (type == "text.set")
                {
                    okData = HandleTextSet(data);
                }
                else if (type == "text.get")
                {
                    okData = HandleTextGet(data);
                }
                else if (type == "file.list")
                {
                    okData = HandleFileList(data);
                }
                else if (type == "file.pull")
                {
                    okData = HandleFilePullStart(data);
                }
                else if (type == "file.push")
                {
                    okData = HandleFilePushStart(data);
                }
                else if (type == "file.cancel")
                {
                    okData = HandleFileCancel(data);
                }
                else if (type.StartsWith("exec.", StringComparison.Ordinal))
                {
                    if (!_config.ExecEnabled)
                    {
                        errCode = "E_DENY";
                        errMsg = "执行器已禁用（execEnabled=false，需在本机 config.json 里开启）";
                    }
                    else if (type == "exec.run")
                    {
                        // 执行可能很长：不阻塞控制面收包循环（心跳/其他信令照常处理），
                        // 结果由后台任务自行回传同一个 id
                        DispatchExecRun(ws, id, data, ct);
                        return;
                    }
                    else
                    {
                        errCode = "E_INTERNAL";
                        errMsg = "不支持的执行器信令: " + type;
                    }
                }
                else
                {
                    errCode = "E_INTERNAL";
                    errMsg = "不支持的消息类型: " + type;
                }
            }
            catch (PathDeniedException pex)
            {
                errCode = "E_DENY";
                errMsg = pex.Message;
            }
            catch (FileNotFoundException fex)
            {
                errCode = "E_NOFILE";
                errMsg = fex.Message;
            }
            catch (DirectoryNotFoundException dex)
            {
                errCode = "E_NOFILE";
                errMsg = dex.Message;
            }
            catch (AgentCodedException cex)
            {
                errCode = cex.Code;
                errMsg = cex.Message;
            }
            catch (Exception ex)
            {
                errCode = "E_INTERNAL";
                errMsg = ex.Message;
            }

            sw.Stop();
            if (errCode != null)
            {
                await SendErrorAsync(ws, id, errCode, errMsg, ct);
            }
            else
            {
                if (okData == null) okData = new Dictionary<string, object>();
                okData["elapsedMs"] = sw.ElapsedMilliseconds;
                await SendEnvelopeAsync(ws, id, "ok", okData, ct);
            }
        }

        // ================= 本机 IP / inbox 变更上报 =================

        private static List<string> CollectLocalIps()
        {
            var list = new List<string>();
            try
            {
                var host = System.Net.Dns.GetHostEntry(System.Net.Dns.GetHostName());
                foreach (var ip in host.AddressList)
                {
                    if (ip.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork) continue;
                    if (System.Net.IPAddress.IsLoopback(ip)) continue;
                    string s = ip.ToString();
                    if (s.StartsWith("169.254.")) continue; // APIPA 自动私有地址无意义
                    if (!list.Contains(s)) list.Add(s);
                }
            }
            catch (Exception ex)
            {
                // 拿不到网卡信息不影响主流程
                System.Diagnostics.Debug.WriteLine("CollectLocalIps 失败: " + ex.Message);
            }
            return list;
        }

        private void EnsureInboxWatcher(ClientWebSocket ws)
        {
            if (_inboxWatcher != null) return;
            try
            {
                Directory.CreateDirectory(_config.InboxDir);
                var watcher = new FileSystemWatcher(_config.InboxDir, "*");
                watcher.IncludeSubdirectories = false;
                watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size;
                watcher.Changed += OnInboxChanged;
                watcher.Created += OnInboxChanged;
                watcher.Renamed += OnInboxRenamed;
                watcher.EnableRaisingEvents = true;
                _inboxWatcher = watcher;
                _log.Info("inbox 变更监听已启用: " + _config.InboxDir);
            }
            catch (Exception ex)
            {
                _log.Warn("inbox 监听启用失败（不影响收发）: " + ex.Message);
            }
        }

        private bool ShouldIgnoreInboxFile(string fullPath)
        {
            string name = Path.GetFileName(fullPath);
            if (string.IsNullOrEmpty(name)) return true;
            if (name.StartsWith(".part.", StringComparison.OrdinalIgnoreCase)) return true;
            if (name.StartsWith(".inbox-latest.txt", StringComparison.OrdinalIgnoreCase)) return true;
            // HandleTextSet 写入的 text-*.txt 属于出站文本，不算"收到文件"
            if (name.StartsWith("text-", StringComparison.OrdinalIgnoreCase) && name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private void OnInboxRenamed(object sender, RenamedEventArgs e)
        {
            if (ShouldIgnoreInboxFile(e.FullPath)) return;
            lock (_inboxLock) { _inboxPending.Add(e.FullPath); }
            ScheduleInboxFlush();
        }

        private void OnInboxChanged(object sender, FileSystemEventArgs e)
        {
            if (ShouldIgnoreInboxFile(e.FullPath)) return;
            lock (_inboxLock) { _inboxPending.Add(e.FullPath); }
            ScheduleInboxFlush();
        }

        private void ScheduleInboxFlush()
        {
            lock (_inboxLock)
            {
                if (_inboxDebounce == null)
                {
                    _inboxDebounce = new Timer(InboxFlushTick, null, 500, Timeout.Infinite);
                }
                else
                {
                    _inboxDebounce.Change(500, Timeout.Infinite);
                }
            }
        }

        private void InboxFlushTick(object state)
        {
            var ws = _ws;
            List<string> paths;
            lock (_inboxLock)
            {
                paths = new List<string>(_inboxPending);
                _inboxPending.Clear();
            }
            if (paths.Count == 0) return;
            if (ws == null || ws.State != WebSocketState.Open)
            {
                return; // 断线期间的变更不补发，下次连上后由前端主动刷新
            }

            var files = new List<Dictionary<string, object>>();
            foreach (var p in paths)
            {
                try
                {
                    var fi = new FileInfo(p);
                    if (!fi.Exists) continue;
                    files.Add(new Dictionary<string, object>
                    {
                        { "name", fi.Name },
                        { "path", fi.FullName },
                        { "size", fi.Length },
                        { "modifiedAt", (long)(fi.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds }
                    });
                }
                catch
                {
                    // 文件刚被删除/占用，忽略
                }
            }
            if (files.Count == 0) return;

            try
            {
                var payload = new Dictionary<string, object>
                {
                    { "v", 1 },
                    { "id", "evt-" + Guid.NewGuid().ToString("N").Substring(0, 8) },
                    { "type", "inbox.inbound" },
                    { "ts", UnixNowMs() },
                    { "data", new Dictionary<string, object> { { "files", files.ToArray() } } }
                };
                string json = CreateSerializer().Serialize(payload);
                _sendLock.Wait(3000);
                try
                {
                    var bytes = Encoding.UTF8.GetBytes(json);
                    ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None)
                      .GetAwaiter().GetResult();
                }
                finally
                {
                    _sendLock.Release();
                }
                _log.Info(string.Format("已上报 inbox.inbound: {0} 个文件", files.Count));
            }
            catch (Exception ex)
            {
                _log.Warn("上报 inbox.inbound 失败: " + ex.Message);
            }
        }

        // ================= P2 受控执行器 =================

        private readonly SemaphoreSlim _execSlots = new SemaphoreSlim(2, 2);

        private void DispatchExecRun(ClientWebSocket ws, string id, Dictionary<string, object> data, CancellationToken ct)
        {
            Task.Run(async () =>
            {
                var sw = Stopwatch.StartNew();
                Dictionary<string, object> okData = null;
                string errCode = null;
                string errMsg = null;

                try
                {
                    okData = HandleExecRun(data);
                }
                catch (PathDeniedException pex)
                {
                    errCode = "E_DENY";
                    errMsg = pex.Message;
                }
                catch (AgentCodedException cex)
                {
                    errCode = cex.Code;
                    errMsg = cex.Message;
                }
                catch (DirectoryNotFoundException dex)
                {
                    errCode = "E_NOFILE";
                    errMsg = dex.Message;
                }
                catch (Exception ex)
                {
                    _log.Error("exec.run 异常: " + FormatExceptionChain(ex));
                    errCode = "E_INTERNAL";
                    errMsg = ex.Message;
                }

                // C# 5 不允许在 catch 块里 await，所以统一在 catch 外回传
                try
                {
                    if (errCode != null)
                    {
                        await SendErrorAsync(ws, id, errCode, errMsg, ct);
                    }
                    else
                    {
                        okData["elapsedMs"] = sw.ElapsedMilliseconds;
                        await SendEnvelopeAsync(ws, id, "ok", okData, ct);
                    }
                }
                catch (Exception sendEx)
                {
                    _log.Warn("回传 exec 结果失败: " + sendEx.Message);
                }
            });
        }

        private Dictionary<string, object> HandleExecRun(Dictionary<string, object> data)
        {
            if (!_config.ExecEnabled)
            {
                throw new AgentCodedException("E_DENY", "执行器已禁用（execEnabled=false）");
            }

            string script = GetStr(data, "script", "");
            if (string.IsNullOrWhiteSpace(script))
            {
                throw new AgentCodedException("E_INTERNAL", "script 不能为空");
            }
            if (script.Length > 256 * 1024)
            {
                throw new AgentCodedException("E_LIMIT", "脚本超过 256KB 上限");
            }

            string shell = GetStr(data, "shell", "powershell");
            int timeoutMs = GetInt(data, "timeoutMs", 30000);
            if (timeoutMs < 1000) timeoutMs = 1000;
            if (timeoutMs > 600000) timeoutMs = 600000;

            string workDirReq = GetStr(data, "workDir", "");
            string workDir = null;
            if (!string.IsNullOrWhiteSpace(workDirReq))
            {
                // 工作目录也走白名单，避免被当成任意路径探测手段
                workDir = _pathGuard.ValidateAndResolve(workDirReq, true);
                if (!Directory.Exists(workDir))
                {
                    throw new DirectoryNotFoundException("工作目录不存在: " + workDir);
                }
            }

            if (!_execSlots.Wait(3000))
            {
                throw new AgentCodedException("E_BUSY", "并发执行已达上限（2），请稍后重试");
            }
            try
            {
                string execDir = Path.Combine(_config.LogsDir, "exec");
                ExecResult r = ExecRunner.Run(shell, script, timeoutMs, workDir, execDir, _log);
                return new Dictionary<string, object>
                {
                    { "exitCode", r.ExitCode },
                    { "stdout", r.Stdout },
                    { "stderr", r.Stderr },
                    { "durationMs", r.DurationMs },
                    { "timedOut", r.TimedOut },
                    { "shell", r.Shell },
                    { "scriptPath", r.ScriptPath },
                    { "stdoutBytes", r.StdoutBytes },
                    { "stderrBytes", r.StderrBytes },
                    { "stdoutTruncated", r.StdoutTruncated },
                    { "stderrTruncated", r.StderrTruncated }
                };
            }
            finally
            {
                _execSlots.Release();
            }
        }

        private Dictionary<string, object> HandleTextSet(Dictionary<string, object> data)
        {
            string target = GetStr(data, "target", "inbox");
            if (string.Equals(target, "clipboard", StringComparison.OrdinalIgnoreCase))
            {
                throw new AgentCodedException("E_NO_SESSION", "当前未安装桌面助手（Session 0 无法直接访问剪贴板）");
            }

            string text = GetStr(data, "text", "");
            string inbox = _pathGuard.ValidateAndResolve(_config.InboxDir, false);
            Directory.CreateDirectory(inbox);

            string latestFile = Path.Combine(inbox, ".inbox-latest.txt");
            File.WriteAllText(latestFile, text, new UTF8Encoding(false));

            string stampFile = Path.Combine(inbox, "text-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".txt");
            File.WriteAllText(stampFile, text, new UTF8Encoding(false));

            return new Dictionary<string, object>
            {
                { "target", "inbox" },
                { "savedPath", stampFile },
                { "bytes", Encoding.UTF8.GetByteCount(text) }
            };
        }

        private Dictionary<string, object> HandleTextGet(Dictionary<string, object> data)
        {
            string target = GetStr(data, "target", "inbox");
            if (string.Equals(target, "clipboard", StringComparison.OrdinalIgnoreCase))
            {
                throw new AgentCodedException("E_NO_SESSION", "当前未安装桌面助手（Session 0 无法直接访问剪贴板）");
            }

            string inbox = _pathGuard.ValidateAndResolve(_config.InboxDir, false);
            string latestFile = Path.Combine(inbox, ".inbox-latest.txt");
            if (!File.Exists(latestFile))
            {
                return new Dictionary<string, object>
                {
                    { "text", "" },
                    { "updatedAt", 0L }
                };
            }

            byte[] raw = File.ReadAllBytes(latestFile);
            string text = EncodingHelper.DecodeBytesToString(raw);
            long mtime = (long)(File.GetLastWriteTimeUtc(latestFile) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            return new Dictionary<string, object>
            {
                { "text", text },
                { "updatedAt", mtime }
            };
        }

        private Dictionary<string, object> HandleFileList(Dictionary<string, object> data)
        {
            string reqPath = GetStr(data, "path", "");
            string pattern = GetStr(data, "pattern", "");
            int limit = GetInt(data, "limit", 500);
            if (limit < 1) limit = 1;
            if (limit > 2000) limit = 2000;

            string dirPath = _pathGuard.ValidateAndResolve(reqPath, true);
            if (!Directory.Exists(dirPath))
            {
                throw new DirectoryNotFoundException("目录不存在: " + dirPath);
            }

            Regex globRegex = null;
            if (!string.IsNullOrWhiteSpace(pattern))
            {
                string regexPattern = "^" + Regex.Escape(pattern).Replace("\\*", ".*").Replace("\\?", ".") + "$";
                globRegex = new Regex(regexPattern, RegexOptions.IgnoreCase);
            }

            var entries = new List<Dictionary<string, object>>();
            bool truncated = false;
            var di = new DirectoryInfo(dirPath);

            foreach (FileSystemInfo fsi in di.EnumerateFileSystemInfos())
            {
                if (fsi.Name.StartsWith(".part.", StringComparison.OrdinalIgnoreCase)) continue;
                if (globRegex != null && !globRegex.IsMatch(fsi.Name)) continue;

                if (entries.Count >= limit)
                {
                    truncated = true;
                    break;
                }

                bool isDir = (fsi.Attributes & FileAttributes.Directory) != 0;
                long size = 0;
                if (!isDir)
                {
                    var fi = fsi as FileInfo;
                    if (fi != null) size = fi.Length;
                }
                long mtime = (long)(fsi.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;

                entries.Add(new Dictionary<string, object>
                {
                    { "name", fsi.Name },
                    { "size", size },
                    { "mtime", mtime },
                    { "isDir", isDir }
                });
            }

            return new Dictionary<string, object>
            {
                { "resolvedPath", dirPath },
                { "entries", entries.ToArray() },
                { "truncated", truncated }
            };
        }

        private Dictionary<string, object> HandleFilePullStart(Dictionary<string, object> data)
        {
            string transferId = GetStr(data, "transferId", "");
            string url = GetStr(data, "url", "");
            string destRaw = GetStr(data, "destPath", "");
            long expectedSize = GetLong(data, "size", 0);
            string expectedSha = GetStr(data, "sha256", "").ToLowerInvariant();
            string conflict = GetStr(data, "conflict", "rename");

            if (string.IsNullOrEmpty(transferId) || string.IsNullOrEmpty(url))
            {
                throw new AgentCodedException("E_INTERNAL", "缺少 transferId 或 url");
            }
            if (_activeTransfers.Count >= _config.MaxConcurrentTransfers)
            {
                throw new AgentCodedException("E_LIMIT", "超出单设备最大并发传输数");
            }

            string resolvedDest = _pathGuard.ValidateAndResolve(destRaw, false);
            string parentDir = Path.GetDirectoryName(resolvedDest);
            if (string.IsNullOrEmpty(parentDir))
            {
                throw new PathDeniedException("目标路径无效");
            }
            // 校验父目录本身同样在白名单内
            _pathGuard.ValidateAndResolve(parentDir, false);

            if (string.Equals(conflict, "reject", StringComparison.OrdinalIgnoreCase) && File.Exists(resolvedDest))
            {
                throw new AgentCodedException("E_EXISTS", "目标文件已存在且策略为 reject");
            }

            var cts = new CancellationTokenSource();
            if (!_activeTransfers.TryAdd(transferId, cts))
            {
                cts.Dispose();
                throw new AgentCodedException("E_BUSY", "重复的 transferId: " + transferId);
            }

            Task.Run(() => ExecutePullWorkerAsync(transferId, url, resolvedDest, expectedSize, expectedSha, conflict, cts));
            return new Dictionary<string, object> { { "accepted", true }, { "transferId", transferId } };
        }

        private async Task ExecutePullWorkerAsync(
            string transferId,
            string url,
            string resolvedDest,
            long expectedSize,
            string expectedSha,
            string conflict,
            CancellationTokenSource cts)
        {
            var sw = Stopwatch.StartNew();
            PowerGuard.Acquire();
            string parentDir = Path.GetDirectoryName(resolvedDest);
            Directory.CreateDirectory(parentDir);
            string partPath = Path.Combine(parentDir, ".part." + transferId);

            bool ok = false;
            string finalPath = null;
            string errCode = null;
            string errMsg = null;
            string actualSha = null;

            try
            {
                int maxAttempts = 3;
                for (int attempt = 1; attempt <= maxAttempts; attempt++)
                {
                    cts.Token.ThrowIfCancellationRequested();
                    long offset = File.Exists(partPath) ? new FileInfo(partPath).Length : 0;
                    if (expectedSize > 0 && offset > expectedSize)
                    {
                        File.Delete(partPath);
                        offset = 0;
                    }

                    bool retry = false;
                    try
                    {
                        await DownloadWithRangeAsync(transferId, url, partPath, offset, expectedSize, cts.Token);
                        break;
                    }
                    catch (OperationCanceledException)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        if (attempt >= maxAttempts) throw;
                        _log.Warn(string.Format("transfer {0} 第 {1} 次拉取失败，尝试 Range 续传: {2}", transferId, attempt, ex.Message));
                        retry = true;
                    }
                    if (retry)
                    {
                        await Task.Delay(1000 * attempt, cts.Token);
                    }
                }

                // 全文件 SHA-256 校验
                actualSha = ComputeFileSha256(partPath);
                if (!string.IsNullOrEmpty(expectedSha) &&
                    !string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                {
                    throw new AgentCodedException("E_SHA", "SHA-256 校验失败，期望 " + expectedSha + "，实际 " + actualSha);
                }

                finalPath = ResolveConflictTarget(resolvedDest, conflict);
                if (File.Exists(finalPath))
                {
                    File.Delete(finalPath);
                }
                File.Move(partPath, finalPath);
                ok = true;
            }
            catch (OperationCanceledException)
            {
                errCode = "E_CANCELED";
                errMsg = "传输已取消";
                SafeDelete(partPath);
            }
            catch (AgentCodedException cex)
            {
                errCode = cex.Code;
                errMsg = cex.Message;
                SafeDelete(partPath);
            }
            catch (Exception ex)
            {
                errCode = "E_INTERNAL";
                errMsg = ex.Message;
                SafeDelete(partPath);
            }
            finally
            {
                sw.Stop();
                CancellationTokenSource removed;
                _activeTransfers.TryRemove(transferId, out removed);
                cts.Dispose();
                PowerGuard.Release();
            }

            var resultData = new Dictionary<string, object>
            {
                { "transferId", transferId },
                { "ok", ok },
                { "elapsedMs", sw.ElapsedMilliseconds }
            };
            if (ok)
            {
                resultData["finalPath"] = finalPath;
                resultData["size"] = new FileInfo(finalPath).Length;
                resultData["sha256"] = actualSha;
            }
            else
            {
                resultData["code"] = errCode ?? "E_INTERNAL";
                resultData["msg"] = errMsg ?? "传输失败";
            }

            await SendEventBestEffortAsync("file.result", resultData);
        }

        private async Task DownloadWithRangeAsync(
            string transferId,
            string url,
            string partPath,
            long offset,
            long expectedSize,
            CancellationToken ct)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 60000;
            req.ReadWriteTimeout = 60000;
            if (offset > 0)
            {
                req.AddRange(offset);
            }

            using (ct.Register(() => { try { req.Abort(); } catch { } }))
            using (var resp = (HttpWebResponse)await req.GetResponseAsync())
            using (Stream respStream = resp.GetResponseStream())
            {
                bool isPartial = resp.StatusCode == HttpStatusCode.PartialContent;
                FileMode mode = (offset > 0 && isPartial) ? FileMode.Append : FileMode.Create;
                long bytesDone = (offset > 0 && isPartial) ? offset : 0;
                long bytesTotal = expectedSize > 0 ? expectedSize : (resp.ContentLength > 0 ? resp.ContentLength + bytesDone : 0);

                using (var fs = new FileStream(partPath, mode, FileAccess.Write, FileShare.None, BufferSize, true))
                {
                    var buf = new byte[BufferSize];
                    long lastProgressMs = UnixNowMs();
                    int read;
                    while ((read = await respStream.ReadAsync(buf, 0, buf.Length, ct)) > 0)
                    {
                        await fs.WriteAsync(buf, 0, read, ct);
                        bytesDone += read;
                        long now = UnixNowMs();
                        if (now - lastProgressMs >= 500)
                        {
                            lastProgressMs = now;
                            await SendEventBestEffortAsync("file.progress", new Dictionary<string, object>
                            {
                                { "transferId", transferId },
                                { "bytesDone", bytesDone },
                                { "bytesTotal", bytesTotal }
                            });
                        }
                    }
                    await fs.FlushAsync(ct);
                }
            }
        }

        private Dictionary<string, object> HandleFilePushStart(Dictionary<string, object> data)
        {
            string transferId = GetStr(data, "transferId", "");
            string url = GetStr(data, "url", "");
            string srcRaw = GetStr(data, "srcPath", "");

            if (string.IsNullOrEmpty(transferId) || string.IsNullOrEmpty(url))
            {
                throw new AgentCodedException("E_INTERNAL", "缺少 transferId 或 url");
            }
            if (_activeTransfers.Count >= _config.MaxConcurrentTransfers)
            {
                throw new AgentCodedException("E_LIMIT", "超出单设备最大并发传输数");
            }

            string resolvedSrc = _pathGuard.ValidateAndResolve(srcRaw, false);
            if (!File.Exists(resolvedSrc))
            {
                throw new FileNotFoundException("文件不存在: " + resolvedSrc);
            }

            var fi = new FileInfo(resolvedSrc);
            var cts = new CancellationTokenSource();
            if (!_activeTransfers.TryAdd(transferId, cts))
            {
                cts.Dispose();
                throw new AgentCodedException("E_BUSY", "重复的 transferId: " + transferId);
            }

            Task.Run(() => ExecutePushWorkerAsync(transferId, url, resolvedSrc, fi.Length, cts));

            long mtime = (long)(fi.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            return new Dictionary<string, object>
            {
                { "accepted", true },
                { "transferId", transferId },
                { "size", fi.Length },
                { "mtime", mtime }
            };
        }

        private async Task ExecutePushWorkerAsync(
            string transferId,
            string url,
            string resolvedSrc,
            long fileSize,
            CancellationTokenSource cts)
        {
            var sw = Stopwatch.StartNew();
            PowerGuard.Acquire();
            bool ok = false;
            string actualSha = null;
            string errCode = null;
            string errMsg = null;

            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "PUT";
                req.ContentType = "application/octet-stream";
                req.AllowWriteStreamBuffering = false; // 关键：避免大文件缓存在内存
                req.ContentLength = fileSize;
                req.Timeout = 60000;
                req.ReadWriteTimeout = 60000;

                using (cts.Token.Register(() => { try { req.Abort(); } catch { } }))
                using (var sha = SHA256.Create())
                {
                    using (Stream reqStream = await req.GetRequestStreamAsync())
                    using (var fs = new FileStream(resolvedSrc, FileMode.Open, FileAccess.Read, FileShare.Read, BufferSize, true))
                    {
                        var buf = new byte[BufferSize];
                        long bytesDone = 0;
                        long lastProgressMs = UnixNowMs();
                        int read;
                        while ((read = await fs.ReadAsync(buf, 0, buf.Length, cts.Token)) > 0)
                        {
                            sha.TransformBlock(buf, 0, read, null, 0);
                            await reqStream.WriteAsync(buf, 0, read, cts.Token);
                            bytesDone += read;
                            long now = UnixNowMs();
                            if (now - lastProgressMs >= 500)
                            {
                                lastProgressMs = now;
                                await SendEventBestEffortAsync("file.progress", new Dictionary<string, object>
                                {
                                    { "transferId", transferId },
                                    { "bytesDone", bytesDone },
                                    { "bytesTotal", fileSize }
                                });
                            }
                        }
                        sha.TransformFinalBlock(new byte[0], 0, 0);
                        actualSha = BytesToHex(sha.Hash);
                    }

                    using (var resp = (HttpWebResponse)await req.GetResponseAsync())
                    {
                        if ((int)resp.StatusCode < 200 || (int)resp.StatusCode >= 300)
                        {
                            throw new AgentCodedException("E_INTERNAL", "服务端返回状态码 " + (int)resp.StatusCode);
                        }
                    }
                }
                ok = true;
            }
            catch (OperationCanceledException)
            {
                errCode = "E_CANCELED";
                errMsg = "上传已取消";
            }
            catch (AgentCodedException cex)
            {
                errCode = cex.Code;
                errMsg = cex.Message;
            }
            catch (Exception ex)
            {
                errCode = "E_INTERNAL";
                errMsg = ex.Message;
            }
            finally
            {
                sw.Stop();
                CancellationTokenSource removed;
                _activeTransfers.TryRemove(transferId, out removed);
                cts.Dispose();
                PowerGuard.Release();
            }

            var resultData = new Dictionary<string, object>
            {
                { "transferId", transferId },
                { "ok", ok },
                { "elapsedMs", sw.ElapsedMilliseconds }
            };
            if (ok)
            {
                resultData["size"] = fileSize;
                resultData["sha256"] = actualSha;
            }
            else
            {
                resultData["code"] = errCode ?? "E_INTERNAL";
                resultData["msg"] = errMsg ?? "推送失败";
            }

            await SendEventBestEffortAsync("file.result", resultData);
        }

        private Dictionary<string, object> HandleFileCancel(Dictionary<string, object> data)
        {
            string transferId = GetStr(data, "transferId", "");
            CancellationTokenSource cts;
            if (_activeTransfers.TryGetValue(transferId, out cts))
            {
                try { cts.Cancel(); } catch { }
                return new Dictionary<string, object> { { "canceled", true } };
            }
            return new Dictionary<string, object> { { "canceled", false } };
        }

        private static string ResolveConflictTarget(string destPath, string conflict)
        {
            if (!File.Exists(destPath)) return destPath;
            if (string.Equals(conflict, "overwrite", StringComparison.OrdinalIgnoreCase)) return destPath;
            if (string.Equals(conflict, "reject", StringComparison.OrdinalIgnoreCase))
            {
                throw new AgentCodedException("E_EXISTS", "目标文件已存在");
            }
            // 默认 rename: file (1).ext
            string dir = Path.GetDirectoryName(destPath);
            string stem = Path.GetFileNameWithoutExtension(destPath);
            string ext = Path.GetExtension(destPath);
            for (int i = 1; i <= 9999; i++)
            {
                string candidate = Path.Combine(dir, string.Format("{0} ({1}){2}", stem, i, ext));
                if (!File.Exists(candidate)) return candidate;
            }
            return Path.Combine(dir, string.Format("{0}-{1}{2}", stem, Guid.NewGuid().ToString("N").Substring(0, 6), ext));
        }

        private static string ComputeFileSha256(string filePath)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, BufferSize))
            {
                return BytesToHex(sha.ComputeHash(fs));
            }
        }

        private static void SafeDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }

        private async Task StalePartCleanupLoopAsync(CancellationToken stopToken)
        {
            while (!stopToken.IsCancellationRequested)
            {
                try { await Task.Delay(TimeSpan.FromMinutes(30), stopToken); } catch { break; }
                try
                {
                    foreach (string root in _config.AllowedRoots)
                    {
                        if (!Directory.Exists(root)) continue;
                        foreach (string f in Directory.EnumerateFiles(root, ".part.*", SearchOption.AllDirectories))
                        {
                            string name = Path.GetFileName(f);
                            string trId = name.Length > 6 ? name.Substring(6) : "";
                            if (_activeTransfers.ContainsKey(trId)) continue;
                            if ((DateTime.UtcNow - File.GetLastWriteTimeUtc(f)).TotalHours > 24)
                            {
                                SafeDelete(f);
                            }
                        }
                    }
                }
                catch { }
            }
        }

        private async Task SendEventBestEffortAsync(string type, Dictionary<string, object> data)
        {
            ClientWebSocket ws = _ws;
            if (ws == null || ws.State != WebSocketState.Open) return;
            try
            {
                string id = "ev-" + Guid.NewGuid().ToString("N").Substring(0, 8);
                await SendEnvelopeAsync(ws, id, type, data, CancellationToken.None);
            }
            catch { }
        }

        private async Task SendErrorAsync(ClientWebSocket ws, string id, string code, string msg, CancellationToken ct)
        {
            var data = new Dictionary<string, object>
            {
                { "code", code },
                { "msg", msg }
            };
            await SendEnvelopeAsync(ws, id, "err", data, ct);
        }

        private async Task SendEnvelopeAsync(ClientWebSocket ws, string id, string type, Dictionary<string, object> data, CancellationToken ct)
        {
            var env = new Dictionary<string, object>
            {
                { "v", 1 },
                { "id", id },
                { "type", type },
                { "ts", UnixNowMs() },
                { "data", data ?? new Dictionary<string, object>() }
            };
            string json = CreateSerializer().Serialize(env);
            byte[] bytes = Encoding.UTF8.GetBytes(json);

            await _sendLock.WaitAsync(ct);
            try
            {
                if (ws.State == WebSocketState.Open)
                {
                    await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, ct);
                }
            }
            finally
            {
                _sendLock.Release();
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v))
            {
                var sub = v as Dictionary<string, object>;
                if (sub != null) return sub;
            }
            return new Dictionary<string, object>();
        }

        private static string GetStr(Dictionary<string, object> d, string key, string fallback)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return v.ToString();
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            object v;
            int n;
            if (d != null && d.TryGetValue(key, out v) && v != null && int.TryParse(v.ToString(), out n)) return n;
            return fallback;
        }

        private static long GetLong(Dictionary<string, object> d, string key, long fallback)
        {
            object v;
            long n;
            if (d != null && d.TryGetValue(key, out v) && v != null && long.TryParse(v.ToString(), out n)) return n;
            return fallback;
        }
    }

    public class AgentCodedException : Exception
    {
        public string Code { get; private set; }
        public AgentCodedException(string code, string msg) : base(msg) { Code = code; }
    }
}
