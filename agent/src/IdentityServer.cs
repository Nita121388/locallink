using System;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace LocalLinkAgent
{
    /// <summary>
    /// 仅绑定 127.0.0.1 的极简 HTTP 响应器，用于「本机识别」。
    ///
    /// 为什么需要它：内网存在 SNAT，服务端看到的 clientIp 对所有电脑都是同一个地址，
    /// 靠 IP 匹配「本机」必然误判。改为：同机浏览器请求 http://127.0.0.1:&lt;port&gt;/identity
    /// 拿到本机 agent 的 deviceId，与设备列表比对即可 100% 准确。
    ///
    /// 安全边界：只监听 loopback，不接受外部连接；只返回 deviceId/hostname/agentVer，
    /// 不返回 deviceToken，因此暴露给本机浏览器也无风险。
    /// 用 TcpListener 而非 HttpListener：无需 netsh urlacl，非管理员运行也能绑定。
    /// </summary>
    public class IdentityServer
    {
        public const int DefaultPort = 8137;
        public const int MaxPort = 8146;

        private readonly Func<string> _payloadFactory;
        private readonly AgentLogger _log;
        private TcpListener _listener;
        private int _port;
        private volatile bool _stopped;

        public IdentityServer(Func<string> payloadFactory, AgentLogger log)
        {
            _payloadFactory = payloadFactory;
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

        private void HandleClient(TcpClient client)
        {
            try
            {
                client.ReceiveTimeout = 2000;
                client.SendTimeout = 2000;
                using (client)
                using (var stream = client.GetStream())
                {
                    // 只读请求头（浏览器 GET 很小，最多 8KB）
                    var buf = new byte[8192];
                    int total = 0;
                    while (total < buf.Length)
                    {
                        int n = stream.Read(buf, total, buf.Length - total);
                        if (n <= 0) break;
                        total += n;
                        string head = Encoding.ASCII.GetString(buf, 0, total);
                        if (head.Contains("\r\n\r\n")) break;
                    }
                    if (total == 0) return;

                    string requestHead = Encoding.ASCII.GetString(buf, 0, total);
                    bool isOptions = requestHead.StartsWith("OPTIONS", StringComparison.OrdinalIgnoreCase);

                    byte[] body = new byte[0];
                    string status = "HTTP/1.1 204 No Content\r\n";
                    if (!isOptions)
                    {
                        string json;
                        try { json = _payloadFactory() ?? "{}"; }
                        catch (Exception ex) { json = "{\"error\":\"" + ex.Message.Replace("\"", "'") + "\"}"; }
                        body = Encoding.UTF8.GetBytes(json);
                        status = "HTTP/1.1 200 OK\r\n";
                    }

                    var sb = new StringBuilder();
                    sb.Append(status);
                    sb.Append("Content-Type: application/json; charset=utf-8\r\n");
                    // 允许从 https://192.168.11.15:8100 的页面跨域读取（simple request，无需预检）
                    sb.Append("Access-Control-Allow-Origin: *\r\n");
                    sb.Append("Access-Control-Allow-Methods: GET, OPTIONS\r\n");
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
