using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace AnyDoorAgent
{
    /// <summary>
    /// 证书指纹固定（多网单进程版，2026-12-09）。
    ///
    /// 单网时每个 AgentCore 直接把自己的回调塞进 ServicePointManager —— 那是**进程级**设置，
    /// 一个进程连两个网时后者会覆盖前者，第一条连接就会拿错网段的指纹去校验。
    /// 这里改成「按 Host 注册指纹表」，回调里靠 sender 的 Host 取对应那个网的指纹。
    ///
    /// 安全语义不变：
    ///   · 系统信任链通过（sslvErrors == None）直接放行；
    ///   · 否则必须命中该 Host 注册过的指纹；
    ///   · 认不出 Host 时（少数代理实现不给 HttpWebRequest）只在「已注册的网的指纹并集」里查，
    ///     命中才放行 —— 比单网略宽，但绝不会放行任何没被任何一个网 pin 过的证书。
    /// </summary>
    internal static class CertificatePinning
    {
        private static readonly object Gate = new object();
        private static readonly Dictionary<string, List<string>> ByHost =
            new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        private static readonly List<List<string>> AllPins = new List<List<string>>();
        private static bool _installed;

        public static void Register(string serverUrl, List<string> pins)
        {
            string host = HostOf(serverUrl);
            var list = new List<string>();
            if (pins != null)
            {
                for (int i = 0; i < pins.Count; i++)
                {
                    string p = Normalize(pins[i]);
                    if (!string.IsNullOrEmpty(p)) list.Add(p);
                }
            }

            lock (Gate)
            {
                if (!string.IsNullOrEmpty(host)) ByHost[host] = list;
                bool duplicate = false;
                for (int i = 0; i < AllPins.Count; i++)
                {
                    if (SameList(AllPins[i], list)) { duplicate = true; break; }
                }
                if (!duplicate) AllPins.Add(list);

                if (!_installed)
                {
                    _installed = true;
                    ServicePointManager.ServerCertificateValidationCallback = Validate;
                }
            }
        }

        public static bool Validate(object sender, X509Certificate certificate, X509Chain chain, SslPolicyErrors sslPolicyErrors)
        {
            if (sslPolicyErrors == SslPolicyErrors.None) return true;
            if (certificate == null) return false;

            string actual = Sha256Of(certificate);
            string host = HostOfSender(sender);
            List<string> pins = null;
            if (!string.IsNullOrEmpty(host))
            {
                lock (Gate)
                {
                    List<string> found;
                    if (ByHost.TryGetValue(host, out found)) pins = found;
                    else return false; // 认识的 Host 但没注册过指纹 —— 拒绝
                }
            }

            if (pins != null)
            {
                for (int i = 0; i < pins.Count; i++)
                {
                    if (string.Equals(actual, pins[i], StringComparison.OrdinalIgnoreCase)) return true;
                }
                return false;
            }

            lock (Gate)
            {
                for (int g = 0; g < AllPins.Count; g++)
                {
                    List<string> group = AllPins[g];
                    for (int i = 0; i < group.Count; i++)
                    {
                        if (string.Equals(actual, group[i], StringComparison.OrdinalIgnoreCase)) return true;
                    }
                }
            }
            return false;
        }

        private static string HostOfSender(object sender)
        {
            var req = sender as HttpWebRequest;
            if (req != null && req.RequestUri != null) return req.RequestUri.Host;
            var sp = sender as ServicePoint;
            if (sp != null && sp.Address != null) return sp.Address.Host;
            return "";
        }

        private static string HostOf(string url)
        {
            try
            {
                if (string.IsNullOrEmpty(url)) return "";
                return new Uri(url).Host;
            }
            catch
            {
                return "";
            }
        }

        private static bool SameList(List<string> a, List<string> b)
        {
            if (a.Count != b.Count) return false;
            for (int i = 0; i < a.Count; i++)
            {
                if (!string.Equals(a[i], b[i], StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }

        private static string Normalize(string fp)
        {
            if (string.IsNullOrEmpty(fp)) return "";
            return fp.Replace(":", "").Replace(" ", "").Replace("-", "").Trim().ToLowerInvariant();
        }

        private static string Sha256Of(X509Certificate cert)
        {
            byte[] raw = cert.GetRawCertData();
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(raw);
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }
    }
}
