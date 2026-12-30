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
using System.Runtime.InteropServices;

namespace AnyDoorAgent
{
    public class AgentCore
    {
        public const string AgentVersion = "0.2.3";
        private const int BufferSize = 65536; // 64KB，低于 .NET 85KB LOH 阈值

        private readonly AgentConfig _config;
        private volatile PathGuard _pathGuard;
        private readonly object _configLock = new object();
        private readonly AgentLogger _log;
        private readonly PluginRuntime _plugins;
        private readonly DateTime _startedAtUtc = DateTime.UtcNow;
        private readonly SemaphoreSlim _sendLock = new SemaphoreSlim(1, 1);
        private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeTransfers =
            new ConcurrentDictionary<string, CancellationTokenSource>();
        private readonly Random _rng = new Random();

        private ClientWebSocket _ws;
        private int _heartbeatSec = 15;
        // 身份记作废只尝试一次，避免「拒绝→回退→又拒绝」无限循环
        private bool _identityResetTried = false;
        private DateTime _lastServerActivityUtc = DateTime.UtcNow;

        // 本机识别服务（127.0.0.1 only）：浏览器同机探测 deviceId，规避 NAT 下 IP 误判
        private IdentityServer _identityServer;
        // 多网单进程（2026-12-09）：由 AgentHost 统一持有一个 identity 服务，各 profile 共用一个端口
        private readonly IdentityServer _sharedIdentity;

        // 免登录凭据：随 hello 通过 WSS 上报服务端，仅在 127.0.0.1 上暴露给同机浏览器。
        // 重启即轮换；服务端比对通过则直接签发会话（无需密码）。
        private readonly string _webLoginKey = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");

        // 接单状态（presence）：由「本机」决定是否接受远程命令；默认仅收件（最安全）
        //   available    = 可被执行命令 + 可收文本/文件
        //   receive-only = 只收文本/文件，拒绝 exec
        private const string PresenceAvailable = "available";
        private const string PresenceReceiveOnly = "receive-only";
        private const string PresencePaused = "paused";
        private volatile string _presence = PresenceReceiveOnly;
        private long _presenceExpiresAtMs = 0;
        private Timer _presenceTimer;

        // inbox 变更监听（防抖 500ms，向服务端上报 inbox.inbound，聊天视图即出现"收到文件"气泡）
        private FileSystemWatcher _inboxWatcher;
        private readonly object _inboxLock = new object();
        private readonly HashSet<string> _inboxPending = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private Timer _inboxDebounce;

        public AgentCore(AgentConfig config, AgentLogger log)
            : this(config, log, null)
        {
        }

        public AgentCore(AgentConfig config, AgentLogger log, IdentityServer sharedIdentity)
        {
            _config = config;
            _log = log;
            _sharedIdentity = sharedIdentity;
            _pathGuard = new PathGuard(config.InboxDir, config.AllowedRoots, config.AllowAnyPath);
            _plugins = new PluginRuntime(config.AppsDir, log, SendEventBestEffortAsync);

            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            ServicePointManager.DefaultConnectionLimit = 16;
            // 回调是进程级的：按 Host 注册自己这个网的指纹，不能直接覆盖全局回调
            CertificatePinning.Register(config.ServerWssUrl, config.PinnedCertSha256);
        }

        /// <summary>这个 profile 所属的设备网名（identity 自报用）</summary>
        public string ProfileName
        {
            get { return string.IsNullOrEmpty(_config.ProfileName) ? "default" : _config.ProfileName; }
        }

        /// <summary>本机自证端口（多网共用一个）</summary>
        public int IdentityPortValue
        {
            get
            {
                if (_sharedIdentity != null) return _sharedIdentity.Port;
                return _identityServer != null ? _identityServer.Port : 0;
            }
        }

        /// <summary>
        /// 这个 profile 在 /identity 里的那一条：给同机浏览器判断
        /// 「这台机器加入过哪些设备网」（profile 名 + 服务端 http origin + 各自免登录 key）。
        /// </summary>
        public Dictionary<string, object> BuildIdentityEntry()
        {
            return new Dictionary<string, object>
            {
                { "profile", ProfileName },
                { "deviceId", _config.DeviceId },
                { "baseUrl", HttpOriginOf(_config.ServerWssUrl) },
                { "webLoginKey", _webLoginKey },
                { "presence", _presence },
                { "label", Environment.MachineName }
            };
        }

        /// <summary>/local/* 由 AgentHost 按 profile 分发进来（本机目录配置等）</summary>
        public LocalHttpResponse HandleLocalForHost(string method, string pathAndQuery, string bodyStr, Dictionary<string, string> headers)
        {
            return HandleLocalHttp(method, pathAndQuery, bodyStr, headers);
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
            s.MaxJsonLength = 8 * 1024 * 1024;
            return s;
        }

