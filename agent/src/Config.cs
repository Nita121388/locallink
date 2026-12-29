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
        /// <summary>设备小程序/插件目录（Phase 5 C# 双端一致：默认与 inbox 同级）。</summary>
        public string AppsDir { get; set; }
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

        // ---- 自动更新（2026-12-09）----
        /// <summary>连上服务端后自检新版本，只升不降；控制台模式永远不更新。</summary>
        public bool AutoUpdate { get; set; }
        /// <summary>清单地址覆盖（默认由 serverWssUrl 推导为 https://host:port/agent/manifest）</summary>
        public string UpdateManifestUrl { get; set; }

        public static AgentConfig Load(string configPath)
        {
            List<AgentConfig> all = LoadAll(configPath);
            return all[0];
        }

        /// <summary>
        /// 多网单进程（2026-12-09）：一个配置文件可以声明多个设备网。
        ///
        /// 两种写法都支持：
        ///   单网（旧）：{ serverWssUrl, deviceToken, ... }
        ///   多网：      { defaultProfile: "work", profiles: { work: {...}, personal: {...} } }
        /// 多网时顶层字段作为各 profile 的默认值，profile 内部同名字段覆盖顶层。
        /// 返回顺序：defaultProfile 那个排第一，其余按写入顺序。
        /// </summary>
        public static List<AgentConfig> LoadAll(string configPath)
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

            var result = new List<AgentConfig>();
            object profilesObj;
            var profileMap = raw.TryGetValue("profiles", out profilesObj)
                ? profilesObj as Dictionary<string, object>
                : null;

            if (profileMap != null && profileMap.Count > 0)
            {
                foreach (KeyValuePair<string, object> kv in profileMap)
                {
                    var merged = new Dictionary<string, object>(raw);
                    merged.Remove("profiles");
                    var one = kv.Value as Dictionary<string, object>;
                    if (one != null)
                    {
                        foreach (KeyValuePair<string, object> f in one) merged[f.Key] = f.Value;
                    }
                    merged["profile"] = kv.Key;
                    result.Add(Parse(merged, configPath, true));
                }

                string preferred = GetString(raw, "defaultProfile", "");
                if (!string.IsNullOrEmpty(preferred))
                {
                    for (int i = 0; i < result.Count; i++)
                    {
                        if (string.Equals(result[i].ProfileName, preferred, StringComparison.OrdinalIgnoreCase))
                        {
                            AgentConfig first = result[i];
                            result.RemoveAt(i);
                            result.Insert(0, first);
                            break;
                        }
                    }
                }
                return result;
            }

            result.Add(Parse(raw, configPath, false));
            return result;
        }

        private static AgentConfig Parse(Dictionary<string, object> raw, string configPath, bool multi)
        {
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
            // 多网单进程：**每个设备网的数据目录默认天然隔离**（<dataDir>/<profile>/inbox|logs）。
            // 理由：两个网的收件箱/日志/路径白名单混在一起，等于把 A 网收到的文件放进 B 网的可见范围，
            // 是实实在在的越权面。想共用就在该 profile 里显式写 inboxDir/logsDir/allowedRoots。
            // 身份记（identity.json）相反：一本 book 按 profile 名分键，**必须共用**，
            // 否则同一台机器换网/重装就会变成新设备。
            string profileSeg = SafeDirName(GetString(raw, "profile", "default"));
            string profileRoot = dataDirRaw;
            if (multi && !string.IsNullOrWhiteSpace(dataDirRaw) && !string.IsNullOrEmpty(profileSeg))
            {
                profileRoot = Path.Combine(dataDirRaw, profileSeg);
            }
            string configDir = Path.GetDirectoryName(Path.GetFullPath(configPath)) ?? ".";
            string fallbackInbox = string.IsNullOrWhiteSpace(profileRoot)
                ? Path.Combine(configDir, multi ? profileSeg : "", "inbox")
                : Path.Combine(profileRoot, "inbox");
            string fallbackLogs = string.IsNullOrWhiteSpace(profileRoot)
                ? Path.Combine(configDir, multi ? profileSeg : "", "logs")
                : Path.Combine(profileRoot, "logs");
            string fallbackApps = string.IsNullOrWhiteSpace(profileRoot)
                ? Path.Combine(configDir, multi ? profileSeg : "", "apps")
                : Path.Combine(profileRoot, "apps");
            cfg.DataDir = dataDirRaw;
            cfg.InboxDir = GetString(raw, "inboxDir", fallbackInbox);
            cfg.LogsDir = GetString(raw, "logsDir", fallbackLogs);
            cfg.AppsDir = GetString(raw, "appsDir", fallbackApps);
            cfg.MaxConcurrentTransfers = GetInt(raw, "maxConcurrentTransfers", 3);
            cfg.AutoUpdate = GetBool(raw, "autoUpdate", true);
            cfg.UpdateManifestUrl = GetString(raw, "updateManifestUrl", "");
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

        /// <summary>profile 名当目录名用：只保留字母数字、点、下划线、连字符，其余换成 -</summary>
        private static string SafeDirName(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return "default";
            var sb = new StringBuilder();
            for (int i = 0; i < name.Length; i++)
            {
                char c = name[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
                sb.Append(ok ? c : '-');
            }
            string s = sb.ToString().Trim('.', '-', ' ');
            return string.IsNullOrEmpty(s) ? "default" : s;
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
