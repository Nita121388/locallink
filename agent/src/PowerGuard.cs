using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace LocalLinkAgent
{
    /// <summary>
    /// 长传输/长任务期间防止 Windows 自动进入系统睡眠
    /// </summary>
    public static class PowerGuard
    {
        private const uint ES_CONTINUOUS = 0x80000000;
        private const uint ES_SYSTEM_REQUIRED = 0x00000001;
        private static int _activeCount = 0;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint SetThreadExecutionState(uint esFlags);

        public static void Acquire()
        {
            if (Interlocked.Increment(ref _activeCount) == 1)
            {
                try { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED); } catch { }
            }
        }

        public static void Release()
        {
            int next = Interlocked.Decrement(ref _activeCount);
            if (next <= 0)
            {
                Interlocked.Exchange(ref _activeCount, 0);
                try { SetThreadExecutionState(ES_CONTINUOUS); } catch { }
            }
        }
    }
}
