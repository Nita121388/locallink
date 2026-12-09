using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace AnyDoorAgent
{
    /// <summary>
    /// 仪器身份记（identity.json）—— 身份跨重新部署稳定。
    ///
    /// 安装包里的 config.json 是一次性产物：重装或重新加入就会生成新的 deviceId，
    /// 服务端于是把同一台仪器当新机器（聊天、传输、拉黑、头像全部断开）。
    /// 把 deviceId + deviceToken 存到机器级位置（不在安装目录里），重装后自动复用。
    ///
    /// 位置：%ProgramData%\AnyDoor\identity.json（安装目录被删也不受影响）
    /// 结构：{ "version": 1, "profiles": { "default": { deviceId, deviceToken, baseUrl } } }
    /// </summary>
    public static class IdentityStore
    {
        /// <summary>
        /// 进程内的读-改-写锁（2026-12-09）。
        /// 多网单进程时每个 profile 的 hello 会并发 Remember 同一个 identity.json，
        /// 以前「load → 改一个键 → delete+move 整份写回」没有互斥，两个 profile 会互相覆盖，
        /// 结果书里只剩一个键：那台机器换网后就变成了新设备。
        /// </summary>
        private static readonly object BookGate = new object();

        /// <summary>
        /// 身份记路径。2026-12-08 起用 %ProgramData%\AnyDoor；
        /// 升级场景下旧路径 %ProgramData%\LocalLink\identity.json 仍会被读取
        /// （见 LoadBook 调用方），避免同一台仪器被当成新机器。
        /// </summary>
        public static string DefaultPath()
        {
            string baseDir = Environment.GetEnvironmentVariable("ProgramData");
            if (string.IsNullOrEmpty(baseDir)) baseDir = @"C:\ProgramData";
            return Path.Combine(baseDir, "AnyDoor", "identity.json");
        }

        /// <summary>升级兼容：旧版把身份记放在 LocalLink 目录下。</summary>
        public static string LegacyPath()
        {
            string baseDir = Environment.GetEnvironmentVariable("ProgramData");
            if (string.IsNullOrEmpty(baseDir)) baseDir = @"C:\ProgramData";
            return Path.Combine(baseDir, "LocalLink", "identity.json");
        }

        /// <summary>优先新路径；新路径没有而旧路径有时，读旧路径（不迁移，只复用）。</summary>
        public static string ResolveReadablePath()
        {
            string next = DefaultPath();
            if (File.Exists(next)) return next;
            string legacy = LegacyPath();
            if (File.Exists(legacy)) return legacy;
            return next;
        }

        public static Dictionary<string, object> LoadBook(string file)
        {
            var empty = new Dictionary<string, object>();
            try
            {
                if (!File.Exists(file)) return empty;
                string json = File.ReadAllText(file, Encoding.UTF8);
                var serializer = new JavaScriptSerializer();
                var raw = serializer.Deserialize<Dictionary<string, object>>(json);
                if (raw == null) return empty;
                object profilesObj;
                if (!raw.TryGetValue("profiles", out profilesObj)) return empty;
                var profiles = profilesObj as Dictionary<string, object>;
                return profiles ?? empty;
            }
            catch
            {
                // 文件损坏时当作没有身份记，绝不让坏文件卡住启动
                return empty;
            }
        }

        public static bool SaveBook(string file, Dictionary<string, object> profiles)
        {
            try
            {
                string dir = Path.GetDirectoryName(file);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                var payload = new Dictionary<string, object>
                {
                    { "version", 1 },
                    { "updatedAt", DateTime.UtcNow.ToString("o") },
                    { "profiles", profiles }
                };
                var serializer = new JavaScriptSerializer();
                string tmp = file + ".tmp." + System.Diagnostics.Process.GetCurrentProcess().Id;
                File.WriteAllText(tmp, serializer.Serialize(payload), new UTF8Encoding(false));
                if (File.Exists(file)) File.Delete(file);
                File.Move(tmp, file);
                return true;
            }
            catch
            {
                return false;
            }
        }

        /// <summary>取某个 Profile 记住的身份；baseUrl 不同则视为不同的网，不串用</summary>
        public static bool TryGet(string file, string profileName, string baseUrl, out string deviceId, out string deviceToken)
        {
            deviceId = null;
            deviceToken = null;
            var profiles = LoadBook(file);
            object entryObj;
            if (!profiles.TryGetValue(profileName, out entryObj)) return false;
            var entry = entryObj as Dictionary<string, object>;
            if (entry == null) return false;
            string id = Str(entry, "deviceId");
            string token = Str(entry, "deviceToken");
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(token)) return false;
            string want = TrimUrl(baseUrl);
            string have = TrimUrl(Str(entry, "baseUrl"));
            if (!string.IsNullOrEmpty(want) && !string.IsNullOrEmpty(have) &&
                !string.Equals(want, have, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            deviceId = id;
            deviceToken = token;
            return true;
        }

        public static bool Remember(string file, string profileName, string baseUrl, string deviceId, string deviceToken)
        {
            if (string.IsNullOrEmpty(profileName) || string.IsNullOrEmpty(deviceId) || string.IsNullOrEmpty(deviceToken)) return false;
            lock (BookGate)
            {
                var profiles = LoadBook(file);
                profiles[profileName] = new Dictionary<string, object>
                {
                    { "deviceId", deviceId },
                    { "deviceToken", deviceToken },
                    { "baseUrl", TrimUrl(baseUrl) },
                    { "savedAt", DateTime.UtcNow.ToString("o") }
                };
                return SaveBook(file, profiles);
            }
        }

        public static bool Forget(string file, string profileName)
        {
            lock (BookGate)
            {
                var profiles = LoadBook(file);
                if (!profiles.ContainsKey(profileName)) return false;
                profiles.Remove(profileName);
                return SaveBook(file, profiles);
            }
        }

        private static string Str(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict == null || !dict.TryGetValue(key, out v) || v == null) return "";
            return Convert.ToString(v);
        }

        private static string TrimUrl(string url)
        {
            return (url ?? "").Trim().TrimEnd('/');
        }
    }
}
