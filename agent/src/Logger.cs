using System;
using System.IO;
using System.Text;

namespace LocalLinkAgent
{
    public class AgentLogger
    {
        private const long MaxFileBytes = 50L * 1024 * 1024;
        private readonly string _logsDir;
        private readonly bool _toConsole;
        private readonly object _lock = new object();

        public AgentLogger(string logsDir, bool toConsole)
        {
            _logsDir = logsDir;
            _toConsole = toConsole;
            Directory.CreateDirectory(_logsDir);
        }

        public void Info(string msg) { Write("INFO", msg); }
        public void Warn(string msg) { Write("WARN", msg); }
        public void Error(string msg) { Write("ERROR", msg); }

        private void Write(string level, string msg)
        {
            string line = string.Format("{0:yyyy-MM-dd HH:mm:ss.fff} [{1}] {2}", DateTime.Now, level, msg);
            lock (_lock)
            {
                if (_toConsole)
                {
                    Console.WriteLine(line);
                }
                try
                {
                    string path = Path.Combine(_logsDir, "agent-" + DateTime.Now.ToString("yyyy-MM-dd") + ".log");
                    if (File.Exists(path) && new FileInfo(path).Length > MaxFileBytes)
                    {
                        string rotated = Path.Combine(_logsDir, "agent-" + DateTime.Now.ToString("yyyy-MM-dd-HHmmss") + ".log");
                        File.Move(path, rotated);
                    }
                    File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
                }
                catch { }
            }
        }
    }
}
