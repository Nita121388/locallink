using System;
using System.Text;

namespace LocalLinkAgent
{
    /// <summary>
    /// ADR-006: 原始字节流 -> 严格 UTF-8 探测 -> 失败按 GBK(CP936) 解码 -> 合法 UTF-8
    /// </summary>
    public static class EncodingHelper
    {
        private static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);
        private static readonly Encoding GbkEncoding = Encoding.GetEncoding(936);

        public static string DecodeBytesToString(byte[] raw)
        {
            if (raw == null || raw.Length == 0) return "";
            try
            {
                string text = StrictUtf8.GetString(raw);
                if (text.Length > 0 && text[0] == '\uFEFF')
                {
                    text = text.Substring(1);
                }
                return text;
            }
            catch (DecoderFallbackException)
            {
                return GbkEncoding.GetString(raw);
            }
        }

        /// <summary>
        /// 按 UTF-8 完整字符边界截取字节片段，避免切在多字节中文中间（P2 exec.output 预留）
        /// </summary>
        public static int AlignUtf8Boundary(byte[] buf, int length)
        {
            if (length <= 0 || buf == null) return 0;
            if (length > buf.Length) length = buf.Length;
            int idx = length - 1;
            int back = 0;
            while (idx >= 0 && (buf[idx] & 0xC0) == 0x80 && back < 3)
            {
                idx--;
                back++;
            }
            if (idx < 0) return length;
            byte lead = buf[idx];
            int expected = 1;
            if ((lead & 0x80) == 0x00) expected = 1;
            else if ((lead & 0xE0) == 0xC0) expected = 2;
            else if ((lead & 0xF0) == 0xE0) expected = 3;
            else if ((lead & 0xF8) == 0xF0) expected = 4;

            int actual = length - idx;
            return actual < expected ? idx : length;
        }
    }
}
