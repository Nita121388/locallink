using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace AnyDoorAgent
{
    public class AgentConfig
    {
        public string ServerWssUrl { get; set; }
        public string DeviceId { get; set; }
        public string DeviceToken { get; set; }
        public List<string> PinnedCertSha256 { get; set; }
        public string InboxDir { get; set; }
        /// <summary>数据根目录（inbox/logs/cache 的上一级）。安装器写入；用户只需要关心这一个目录。</summary>
        public string DataDir { get; set; }
        /// <summary>不限目录：allowedRoots 里含 "*" 时为 true（个人自用，不逐个加白名单）。</summary>
        public bool AllowAnyPath { get; set; }
        public List<string> AllowedRoots { get; set; }
        public string LogsDir { get; set; }
        public int MaxConcurrentTransfers { get; set; }
        // 仅允许通过本机配置文件修改，协议层严禁提供远程开关
        public bool ExecEnabled { get; set; }

        // ---- 仪器身份稳定（2026-12-08）----
        // 安装包写入的原始凭据（identity.json 兜不住时的回退目标）
        public string ConfigDeviceId { get; set; }
        public string ConfigDeviceToken { get; set; }
        // 身份记文件与 Profile 名（多网时按 Profile 分开存）
        public string IdentityFile { get; set; }
        public string ProfileName { get; set; }
        public string ConfigPath { get; set; }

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
            cfg.ConfigPath = Path.GetFullPath(configPath);
            cfg.ServerWssUrl = GetString(raw, "serverWssUrl", "wss://192.168.11.15:8100/agent");
            cfg.DeviceId = GetString(raw, "deviceId", "");
            cfg.DeviceToken = GetString(raw, "deviceToken", "");
            // 数据根目录：用户唯一需要关心的目录（收到的文件/日志/缓存都在它下面）。
            // 安装器会显式写 dataDir + inboxDir + logsDir；这里只接「只给了 dataDir」的手写配置。
            // 不再把仓库路径当默认值（那是开发机专用，写到用户机器上毫无意义）。
            string dataDirRaw = GetString(raw, "dataDir", "");
            if (!string.IsNullOrWhiteSpace(dataDirRaw))
            {
                dataDirRaw = Environment.ExpandEnvironmentVariables(dataDirRaw.Trim());
            }
            string fallbackInbox = string.IsNullOrWhiteSpace(dataDirRaw)
                ? Path.Combine(Path.GetDirectoryName(Path.GetFullPath(configPath)) ?? ".", "inbox")
                : Path.Combine(dataDirRaw, "inbox");
            string fallbackLogs = string.IsNullOrWhiteSpace(dataDirRaw)
                ? Path.Combine(Path.GetDirectoryName(Path.GetFullPath(configPath)) ?? ".", "logs")
                : Path.Combine(dataDirRaw, "logs");
            cfg.DataDir = dataDirRaw;
            cfg.InboxDir = GetString(raw, "inboxDir", fallbackInbox);
            cfg.LogsDir = GetString(raw, "logsDir", fallbackLogs);
            cfg.MaxConcurrentTransfers = GetInt(raw, "maxConcurrentTransfers", 3);
            cfg.ExecEnabled = GetBool(raw, "execEnabled", false);
            cfg.PinnedCertSha256 = GetStringList(raw, "pinnedCertSha256");
            cfg.AllowedRoots = GetStringList(raw, "allowedRoots");
            // "*" 是不能交给 Path.GetFullPath 的（Windows 下会抛“路径含非法字符”），
            // 先抽成布尔位，再从白名单里移除；PathGuard 凭这个位放开目录限制。
            for (int i = cfg.AllowedRoots.Count - 1; i >= 0; i--)
            {
                string r = (cfg.AllowedRoots[i] ?? "").Trim();
                if (r == "*" || r == "**") { cfg.AllowAnyPath = true; cfg.AllowedRoots.RemoveAt(i); }
            }

            // ---- 仪器身份稳定：机器级 identity.json 优先于安装包写入的凭据 ----
            // 重装/重新加入时 config.json 会带一个全新 deviceId，直接用它等于把同一台仪器
            // 变成新机器（聊天、传输、拉黑、头像全断）。identity.json 存在时一律以它为准。
            cfg.ConfigDeviceId = cfg.DeviceId;
            cfg.ConfigDeviceToken = cfg.DeviceToken;
            // 测试/多实例可显式指定身份记文件（环境变量优先，避免污染宿主机 ProgramData）
            string identityEnv = Environment.GetEnvironmentVariable("LOCALLINK_IDENTITY_FILE");
            cfg.IdentityFile = !string.IsNullOrEmpty(identityEnv)
                ? identityEnv
                : GetString(raw, "identityFile", IdentityStore.ResolveReadablePath());
            cfg.ProfileName = GetString(raw, "profile", "default");
            string rememberedId;
            string rememberedToken;
            if (IdentityStore.TryGet(cfg.IdentityFile, cfg.ProfileName, cfg.ServerWssUrl, out rememberedId, out rememberedToken))
            {
                cfg.DeviceId = rememberedId;
                cfg.DeviceToken = rememberedToken;
            }

            if (cfg.AllowAnyPath)
            {
                // 不限目录：不往白名单里塞 inbox/logs（它们已经包含在“无限”里了）
                if (cfg.AllowedRoots.Count == 0) cfg.AllowedRoots.Add(cfg.InboxDir);
            }
            else if (cfg.AllowedRoots.Count == 0)
            {
                cfg.AllowedRoots.Add(cfg.InboxDir);
            }

            // logs 目录也纳入白名单（storage.stat / storage.clean 需要经由 PathGuard 校验）
            if (!cfg.AllowAnyPath)
            {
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
