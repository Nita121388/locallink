using System;
using System.Collections.Generic;
using System.IO;

namespace AnyDoorAgent
{
    public class PathDeniedException : Exception
    {
        public PathDeniedException(string message) : base(message) { }
    }

    /// <summary>
    /// Windows 路径白名单 5 步严格校验（对应 03-安全模型.md §3）
    /// </summary>
    public class PathGuard
    {
        private static readonly HashSet<string> ReservedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "CON", "PRN", "AUX", "NUL",
            "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
            "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
        };

        private readonly string _inboxDir;
        private readonly List<string> _rootsWithSlash;
        private readonly List<string> _rootsExact;
        /// <summary>不限目录（allowedRoots 含 "*"）：个人自用时不需要逐个加白名单，
        /// 仍然保留 UNC/控制字符/保留设备名/ADS 这些基本防护。</summary>
        private readonly bool _unrestricted;

        public PathGuard(string inboxDir, IEnumerable<string> allowedRoots) : this(inboxDir, allowedRoots, false) { }

        public PathGuard(string inboxDir, IEnumerable<string> allowedRoots, bool allowAnyPath)
        {
            _unrestricted = allowAnyPath;
            _inboxDir = Path.GetFullPath(inboxDir).TrimEnd('\\', '/');
            _rootsWithSlash = new List<string>();
            _rootsExact = new List<string>();

            foreach (string r in allowedRoots)
            {
                if (string.IsNullOrWhiteSpace(r)) continue;
                string trimmedRoot = r.Trim();
                if (trimmedRoot == "*" || trimmedRoot == "**") { _unrestricted = true; continue; }
                string full = Path.GetFullPath(trimmedRoot).TrimEnd('\\', '/');
                _rootsExact.Add(full);
                _rootsWithSlash.Add(full + "\\");
            }
        }

        public bool Unrestricted { get { return _unrestricted; } }

        public string InboxDir { get { return _inboxDir; } }

        /// <summary>白名单具体条目（不含 "*"/"**" 通配，它们只体现为 Unrestricted）。
        /// 供 file.roots 把白名单目录作为浏览起点暴露给调用方，与 agent-node 的 pathGuard.roots 同口径。</summary>
        public string[] GetAllowedRoots()
        {
            return _rootsExact.ToArray();
        }

        /// <summary>白名单判定（只读查询）：Unrestricted 直接 true；收件箱也算 allowed。
        /// 与 ValidateAndResolve 第 3 步同口径的前缀比对，不抛异常、不做 ReparsePoint 复核。</summary>
        public bool IsAllowed(string fullPath)
        {
            if (_unrestricted) return true;
            string trimmed = (fullPath ?? "").TrimEnd('\\', '/');
            if (trimmed.Length == 0) return false;
            if (string.Equals(trimmed, _inboxDir, StringComparison.OrdinalIgnoreCase)) return true;
            for (int i = 0; i < _rootsExact.Count; i++)
            {
                if (string.Equals(trimmed, _rootsExact[i], StringComparison.OrdinalIgnoreCase) ||
                    trimmed.StartsWith(_rootsWithSlash[i], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        public string ValidateAndResolve(string rawPath, bool allowEmptyAsInbox)
        {
            if (string.IsNullOrWhiteSpace(rawPath))
            {
                if (allowEmptyAsInbox)
                {
                    return ValidateAndResolve(_inboxDir, false);
                }
                throw new PathDeniedException("路径不能为空");
            }

            string trimmed = rawPath.Trim();

            // 第 1 步：拒绝 UNC、设备命名空间、控制字符、ADS 备用数据流、保留设备名
            if (trimmed.StartsWith("\\\\", StringComparison.Ordinal) ||
                trimmed.StartsWith("//", StringComparison.Ordinal) ||
                trimmed.StartsWith("\\?", StringComparison.Ordinal))
            {
                throw new PathDeniedException("禁止 UNC 或设备命名空间路径");
            }

            for (int i = 0; i < trimmed.Length; i++)
            {
                char c = trimmed[i];
                if (c < 0x20)
                {
                    throw new PathDeniedException("路径包含非法控制字符");
                }
                if (c == ':' && i != 1)
                {
                    throw new PathDeniedException("禁止 NTFS 备用数据流或非法冒号");
                }
            }

            string candidate = Path.IsPathRooted(trimmed)
                ? trimmed
                : Path.Combine(_inboxDir, trimmed);

            // 第 2 步：规范化绝对路径，消除所有 . / ..
            string fullPath;
            try
            {
                fullPath = Path.GetFullPath(candidate).TrimEnd('\\', '/');
            }
            catch (Exception ex)
            {
                throw new PathDeniedException("路径格式非法: " + ex.Message);
            }

            // 检查每个路径段是否命中 Windows 保留设备名
            string[] segments = fullPath.Split(new[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < segments.Length; i++)
            {
                string seg = segments[i];
                if (i == 0 && seg.Length == 2 && seg[1] == ':') continue;
                string baseName = seg;
                int dot = seg.IndexOf('.');
                if (dot >= 0) baseName = seg.Substring(0, dot);
                if (ReservedNames.Contains(baseName))
                {
                    throw new PathDeniedException("禁止 Windows 保留设备名: " + seg);
                }
            }

            // 第 3 步：补齐尾分隔符后做大小写不敏感前缀比对（不限目录时跳过）
            if (_unrestricted) return fullPath;

            string matchedRoot = null;
            for (int i = 0; i < _rootsExact.Count; i++)
            {
                if (string.Equals(fullPath, _rootsExact[i], StringComparison.OrdinalIgnoreCase) ||
                    fullPath.StartsWith(_rootsWithSlash[i], StringComparison.OrdinalIgnoreCase))
                {
                    matchedRoot = _rootsExact[i];
                    break;
                }
            }

            if (matchedRoot == null)
            {
                throw new PathDeniedException("路径超出允许白名单根目录: " + fullPath);
            }

            // 第 4 步：从根目录向下逐级检查 ReparsePoint（阻止 Junction / Symlink 逃逸）
            CheckNoReparsePoints(matchedRoot, fullPath);

            return fullPath;
        }

        private static void CheckNoReparsePoints(string root, string target)
        {
            if (Directory.Exists(root))
            {
                if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
                {
                    throw new PathDeniedException("白名单根目录不可为软链接/目录联接");
                }
            }

            if (string.Equals(root, target, StringComparison.OrdinalIgnoreCase)) return;

            string rel = target.Substring(root.Length).TrimStart('\\', '/');
            string[] parts = rel.Split(new[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
            string current = root;
            for (int i = 0; i < parts.Length; i++)
            {
                current = Path.Combine(current, parts[i]);
                if (Directory.Exists(current) || File.Exists(current))
                {
                    FileAttributes attrs = File.GetAttributes(current);
                    if ((attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new PathDeniedException("禁止通过软链接/目录联接访问路径: " + current);
                    }
                }
            }
        }
    }
}
