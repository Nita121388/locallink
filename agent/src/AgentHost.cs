using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AnyDoorAgent
{
    /// <summary>
    /// 多网单进程宿主（2026-12-09）。
    ///
    /// 一个进程同时连接多个设备网：每个 profile 一个 WSS 连接（一个 AgentCore），
    /// 共享：进程、CLR/GC、线程池、日志文件、本机自证端口（8137）、路径白名单实现。
    ///
    /// 为什么不再开第二个进程：进程固定开销约 18.7 MB 私有内存 + 12 个线程 + 一份 8137 监听，
    /// 而多一条 WSS 只要几十 KB。多进程还会撞服务名、撞 identity 端口、撞身份本里的同名 profile。
    ///
    /// /identity 返回结构（向后兼容）：
    ///   顶层 = 默认 profile 的字段（deviceId / webLoginKey / profile / baseUrl / identityPort）
    ///   profiles = 这台机器加入过的所有网的数组，网页的「设备网」下拉框靠它
    /// </summary>
    public class AgentHost
    {
        private readonly List<AgentConfig> _configs = new List<AgentConfig>();
        private readonly List<AgentCore> _cores = new List<AgentCore>();
        private readonly Dictionary<string, AgentCore> _byProfile =
            new Dictionary<string, AgentCore>(StringComparer.OrdinalIgnoreCase);
        private readonly AgentLogger _log;
        private readonly List<AgentLogger> _profileLogs = new List<AgentLogger>();
        private IdentityServer _identity;

        public AgentHost(string configPath, bool toConsole)
        {
            List<AgentConfig> configs = AgentConfig.LoadAll(configPath);
            if (configs == null || configs.Count == 0)
            {
                throw new InvalidDataException("配置里没有任何设备网（profiles 为空）");
            }

            for (int i = 0; i < configs.Count; i++)
            {
                AgentConfig cfg = configs[i];
                if (_byProfile.ContainsKey(cfg.ProfileName))
                {
                    throw new InvalidDataException("profiles 里有重名的设备网: " + cfg.ProfileName);
                }
                _configs.Add(cfg);
            }

            _log = new AgentLogger(_configs[0].LogsDir, toConsole);

            // identity 服务先建（还不监听），各 AgentCore 共用一个端口
            _identity = new IdentityServer(BuildPayload, DispatchLocal, _log);
            for (int i = 0; i < _configs.Count; i++)
            {
                // 每个设备网自己的日志目录：A 网的日志不落到 B 网的目录里
                AgentLogger profileLog = new AgentLogger(_configs[i].LogsDir, toConsole);
                _profileLogs.Add(profileLog);
                var core = new AgentCore(_configs[i], profileLog, _identity);
                _cores.Add(core);
                _byProfile[_configs[i].ProfileName] = core;
            }
        }

        public int ProfileCount
        {
            get { return _cores.Count; }
        }

        public string ProfileNames
        {
            get
            {
                var names = new List<string>();
                for (int i = 0; i < _configs.Count; i++) names.Add(_configs[i].ProfileName);
                return string.Join(", ", names.ToArray());
            }
        }

        /// <summary>阻塞运行：拉起 identity 服务 + 每个 profile 一个连接循环，直到 stopToken 取消</summary>
        public void Run(CancellationToken stopToken)
        {
            try
            {
                _identity.Start();
                _log.Info(string.Format(
                    "AnyDoorAgent 多网模式：{0} 个设备网 [{1}]，本机自证端口 {2}",
                    _cores.Count, ProfileNames, _identity.Port));

                var tasks = new List<Task>();
                for (int i = 0; i < _cores.Count; i++)
                {
                    AgentCore core = _cores[i];
                    AgentConfig cfg = _configs[i];
                    _log.Info("设备网「" + cfg.ProfileName + "」→ " + cfg.ServerWssUrl + "（deviceId " + cfg.DeviceId + "）");
                    tasks.Add(Task.Run(new Func<Task>(() => core.RunAsync(stopToken))));
                }

                // 自动更新：启动时检查一次 + 每 6 小时低频巡检（重连 hello.ok 也会带 5 分钟冷却触发）
                SelfUpdate.KickOff(_configs[0], _log);
                SelfUpdate.StartPeriodic(_configs[0], _log, stopToken);

                try
                {
                    Task.WaitAll(tasks.ToArray());
                }
                catch (AggregateException ae)
                {
                    for (int i = 0; i < ae.InnerExceptions.Count; i++)
                    {
                        Exception inner = ae.InnerExceptions[i];
                        if (!(inner is OperationCanceledException))
                        {
                            _log.Error("连接循环异常退出: " + inner.Message);
                        }
                    }
                }
            }
            finally
            {
                try { _identity.Stop(); } catch { }
            }
        }

        private string BuildPayload()
        {
            var serializer = new JavaScriptSerializer();
            if (_cores.Count == 0) return serializer.Serialize(new Dictionary<string, object>());

            Dictionary<string, object> payload = _cores[0].BuildIdentityEntry();
            payload["hostname"] = Environment.MachineName;
            payload["agentVer"] = AgentCore.AgentVersion;
            payload["platform"] = "windows";
            payload["identityPort"] = _identity != null ? _identity.Port : 0;
            payload["listening"] = _identity != null && _identity.Port > 0;

            var list = new List<Dictionary<string, object>>();
            for (int i = 0; i < _cores.Count; i++)
            {
                Dictionary<string, object> entry = _cores[i].BuildIdentityEntry();
                entry["identityPort"] = payload["identityPort"];
                list.Add(entry);
            }
            payload["profiles"] = list.ToArray();
            return serializer.Serialize(payload);
        }

        /// <summary>/local/*：按 ?profile= 选设备网，缺省用默认（第一个）</summary>
        private LocalHttpResponse DispatchLocal(string method, string pathAndQuery, string bodyStr, Dictionary<string, string> headers)
        {
            string profile = QueryValue(pathAndQuery, "profile");
            AgentCore core;
            if (!string.IsNullOrEmpty(profile) && _byProfile.TryGetValue(profile, out core))
            {
                return core.HandleLocalForHost(method, pathAndQuery, bodyStr, headers);
            }
            if (!string.IsNullOrEmpty(profile))
            {
                return new LocalHttpResponse(404, "{\"ok\":false,\"msg\":\"未加入这个设备网: " + profile.Replace("\"", "'") + "\"}");
            }
            return _cores[0].HandleLocalForHost(method, pathAndQuery, bodyStr, headers);
        }

        private static string QueryValue(string target, string key)
        {
            if (string.IsNullOrEmpty(target)) return "";
            int q = target.IndexOf('?');
            if (q < 0) return "";
            string query = target.Substring(q + 1);
            string[] parts = query.Split('&');
            for (int i = 0; i < parts.Length; i++)
            {
                int eq = parts[i].IndexOf('=');
                if (eq <= 0) continue;
                string k = parts[i].Substring(0, eq);
                if (!string.Equals(k, key, StringComparison.OrdinalIgnoreCase)) continue;
                return Uri.UnescapeDataString(parts[i].Substring(eq + 1));
            }
            return "";
        }
    }
}
