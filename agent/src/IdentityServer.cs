using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AnyDoorAgent
{
    public class LocalHttpResponse
    {
        public int StatusCode;
        public string JsonBody;

        public LocalHttpResponse(int statusCode, string jsonBody)
        {
            StatusCode = statusCode;
            JsonBody = jsonBody;
        }
    }

    /// <summary>
    /// 仅绑定 127.0.0.1 的极简 HTTP 响应器，用于「本机识别」与本机目录配置（/local/*）。
    ///
    /// 为什么需要它：内网存在 SNAT，服务端看到的 clientIp 对所有电脑都是同一个地址，
    /// 靠 IP 匹配「本机」必然误判。改为：同机浏览器请求 http://127.0.0.1:&lt;port&gt;/identity
    /// 拿到本机 agent 的 deviceId，与设备列表比对即可 100% 准确。
    ///
    /// 安全边界：只监听 loopback，不接受外部连接；/identity 只返回 deviceId/hostname/agentVer，
    /// 不返回 deviceToken；/local/* 必须校验 X-Web-Login-Key。
    /// 用 TcpListener 而非 HttpListener：无需 netsh urlacl，非管理员运行也能绑定。
    /// </summary>
    public class IdentityServer
    {
        public const int DefaultPort = 8137;
        public const int MaxPort = 8146;
        private const int MaxBodyBytes = 65536;

        private readonly Func<string> _payloadFactory;
        private readonly Func<string, string, string, Dictionary<string, string>, LocalHttpResponse> _localHandler;
        private readonly AgentLogger _log;
        private TcpListener _listener;
        private int _port;
        private volatile bool _stopped;

        public IdentityServer(Func<string> payloadFactory, AgentLogger log)
            : this(payloadFactory, null, log)
        {
        }

        public IdentityServer(
            Func<string> payloadFactory,
            Func<string, string, string, Dictionary<string, string>, LocalHttpResponse> localHandler,
            AgentLogger log)
        {
            _payloadFactory = payloadFactory;
            _localHandler = localHandler;
            _log = log;
        }

        public int Port
        {
            get { return _port; }
        }

        public void Start()
        {
            for (int p = DefaultPort; p <= MaxPort; p++)
            {
                try
                {
                    var listener = new TcpListener(IPAddress.Loopback, p);
                    listener.Start();
                    _listener = listener;
                    _port = p;
                    break;
                }
                catch (SocketException)
                {
                    // 端口被占用，换下一个
                }
                catch (Exception ex)
                {
                    if (_log != null) _log.Warn("identity 服务绑定失败(" + p + "): " + ex.Message);
                }
            }

            if (_listener == null)
            {
                if (_log != null) _log.Warn("identity 服务启动失败：8137-8146 全部被占用（本机识别将退化为手动）");
                return;
            }

            if (_log != null) _log.Info("identity 服务已启动: http://127.0.0.1:" + _port + "/identity");
            Task.Run(new Func<Task>(AcceptLoopAsync));
        }

        public void Stop()
        {
            _stopped = true;
            try { if (_listener != null) _listener.Stop(); } catch { }
        }

        private async Task AcceptLoopAsync()
        {
            while (!_stopped)
            {
                TcpClient client;
                try
                {
                    client = await _listener.AcceptTcpClientAsync().ConfigureAwait(false);
                }
                catch
                {
                    if (_stopped) return;
                    continue;
                }
                var _ = Task.Run(() => HandleClient(client));
            }
        }

        private static string StatusReason(int code)
        {
            if (code == 200) return "200 OK";
            if (code == 204) return "204 No Content";
            if (code == 400) return "400 Bad Request";
            if (code == 401) return "401 Unauthorized";
            if (code == 404) return "404 Not Found";
            if (code == 413) return "413 Payload Too Large";
            return code + " Error";
        }

        private void HandleClient(TcpClient client)
        {
            try
            {
                client.ReceiveTimeout = 2000;
                client.SendTimeout = 2000;
                using (client)
                using (var stream = client.GetStream())
                {
                    var buf = new byte[8192];
                    int total = 0;
                    int headerEnd = -1;
                    while (total < buf.Length)
                    {
                        int n = stream.Read(buf, total, buf.Length - total);
                        if (n <= 0) break;
                        total += n;
                        string headProbe = Encoding.ASCII.GetString(buf, 0, total);
                        int idx = headProbe.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                        if (idx >= 0)
                        {
                            headerEnd = idx + 4;
                            break;
                        }
                    }
                    if (total == 0 || headerEnd < 0) return;

                    string requestHead = Encoding.ASCII.GetString(buf, 0, headerEnd - 4);
                    string[] headLines = requestHead.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    string[] reqParts = headLines.Length > 0 ? headLines[0].Split(' ') : new string[0];
                    string method = reqParts.Length > 0 ? reqParts[0].ToUpperInvariant() : "GET";
                    string rawTarget = reqParts.Length > 1 ? reqParts[1] : "/";

                    var reqHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    for (int i = 1; i < headLines.Length; i++)
                    {
                        int colon = headLines[i].IndexOf(':');
                        if (colon > 0)
                        {
                            string k = headLines[i].Substring(0, colon).Trim();
                            string v = headLines[i].Substring(colon + 1).Trim();
                            reqHeaders[k] = v;
                        }
                    }

                    int statusCode = 200;
                    byte[] body = new byte[0];

                    if (method == "OPTIONS")
                    {
                        statusCode = 204;
                    }
                    else
                    {
                        string pathOnly = rawTarget;
                        int qIdx = rawTarget.IndexOf('?');
                        if (qIdx >= 0) pathOnly = rawTarget.Substring(0, qIdx);

                        if (pathOnly == "/identity" || pathOnly == "/identity/")
                        {
                            string json;
                            try { json = _payloadFactory() ?? "{}"; }
                            catch (Exception ex) { json = "{\"error\":\"" + ex.Message.Replace("\"", "'") + "\"}"; }
                            body = Encoding.UTF8.GetBytes(json);
                            statusCode = 200;
                        }
                        else if (pathOnly.StartsWith("/local/", StringComparison.Ordinal) && _localHandler != null)
                        {
                            int contentLength = 0;
                            string clStr;
                            if (reqHeaders.TryGetValue("Content-Length", out clStr))
                            {
                                int.TryParse(clStr, out contentLength);
                            }
                            if (contentLength < 0 || contentLength > MaxBodyBytes)
                            {
                                statusCode = 413;
                                body = Encoding.UTF8.GetBytes("{\"ok\":false,\"msg\":\"请求体过大\"}");
                            }
                            else
                            {
                                string bodyStr = "";
                                if (contentLength > 0)
                                {
                                    byte[] bodyBuf = new byte[contentLength];
                                    int already = total - headerEnd;
                                    int copied = Math.Min(already, contentLength);
                                    if (copied > 0) Buffer.BlockCopy(buf, headerEnd, bodyBuf, 0, copied);
                                    int offset = copied;
                                    while (offset < contentLength)
                                    {
                                        int n = stream.Read(bodyBuf, offset, contentLength - offset);
                                        if (n <= 0) break;
                                        offset += n;
                                    }
                                    bodyStr = Encoding.UTF8.GetString(bodyBuf, 0, offset);
                                }
                                LocalHttpResponse resp;
                                try
                                {
                                    resp = _localHandler(method, rawTarget, bodyStr, reqHeaders);
                                }
                                catch (Exception ex)
                                {
                                    resp = new LocalHttpResponse(500, "{\"ok\":false,\"msg\":\"" + ex.Message.Replace("\"", "'") + "\"}");
                                }
                                statusCode = resp != null ? resp.StatusCode : 500;
                                body = Encoding.UTF8.GetBytes(resp != null && resp.JsonBody != null ? resp.JsonBody : "{}");
                            }
                        }
                        else
                        {
                            statusCode = 404;
                            body = Encoding.UTF8.GetBytes("{\"ok\":false,\"msg\":\"Not Found\"}");
                        }
                    }

                    var sb = new StringBuilder();
                    sb.Append("HTTP/1.1 ").Append(StatusReason(statusCode)).Append("\r\n");
                    sb.Append("Content-Type: application/json; charset=utf-8\r\n");
                    // 允许从 https://... 的页面跨域读取（含 Private Network Access）
                    sb.Append("Access-Control-Allow-Origin: *\r\n");
                    sb.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
                    sb.Append("Access-Control-Allow-Headers: *\r\n");
                    sb.Append("Access-Control-Allow-Private-Network: true\r\n");
                    sb.Append("Access-Control-Max-Age: 600\r\n");
                    sb.Append("Cache-Control: no-store\r\n");
                    sb.Append("Content-Length: ").Append(body.Length).Append("\r\n");
                    sb.Append("Connection: close\r\n\r\n");
                    byte[] headBytes = Encoding.ASCII.GetBytes(sb.ToString());
                    stream.Write(headBytes, 0, headBytes.Length);
                    if (body.Length > 0) stream.Write(body, 0, body.Length);
                    stream.Flush();
                }
            }
            catch
            {
                // 浏览器提前断开等，忽略
            }
        }
    }
}
