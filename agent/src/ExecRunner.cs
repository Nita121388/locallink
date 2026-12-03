using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace LocalLinkAgent
{
    public class ExecResult
    {
        public int ExitCode { get; set; }
        public string Stdout { get; set; }
        public string Stderr { get; set; }
        public long DurationMs { get; set; }
        public bool TimedOut { get; set; }
        public string Shell { get; set; }
        public string ScriptPath { get; set; }
        public bool StdoutTruncated { get; set; }
        public bool StderrTruncated { get; set; }
        public int StdoutBytes { get; set; }
        public int StderrBytes { get; set; }
    }

    /// <summary>
    /// P2 受控执行器（ADR-003：仅当本机 config.json 里 execEnabled=true 时才可用）。
    ///
    /// 关键设计（对应 00-背景与约束.md §3 对 MeshCentral 的 6 条规避）：
    /// 1. 脚本先落盘为带 BOM 的 UTF-8 文件，再用 -File 执行 —— 绝不用 -Command 拼接，规避引号地狱；
    /// 2. 子进程 stdout/stderr 一律先收**原始字节**，再走 EncodingHelper（严格 UTF-8 → 失败按 GBK）转码，
    ///    彻底规避中文 Windows 下 chcp 65001 失效导致的乱码/协议层 1007 断连；
    /// 3. 强制超时 + 超时后 taskkill /T 杀整棵进程树，不留僵尸；
    /// 4. 结果里必带 exitCode / 耗时 / 是否超时，绝不静默失败。
    /// </summary>
    public static class ExecRunner
    {
        private const int MaxCaptureBytes = 512 * 1024;   // 单流捕获上限
        private const int ExecFileKeepCount = 200;        // 保留最近 N 个脚本文件便于溯源

        public static ExecResult Run(
            string shell,
            string script,
            int timeoutMs,
            string workDir,
            string execDir,
            AgentLogger log)
        {
            string normalizedShell = NormalizeShell(shell);
            Directory.CreateDirectory(execDir);
            PruneOldScripts(execDir);

            string scriptPath = WriteScriptFile(execDir, normalizedShell, script);
            string fileName;
            string arguments;
            if (normalizedShell == "cmd")
            {
                fileName = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                arguments = "/c \"" + scriptPath + "\"";
            }
            else
            {
                fileName = Path.Combine(
                    Environment.SystemDirectory,
                    Path.Combine("WindowsPowerShell", "v1.0"),
                    "powershell.exe");
                arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + scriptPath + "\"";
            }

            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = true,
                WorkingDirectory = string.IsNullOrWhiteSpace(workDir) ? execDir : workDir
            };
            // 中文输出按原始字节读取，不依赖控制台代码页
            psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";

            var result = new ExecResult
            {
                Shell = normalizedShell,
                ScriptPath = scriptPath
            };
            var sw = Stopwatch.StartNew();

            using (var proc = new Process())
            {
                proc.StartInfo = psi;
                proc.Start();
                try { proc.StandardInput.Close(); } catch { }

                var outBuf = new MemoryStream();
                var errBuf = new MemoryStream();
                var outState = new PumpState(outBuf);
                var errState = new PumpState(errBuf);

                var outThread = new Thread(() => Pump(proc.StandardOutput.BaseStream, outState));
                var errThread = new Thread(() => Pump(proc.StandardError.BaseStream, errState));
                outThread.IsBackground = true;
                errThread.IsBackground = true;
                outThread.Start();
                errThread.Start();

                bool exited = proc.WaitForExit(timeoutMs);
                if (!exited)
                {
                    result.TimedOut = true;
                    KillTree(proc, log);
                    try { proc.WaitForExit(5000); } catch { }
                }

                outState.Done.Wait(3000);
                errState.Done.Wait(3000);

                sw.Stop();
                result.DurationMs = sw.ElapsedMilliseconds;
                try { result.ExitCode = exited ? proc.ExitCode : -1; } catch { result.ExitCode = -1; }
                result.StdoutBytes = outState.Count;
                result.StderrBytes = errState.Count;
                result.StdoutTruncated = outState.Count >= MaxCaptureBytes;
                result.StderrTruncated = errState.Count >= MaxCaptureBytes;
                result.Stdout = EncodingHelper.DecodeBytesToString(outBuf.ToArray());
                result.Stderr = EncodingHelper.DecodeBytesToString(errBuf.ToArray());
            }

            if (log != null)
            {
                log.Info(string.Format(
                    "exec 完成 shell={0} exit={1} 耗时={2}ms 超时={3} out={4}B err={5}B 脚本={6}",
                    result.Shell, result.ExitCode, result.DurationMs, result.TimedOut,
                    result.StdoutBytes, result.StderrBytes, result.ScriptPath));
            }
            return result;
        }

        private sealed class PumpState
        {
            public readonly MemoryStream Buffer;
            public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
            public int Count;

            public PumpState(MemoryStream buffer)
            {
                Buffer = buffer;
            }
        }

        private static void Pump(Stream src, PumpState state)
        {
            try
            {
                var buf = new byte[8192];
                int n;
                while ((n = src.Read(buf, 0, buf.Length)) > 0)
                {
                    if (state.Count < MaxCaptureBytes)
                    {
                        int take = Math.Min(n, MaxCaptureBytes - state.Count);
                        state.Buffer.Write(buf, 0, take);
                        state.Count += take;
                    }
                    else
                    {
                        state.Count += n; // 继续排空管道，避免子进程阻塞
                    }
                }
            }
            catch
            {
                // 进程被杀时管道可能已关闭，忽略
            }
            finally
            {
                try { state.Done.Set(); } catch { }
            }
        }

        private static void KillTree(Process proc, AgentLogger log)
        {
            try
            {
                var killer = Process.Start(new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    Arguments = "/T /F /PID " + proc.Id,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                });
                if (killer != null)
                {
                    try { killer.StandardOutput.ReadToEnd(); } catch { }
                    try { killer.StandardError.ReadToEnd(); } catch { }
                    killer.WaitForExit(5000);
                    killer.Dispose();
                }
            }
            catch (Exception ex)
            {
                if (log != null) log.Warn("taskkill 失败，回退 Process.Kill: " + ex.Message);
                try { proc.Kill(); } catch { }
            }
        }

        private static string NormalizeShell(string shell)
        {
            if (string.IsNullOrWhiteSpace(shell)) return "powershell";
            string s = shell.Trim().ToLowerInvariant();
            if (s == "cmd" || s == "bat" || s == "cmd.exe") return "cmd";
            if (s == "powershell" || s == "ps" || s == "ps1" || s == "pwsh") return "powershell";
            throw new AgentCodedException("E_DENY", "不支持的 shell: " + shell + "（仅支持 powershell / cmd）");
        }

        private static string WriteScriptFile(string execDir, string shell, string script)
        {
            string ext = shell == "cmd" ? ".cmd" : ".ps1";
            string name = "run-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + "-" +
                          Guid.NewGuid().ToString("N").Substring(0, 6) + ext;
            string path = Path.Combine(execDir, name);

            if (shell == "cmd")
            {
                // .cmd 由 cmd.exe 按当前控制台代码页解析，中文必须写 GBK，且不能带 BOM
                // 首行关掉命令回显，避免输出里混入脚本自身的 echo
                File.WriteAllBytes(path, Encoding.GetEncoding(936).GetBytes("@echo off\r\n" + script));
            }
            else
            {
                // .ps1 写 UTF-8 带 BOM：PowerShell 5.1 只有见到 BOM 才按 UTF-8 解析中文
                var bom = new byte[] { 0xEF, 0xBB, 0xBF };
                byte[] body = new UTF8Encoding(false).GetBytes(script);
                var all = new byte[bom.Length + body.Length];
                Buffer.BlockCopy(bom, 0, all, 0, bom.Length);
                Buffer.BlockCopy(body, 0, all, bom.Length, body.Length);
                File.WriteAllBytes(path, all);
            }
            return path;
        }

        private static void PruneOldScripts(string execDir)
        {
            try
            {
                var files = new List<FileInfo>(new DirectoryInfo(execDir).GetFiles("run-*"));
                if (files.Count <= ExecFileKeepCount) return;
                files.Sort((a, b) => a.LastWriteTimeUtc.CompareTo(b.LastWriteTimeUtc));
                int removeCount = files.Count - ExecFileKeepCount;
                for (int i = 0; i < removeCount; i++)
                {
                    try { files[i].Delete(); } catch { }
                }
            }
            catch
            {
                // 清理失败不影响执行
            }
        }
    }
}