        public async Task RunAsync(CancellationToken stopToken)
        {
            LoadPresence();
            StartIdentityServer();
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

            _plugins.CloseAll();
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

                var caps = new List<string> { "file", "text", "exec" };
                var helloData = new Dictionary<string, object>
                {
                    { "deviceId", _config.DeviceId },
                    { "hostname", Environment.MachineName },
                    { "os", Environment.OSVersion.VersionString },
                    { "arch", Environment.Is64BitOperatingSystem ? "x64" : "x86" },
                    { "agentVer", AgentVersion },
                    { "capabilities", caps.ToArray() },
                    { "localIps", CollectLocalIps().ToArray() },
                    { "macAddresses", CollectMacAddresses().ToArray() },
                    { "platform", "windows" },
                    { "identityPort", IdentityPortValue },
                    { "webLoginKey", _webLoginKey },
                    { "presence", _presence },
                    { "presenceExpiresAt", _presenceExpiresAtMs },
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
                    _plugins.CloseAll();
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
                _identityResetTried = false;

                // 仪器身份稳定：服务端可能在 hello.ok 里下发真实 deviceId（指纹认领时复用旧身份）
                string assignedId = GetStr(data, "deviceId", "");
                if (!string.IsNullOrEmpty(assignedId) &&
                    !string.Equals(assignedId, _config.DeviceId, StringComparison.OrdinalIgnoreCase))
                {
                    string oldLabel = GetStr(data, "label", "");
                    _log.Info("身份已认领: " + _config.DeviceId + " -> " + assignedId +
                              (string.IsNullOrEmpty(oldLabel) ? "" : "（" + oldLabel + "）"));
                    _config.DeviceId = assignedId;
                }

                // 每次上线都把当前身份落盘：重装/换目录后据此复用，而不是变成新机器
                var adoption = GetDict(data, "identityAdopted");
                if (IdentityStore.Remember(_config.IdentityFile, _config.ProfileName, _config.ServerWssUrl,
                                           _config.DeviceId, _config.DeviceToken))
                {
                    if (adoption != null && adoption.Count > 0)
                    {
                        _log.Info("已复用旧身份下的聊天/文件/传输数据（原 deviceId=" +
                                  GetStr(adoption, "previousDeviceId", "?") + "）");
                    }
                }
                else
                {
                    _log.Warn("写入身份记失败（不影响本次运行，但重装后会丢身份）: " + _config.IdentityFile);
                }
                // 上线立即上报本机插件清单（与 agent-node 双端一致）
                var reportTask = Task.Run(async () =>
                {
                    try
                    {
                        await SendEventBestEffortAsync("apps.list", _plugins.GetPublicList());
                    }
                    catch (Exception ex)
                    {
                        _log.Warn("上报小程序清单失败: " + ex.Message);
                    }
                });
                if (reportTask == null) { }
                // 重连握手成功后顺手检查一次更新（内置 5 分钟冷却防抖，控制台模式自动跳过）
                SelfUpdate.KickOff(_config, _log);
                return;
            }

            if (type == "err" && id.StartsWith("hello-", StringComparison.Ordinal))
            {
                string code = GetStr(data, "code", "");
                _log.Error("设备鉴权失败: " + GetStr(data, "msg", ""));

                // 服务端拒绝了本机凭据（设备被移除 / 换了服务端）：先作废旧身份记，
                // 退回安装包自带的凭据重试一次；否则会卡在「鉴权失败 → 重连 → 再失败」死循环。
                if (code == "E_AUTH" && !_identityResetTried)
                {
                    _identityResetTried = true;
                    IdentityStore.Forget(_config.IdentityFile, _config.ProfileName);
                    bool fellBack = !string.IsNullOrEmpty(_config.ConfigDeviceId) &&
                                    !string.IsNullOrEmpty(_config.ConfigDeviceToken) &&
                                    (!string.Equals(_config.DeviceId, _config.ConfigDeviceId, StringComparison.OrdinalIgnoreCase) ||
                                     !string.Equals(_config.DeviceToken, _config.ConfigDeviceToken, StringComparison.Ordinal));
                    if (fellBack)
                    {
                        _log.Warn("本机身份记被服务端拒绝，已作废并退回安装包凭据重试");
                        _config.DeviceId = _config.ConfigDeviceId;
                        _config.DeviceToken = _config.ConfigDeviceToken;
                        try { ws.Abort(); } catch { }
                        return;
                    }
                    _log.Warn("本机身份记被服务端拒绝且无备用凭据，需要重新加入设备网");
                }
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
                else if (type == "file.roots")
                {
                    okData = HandleFileRoots();
                }
                else if (type == "file.pull")
                {
                    okData = HandleFilePullStart(data);
                }
                else if (type == "file.push")
                {
                    okData = HandleFilePushStart(data);
                }
                else if (type == "file.move")
                {
                    okData = HandleFileMove(data);
                }
                else if (type == "file.cancel")
                {
                    okData = HandleFileCancel(data);
                }
                else if (type == "presence.set")
                {
                    okData = HandlePresenceSet(data);
                }
                else if (type == "system.uninstall")
                {
                    okData = HandleUninstall(data);
                }
                else if (type == "presence.get")
                {
                    okData = HandlePresenceGet();
                }
                else if (type == "storage.stat")
                {
                    okData = HandleStorageStat();
                }
                else if (type == "storage.clean")
                {
                    okData = HandleStorageClean(data);
                }
                else if (type == "plugin.stream.data")
                {
                    _plugins.ForwardToWorker(GetStr(data, "sessionId", ""), "stream.data", data.ContainsKey("payload") ? data["payload"] : null);
                    return;
                }
                else if (type == "plugin.signal")
                {
                    _plugins.ForwardToWorker(GetStr(data, "sessionId", ""), "signal", data.ContainsKey("payload") ? data["payload"] : null);
                    return;
                }
                else if (type == "plugin.session.close")
                {
                    _plugins.CloseSession(GetStr(data, "sessionId", ""), GetStr(data, "reason", "server close"));
                    return;
                }
                else if (type == "agent.update")
                {
                    bool started = SelfUpdate.KickOff(_config, _log, true);
                    okData = new Dictionary<string, object>
                    {
                        { "checking", started },
                        { "currentVersion", SelfUpdate.CurrentVersion }
                    };
                }
                else if (type == "agent.restart")
                {
                    okData = HandleAgentRestart();
                }
                else if (type == "apps.refresh")
                {
                    okData = _plugins.GetPublicList();
                }
                else if (type == "app.setState")
                {
                    okData = _plugins.SetEnabled(GetStr(data, "pluginId", ""), GetBool(data, "enabled", false));
                }
                else if (type == "app.uninstall")
                {
                    okData = _plugins.Uninstall(GetStr(data, "pluginId", ""));
                }
                else if (type == "app.install")
                {
                    DispatchAsyncRpc(ws, id, ct, () => _plugins.InstallFromBundleAsync(
                        GetStr(data, "pluginId", ""),
                        GetStr(data, "expectedSha256", ""),
                        GetStr(data, "bundleUrl", "")));
                    return;
                }
                else if (type == "app.run")
                {
                    DispatchAsyncRpc(ws, id, ct, () => _plugins.RunAppAsync(data, _presence));
                    return;
                }
                else if (type == "plugin.session.open")
                {
                    DispatchAsyncRpc(ws, id, ct, () => _plugins.OpenSessionAsync(data, _presence));
                    return;
                }
                else if (type.StartsWith("exec.", StringComparison.Ordinal))
                {
                    // 铁律 3（设计 07）：执行闸门唯一以实时 presence 为准，不再看安装期 execEnabled
                    if (type == "exec.run")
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

        // ================= 接单状态（presence） =================

        private string PresenceFile
        {
            get
            {
                try
                {
                    string logs = _config.LogsDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    string parent = Path.GetDirectoryName(logs);
                    if (string.IsNullOrEmpty(parent)) parent = logs;
                    return Path.Combine(parent, "presence.txt");
                }
                catch
                {
                    return null;
                }
            }
        }

        private void LoadPresence()
        {
            try
            {
                string file = PresenceFile;
                if (file != null && File.Exists(file))
                {
                    string raw = File.ReadAllText(file).Trim();
                    if (string.Equals(raw, PresenceAvailable, StringComparison.OrdinalIgnoreCase)) _presence = PresenceAvailable;
                    else if (string.Equals(raw, PresenceReceiveOnly, StringComparison.OrdinalIgnoreCase)) _presence = PresenceReceiveOnly;
                    else if (string.Equals(raw, PresencePaused, StringComparison.OrdinalIgnoreCase)) _presence = PresencePaused;
                }
                // 铁律 3（设计 07）：presence 持久化生效——本机切到 available 后重启服务仍然保持，
                // 直到本机主动切回（避免「切了执行过一会儿莫名失效」）；没有记录则默认仅收件
                if (_presence == PresenceAvailable)
                {
                    _log.Info("presence: 上次保留的可执行模式持久生效（可随时在本机网页切回仅收件）");
                }
                else
                {
                    _log.Info("presence: " + (_presence == PresencePaused ? "暂停接入" : "仅收件（默认）"));
                }
            }
            catch (Exception ex)
            {
                _log.Warn("presence 读取失败，按仅收件处理: " + ex.Message);
            }
        }

        private void SavePresence()
        {
            try
            {
                string file = PresenceFile;
                if (file != null) File.WriteAllText(file, _presence);
            }
            catch (Exception ex)
            {
                _log.Warn("presence 保存失败: " + ex.Message);
            }
        }

        /// <summary>
        /// 彻底移除本机组件：起一个 detached cmd，等本进程退出后再停服务、删服务、删目录。
        /// 只能由本机设备会话触发（服务端已鉴权），返回后连接会被自己断开。
        /// </summary>
        private Dictionary<string, object> HandleUninstall(Dictionary<string, object> data)
        {
            bool keepLogs = GetBool(data, "keepLogs", true);
            // 安装目录必须从「配置文件的位置」推（<安装目录>gent\config.json），
            // 不能用 logs 的上一级：数据目录现在在「文档\AnyDoor」，那样会连用户收到的文件一起删掉。
            string installDir = null;
            try
            {
                string cfgPath = _config.ConfigPath;
                if (!string.IsNullOrEmpty(cfgPath))
                {
                    string agentDir = Path.GetDirectoryName(cfgPath);
                    if (!string.IsNullOrEmpty(agentDir)) installDir = Path.GetDirectoryName(agentDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                }
            }
            catch { }
            if (string.IsNullOrEmpty(installDir))
            {
                try
                {
                    string logs = _config.LogsDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    installDir = Path.GetDirectoryName(logs);
                }
                catch { }
            }
            if (string.IsNullOrEmpty(installDir))
            {
                throw new AgentCodedException("E_INTERNAL", "无法确定安装目录");
            }
            // 数据目录（inbox 等）绝不能被「移除组件」带走
            string dataDir = "";
            try { dataDir = _config.DataDir ?? ""; } catch { }

            string cmd =
                "ping -n 4 127.0.0.1 >nul & " +
                "sc.exe stop LocalLinkAgent >nul 2>&1 & sc.exe delete LocalLinkAgent >nul 2>&1 & " +
                "sc.exe stop AnyDoorAgent >nul 2>&1 & " +
                "ping -n 3 127.0.0.1 >nul & " +
                "sc.exe delete AnyDoorAgent >nul 2>&1 & ";

            if (keepLogs)
            {
                cmd += "del /f /q \"" + Path.Combine(installDir, "agent") + "\\*\" >nul 2>&1 & ";
                cmd += "rmdir /s /q \"" + Path.Combine(installDir, "agent") + "\" >nul 2>&1 & ";
                cmd += "del /f /q \"" + Path.Combine(installDir, "presence.txt") + "\" >nul 2>&1";
            }
            else
            {
                // 连安装目录一起清，但绝不碰数据目录（inbox 里的文件是用户的）
                string dataFull = string.IsNullOrEmpty(dataDir)
                    ? ""
                    : Path.GetFullPath(dataDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string installFull = Path.GetFullPath(installDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (!string.IsNullOrEmpty(dataFull) && string.Equals(dataFull, installFull, StringComparison.OrdinalIgnoreCase))
                {
                    // 数据目录就是安装目录（旧布局）：只删程序与配置，保留 inbox/logs
                    cmd += "del /f /q \"" + Path.Combine(installDir, "agent") + "\\*\" >nul 2>&1 & ";
                    cmd += "rmdir /s /q \"" + Path.Combine(installDir, "agent") + "\" >nul 2>&1 & ";
                    cmd += "del /f /q \"" + Path.Combine(installDir, "presence.txt") + "\" >nul 2>&1";
                }
                else
                {
                    cmd += "rmdir /s /q \"" + installDir + "\" >nul 2>&1";
                    if (!string.IsNullOrEmpty(dataFull) &&
                        dataFull.StartsWith(installFull + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    {
                        _log.Warn("数据目录位于安装目录内，移除时保留: " + dataDir);
                    }
                }
            }

            var psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                Arguments = "/c " + cmd,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            Process.Start(psi);
            _log.Warn("收到移除指令，将在 3 秒后停服并删除安装目录: " + installDir);
            return new Dictionary<string, object>
            {
                { "uninstalling", true },
                { "installDir", installDir },
                { "keepLogs", keepLogs }
            };
        }

        /// <summary>
        /// 远程重启本机 AnyDoorAgent 服务（启动后自动触发 SelfUpdate 检查并拉取新版）。
        /// 控制台模式无法安全重启自身进程，返回明确提示不强杀。
        /// </summary>
        private Dictionary<string, object> HandleAgentRestart()
        {
            if (Environment.UserInteractive)
            {
                return new Dictionary<string, object>
                {
                    { "restarting", false },
                    { "mode", "console" },
                    { "currentVersion", SelfUpdate.CurrentVersion },
                    { "msg", "当前为控制台/用户态模式运行，不支持远程重启服务，请在本机手动重启进程" }
                };
            }
            string cmd = "ping -n 3 127.0.0.1 >nul & sc.exe stop AnyDoorAgent >nul 2>&1 & ping -n 3 127.0.0.1 >nul & sc.exe start AnyDoorAgent >nul 2>&1";
            var psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                Arguments = "/c " + cmd,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            Process.Start(psi);
            _log.Info("收到远程重启指令，将在 2 秒后重启 AnyDoorAgent 服务并检查更新");
            return new Dictionary<string, object>
            {
                { "restarting", true },
                { "mode", "service" },
                { "currentVersion", SelfUpdate.CurrentVersion }
            };
        }

        private Dictionary<string, object> HandlePresenceGet()
        {
            return new Dictionary<string, object>
            {
                { "mode", _presence },
                { "expiresAt", _presenceExpiresAtMs }
            };
        }

        // ================= 本机交互数据统计与清理（storage.stat / storage.clean） =================

        private static void StatDirectoryInternal(DirectoryInfo di, ref long bytes, ref int files)
        {
            try
            {
                foreach (FileInfo fi in di.EnumerateFiles())
                {
                    try
                    {
                        bytes += fi.Length;
                        files++;
                    }
                    catch
                    {
                        // 单文件被占用/无权限：忽略，不影响总量估算
                    }
                }
            }
            catch
            {
                // 目录列举失败（权限异常）：忽略
            }
            try
            {
                foreach (DirectoryInfo sub in di.EnumerateDirectories())
                {
                    StatDirectoryInternal(sub, ref bytes, ref files);
                }
            }
            catch
            {
                // 子目录列举失败：忽略
            }
        }

        private static void StatDirectory(string dir, ref long bytes, ref int files)
        {
            if (string.IsNullOrEmpty(dir)) return;
            try
            {
                var di = new DirectoryInfo(dir);
                if (!di.Exists) return;
                StatDirectoryInternal(di, ref bytes, ref files);
            }
            catch
            {
                // 目录不存在/不可读：保持 0
            }
        }

        /// <summary>
        /// 本机交互数据占用统计：inbox（不含 guests 子目录）/ guests 隔离区 / logs + 所在盘余量。
        /// </summary>
        private Dictionary<string, object> HandleStorageStat()
        {
            string inbox = _pathGuard.ValidateAndResolve(_config.InboxDir, false);
            string logs = _pathGuard.ValidateAndResolve(_config.LogsDir, false);
            string guestsDir = Path.Combine(inbox, "guests");

            long inboxBytes = 0;
            int inboxFiles = 0;
            long guestsBytes = 0;
            int guestsFiles = 0;
            long logsBytes = 0;
            int logsFiles = 0;

            // inbox：只统计根目录文件 + 除 guests 以外的子目录（guests 单独统计）
            try
            {
                var di = new DirectoryInfo(inbox);
                if (di.Exists)
                {
                    foreach (FileInfo fi in di.EnumerateFiles())
                    {
                        try
                        {
                            inboxBytes += fi.Length;
                            inboxFiles++;
                        }
                        catch { }
                    }
                    foreach (DirectoryInfo sub in di.EnumerateDirectories())
                    {
                        if (string.Equals(sub.Name, "guests", StringComparison.OrdinalIgnoreCase)) continue;
                        StatDirectoryInternal(sub, ref inboxBytes, ref inboxFiles);
                    }
                }
            }
            catch { }

            StatDirectory(guestsDir, ref guestsBytes, ref guestsFiles);
            StatDirectory(logs, ref logsBytes, ref logsFiles);

            long driveFreeBytes = 0;
            long driveTotalBytes = 0;
            try
            {
                string root = Path.GetPathRoot(inbox);
                if (!string.IsNullOrEmpty(root))
                {
                    DriveInfo drv = new DriveInfo(root);
                    driveFreeBytes = drv.AvailableFreeSpace;
                    driveTotalBytes = drv.TotalSize;
                }
            }
            catch
            {
                // 网络盘/无权限：余量返回 0
            }

            long total = inboxBytes + guestsBytes + logsBytes;
            var inboxStat = new Dictionary<string, object>();
            inboxStat["bytes"] = inboxBytes;
            inboxStat["files"] = inboxFiles;
            var guestsStat = new Dictionary<string, object>();
            guestsStat["bytes"] = guestsBytes;
            guestsStat["files"] = guestsFiles;
            var logsStat = new Dictionary<string, object>();
            logsStat["bytes"] = logsBytes;
            logsStat["files"] = logsFiles;

            return new Dictionary<string, object>
            {
                { "inbox", inboxStat },
                { "guests", guestsStat },
                { "logs", logsStat },
                { "totalBytes", total },
                { "driveFreeBytes", driveFreeBytes },
                { "driveTotalBytes", driveTotalBytes }
            };
        }

        private bool IsPartTransferName(string name)
        {
            return !string.IsNullOrEmpty(name) &&
                   name.StartsWith(".part.", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>递归删除目录下全部文件与空子目录（跳过 .part.* 活跃临时文件）</summary>
        private static void CleanTree(DirectoryInfo di, bool keepRoot, ref int deletedFiles, ref long freedBytes, ref int skippedFiles)
        {
            try
            {
                foreach (FileInfo fi in di.EnumerateFiles())
                {
                    if (fi.Name.StartsWith(".part.", StringComparison.OrdinalIgnoreCase))
                    {
                        skippedFiles++;
                        continue;
                    }
                    long size = 0;
                    try { size = fi.Length; } catch { }
                    try
                    {
                        File.Delete(fi.FullName);
                        deletedFiles++;
                        freedBytes += size;
                    }
                    catch
                    {
                        // 删除失败（占用）：跳过
                    }
                }
                foreach (DirectoryInfo sub in di.EnumerateDirectories())
                {
                    CleanTree(sub, false, ref deletedFiles, ref freedBytes, ref skippedFiles);
                }
                if (!keepRoot)
                {
                    try { di.Delete(false); } catch { } // 目录非空或被占用时保留
                }
            }
            catch { }
        }

        /// <summary>
        /// 本机目录清理：scope=file 删单个文件（拒绝目录与 .part.*）；
        /// scope=guests 清空访客隔离区；scope=inbox 清空收件目录（绝不触碰 guests / agent / scripts / logs）。
        /// </summary>
        private Dictionary<string, object> HandleStorageClean(Dictionary<string, object> data)
        {
            string scope = GetStr(data, "scope", "");

            if (string.Equals(scope, "file", StringComparison.Ordinal))
            {
                string raw = GetStr(data, "path", "");
                if (string.IsNullOrWhiteSpace(raw))
                {
                    throw new AgentCodedException("E_INTERNAL", "scope=file 需要提供 path");
                }
                string p = _pathGuard.ValidateAndResolve(raw, false);
                if (Directory.Exists(p))
                {
                    throw new AgentCodedException("E_DENY", "path 是目录，仅支持删除单个文件");
                }
                if (IsPartTransferName(Path.GetFileName(p)))
                {
                    throw new AgentCodedException("E_DENY", "文件正在传输中（.part.*），禁止删除");
                }
                if (!File.Exists(p))
                {
                    // 幂等：文件已不存在不报错
                    return new Dictionary<string, object>
                    {
                        { "deletedFiles", 0 },
                        { "freedBytes", 0L },
                        { "skippedFiles", 0 }
                    };
                }
                long size = 0;
                try { size = new FileInfo(p).Length; } catch { }
                File.Delete(p);
                _log.Info("storage.clean(file): 已删除 " + p + " (" + size + "B)");
                return new Dictionary<string, object>
                {
                    { "deletedFiles", 1 },
                    { "freedBytes", size },
                    { "skippedFiles", 0 }
                };
            }

            string inbox = _pathGuard.ValidateAndResolve(_config.InboxDir, false);

            if (string.Equals(scope, "guests", StringComparison.Ordinal))
            {
                string guestsDir = Path.Combine(inbox, "guests");
                int deleted = 0;
                long freed = 0;
                int skipped = 0;
                if (Directory.Exists(guestsDir))
                {
                    var di = new DirectoryInfo(guestsDir);
                    CleanTree(di, true, ref deleted, ref freed, ref skipped);
                }
                _log.Info(string.Format("storage.clean(guests): 删除 {0} 个文件，释放 {1}B", deleted, freed));
                return new Dictionary<string, object>
                {
                    { "deletedFiles", deleted },
                    { "freedBytes", freed },
                    { "skippedFiles", skipped }
                };
            }

            if (string.Equals(scope, "inbox", StringComparison.Ordinal))
            {
                int deleted = 0;
                long freed = 0;
                int skipped = 0;
                try
                {
                    var di = new DirectoryInfo(inbox);
                    if (di.Exists)
                    {
                        foreach (FileInfo fi in di.EnumerateFiles())
                        {
                            if (fi.Name.StartsWith(".part.", StringComparison.OrdinalIgnoreCase))
                            {
                                skipped++;
                                continue;
                            }
                            long size = 0;
                            try { size = fi.Length; } catch { }
                            try
                            {
                                File.Delete(fi.FullName);
                                deleted++;
                                freed += size;
                            }
                            catch { }
                        }
                        foreach (DirectoryInfo sub in di.EnumerateDirectories())
                        {
                            if (IsProtectedInboxSubdir(sub.Name))
                            {
                                // guests 隔离区与安装目录绝不触碰
                                continue;
                            }
                            CleanTree(sub, false, ref deleted, ref freed, ref skipped);
                        }
                    }
                }
                catch { }
                _log.Info(string.Format("storage.clean(inbox): 删除 {0} 个文件，释放 {1}B，跳过 {2}", deleted, freed, skipped));
                return new Dictionary<string, object>
                {
                    { "deletedFiles", deleted },
                    { "freedBytes", freed },
                    { "skippedFiles", skipped }
                };
            }

            throw new AgentCodedException("E_INTERNAL", "scope 只能是 file / guests / inbox");
        }

        private static bool IsProtectedInboxSubdir(string name)
        {
            return string.Equals(name, "guests", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(name, "agent", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(name, "scripts", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(name, "logs", StringComparison.OrdinalIgnoreCase);
        }

        private Dictionary<string, object> HandlePresenceSet(Dictionary<string, object> data)
        {
            string mode = GetStr(data, "mode", PresenceReceiveOnly);
            if (mode != PresenceAvailable && mode != PresenceReceiveOnly && mode != PresencePaused)
            {
                throw new AgentCodedException("E_INTERNAL", "mode 只能是 available / receive-only / paused");
            }

            // ttl=0 表示常驻有效直到本机主动切回（设计 07 铁律 3）；正数则限时自动回退
            int ttlMinutes = GetInt(data, "ttlMinutes", 0);
            _presence = mode;
            SavePresence();

            if (_presenceTimer != null)
            {
                _presenceTimer.Dispose();
                _presenceTimer = null;
            }
            _presenceExpiresAtMs = 0;

            if (mode == PresenceAvailable && ttlMinutes > 0)
            {
                if (ttlMinutes > 1440) ttlMinutes = 1440;
                _presenceExpiresAtMs = UnixNowMs() + ttlMinutes * 60000L;
                _presenceTimer = new Timer(AutoRevertPresence, null, ttlMinutes * 60000, Timeout.Infinite);
            }

            _log.Info("presence -> " + mode + (mode == PresenceAvailable && ttlMinutes > 0 ? ("（" + ttlMinutes + " 分钟后自动回到仅收件）") : ""));
            return new Dictionary<string, object>
            {
                { "mode", _presence },
                { "expiresAt", _presenceExpiresAtMs }
            };
        }

        private void AutoRevertPresence(object state)
        {
            try
            {
                if (_presence != PresenceAvailable) return;
                _presence = PresenceReceiveOnly;
                _presenceExpiresAtMs = 0;
                SavePresence();
                _log.Info("presence: 到期自动回到仅收件");
                var ws = _ws;
                if (ws != null && ws.State == WebSocketState.Open)
                {
                    var payload = new Dictionary<string, object>
                    {
                        { "v", 1 },
                        { "id", "evt-" + Guid.NewGuid().ToString("N").Substring(0, 8) },
                        { "type", "presence.changed" },
                        { "ts", UnixNowMs() },
                        { "data", new Dictionary<string, object> { { "mode", _presence }, { "expiresAt", 0L }, { "reason", "ttl" } } }
                    };
                    var bytes = Encoding.UTF8.GetBytes(CreateSerializer().Serialize(payload));
                    _sendLock.Wait(3000);
                    try
                    {
                        ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None)
                          .GetAwaiter().GetResult();
                    }
                    finally
                    {
                        _sendLock.Release();
                    }
                }
            }
            catch (Exception ex)
            {
                _log.Warn("presence 自动回退失败: " + ex.Message);
            }
        }

        private void StartIdentityServer()
        {
            if (_sharedIdentity != null) return; // 多网模式：identity 由 AgentHost 统一托管
            if (_identityServer != null) return;
            try
            {
                var server = new IdentityServer(
                    delegate
                    {
                        var payload = new Dictionary<string, object>
                        {
                            { "deviceId", _config.DeviceId },
                            { "hostname", Environment.MachineName },
                            { "agentVer", AgentVersion },
                            { "webLoginKey", _webLoginKey },
                            { "identityPort", _identityServer != null ? _identityServer.Port : 0 },
                            // 2026-12-09：单网也要自报 profile + baseUrl，否则网页的「设备网」下拉框没有成员证据
                            { "profile", ProfileName },
                            { "baseUrl", HttpOriginOf(_config.ServerWssUrl) },
                            { "presence", _presence }
                        };
                        return CreateSerializer().Serialize(payload);
                    },
                    HandleLocalHttp,
                    _log);
                server.Start();
                _identityServer = server;
            }
            catch (Exception ex)
            {
                _log.Warn("本机识别服务启动异常（不影响主流程）: " + ex.Message);
            }
        }

        private static List<string> CollectMacAddresses()
        {
            var list = new List<string>();
            try
            {
                foreach (var ni in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.NetworkInterfaceType == System.Net.NetworkInformation.NetworkInterfaceType.Loopback) continue;
                    if (ni.NetworkInterfaceType == System.Net.NetworkInformation.NetworkInterfaceType.Tunnel) continue;
                    if (ni.OperationalStatus != System.Net.NetworkInformation.OperationalStatus.Up) continue;
                    var addr = ni.GetPhysicalAddress();
                    if (addr == null) continue;
                    string mac = addr.ToString();
                    if (string.IsNullOrEmpty(mac) || mac.Length != 12) continue;
                    var sb = new StringBuilder();
                    for (int i = 0; i < mac.Length; i += 2)
                    {
                        if (sb.Length > 0) sb.Append(':');
                        sb.Append(mac.Substring(i, 2).ToUpperInvariant());
                    }
                    string formatted = sb.ToString();
                    if (!list.Contains(formatted)) list.Add(formatted);
                }
            }
            catch (Exception ex)
            {
                // 拿不到网卡 MAC 不影响主流程（只是少了 WoL 与指纹锚点）
                System.Diagnostics.Debug.WriteLine("CollectMacAddresses 失败: " + ex.Message);
            }
            return list;
        }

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

        private void DispatchAsyncRpc(ClientWebSocket ws, string id, CancellationToken ct, Func<Task<Dictionary<string, object>>> work)
        {
            Task.Run(async () =>
            {
                var sw = Stopwatch.StartNew();
                string errCode = null;
                string errMsg = null;
                Dictionary<string, object> okData = null;
                try
                {
                    okData = await work();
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
                catch (Exception ex)
                {
                    _log.Error("插件异步 RPC 异常: " + FormatExceptionChain(ex));
                    errCode = "E_INTERNAL";
                    errMsg = ex.Message;
                }

                sw.Stop();
                try
                {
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
                catch (Exception sendEx)
                {
                    _log.Warn("回传插件 RPC 结果失败: " + sendEx.Message);
                }
            });
        }

        private Dictionary<string, object> HandleExecRun(Dictionary<string, object> data)
        {
            if (_presence != PresenceAvailable)
            {
                throw new AgentCodedException("E_UNAVAILABLE", "本机当前仅允许收发文本和文件（仅收件模式），需在本机网页上切到「可执行命令」");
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

        private void AssertNotPaused(string what)
        {
            if (_presence == PresencePaused)
            {
                throw new AgentCodedException("E_PAUSED", "本机已暂停接入（" + what + " 暂不接收），请在网页上点「恢复」");
            }
        }

        private Dictionary<string, object> HandleTextSet(Dictionary<string, object> data)
        {
            AssertNotPaused("文本");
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

        /// <summary>浏览起点：收件箱（path=""）排第一，然后主目录/桌面/文档/下载 + 盘符；
        /// 均可被 allowedRoots 白名单过滤（Unrestricted 时全量）。只读、无副作用。</summary>
        private Dictionary<string, object> HandleFileRoots()
        {
            var roots = new List<Dictionary<string, object>>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 收件箱统一用 path:"" 表达，与 file.list 空 path 语义一致
            string inbox = _pathGuard.InboxDir;
            seen.Add(inbox);
            roots.Add(new Dictionary<string, object>
            {
                { "name", "收件箱" },
                { "path", "" }
            });

            Action<string, string> push = (name, p) =>
            {
                if (string.IsNullOrWhiteSpace(p)) return;
                string full;
                try { full = Path.GetFullPath(p).TrimEnd('\\', '/'); }
                catch { return; }
                if (full.Length == 0) return;
                // 盘符根保留尾反斜杠（"C:\" 而非 "C:"），与 Explorer/CLI 习惯一致
                if (full.Length == 2 && full[1] == ':') full += "\\";
                if (seen.Contains(full)) return;
                if (!_pathGuard.IsAllowed(full)) return;
                if (!Directory.Exists(full)) return;
                seen.Add(full);
                roots.Add(new Dictionary<string, object>
                {
                    { "name", name },
                    { "path", full }
                });
            };

            // 白名单条目（与 agent-node 的「白名单 <目录名>」口径一致）：
            // 配具体目录时用户能从位置下拉直达白名单目录，双端语义一致
            foreach (string root in _pathGuard.GetAllowedRoots())
            {
                string label = root;
                if (!(root.Length == 2 && root[1] == ':'))
                {
                    string fileName = Path.GetFileName(root);
                    if (!string.IsNullOrEmpty(fileName)) label = fileName;
                }
                push("白名单 " + label, root);
            }

            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            push("用户主目录", home);
            push("桌面 (Desktop)", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
            push("文档 (Documents)", Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
            // Downloads 是后加的 Shell 目录（旧 .NET Framework 的 SpecialFolder 枚举里没有），
            // 直接猜枚举值会命中 CommonPictures（54）等错误目录，必须按已知文件夹 GUID 解析
            string downloadsDir = TryGetKnownDownloadsFolder();
            if (!string.IsNullOrWhiteSpace(downloadsDir)) push("下载 (Downloads)", downloadsDir);
            if (!string.IsNullOrWhiteSpace(home))
            {
                push("下载 (Downloads)", Path.Combine(home, "Downloads"));
            }

            try
            {
                foreach (DriveInfo d in DriveInfo.GetDrives())
                {
                    try
                    {
                        if (!d.IsReady) continue;
                    }
                    catch
                    {
                        continue;
                    }
                    push(d.Name, d.Name);
                }
            }
            catch
            {
                // ignore：列盘符失败不阻塞其余起点
            }

            return new Dictionary<string, object>
            {
                { "roots", roots.ToArray() }
            };
        }

        /// <summary>用 FOLDERID_Downloads 解析真实 Downloads（支持 OneDrive/注册表重定向）；失败返回空串</summary>
        private static string TryGetKnownDownloadsFolder()
        {
            IntPtr ppszPath = IntPtr.Zero;
            try
            {
                // FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
                Guid folderId = new Guid("374DE290-123F-4565-9164-39C4925E467B");
                // SHGetKnownFolderPath 在 Win Vista+ 可用；老系统会直接抛 DllNotFound/EntryPointNotFound
                int hr = SHGetKnownFolderPath(ref folderId, 0, IntPtr.Zero, out ppszPath);
                if (hr != 0 || ppszPath == IntPtr.Zero) return "";
                return Marshal.PtrToStringUni(ppszPath) ?? "";
            }
            catch
            {
                return "";
            }
            finally
            {
                if (ppszPath != IntPtr.Zero) Marshal.FreeCoTaskMem(ppszPath);
            }
        }

        [DllImport("shell32.dll")]
        private static extern int SHGetKnownFolderPath(ref Guid rfid, uint dwFlags, IntPtr hToken, out IntPtr ppszPath);

        private Dictionary<string, object> HandleFilePullStart(Dictionary<string, object> data)
        {
            AssertNotPaused("文件");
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
            AssertNotPaused("文件");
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

        /// <summary>
        /// 白名单内移动/重命名文件（访客隔离目录 -> 正式收件箱的「接受」动作）；
        /// deleteOnly=true 时只删除（「拒绝」动作）。
        /// </summary>
        private Dictionary<string, object> HandleFileMove(Dictionary<string, object> data)
        {
            string rawFrom = GetStr(data, "from", "");
            string rawTo = GetStr(data, "to", "");
            bool deleteOnly = GetBool(data, "deleteOnly", false);
            string conflict = GetStr(data, "conflict", "rename");

            if (string.IsNullOrWhiteSpace(rawFrom))
            {
                throw new AgentCodedException("E_INTERNAL", "缺少 from");
            }

            // 允许传相对收件箱的路径（guests/<id>/file），避免服务端需要知道被控端绝对路径
            if (!Path.IsPathRooted(rawFrom)) rawFrom = Path.Combine(_config.InboxDir, rawFrom);
            string from = _pathGuard.ValidateAndResolve(rawFrom, false);
            if (!File.Exists(from))
            {
                throw new FileNotFoundException("源文件不存在: " + from);
            }

            if (deleteOnly)
            {
                long len = new FileInfo(from).Length;
                File.Delete(from);
                return new Dictionary<string, object>
                {
                    { "deleted", from },
                    { "size", len }
                };
            }

            if (string.IsNullOrWhiteSpace(rawTo))
            {
                throw new AgentCodedException("E_INTERNAL", "缺少 to");
            }
            if (!Path.IsPathRooted(rawTo)) rawTo = Path.Combine(_config.InboxDir, rawTo);
            string to = _pathGuard.ValidateAndResolve(rawTo, false);
            string dir = Path.GetDirectoryName(to);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            if (File.Exists(to))
            {
                if (conflict == "overwrite")
                {
                    File.Delete(to);
                }
                else if (conflict == "reject")
                {
                    throw new AgentCodedException("E_EXISTS", "目标文件已存在: " + to);
                }
                else
                {
                    string baseName = Path.GetFileNameWithoutExtension(to);
                    string ext = Path.GetExtension(to);
                    for (int i = 1; i < 1000; i++)
                    {
                        string candidate = Path.Combine(dir ?? "", baseName + " (" + i + ")" + ext);
                        if (!File.Exists(candidate)) { to = candidate; break; }
                    }
                }
            }

            File.Move(from, to);
            return new Dictionary<string, object>
            {
                { "from", from },
                { "finalPath", to },
                { "size", new FileInfo(to).Length }
            };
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

        private void RestartInboxWatcher()
        {
            lock (_inboxLock)
            {
                if (_inboxWatcher != null)
                {
                    try { _inboxWatcher.EnableRaisingEvents = false; } catch { }
                    try { _inboxWatcher.Dispose(); } catch { }
                    _inboxWatcher = null;
                }
            }
            EnsureInboxWatcher(null);
        }

        private LocalHttpResponse HandleLocalHttp(string method, string pathAndQuery, string bodyStr, Dictionary<string, string> headers)
        {
            var serializer = CreateSerializer();
            string pathOnly = pathAndQuery;
            string queryPart = "";
            int qIdx = pathAndQuery.IndexOf('?');
            if (qIdx >= 0)
            {
                pathOnly = pathAndQuery.Substring(0, qIdx);
                queryPart = pathAndQuery.Substring(qIdx + 1);
            }

            Dictionary<string, object> body = null;
            if (!string.IsNullOrWhiteSpace(bodyStr))
            {
                try { body = serializer.Deserialize<Dictionary<string, object>>(bodyStr); }
                catch
                {
                    return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "JSON 格式非法" } }));
                }
            }
            if (body == null) body = new Dictionary<string, object>();

            string providedKey = "";
            if (headers != null)
            {
                string hk;
                if (headers.TryGetValue("X-Web-Login-Key", out hk) && hk != null) providedKey = hk;
            }
            if (string.IsNullOrEmpty(providedKey) && !string.IsNullOrEmpty(queryPart))
            {
                foreach (string pair in queryPart.Split('&'))
                {
                    int eq = pair.IndexOf('=');
                    if (eq > 0 && string.Equals(pair.Substring(0, eq), "key", StringComparison.OrdinalIgnoreCase))
                    {
                        providedKey = Uri.UnescapeDataString(pair.Substring(eq + 1));
                        break;
                    }
                }
            }
            if (string.IsNullOrEmpty(providedKey))
            {
                providedKey = GetStr(body, "key", "");
            }

            if (!ConstantTimeEquals(_webLoginKey, providedKey))
            {
                return new LocalHttpResponse(401, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", "E_AUTH" }, { "msg", "缺少或无效的本机密钥" } }));
            }

            try
            {
                return HandleLocalHttpAuthed(method, pathOnly, body, serializer);
            }
            catch (AgentCodedException cex)
            {
                return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", cex.Code }, { "msg", cex.Message } }));
            }
            catch (Exception ex)
            {
                return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", "E_BAD_REQ" }, { "msg", ex.Message } }));
            }
        }

        private LocalHttpResponse HandleLocalHttpAuthed(string method, string pathOnly, Dictionary<string, object> body, JavaScriptSerializer serializer)
        {

            if (pathOnly == "/local/config" && method == "GET")
            {
                string installDir = "";
                try
                {
                    string logsTrim = (_config.LogsDir ?? "").TrimEnd('\\', '/');
                    if (!string.IsNullOrEmpty(logsTrim)) installDir = Path.GetDirectoryName(logsTrim) ?? "";
                }
                catch { }
                // 数据目录 = inbox 的上一级（安装时写入 <数据目录>\inbox），找不到就退回 inbox 本身
                string dataDir = "";
                try
                {
                    string inboxTrim = (_config.InboxDir ?? "").TrimEnd('\\', '/');
                    if (!string.IsNullOrEmpty(inboxTrim))
                    {
                        string pname = Path.GetFileName(inboxTrim);
                        dataDir = string.Equals(pname, "inbox", StringComparison.OrdinalIgnoreCase)
                            ? (Path.GetDirectoryName(inboxTrim) ?? inboxTrim)
                            : inboxTrim;
                    }
                }
                catch { }
                lock (_configLock)
                {
                    var resp = new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "platform", "windows" },
                        { "configPath", _config.ConfigPath ?? "" },
                        { "installDir", installDir },
                        { "dataDir", dataDir },
                        { "inboxDir", _config.InboxDir ?? "" },
                        { "allowedRoots", _config.AllowedRoots.ToArray() },
                        { "logsDir", _config.LogsDir ?? "" }
                    };
                    return new LocalHttpResponse(200, serializer.Serialize(resp));
                }
            }

            if (pathOnly == "/local/list-dirs" && method == "POST")
            {
                string reqPath = GetStr(body, "path", "").Trim();
                if (string.IsNullOrEmpty(reqPath))
                {
                    var dirs = ListQuickLocalRoots();
                    return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "current", "" },
                        { "parent", "" },
                        { "dirs", dirs.ToArray() }
                    }));
                }

                string target = ResolveWindowsLocalPath(reqPath);
                if (!Directory.Exists(target))
                {
                    return new LocalHttpResponse(404, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "目录不存在: " + target } }));
                }
                var subList = new List<Dictionary<string, object>>();
                try
                {
                    string[] subs = Directory.GetDirectories(target);
                    Array.Sort(subs, StringComparer.OrdinalIgnoreCase);
                    foreach (string sub in subs)
                    {
                        if (subList.Count >= 400) break;
                        string name = Path.GetFileName(sub);
                        if (string.IsNullOrEmpty(name)) continue;
                        subList.Add(new Dictionary<string, object> { { "name", name }, { "path", sub } });
                    }
                }
                catch (Exception ex)
                {
                    return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "无法读取目录: " + ex.Message } }));
                }
                string parent = "";
                try
                {
                    DirectoryInfo pi = Directory.GetParent(target);
                    if (pi != null) parent = pi.FullName;
                }
                catch { }
                return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object>
                {
                    { "ok", true },
                    { "current", target },
                    { "parent", parent },
                    { "dirs", subList.ToArray() }
                }));
            }

            if (pathOnly == "/local/open-dir" && method == "POST")
            {
                // 在服务所在的这台电脑上打开文件管理器（用户点「打开数据目录」时用），
                // 只接受本机回环调用（IdentityServer 只绑 127.0.0.1），且路径只做存在性校验。
                string reqPath = GetStr(body, "path", "").Trim();
                if (string.IsNullOrEmpty(reqPath))
                {
                    return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "路径为空" } }));
                }
                string target = ResolveWindowsLocalPath(reqPath);
                try { Directory.CreateDirectory(target); } catch { }
                if (!Directory.Exists(target))
                {
                    return new LocalHttpResponse(404, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "目录不存在: " + target } }));
                }
                try
                {
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                    {
                        FileName = target,
                        UseShellExecute = true
                    });
                }
                catch (Exception ex)
                {
                    return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "无法打开目录: " + ex.Message } }));
                }
                return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object> { { "ok", true }, { "path", target } }));
            }

            if (pathOnly == "/local/mkdir" && method == "POST")
            {
                string reqPath = GetStr(body, "path", "").Trim();
                if (string.IsNullOrEmpty(reqPath))
                {
                    return new LocalHttpResponse(400, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "请填写要创建的目录路径" } }));
                }
                string target = ResolveWindowsLocalPath(reqPath);
                Directory.CreateDirectory(target);
                return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object> { { "ok", true }, { "path", target } }));
            }

            if (pathOnly == "/local/config" && method == "POST")
            {
                lock (_configLock)
                {
                    string prevInbox = _config.InboxDir;
                    // 用户只改「数据目录」：inbox = <数据目录>\inbox，logs 下次重启后跟着走。
                    // 兼容旧调用方（直接给 inboxDir）。
                    string rawDataDir = GetStr(body, "dataDir", "").Trim();
                    string rawInbox = GetStr(body, "inboxDir", rawDataDir.Length > 0 ? "" : prevInbox);
                    string nextDataDir = "";
                    if (rawDataDir.Length > 0)
                    {
                        nextDataDir = ResolveWindowsLocalPath(rawDataDir);
                        // 用户若直接把 inbox 路径粘进来，自动剥一层
                        string leaf = Path.GetFileName(nextDataDir);
                        if (string.Equals(leaf, "inbox", StringComparison.OrdinalIgnoreCase))
                        {
                            nextDataDir = Path.GetDirectoryName(nextDataDir) ?? nextDataDir;
                        }
                        rawInbox = Path.Combine(nextDataDir, "inbox");
                    }
                    string nextInbox = ResolveWindowsLocalPath(rawInbox);
                    bool keepOldInbox = GetBool(body, "keepOldInbox", true);

                    // 不限目录（allowedRoots 含 "*"）：不重建白名单，否则会把你改小的范围又撑回去
                    bool wasUnrestricted = _config.AllowedRoots != null &&
                        _config.AllowedRoots.Exists(delegate(string r) { return r != null && r.Trim() == "*"; });
                    if (wasUnrestricted)
                    {
                        Directory.CreateDirectory(nextInbox);
                        if (nextDataDir.Length > 0)
                        {
                            _config.DataDir = nextDataDir;
                            _config.LogsDir = Path.Combine(nextDataDir, "logs");
                            try { Directory.CreateDirectory(_config.LogsDir); } catch { }
                        }
                        _config.InboxDir = nextInbox;
                        _pathGuard = new PathGuard(nextInbox, _config.AllowedRoots, _config.AllowAnyPath);
                        RestartInboxWatcher();
                        bool p2 = PersistLocalDirs(nextInbox, _config.AllowedRoots, nextDataDir.Length > 0 ? nextDataDir : null);
                        _log.Info("本机目录已更新（不限目录）: inboxDir=" + nextInbox + " dataDir=" + (_config.DataDir ?? ""));
                        return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "persisted", p2 },
                            { "inboxDir", nextInbox },
                            { "dataDir", _config.DataDir ?? "" },
                            { "unrestricted", true },
                            { "allowedRoots", _config.AllowedRoots.ToArray() },
                            { "logsDir", _config.LogsDir ?? "" }
                        }));
                    }

                    var nextRoots = new List<string>();
                    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    Action<string> addRoot = delegate(string r)
                    {
                        if (string.IsNullOrWhiteSpace(r)) return;
                        string resolved = ResolveWindowsLocalPath(r);
                        if (seen.Add(resolved)) nextRoots.Add(resolved);
                    };

                    addRoot(nextInbox);
                    object rootsObj;
                    if (body.TryGetValue("allowedRoots", out rootsObj) && rootsObj != null)
                    {
                        var arr = rootsObj as object[];
                        if (arr != null) { foreach (var item in arr) if (item != null) addRoot(item.ToString()); }
                        var al = rootsObj as System.Collections.ArrayList;
                        if (al != null) { foreach (var item in al) if (item != null) addRoot(item.ToString()); }
                    }
                    else
                    {
                        foreach (string r in _config.AllowedRoots) addRoot(r);
                    }
                    if (keepOldInbox && !string.IsNullOrWhiteSpace(prevInbox)) addRoot(prevInbox);
                    if (!string.IsNullOrWhiteSpace(_config.LogsDir)) addRoot(_config.LogsDir);

                    Directory.CreateDirectory(nextInbox);
                    if (nextDataDir.Length > 0)
                    {
                        _config.DataDir = nextDataDir;
                        // 下次重启生效（当前 logger 已经开在旧 logs 目录上）
                        _config.LogsDir = Path.Combine(nextDataDir, "logs");
                        try { Directory.CreateDirectory(_config.LogsDir); } catch { }
                    }
                    _config.InboxDir = nextInbox;
                    _config.AllowedRoots = nextRoots;
                    _pathGuard = new PathGuard(nextInbox, nextRoots, _config.AllowAnyPath);
                    RestartInboxWatcher();
                    bool persisted = PersistLocalDirs(nextInbox, nextRoots, nextDataDir.Length > 0 ? nextDataDir : null);
                    _log.Info("本机目录已更新 (persisted=" + persisted + "): inboxDir=" + nextInbox + " dataDir=" + (_config.DataDir ?? ""));

                    return new LocalHttpResponse(200, serializer.Serialize(new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "persisted", persisted },
                        { "inboxDir", nextInbox },
                        { "dataDir", _config.DataDir ?? "" },
                        { "allowedRoots", nextRoots.ToArray() },
                        { "logsDir", _config.LogsDir ?? "" }
                    }));
                }
            }

            return new LocalHttpResponse(404, serializer.Serialize(new Dictionary<string, object> { { "ok", false }, { "msg", "不支持的本机接口" } }));
        }

        private static bool ConstantTimeEquals(string expected, string provided)
        {
            if (string.IsNullOrEmpty(expected) || string.IsNullOrEmpty(provided)) return false;
            byte[] a = Encoding.UTF8.GetBytes(expected);
            byte[] b = Encoding.UTF8.GetBytes(provided);
            if (a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        private static string ResolveWindowsLocalPath(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) throw new AgentCodedException("E_USAGE", "目录不能为空");
            string expanded = Environment.ExpandEnvironmentVariables(raw.Trim().Trim('"', '\''));
            if (expanded.StartsWith("\\\\", StringComparison.Ordinal) || expanded.StartsWith("//", StringComparison.Ordinal))
                throw new AgentCodedException("E_DENY", "不支持 UNC 网络路径");
            if (!Path.IsPathRooted(expanded))
                throw new AgentCodedException("E_USAGE", "请填写完整路径（如 D:\\AnyDoor 或 %LOCALAPPDATA%\\AnyDoor）");
            string full = Path.GetFullPath(expanded);
            string root = Path.GetPathRoot(full);
            if (!string.Equals(full, root, StringComparison.OrdinalIgnoreCase))
            {
                full = full.TrimEnd('\\', '/');
            }
            return full;
        }

        private List<Dictionary<string, object>> ListQuickLocalRoots()
        {
            var list = new List<Dictionary<string, object>>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<string, string> addDir = delegate(string label, string p)
            {
                if (string.IsNullOrWhiteSpace(p)) return;
                try
                {
                    string full = Path.GetFullPath(Environment.ExpandEnvironmentVariables(p));
                    if (!Directory.Exists(full)) return;
                    if (seen.Add(full))
                    {
                        list.Add(new Dictionary<string, object> { { "name", label }, { "path", full } });
                    }
                }
                catch { }
            };

            addDir("当前收件箱", _config.InboxDir);
            addDir("用户目录", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            addDir("桌面 (Desktop)", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
            addDir("下载 (Downloads)", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads"));
            addDir("文档 (Documents)", Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
            addDir("LocalAppData", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));
            try
            {
                foreach (DriveInfo d in DriveInfo.GetDrives())
                {
                    if (d.IsReady) addDir(d.Name, d.Name);
                }
            }
            catch { }
            return list;
        }

        private bool PersistLocalDirs(string inboxDir, List<string> allowedRoots, string dataDir = null)
        {
            if (string.IsNullOrEmpty(_config.ConfigPath) || !File.Exists(_config.ConfigPath)) return false;
            var serializer = CreateSerializer();
            string rawJson = File.ReadAllText(_config.ConfigPath, Encoding.UTF8);
            var raw = serializer.Deserialize<Dictionary<string, object>>(rawJson);
            if (raw == null) return false;
            raw["inboxDir"] = inboxDir;
            raw["allowedRoots"] = allowedRoots.ToArray();
            if (!string.IsNullOrEmpty(dataDir))
            {
                raw["dataDir"] = dataDir;
                raw["logsDir"] = _config.LogsDir ?? "";
            }
            File.WriteAllText(_config.ConfigPath, serializer.Serialize(raw) + "\n", new UTF8Encoding(false));
            return true;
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

        private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                bool b;
                if (bool.TryParse(v.ToString(), out b)) return b;
            }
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
