using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AnyDoorAgent
{
    /// <summary>
    /// Windows C# 被控端插件运行时（与 agent-node 双端契约 100% 对齐）：
    /// - Manifest v2 扫描与 plugins.json 状态管理
    /// - 工具市场 JSON 插件包拉取、SHA-256 严格验签、原子解包替换与失败回滚
    /// - 脚本小程序执行（LL_APP_* 环境变量注入 + 独占 LL_ARTIFACT_DIR 产物上传）
    /// - 独立子进程 Worker 宿主（NDJSON over stdio，支持 plugin.stream / plugin.signal 与崩溃隔离）
    /// </summary>
    internal sealed class PluginRuntime
    {
        private static readonly Regex AppIdRe = new Regex("^[a-z0-9][a-z0-9._-]{0,63}$", RegexOptions.Compiled);
        private static readonly Regex VersionRe = new Regex("^[0-9A-Za-z._-]{1,32}$", RegexOptions.Compiled);
        private static readonly Regex ParamIdRe = new Regex("^[a-z][a-z0-9_]{0,31}$", RegexOptions.Compiled);
        private static readonly HashSet<string> ValidKinds = new HashSet<string>(new[] { "action", "interactive", "service" });
        private static readonly HashSet<string> ValidRuntimes = new HashSet<string>(new[] { "script", "worker" });
        private static readonly HashSet<string> ValidParamTypes = new HashSet<string>(new[] { "string", "choice", "secret" });
        private static readonly HashSet<string> ValidPlatforms = new HashSet<string>(new[] { "win32", "darwin", "linux" });
        private static readonly HashSet<string> ValidCaps = new HashSet<string>(new[] {
            "artifacts.upload", "desktop.capture", "desktop.input",
            "stream.duplex", "webrtc.signal", "pty", "system.inspect"
        });

        private const int MaxManifestBytes = 64 * 1024;
        private const int MaxBundleBytes = 10 * 1024 * 1024;
        private const int MaxFilesInBundle = 128;
        private const int MaxParams = 32;
        private const int MaxValueLen = 4096;
        private const int DefaultTimeoutSec = 300;
        private const int MaxTimeoutSec = 3600;
        private const int DefaultArtifactMaxBytes = 20 * 1024 * 1024;
        private const int MinArtifactMaxBytes = 1024;
        private const int MaxArtifactMaxBytes = 50 * 1024 * 1024;
        private const int MaxCaptureBytes = 512 * 1024;
        private const int MaxConcurrentSessions = 4;

        private readonly string _appsDir;
        private readonly AgentLogger _log;
        private readonly Func<string, Dictionary<string, object>, Task> _sendEvent;
        private readonly object _stateLock = new object();
        private readonly object _sessionLock = new object();
        private readonly Dictionary<string, WorkerSession> _sessions = new Dictionary<string, WorkerSession>();

        private sealed class WorkerSession
        {
            public string SessionId;
            public string AppId;
            public Process Proc;
            public StreamWriter Stdin;
            public volatile bool Closed;
            public volatile bool Ready;
            public TaskCompletionSource<Dictionary<string, object>> ReadyTcs;
        }

        public sealed class ScannedApp
        {
            public string Id;
            public string Name;
            public string Version;
            public string Kind;
            public string Runtime;
            public string Category;
            public string Description;
            public string Icon;
            public int TimeoutSec;
            public bool Confirm;
            public bool Enabled;
            public bool Managed;
            public string BundleSha256;
            public string RunField;
            public string RunPath;
            public string DirPath;
            public List<string> Platforms;
            public List<string> Capabilities;
            public Dictionary<string, object> Ui;
            public Dictionary<string, object> Artifacts;
            public List<Dictionary<string, object>> Params;
        }

        public PluginRuntime(string appsDir, AgentLogger log, Func<string, Dictionary<string, object>, Task> sendEvent)
        {
            _appsDir = appsDir;
            _log = log;
            _sendEvent = sendEvent;
        }

        private string StateFilePath
        {
            get { return Path.Combine(_appsDir, "plugins.json"); }
        }

        private static JavaScriptSerializer NewSerializer()
        {
            var s = new JavaScriptSerializer();
            s.MaxJsonLength = 16 * 1024 * 1024;
            return s;
        }

        private Dictionary<string, Dictionary<string, object>> LoadStateMap()
        {
            var map = new Dictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            lock (_stateLock)
            {
                try
                {
                    if (string.IsNullOrEmpty(_appsDir) || !File.Exists(StateFilePath)) return map;
                    string raw = File.ReadAllText(StateFilePath, Encoding.UTF8);
                    var doc = NewSerializer().Deserialize<Dictionary<string, object>>(raw);
                    if (doc == null) return map;
                    object po;
                    if (doc.TryGetValue("plugins", out po))
                    {
                        var pd = po as Dictionary<string, object>;
                        if (pd != null)
                        {
                            foreach (var kv in pd)
                            {
                                var item = kv.Value as Dictionary<string, object>;
                                if (item != null) map[kv.Key] = item;
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    _log.Warn("[plugin] 读取 plugins.json 失败，按空状态继续: " + ex.Message);
                }
            }
            return map;
        }

        private void SaveStateMap(Dictionary<string, Dictionary<string, object>> map)
        {
            lock (_stateLock)
            {
                Directory.CreateDirectory(_appsDir);
                var doc = new Dictionary<string, object>
                {
                    { "version", 1 },
                    { "plugins", map }
                };
                string json = NewSerializer().Serialize(doc);
                string tmp = StateFilePath + ".tmp-" + Process.GetCurrentProcess().Id + "-" + DateTime.UtcNow.Ticks;
                File.WriteAllText(tmp, json, new UTF8Encoding(false));
                if (File.Exists(StateFilePath))
                {
                    try { File.Delete(StateFilePath); } catch { }
                }
                File.Move(tmp, StateFilePath);
            }
        }

        public void Scan(out List<ScannedApp> apps, out List<Dictionary<string, object>> invalid)
        {
            apps = new List<ScannedApp>();
            invalid = new List<Dictionary<string, object>>();
            if (string.IsNullOrEmpty(_appsDir) || !Directory.Exists(_appsDir)) return;

            var stateMap = LoadStateMap();
            string[] dirs;
            try { dirs = Directory.GetDirectories(_appsDir); }
            catch { return; }

            foreach (string dirPath in dirs)
            {
                string dirName = Path.GetFileName(dirPath);
                if (string.IsNullOrEmpty(dirName) || dirName.StartsWith(".") || dirName.StartsWith("_")) continue;
                string manifestPath = Path.Combine(dirPath, "manifest.json");
                if (!File.Exists(manifestPath)) continue;

                string rawText;
                try { rawText = File.ReadAllText(manifestPath, Encoding.UTF8); }
                catch (Exception ex)
                {
                    invalid.Add(new Dictionary<string, object> { { "dir", dirName }, { "reason", "manifest.json 读取失败: " + ex.Message } });
                    continue;
                }

                string errReason;
                ScannedApp app = ParseManifest(dirName, rawText, out errReason);
                if (app == null)
                {
                    invalid.Add(new Dictionary<string, object> { { "dir", dirName }, { "reason", errReason } });
                    continue;
                }

                string runPath = PickRunScript(dirPath, app.Runtime == "worker" ? (string.IsNullOrEmpty(app.RunField) ? "worker.mjs" : app.RunField) : app.RunField);
                if (string.IsNullOrEmpty(runPath))
                {
                    invalid.Add(new Dictionary<string, object> { { "dir", dirName }, { "reason", "缺少启动脚本" } });
                    continue;
                }

                app.RunPath = runPath;
                app.DirPath = dirPath;
                Dictionary<string, object> meta;
                if (stateMap.TryGetValue(app.Id, out meta))
                {
                    app.Enabled = GetBool(meta, "enabled", true);
                    app.Managed = GetBool(meta, "managed", false);
                    app.BundleSha256 = GetStr(meta, "bundleSha256", "");
                }
                else
                {
                    app.Enabled = true;
                    app.Managed = false;
                    app.BundleSha256 = "";
                }
                apps.Add(app);
            }
            apps.Sort((a, b) => string.Compare(a.Id, b.Id, StringComparison.Ordinal));
        }

        public Dictionary<string, object> GetPublicList()
        {
            List<ScannedApp> apps;
            List<Dictionary<string, object>> invalid;
            Scan(out apps, out invalid);
            var pubApps = new List<Dictionary<string, object>>();
            foreach (var a in apps) pubApps.Add(ToPublicApp(a));
            return new Dictionary<string, object>
            {
                { "apps", pubApps.ToArray() },
                { "invalid", invalid.ToArray() }
            };
        }

        private static Dictionary<string, object> ToPublicApp(ScannedApp a)
        {
            var d = new Dictionary<string, object>
            {
                { "id", a.Id },
                { "name", a.Name },
                { "kind", string.IsNullOrEmpty(a.Kind) ? "action" : a.Kind },
                { "runtime", string.IsNullOrEmpty(a.Runtime) ? "script" : a.Runtime },
                { "category", string.IsNullOrEmpty(a.Category) ? "utility" : a.Category },
                { "description", a.Description ?? "" },
                { "icon", a.Icon ?? "" },
                { "timeoutSec", a.TimeoutSec },
                { "confirm", a.Confirm },
                { "enabled", a.Enabled },
                { "managed", a.Managed },
                { "params", a.Params.ToArray() }
            };
            if (!string.IsNullOrEmpty(a.Version)) d["version"] = a.Version;
            if (a.Platforms != null) d["platforms"] = a.Platforms.ToArray();
            if (a.Capabilities != null && a.Capabilities.Count > 0) d["capabilities"] = a.Capabilities.ToArray();
            if (a.Ui != null) d["ui"] = a.Ui;
            if (!string.IsNullOrEmpty(a.BundleSha256)) d["bundleSha256"] = a.BundleSha256;
            if (a.Artifacts != null) d["artifacts"] = a.Artifacts;
            return d;
        }

        private static string PickRunScript(string dirPath, string runField)
        {
            if (!string.IsNullOrWhiteSpace(runField))
            {
                string name = runField.Trim();
                if (name.Contains("..") || name.Contains("/") || name.Contains("\\")) return null;
                string full = Path.Combine(dirPath, name);
                return File.Exists(full) ? full : null;
            }
            string[] candidates = new[] { "run.ps1", "run.bat", "run.sh" };
            foreach (string c in candidates)
            {
                string full = Path.Combine(dirPath, c);
                if (File.Exists(full)) return full;
            }
            return null;
        }

        private static ScannedApp ParseManifest(string dirName, string rawText, out string error)
        {
            error = null;
            if (rawText == null) { error = "manifest.json 为空"; return null; }
            if (rawText.Length > 0 && rawText[0] == '\uFEFF') rawText = rawText.Substring(1);
            if (string.IsNullOrWhiteSpace(rawText)) { error = "manifest.json 为空"; return null; }
            if (Encoding.UTF8.GetByteCount(rawText) > MaxManifestBytes) { error = "manifest.json 超过 64KB"; return null; }

            Dictionary<string, object> raw;
            try { raw = NewSerializer().Deserialize<Dictionary<string, object>>(rawText); }
            catch (Exception ex) { error = "manifest.json 解析失败: " + ex.Message; return null; }
            if (raw == null) { error = "manifest.json 必须是对象"; return null; }

            string id = GetStr(raw, "id", dirName).Trim();
            if (!AppIdRe.IsMatch(id)) { error = "id 非法: " + id; return null; }
            if (id != dirName) { error = "id 与目录名不一致"; return null; }

            string name = Trunc(GetStr(raw, "name", ""), 60).Trim();
            if (string.IsNullOrEmpty(name)) { error = "name 必填"; return null; }

            string version = "";
            object verObj;
            if (raw.TryGetValue("version", out verObj) && verObj != null && !string.IsNullOrEmpty(verObj.ToString()))
            {
                string vs = verObj as string;
                if (vs == null || !VersionRe.IsMatch(vs.Trim())) { error = "version 非法"; return null; }
                version = vs.Trim();
            }

            string kind = "action";
            object kindObj;
            if (raw.TryGetValue("kind", out kindObj) && kindObj != null)
            {
                string ks = kindObj as string;
                if (ks == null || !ValidKinds.Contains(ks.Trim())) { error = "kind 非法"; return null; }
                kind = ks.Trim();
            }

            string runtime = "script";
            object rtObj;
            if (raw.TryGetValue("runtime", out rtObj) && rtObj != null)
            {
                string rs = rtObj as string;
                if (rs == null || !ValidRuntimes.Contains(rs.Trim())) { error = "runtime 非法"; return null; }
                runtime = rs.Trim();
            }

            string category = "utility";
            object catObj;
            if (raw.TryGetValue("category", out catObj) && catObj != null && !string.IsNullOrEmpty(catObj.ToString()))
            {
                string cs = catObj as string;
                if (cs == null || cs.Trim().Length > 24) { error = "category 非法"; return null; }
                category = cs.Trim();
            }

            List<string> platforms = null;
            object platObj;
            if (raw.TryGetValue("platforms", out platObj) && platObj != null)
            {
                var arr = platObj as IList;
                if (arr == null) { error = "platforms 必须是数组"; return null; }
                platforms = new List<string>();
                foreach (object p in arr)
                {
                    string ps = p as string;
                    if (ps == null || !ValidPlatforms.Contains(ps)) { error = "platforms 含非法项"; return null; }
                    if (!platforms.Contains(ps)) platforms.Add(ps);
                }
            }

            var caps = new List<string>();
            object capObj;
            if (raw.TryGetValue("capabilities", out capObj) && capObj != null)
            {
                var arr = capObj as IList;
                if (arr == null) { error = "capabilities 必须是数组"; return null; }
                foreach (object c in arr)
                {
                    string cs = c as string;
                    if (cs == null || !ValidCaps.Contains(cs)) { error = "capabilities 含未声明能力"; return null; }
                    if (!caps.Contains(cs)) caps.Add(cs);
                }
            }

            Dictionary<string, object> ui = null;
            object uiObj;
            if (raw.TryGetValue("ui", out uiObj) && uiObj != null)
            {
                var ud = uiObj as Dictionary<string, object>;
                if (ud == null) { error = "ui 必须是对象"; return null; }
                string entry = GetStr(ud, "entry", "").Trim();
                if (string.IsNullOrEmpty(entry) || entry.Contains("..") || entry.StartsWith("/") || entry.Contains("\\") || !entry.StartsWith("ui/"))
                {
                    error = "ui.entry 非法";
                    return null;
                }
                string mode = GetStr(ud, "mode", "inline") == "fullscreen" ? "fullscreen" : "inline";
                ui = new Dictionary<string, object> { { "entry", entry }, { "mode", mode } };
            }

            Dictionary<string, object> artifacts = null;
            object artObj;
            if (raw.TryGetValue("artifacts", out artObj) && artObj != null)
            {
                var ad = artObj as Dictionary<string, object>;
                if (ad == null) { error = "artifacts 必须是对象"; return null; }
                object enObj;
                if (!ad.TryGetValue("enabled", out enObj) || !(enObj is bool)) { error = "artifacts.enabled 必须是布尔值"; return null; }
                if ((bool)enObj)
                {
                    bool sendToChat = true;
                    object stcObj;
                    if (ad.TryGetValue("sendToChat", out stcObj))
                    {
                        if (!(stcObj is bool)) { error = "artifacts.sendToChat 必须是布尔值"; return null; }
                        sendToChat = (bool)stcObj;
                    }
                    int maxBytes = DefaultArtifactMaxBytes;
                    object mbObj;
                    if (ad.TryGetValue("maxBytes", out mbObj))
                    {
                        int parsedMb;
                        if (!(mbObj is int || mbObj is long) || !int.TryParse(mbObj.ToString(), out parsedMb) || parsedMb < MinArtifactMaxBytes || parsedMb > MaxArtifactMaxBytes)
                        {
                            error = "artifacts.maxBytes 越界";
                            return null;
                        }
                        maxBytes = parsedMb;
                    }
                    artifacts = new Dictionary<string, object>
                    {
                        { "enabled", true },
                        { "sendToChat", sendToChat },
                        { "maxBytes", maxBytes }
                    };
                }
            }

            var paramsList = ParseParams(raw);
            int timeoutSec = GetInt(raw, "timeoutSec", DefaultTimeoutSec);
            if (timeoutSec < 1) timeoutSec = 1;
            if (timeoutSec > MaxTimeoutSec) timeoutSec = MaxTimeoutSec;

            return new ScannedApp
            {
                Id = id,
                Name = name,
                Version = version,
                Kind = kind,
                Runtime = runtime,
                Category = category,
                Description = Trunc(GetStr(raw, "description", ""), 300),
                Icon = Trunc(GetStr(raw, "icon", ""), 8),
                TimeoutSec = timeoutSec,
                Confirm = GetBool(raw, "confirm", false),
                RunField = Trunc(GetStr(raw, "run", "").Trim(), 80),
                Platforms = platforms,
                Capabilities = caps,
                Ui = ui,
                Artifacts = artifacts,
                Params = paramsList
            };
        }

        private static List<Dictionary<string, object>> ParseParams(Dictionary<string, object> raw)
        {
            var list = new List<Dictionary<string, object>>();
            object po;
            if (!raw.TryGetValue("params", out po) || po == null) return list;
            var arr = po as IList;
            if (arr == null) return list;
            var seen = new HashSet<string>(StringComparer.Ordinal);
            int count = Math.Min(arr.Count, MaxParams);
            for (int i = 0; i < count; i++)
            {
                var p = arr[i] as Dictionary<string, object>;
                if (p == null) continue;
                string pid = GetStr(p, "id", "").Trim();
                if (!ParamIdRe.IsMatch(pid) || seen.Contains(pid)) continue;
                string ptype = GetStr(p, "type", "string").Trim().ToLowerInvariant();
                if (!ValidParamTypes.Contains(ptype)) continue;

                var item = new Dictionary<string, object>
                {
                    { "id", pid },
                    { "label", string.IsNullOrEmpty(GetStr(p, "label", "")) ? pid : Trunc(GetStr(p, "label", ""), 80) },
                    { "type", ptype },
                    { "required", GetBool(p, "required", false) }
                };
                if (ptype == "choice")
                {
                    object optObj;
                    var opts = new List<string>();
                    if (p.TryGetValue("options", out optObj) && optObj is IList)
                    {
                        foreach (object o in (IList)optObj)
                        {
                            if (o != null && opts.Count < 50) opts.Add(Trunc(o.ToString(), 200));
                        }
                    }
                    if (opts.Count == 0) continue;
                    item["options"] = opts.ToArray();
                }
                object defObj;
                if (p.TryGetValue("default", out defObj) && defObj != null)
                {
                    string ds = defObj.ToString();
                    if (ds.Length <= MaxValueLen)
                    {
                        if (ptype != "choice" || Array.IndexOf((string[])item["options"], ds) >= 0)
                            item["default"] = ds;
                    }
                }
                string ph = GetStr(p, "placeholder", "");
                if (!string.IsNullOrEmpty(ph)) item["placeholder"] = Trunc(ph, 120);
                string hint = GetStr(p, "hint", "");
                if (!string.IsNullOrEmpty(hint)) item["hint"] = Trunc(hint, 200);
                seen.Add(pid);
                list.Add(item);
            }
            return list;
        }

        // ---------------------------------------------------------------- 市场安装 / 启停 / 卸载

        public async Task<Dictionary<string, object>> InstallFromBundleAsync(string pluginId, string expectedSha256, string bundleUrl)
        {
            string id = (pluginId ?? "").Trim();
            if (!AppIdRe.IsMatch(id)) throw new AgentCodedException("E_BAD_REQ", "非法插件 id: " + id);
            string wantSha = (expectedSha256 ?? "").Trim().ToLowerInvariant();
            if (!Regex.IsMatch(wantSha, "^[a-f0-9]{64}$")) throw new AgentCodedException("E_BAD_REQ", "缺少合法的 SHA-256 摘要");
            if (string.IsNullOrEmpty(bundleUrl)) throw new AgentCodedException("E_BAD_REQ", "缺少插件包下载地址");

            Directory.CreateDirectory(_appsDir);
            byte[] rawBytes = await DownloadBytesAsync(bundleUrl, MaxBundleBytes);
            string actualSha = Sha256Hex(rawBytes);
            if (!string.Equals(actualSha, wantSha, StringComparison.OrdinalIgnoreCase))
            {
                throw new AgentCodedException("E_SHA", "插件包 SHA-256 校验失败");
            }

            Dictionary<string, object> bundle;
            try { bundle = NewSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(rawBytes)); }
            catch (Exception ex) { throw new AgentCodedException("E_BAD_REQ", "插件包 JSON 解析失败: " + ex.Message); }

            var files = bundle != null && bundle.ContainsKey("files") ? bundle["files"] as IList : null;
            if (bundle == null || GetStr(bundle, "id", "") != id || files == null || files.Count == 0)
            {
                throw new AgentCodedException("E_BAD_REQ", "插件包结构无效或 id 不匹配");
            }
            if (files.Count > MaxFilesInBundle) throw new AgentCodedException("E_LIMIT", "插件包文件数量超限");

            string manifestText = null;
            foreach (object fo in files)
            {
                var fd = fo as Dictionary<string, object>;
                if (fd != null && SafeRelPath(GetStr(fd, "path", "")) == "manifest.json")
                {
                    manifestText = Encoding.UTF8.GetString(Convert.FromBase64String(GetStr(fd, "contentBase64", "")));
                    break;
                }
            }
            if (manifestText == null) throw new AgentCodedException("E_BAD_REQ", "插件包缺少 manifest.json");
            string parseErr;
            ScannedApp parsed = ParseManifest(id, manifestText, out parseErr);
            if (parsed == null) throw new AgentCodedException("E_BAD_REQ", "插件 manifest 校验失败: " + parseErr);

            string rand = Guid.NewGuid().ToString("N").Substring(0, 8);
            string stagingDir = Path.Combine(_appsDir, ".staging-" + id + "-" + rand);
            string targetDir = Path.Combine(_appsDir, id);
            string backupDir = Path.Combine(_appsDir, ".bak-" + id + "-" + rand);

            try
            {
                Directory.CreateDirectory(stagingDir);
                foreach (object fo in files)
                {
                    var fd = fo as Dictionary<string, object>;
                    if (fd == null) continue;
                    string rel = SafeRelPath(GetStr(fd, "path", ""));
                    if (rel == null) throw new AgentCodedException("E_DENY", "插件包内含非法路径");
                    string dest = Path.GetFullPath(Path.Combine(stagingDir, rel.Replace('/', Path.DirectorySeparatorChar)));
                    string fullStage = Path.GetFullPath(stagingDir).TrimEnd('\\') + "\\";
                    if (!dest.StartsWith(fullStage, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new AgentCodedException("E_DENY", "路径穿越拦截");
                    }
                    string parent = Path.GetDirectoryName(dest);
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    byte[] content = Convert.FromBase64String(GetStr(fd, "contentBase64", ""));
                    File.WriteAllBytes(dest, content);
                }

                // 停止该插件正在运行的 Worker 再原子替换
                CloseSessionsByAppId(id, "plugin updating");

                bool hadOld = false;
                if (Directory.Exists(targetDir))
                {
                    Directory.Move(targetDir, backupDir);
                    hadOld = true;
                }
                try
                {
                    Directory.Move(stagingDir, targetDir);
                }
                catch
                {
                    if (hadOld && Directory.Exists(backupDir) && !Directory.Exists(targetDir))
                    {
                        try { Directory.Move(backupDir, targetDir); } catch { }
                    }
                    throw;
                }
                if (hadOld)
                {
                    try { Directory.Delete(backupDir, true); } catch { }
                }

                var stateMap = LoadStateMap();
                long now = UnixNowMs();
                long installedAt = now;
                Dictionary<string, object> prev;
                if (stateMap.TryGetValue(id, out prev) && prev.ContainsKey("installedAt"))
                {
                    long.TryParse(prev["installedAt"].ToString(), out installedAt);
                }
                var rec = new Dictionary<string, object>
                {
                    { "id", id },
                    { "version", string.IsNullOrEmpty(parsed.Version) ? GetStr(bundle, "version", "1.0.0") : parsed.Version },
                    { "enabled", true },
                    { "managed", true },
                    { "bundleSha256", actualSha },
                    { "installedAt", installedAt },
                    { "updatedAt", now }
                };
                stateMap[id] = rec;
                SaveStateMap(stateMap);

                var list = GetPublicList();
                list["ok"] = true;
                list["plugin"] = rec;
                return list;
            }
            finally
            {
                if (Directory.Exists(stagingDir))
                {
                    try { Directory.Delete(stagingDir, true); } catch { }
                }
            }
        }

        public Dictionary<string, object> SetEnabled(string pluginId, bool enabled)
        {
            string id = (pluginId ?? "").Trim();
            if (!AppIdRe.IsMatch(id)) throw new AgentCodedException("E_BAD_REQ", "非法插件 id");
            string targetDir = Path.Combine(_appsDir, id);
            if (!Directory.Exists(targetDir)) throw new AgentCodedException("E_NOT_FOUND", "本机未安装该插件: " + id);

            if (!enabled) CloseSessionsByAppId(id, "plugin disabled");

            var stateMap = LoadStateMap();
            long now = UnixNowMs();
            Dictionary<string, object> rec;
            if (!stateMap.TryGetValue(id, out rec))
            {
                rec = new Dictionary<string, object>
                {
                    { "id", id },
                    { "version", "" },
                    { "managed", false },
                    { "installedAt", now }
                };
            }
            rec["enabled"] = enabled;
            rec["updatedAt"] = now;
            stateMap[id] = rec;
            SaveStateMap(stateMap);

            var list = GetPublicList();
            list["ok"] = true;
            list["plugin"] = rec;
            return list;
        }

        public Dictionary<string, object> Uninstall(string pluginId)
        {
            string id = (pluginId ?? "").Trim();
            if (!AppIdRe.IsMatch(id)) throw new AgentCodedException("E_BAD_REQ", "非法插件 id");
            string fullRoot = Path.GetFullPath(_appsDir).TrimEnd('\\') + "\\";
            string targetDir = Path.GetFullPath(Path.Combine(_appsDir, id));
            if (!targetDir.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
            {
                throw new AgentCodedException("E_DENY", "路径越界拦截");
            }

            CloseSessionsByAppId(id, "plugin uninstalled");
            var stateMap = LoadStateMap();
            if (!Directory.Exists(targetDir) && !stateMap.ContainsKey(id))
            {
                throw new AgentCodedException("E_NOT_FOUND", "本机未安装该插件: " + id);
            }
            if (Directory.Exists(targetDir)) Directory.Delete(targetDir, true);
            stateMap.Remove(id);
            SaveStateMap(stateMap);

            var list = GetPublicList();
            list["ok"] = true;
            list["uninstalled"] = id;
            return list;
        }

        // ---------------------------------------------------------------- 脚本小程序执行 + 产物上传

        public async Task<Dictionary<string, object>> RunAppAsync(Dictionary<string, object> data, string presence)
        {
            if (presence != "available")
            {
                throw new AgentCodedException("E_UNAVAILABLE", "本机当前为「仅收发」模式，未开启允许执行命令");
            }
            string appId = GetStr(data, "appId", "");
            var inputParams = GetDict(data, "params");

            List<ScannedApp> apps;
            List<Dictionary<string, object>> invalid;
            Scan(out apps, out invalid);
            ScannedApp app = apps.Find(a => a.Id == appId);
            if (app == null) throw new AgentCodedException("E_NOT_FOUND", "本机没有这个已注册的小程序: " + appId);
            if (!app.Enabled) throw new AgentCodedException("E_DENY", "小程序 " + appId + " 已被本机停用");

            var envMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { "LL_APP_ID", app.Id },
                { "LL_APP_NAME", app.Name ?? "" }
            };
            var echo = new Dictionary<string, object>();
            foreach (var p in app.Params)
            {
                string pid = GetStr(p, "id", "");
                string ptype = GetStr(p, "type", "string");
                string plabel = GetStr(p, "label", pid);
                bool req = GetBool(p, "required", false);
                object rawVal = null;
                bool has = inputParams != null && inputParams.TryGetValue(pid, out rawVal) && rawVal != null && rawVal.ToString() != "";
                if (!has)
                {
                    if (req) throw new AgentCodedException("E_BAD_REQ", "缺少必填参数: " + plabel);
                    continue;
                }
                string val = rawVal.ToString();
                if (val.Length > MaxValueLen) throw new AgentCodedException("E_BAD_REQ", "参数超长: " + plabel);
                if (ptype == "choice")
                {
                    var opts = p.ContainsKey("options") ? p["options"] as string[] : null;
                    if (opts != null && Array.IndexOf(opts, val) < 0) throw new AgentCodedException("E_BAD_REQ", "参数不在可选范围: " + plabel);
                }
                envMap["LL_APP_" + pid.ToUpperInvariant()] = val;
                echo[pid] = ptype == "secret" ? "***" : val;
            }

            int declaredMs = Math.Min(Math.Max(app.TimeoutSec, 1), MaxTimeoutSec) * 1000;
            int askedMs = GetInt(data, "timeoutMs", 0);
            int timeoutMs = askedMs > 0 ? Math.Min(Math.Max(askedMs, 1000), declaredMs) : declaredMs;

            var artUpload = GetDict(data, "artifactUpload");
            bool wantsArtifact = app.Artifacts != null && GetBool(app.Artifacts, "enabled", false) &&
                                 artUpload != null && !string.IsNullOrEmpty(GetStr(artUpload, "url", "")) &&
                                 !string.IsNullOrEmpty(GetStr(artUpload, "transferId", ""));
            int artMaxBytes = 0;
            string artifactDir = null;
            if (wantsArtifact)
            {
                int m1 = GetInt(app.Artifacts, "maxBytes", DefaultArtifactMaxBytes);
                int m2 = GetInt(artUpload, "maxBytes", DefaultArtifactMaxBytes);
                artMaxBytes = Math.Min(m1, m2);
                artifactDir = Path.Combine(Path.GetTempPath(), "anydoor-art-" + Guid.NewGuid().ToString("N").Substring(0, 12));
                Directory.CreateDirectory(artifactDir);
                envMap["LL_ARTIFACT_DIR"] = artifactDir;
                envMap["LL_ARTIFACT_MAX_BYTES"] = artMaxBytes.ToString();
            }

            var sw = Stopwatch.StartNew();
            int exitCode = -1;
            bool timedOut = false;
            string stdout = "";
            string stderr = "";
            Dictionary<string, object> artifactOut = null;
            Dictionary<string, object> artifactErr = null;

            try
            {
                string ext = Path.GetExtension(app.RunPath).ToLowerInvariant();
                var psi = new ProcessStartInfo
                {
                    WorkingDirectory = app.DirPath,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    RedirectStandardInput = true
                };
                if (ext == ".ps1")
                {
                    psi.FileName = Path.Combine(Environment.SystemDirectory, Path.Combine("WindowsPowerShell", "v1.0"), "powershell.exe");
                    psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + app.RunPath + "\"";
                }
                else if (ext == ".bat" || ext == ".cmd")
                {
                    psi.FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                    psi.Arguments = "/c \"" + app.RunPath + "\"";
                }
                else
                {
                    psi.FileName = "sh";
                    psi.Arguments = "\"" + app.RunPath + "\"";
                }
                psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";
                foreach (var kv in envMap) psi.EnvironmentVariables[kv.Key] = kv.Value;

                using (var proc = new Process { StartInfo = psi })
                {
                    proc.Start();
                    try { proc.StandardInput.Close(); } catch { }

                    var outBuf = new MemoryStream();
                    var errBuf = new MemoryStream();
                    int outCount = 0;
                    int errCount = 0;
                    var outDone = new ManualResetEventSlim(false);
                    var errDone = new ManualResetEventSlim(false);

                    var outThread = new Thread(() => PumpRawStream(proc.StandardOutput.BaseStream, outBuf, ref outCount, outDone));
                    var errThread = new Thread(() => PumpRawStream(proc.StandardError.BaseStream, errBuf, ref errCount, errDone));
                    outThread.IsBackground = true;
                    errThread.IsBackground = true;
                    outThread.Start();
                    errThread.Start();

                    bool finished = await Task.Run(() => proc.WaitForExit(timeoutMs));
                    if (!finished)
                    {
                        timedOut = true;
                        try { proc.Kill(); } catch { }
                    }
                    else
                    {
                        proc.WaitForExit();
                        exitCode = proc.ExitCode;
                    }
                    outDone.Wait(3000);
                    errDone.Wait(3000);
                    stdout = EncodingHelper.DecodeBytesToString(outBuf.ToArray());
                    stderr = EncodingHelper.DecodeBytesToString(errBuf.ToArray());
                }

                if (wantsArtifact && exitCode == 0 && !timedOut && !string.IsNullOrEmpty(artifactDir))
                {
                    await CollectAndUploadArtifactAsync(artifactDir, artUpload, artMaxBytes,
                        (a) => artifactOut = a,
                        (e) => artifactErr = e);
                }
            }
            finally
            {
                if (!string.IsNullOrEmpty(artifactDir))
                {
                    try { Directory.Delete(artifactDir, true); } catch { }
                }
            }

            var payload = new Dictionary<string, object>
            {
                { "appId", appId },
                { "exitCode", exitCode },
                { "durationMs", sw.ElapsedMilliseconds },
                { "timedOut", timedOut },
                { "stdout", stdout },
                { "stderr", stderr },
                { "stdoutBytes", Encoding.UTF8.GetByteCount(stdout) },
                { "stderrBytes", Encoding.UTF8.GetByteCount(stderr) },
                { "stdoutTruncated", stdout.Length >= MaxCaptureBytes },
                { "stderrTruncated", stderr.Length >= MaxCaptureBytes },
                { "paramsEcho", echo }
            };
            if (artifactOut != null) payload["artifact"] = artifactOut;
            if (artifactErr != null) payload["artifactError"] = artifactErr;
            return payload;
        }

        private async Task CollectAndUploadArtifactAsync(
            string artifactDir,
            Dictionary<string, object> artUpload,
            int maxBytes,
            Action<Dictionary<string, object>> onArtifact,
            Action<Dictionary<string, object>> onError)
        {
            string[] files;
            try { files = Directory.GetFiles(artifactDir); }
            catch { return; }

            FileInfo best = null;
            foreach (string f in files)
            {
                try
                {
                    FileAttributes attrs = File.GetAttributes(f);
                    if ((attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        onError(new Dictionary<string, object> { { "code", "E_DENY" }, { "msg", "拒绝上传符号链接产物" } });
                        return;
                    }
                    var fi = new FileInfo(f);
                    if (fi.Length <= 0) continue;
                    if (best == null || fi.LastWriteTimeUtc >= best.LastWriteTimeUtc) best = fi;
                }
                catch { }
            }
            if (best == null) return;
            if (best.Length > maxBytes)
            {
                onError(new Dictionary<string, object> { { "code", "E_LIMIT" }, { "msg", "产物超出体积上限" } });
                return;
            }

            byte[] bytes = File.ReadAllBytes(best.FullName);
            string sha = Sha256Hex(bytes);
            string url = GetStr(artUpload, "url", "");
            string transferId = GetStr(artUpload, "transferId", "");
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "PUT";
                req.ContentType = "application/octet-stream";
                req.Headers["X-File-Sha256"] = sha;
                req.ContentLength = bytes.Length;
                req.Timeout = 60000;
                using (Stream s = await req.GetRequestStreamAsync())
                {
                    await s.WriteAsync(bytes, 0, bytes.Length);
                }
                using (var resp = (HttpWebResponse)await req.GetResponseAsync())
                {
                    if ((int)resp.StatusCode < 200 || (int)resp.StatusCode >= 300)
                    {
                        throw new Exception("HTTP " + (int)resp.StatusCode);
                    }
                }
                onArtifact(new Dictionary<string, object>
                {
                    { "transferId", transferId },
                    { "filename", best.Name },
                    { "size", bytes.Length },
                    { "sha256", sha }
                });
            }
            catch (Exception ex)
            {
                onError(new Dictionary<string, object> { { "code", "E_TRANSFER" }, { "msg", "产物上传失败: " + ex.Message } });
            }
        }

        // ---------------------------------------------------------------- 独立子进程 Worker 宿主（Phase 3 & 4）

        public async Task<Dictionary<string, object>> OpenSessionAsync(Dictionary<string, object> data, string presence)
        {
            if (presence != "available") throw new AgentCodedException("E_UNAVAILABLE", "本机当前为「仅收发」模式，未开启允许执行");
            string sessionId = GetStr(data, "sessionId", "");
            string appId = GetStr(data, "appId", "");
            var paramsDict = GetDict(data, "params") ?? new Dictionary<string, object>();

            lock (_sessionLock)
            {
                if (_sessions.Count >= MaxConcurrentSessions)
                    throw new AgentCodedException("E_LIMIT", "本机并发插件会话已达上限");
            }

            List<ScannedApp> apps;
            List<Dictionary<string, object>> invalid;
            Scan(out apps, out invalid);
            ScannedApp app = apps.Find(a => a.Id == appId);
            if (app == null) throw new AgentCodedException("E_NOT_FOUND", "本机未安装该插件: " + appId);
            if (!app.Enabled) throw new AgentCodedException("E_DENY", "插件 " + appId + " 已被本机停用");
            if (app.Runtime != "worker") throw new AgentCodedException("E_BAD_REQ", "该插件不是 worker 插件");

            string nodeExe = FindNodeExecutable();
            if (string.IsNullOrEmpty(nodeExe))
            {
                throw new AgentCodedException("E_UNAVAILABLE", "本机未找到 Node.js 运行时，无法启动交互式插件 worker");
            }

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + app.RunPath + "\"",
                WorkingDirectory = app.DirPath,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["LL_PLUGIN_ID"] = app.Id;
            psi.EnvironmentVariables["LL_PLUGIN_SESSION_ID"] = sessionId;
            psi.EnvironmentVariables["LL_PLUGIN_DIR"] = app.DirPath;
            psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            var readyTcs = new TaskCompletionSource<Dictionary<string, object>>();
            var sess = new WorkerSession
            {
                SessionId = sessionId,
                AppId = app.Id,
                Proc = proc,
                ReadyTcs = readyTcs
            };

            proc.OutputDataReceived += (s, e) =>
            {
                if (string.IsNullOrEmpty(e.Data) || sess.Closed) return;
                Dictionary<string, object> msg;
                try { msg = NewSerializer().Deserialize<Dictionary<string, object>>(e.Data); }
                catch { return; }
                if (msg == null) return;
                string mtype = GetStr(msg, "type", "");
                if (mtype == "ready" && !sess.Ready)
                {
                    sess.Ready = true;
                    var meta = GetDict(msg, "meta") ?? new Dictionary<string, object>();
                    readyTcs.TrySetResult(new Dictionary<string, object>
                    {
                        { "sessionId", sessionId },
                        { "pid", proc.Id },
                        { "meta", meta }
                    });
                    return;
                }
                if (mtype == "stream.data")
                {
                    object p = msg.ContainsKey("payload") ? msg["payload"] : null;
                    _sendEvent("plugin.stream.data", new Dictionary<string, object> { { "sessionId", sessionId }, { "payload", p } });
                }
                else if (mtype == "signal")
                {
                    object p = msg.ContainsKey("payload") ? msg["payload"] : null;
                    _sendEvent("plugin.signal", new Dictionary<string, object> { { "sessionId", sessionId }, { "payload", p } });
                }
                else if (mtype == "close")
                {
                    FinalizeSession(sessionId, GetStr(msg, "code", "OK"), GetStr(msg, "reason", "插件主动结束会话"));
                }
            };

            proc.ErrorDataReceived += (s, e) =>
            {
                if (!string.IsNullOrWhiteSpace(e.Data)) _log.Warn("[plugin:" + app.Id + "] " + Trunc(e.Data, 300));
            };

            proc.Exited += (s, e) =>
            {
                int code = -1;
                try { code = proc.ExitCode; } catch { }
                if (!sess.Ready)
                {
                    readyTcs.TrySetException(new AgentCodedException("E_WORKER_CRASH", "插件在就绪前退出 (code=" + code + ")"));
                }
                if (!sess.Closed)
                {
                    bool crashed = code != 0;
                    FinalizeSession(sessionId, crashed ? "E_WORKER_CRASH" : "OK",
                        crashed ? "插件进程异常退出 (exit=" + code + ")，核心服务未受影响" : "插件已正常退出");
                }
            };

            // 规避 .NET Framework 4.x 在 CP65001 下 Process.Start() 自动向 StandardInput 写入 UTF-8 BOM 的已知缺陷
            try
            {
                if (Console.InputEncoding is UTF8Encoding && Console.InputEncoding.GetPreamble().Length > 0)
                {
                    Console.InputEncoding = new UTF8Encoding(false);
                }
            }
            catch { }

            proc.Start();
            sess.Stdin = new StreamWriter(proc.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
            lock (_sessionLock) { _sessions[sessionId] = sess; }
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();

            WriteToWorker(sess, new Dictionary<string, object>
            {
                { "type", "init" },
                { "sessionId", sessionId },
                { "appId", app.Id },
                { "params", paramsDict },
                { "platform", "win32" }
            });

            var timeoutTask = Task.Delay(10000);
            var completed = await Task.WhenAny(readyTcs.Task, timeoutTask);
            if (completed != readyTcs.Task)
            {
                CloseSession(sessionId, "worker ready timeout");
                throw new AgentCodedException("E_TIMEOUT", "插件启动超时");
            }
            return await readyTcs.Task;
        }

        public void ForwardToWorker(string sessionId, string type, object payload)
        {
            WorkerSession sess;
            lock (_sessionLock)
            {
                if (!_sessions.TryGetValue(sessionId ?? "", out sess)) return;
            }
            WriteToWorker(sess, new Dictionary<string, object>
            {
                { "type", type },
                { "sessionId", sessionId },
                { "payload", payload }
            });
        }

        public void CloseSession(string sessionId, string reason)
        {
            WorkerSession sess;
            lock (_sessionLock)
            {
                if (!_sessions.TryGetValue(sessionId ?? "", out sess)) return;
                _sessions.Remove(sessionId);
            }
            if (sess.Closed) return;
            WriteToWorker(sess, new Dictionary<string, object> { { "type", "close" }, { "sessionId", sessionId }, { "reason", reason ?? "closed" } });
            sess.Closed = true;
            Task.Run(() =>
            {
                Thread.Sleep(150);
                try { if (!sess.Proc.HasExited) sess.Proc.Kill(); } catch { }
            });
        }

        public void CloseSessionsByAppId(string appId, string reason)
        {
            List<string> ids = new List<string>();
            lock (_sessionLock)
            {
                foreach (var kv in _sessions)
                {
                    if (kv.Value.AppId == appId) ids.Add(kv.Key);
                }
            }
            foreach (string id in ids) FinalizeSession(id, "E_CLOSED", reason);
        }

        public void CloseAll()
        {
            List<string> ids;
            lock (_sessionLock) { ids = new List<string>(_sessions.Keys); }
            foreach (string id in ids) CloseSession(id, "agent shutdown");
        }

        private void FinalizeSession(string sessionId, string code, string reason)
        {
            WorkerSession sess;
            lock (_sessionLock)
            {
                if (!_sessions.TryGetValue(sessionId, out sess)) return;
                _sessions.Remove(sessionId);
            }
            if (sess.Closed) return;
            sess.Closed = true;
            try { if (!sess.Proc.HasExited) sess.Proc.Kill(); } catch { }
            _sendEvent("plugin.stream.close", new Dictionary<string, object>
            {
                { "sessionId", sessionId },
                { "code", code ?? "OK" },
                { "reason", reason ?? "" }
            });
        }

        private static void WriteToWorker(WorkerSession sess, Dictionary<string, object> msg)
        {
            if (sess == null || sess.Closed || sess.Stdin == null) return;
            try
            {
                lock (sess.Stdin)
                {
                    sess.Stdin.WriteLine(NewSerializer().Serialize(msg));
                }
            }
            catch { }
        }

        private static string FindNodeExecutable()
        {
            string envNode = Environment.GetEnvironmentVariable("ANYDOOR_NODE_EXE");
            if (!string.IsNullOrEmpty(envNode) && File.Exists(envNode)) return envNode;

            string pathVar = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathVar.Split(Path.PathSeparator))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string p = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }

            string[] fallbacks = new[]
            {
                @"C:\Program Files\nodejs\node.exe",
                @"E:\App\NodeJS\node.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"AnyDoor\node\node.exe")
            };
            foreach (string p in fallbacks)
            {
                if (File.Exists(p)) return p;
            }
            return null;
        }

        // ---------------------------------------------------------------- 工具方法

        private static async Task<byte[]> DownloadBytesAsync(string url, int maxBytes)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 30000;
            using (var resp = (HttpWebResponse)await req.GetResponseAsync())
            {
                if ((int)resp.StatusCode != 200) throw new AgentCodedException("E_TRANSFER", "下载插件包失败 HTTP " + (int)resp.StatusCode);
                using (var s = resp.GetResponseStream())
                using (var ms = new MemoryStream())
                {
                    var buf = new byte[16384];
                    int read;
                    while ((read = await s.ReadAsync(buf, 0, buf.Length)) > 0)
                    {
                        if (ms.Length + read > maxBytes) throw new AgentCodedException("E_LIMIT", "插件包超过 10MB 上限");
                        ms.Write(buf, 0, read);
                    }
                    return ms.ToArray();
                }
            }
        }

        private static string SafeRelPath(string raw)
        {
            string norm = (raw ?? "").Replace('\\', '/').Trim();
            if (string.IsNullOrEmpty(norm) || norm.StartsWith("/") || Regex.IsMatch(norm, "^[A-Za-z]:")) return null;
            string[] parts = norm.Split('/');
            foreach (string p in parts)
            {
                if (string.IsNullOrEmpty(p) || p == "." || p == "..") return null;
            }
            return string.Join("/", parts);
        }

        private static string Sha256Hex(byte[] bytes)
        {
            using (var sha = SHA256.Create())
            {
                byte[] h = sha.ComputeHash(bytes);
                var sb = new StringBuilder(64);
                for (int i = 0; i < h.Length; i++) sb.Append(h[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static long UnixNowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static void PumpRawStream(Stream src, MemoryStream dest, ref int totalCount, ManualResetEventSlim done)
        {
            try
            {
                var buf = new byte[8192];
                int n;
                while ((n = src.Read(buf, 0, buf.Length)) > 0)
                {
                    if (totalCount < MaxCaptureBytes)
                    {
                        int take = Math.Min(n, MaxCaptureBytes - totalCount);
                        dest.Write(buf, 0, take);
                    }
                    totalCount += n;
                }
            }
            catch { }
            finally { done.Set(); }
        }

        private static string Trunc(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Length <= max ? s : s.Substring(0, max);
        }

        private static string GetStr(Dictionary<string, object> d, string key, string def)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return v.ToString();
            return def;
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool def)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is bool) return (bool)v;
            return def;
        }

        private static int GetInt(Dictionary<string, object> d, string key, int def)
        {
            object v;
            int n;
            if (d != null && d.TryGetValue(key, out v) && v != null && int.TryParse(v.ToString(), out n)) return n;
            return def;
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v as Dictionary<string, object>;
            return null;
        }
    }
}
