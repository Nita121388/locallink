using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace LocalLinkAgent
{
    public class AgentConfig
    {
        public string ServerWssUrl { get; set; }
        public string DeviceId { get; set; }
        public string DeviceToken { get; set; }
        public List<string> PinnedCertSha256 { get; set; }
        public string InboxDir { get; set; }
        public List<string> AllowedRoots { get; set; }
        public string LogsDir { get; set; }
        public int MaxConcurrentTransfers { get; set; }
        // 仅允许通过本机配置文件修改，协议层严禁提供远程开关
        public bool ExecEnabled { get; set; }

        public static AgentConfig Load(string configPath)
        {
            if (!File.Exists(configPath))
            {
                throw new FileNotFoundException("Agent 配置文件不存在: " + configPath);
            }

            string json = File.ReadAllText(configPath, Encoding.UTF8);
            var serializer = new JavaScriptSerializer();
            var raw = serializer.Deserialize<Dictionary<string, object>>(json);
            if (raw == null)
            {
                throw new InvalidDataException("配置文件 JSON 为空或格式非法");
            }

            var cfg = new AgentConfig();
            cfg.ServerWssUrl = GetString(raw, "serverWssUrl", "wss://192.168.11.15:8100/agent");
            cfg.DeviceId = GetString(raw, "deviceId", "");
            cfg.DeviceToken = GetString(raw, "deviceToken", "");
            cfg.InboxDir = GetString(raw, "inboxDir", @"C:\primary\project\locallink\inbox");
            cfg.LogsDir = GetString(raw, "logsDir", @"C:\primary\project\locallink\logs");
            cfg.MaxConcurrentTransfers = GetInt(raw, "maxConcurrentTransfers", 3);
            cfg.ExecEnabled = GetBool(raw, "execEnabled", false);
            cfg.PinnedCertSha256 = GetStringList(raw, "pinnedCertSha256");
            cfg.AllowedRoots = GetStringList(raw, "allowedRoots");

            if (cfg.AllowedRoots.Count == 0)
            {
                cfg.AllowedRoots.Add(cfg.InboxDir);
            }

            // logs 目录也纳入白名单（storage.stat / storage.clean 需要经由 PathGuard 校验）
            string logsFull = Path.GetFullPath(cfg.LogsDir).TrimEnd('\\', '/');
            bool logsAllowed = false;
            for (int i = 0; i < cfg.AllowedRoots.Count; i++)
            {
                string rootFull = Path.GetFullPath(cfg.AllowedRoots[i]).TrimEnd('\\', '/');
                if (string.Equals(rootFull, logsFull, StringComparison.OrdinalIgnoreCase))
                {
                    logsAllowed = true;
                    break;
                }
            }
            if (!logsAllowed)
            {
                cfg.AllowedRoots.Add(cfg.LogsDir);
            }

            // 规范化指纹（去空格/冒号，转小写）
            for (int i = 0; i < cfg.PinnedCertSha256.Count; i++)
            {
                cfg.PinnedCertSha256[i] = NormalizeFingerprint(cfg.PinnedCertSha256[i]);
            }

            if (string.IsNullOrWhiteSpace(cfg.DeviceId))
            {
                cfg.DeviceId = Guid.NewGuid().ToString();
            }
            if (string.IsNullOrWhiteSpace(cfg.DeviceToken))
            {
                throw new InvalidDataException("配置缺少 deviceToken");
            }

            Directory.CreateDirectory(cfg.InboxDir);
            Directory.CreateDirectory(cfg.LogsDir);
            return cfg;
        }

        public static string NormalizeFingerprint(string fp)
        {
            if (string.IsNullOrWhiteSpace(fp)) return "";
            return fp.Replace(":", "").Replace(" ", "").Replace("-", "").Trim().ToLowerInvariant();
        }

        private static string GetString(Dictionary<string, object> dict, string key, string fallback)
        {
            object v;
            if (dict.TryGetValue(key, out v) && v != null) return v.ToString();
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
        {
            object v;
            int n;
            if (dict.TryGetValue(key, out v) && v != null && int.TryParse(v.ToString(), out n)) return n;
            return fallback;
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            object v;
            bool b;
            if (dict.TryGetValue(key, out v) && v != null && bool.TryParse(v.ToString(), out b)) return b;
            return fallback;
        }

        private static List<string> GetStringList(Dictionary<string, object> dict, string key)
        {
            var list = new List<string>();
            object v;
            if (!dict.TryGetValue(key, out v) || v == null) return list;
            var arr = v as object[];
            if (arr != null)
            {
                foreach (var item in arr)
                {
                    if (item != null && !string.IsNullOrWhiteSpace(item.ToString()))
                        list.Add(item.ToString());
                }
                return list;
            }
            var al = v as System.Collections.ArrayList;
            if (al != null)
            {
                foreach (var item in al)
                {
                    if (item != null && !string.IsNullOrWhiteSpace(item.ToString()))
                        list.Add(item.ToString());
                }
            }
            return list;
        }
    }
}
