// Orbita guest bridge —— 剪贴板增量命令（0.16.0）。
//
// clipboard-get / clipboard-set 只服务 Windows 软件机（AppSandbox）健康检查与车道：
// 用 Win32 剪贴板 API 读写 CF_UNICODETEXT，写入后立刻读回校验。
//
// 约束与红线：
//   · 只在 guest 交互式桌面会话里工作；宿主测试（bridge.test.mjs）只跑 --selftest-clipboard
//     的纯函数与参数上限自测，**绝不碰宿主真实剪贴板**（那会读到用户正在复制的内容）。
//   · 超过上限（MaxChars，与宿主 shared/computer-use.ts 的常量同值）明确拒绝，不静默截断；
//     不把文本内容写进日志或错误信息。
//   · C# 5 兼容：不用字符串插值 / ?. / out var / using 声明。
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

internal static class Clipboard
{
    /** 与宿主 shared/computer-use.ts 的 COMPUTER_USE_CLIPBOARD_MAX_CHARS 同一个数 */
    internal const int MaxChars = 10000;

    private const uint CfUnicodeText = 13;
    private const uint GmemMoveable = 0x0002;
    private const int OpenRetries = 20;
    private const int RetryDelayMs = 15;
    private const int StaTimeoutMs = 6000;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalFree(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern UIntPtr GlobalSize(IntPtr hMem);

    private sealed class TextResult
    {
        internal bool Ok;
        internal string Text;
        internal string Error;
    }

    private static TextResult Good(string text)
    {
        TextResult r = new TextResult();
        r.Ok = true;
        r.Text = text;
        r.Error = null;
        return r;
    }

    private static TextResult Bad(string error)
    {
        TextResult r = new TextResult();
        r.Ok = false;
        r.Text = null;
        r.Error = error;
        return r;
    }

    internal static string TooLongMessage(int length)
    {
        return "剪贴板文本超过上限（" + MaxChars + " 字符，实为 " + length + " 字符）：未读取或写入，请缩短后再试";
    }

    /** 纯函数：字符串长度上限校验（null 表示合法，否则返回人话错误） */
    internal static string ValidateTextLength(int length)
    {
        if (length < 0) return "剪贴板文本长度非法（负数）";
        if (length > MaxChars) return TooLongMessage(length);
        return null;
    }

    /** 纯函数：GlobalSize 按堆对齐向上取整，只读 MaxChars+1 个字符后按真实长度判上限 */
    internal static int ReadProbeChars(ulong rawSize)
    {
        ulong available = rawSize / 2UL;
        if (available == 0UL) return 0;
        int probe = MaxChars + 1;
        if (available < (ulong)probe) probe = (int)available;
        return probe;
    }

    /**
     * 从 GlobalLock 的 CF_UNICODETEXT 缓冲区按 NUL 终止读取真实文本。
     * 不能按 PtrToStringUni(ptr, probeChars) 定长拷贝：那样会把结尾 NUL 也算进字符串，
     * 导致读回校验必失败、10000 字符被读成 10001。最多探测 MaxChars+1 个字符，
     * 没在探测范围内遇到 NUL 时返回超限长度的串，再交给 ValidateTextLength 拒绝。
     */
    internal static string ReadNulTerminatedUni(IntPtr ptr, ulong rawSize)
    {
        int maxChars = ReadProbeChars(rawSize);
        if (ptr == IntPtr.Zero || maxChars <= 0) return "";
        char[] buffer = new char[maxChars];
        int count = 0;
        while (count < maxChars)
        {
            short raw = Marshal.ReadInt16(ptr, count * 2);
            if (raw == 0) break;
            buffer[count] = (char)(ushort)raw;
            count += 1;
        }
        return count == 0 ? "" : new string(buffer, 0, count);
    }

    internal static string FormatGet(string text)
    {
        return "{\"ok\":true,\"text\":" + Program.JsonQuote(text) + ",\"length\":" + text.Length + "}";
    }

    internal static string FormatSet(string text)
    {
        return "{\"ok\":true,\"text\":" + Program.JsonQuote(text) + ",\"length\":" + text.Length
            + ",\"readbackMatch\":true}";
    }

    internal static string FormatError(string message)
    {
        return "{\"ok\":false,\"error\":" + Program.JsonQuote(message) + "}";
    }

    private static bool OpenWithRetry()
    {
        for (int attempt = 0; attempt < OpenRetries; attempt++)
        {
            if (OpenClipboard(IntPtr.Zero)) return true;
            if (attempt + 1 < OpenRetries) Thread.Sleep(RetryDelayMs);
        }
        return false;
    }

    /** 必须在 STA 线程上调用：打开剪贴板 → 读 CF_UNICODETEXT → 关闭 */
    private static TextResult ReadTextOnSta()
    {
        if (!OpenWithRetry())
            return Bad("剪贴板暂时被其它程序占用，无法打开（重试后仍失败，稍后再试）");
        try
        {
            if (!IsClipboardFormatAvailable(CfUnicodeText)) return Good("");
            IntPtr handle = GetClipboardData(CfUnicodeText);
            if (handle == IntPtr.Zero) return Good("");
            UIntPtr rawSize = GlobalSize(handle);
            IntPtr ptr = GlobalLock(handle);
            if (ptr == IntPtr.Zero) return Bad("剪贴板读取失败（GlobalLock 返回空）");
            string text;
            try
            {
                // GlobalSize 会按堆对齐粒度向上取整（9999–10000 字符会多出几个字节），
                // 不能拿它对字节数直接判超限；按 NUL 终止读到真实文本（最多探测 MaxChars+1 个字符），
                // 再用真实字符串长度判上限。
                text = ReadNulTerminatedUni(ptr, rawSize.ToUInt64());
            }
            finally
            {
                GlobalUnlock(handle);
            }
            if (text == null) text = "";
            string lengthError = ValidateTextLength(text.Length);
            if (lengthError != null) return Bad(lengthError);
            return Good(text);
        }
        finally
        {
            CloseClipboard();
        }
    }

    /** 必须在 STA 线程上调用：写入 → 读回校验（不把文本写日志） */
    private static TextResult WriteTextOnSta(string text)
    {
        if (!OpenWithRetry())
            return Bad("剪贴板暂时被其它程序占用，无法打开（重试后仍失败，稍后再试）");
        IntPtr allocated = IntPtr.Zero;
        bool ownedByClipboard = false;
        try
        {
            if (!EmptyClipboard()) return Bad("剪贴板写入失败（清空旧内容失败）");
            int charBytes = (text.Length + 1) * 2;
            allocated = GlobalAlloc(GmemMoveable, (UIntPtr)(uint)charBytes);
            if (allocated == IntPtr.Zero) return Bad("剪贴板写入失败（GlobalAlloc 返回空）");
            IntPtr ptr = GlobalLock(allocated);
            if (ptr == IntPtr.Zero) return Bad("剪贴板写入失败（GlobalLock 返回空）");
            try
            {
                if (text.Length > 0)
                {
                    char[] chars = text.ToCharArray();
                    Marshal.Copy(chars, 0, ptr, chars.Length);
                }
                Marshal.WriteInt16(ptr, text.Length * 2, 0);
            }
            finally
            {
                GlobalUnlock(allocated);
            }
            IntPtr stored = SetClipboardData(CfUnicodeText, allocated);
            if (stored == IntPtr.Zero) return Bad("剪贴板写入失败（SetClipboardData 返回空）");
            ownedByClipboard = true;
        }
        finally
        {
            CloseClipboard();
            if (!ownedByClipboard && allocated != IntPtr.Zero) GlobalFree(allocated);
        }
        TextResult verify = ReadTextOnSta();
        if (!verify.Ok) return verify;
        if (!string.Equals(verify.Text, text, StringComparison.Ordinal))
            return Bad("剪贴板写入后读回不一致（可能被其它程序改写）；未确认写入成功");
        return Good(text);
    }

    /** 在专用 STA 线程上跑剪贴板操作；超时/异常都收敛成 TextResult */
    private static TextResult RunSta(Func<TextResult> action)
    {
        TextResult[] box = new TextResult[1];
        Thread thread = new Thread(delegate()
        {
            try { box[0] = action(); }
            catch (Exception ex) { box[0] = Bad("剪贴板操作失败：" + ex.Message); }
        });
        thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        if (!thread.Join(StaTimeoutMs))
            return Bad("剪贴板操作超时（" + StaTimeoutMs + "ms 内没有完成）");
        TextResult result = box[0];
        if (result == null) return Bad("剪贴板操作失败（没有返回结果）");
        return result;
    }

    internal static string ExecuteGet()
    {
        TextResult result = RunSta(delegate() { return ReadTextOnSta(); });
        if (!result.Ok) return FormatError(result.Error ?? "剪贴板读取失败");
        return FormatGet(result.Text ?? "");
    }

    internal static string ExecuteSet(string raw)
    {
        string text = Program.ExtractJsonString(raw, "text");
        if (text == null) return FormatError("clipboard-set 需要 text 字段（字符串）");
        string lengthError = ValidateTextLength(text.Length);
        if (lengthError != null) return FormatError(lengthError);
        TextResult result = RunSta(delegate() { return WriteTextOnSta(text); });
        if (!result.Ok) return FormatError(result.Error ?? "剪贴板写入失败");
        return FormatSet(result.Text ?? "");
    }

    /** 自测用：在分配的非托管缓冲区里写入文本 + NUL，调 ReadNulTerminatedUni；不碰 Win32 剪贴板 */
    private static string ReadSyntheticClipboardText(string text, ulong declaredRawSize)
    {
        return ReadSyntheticClipboardTextAt(text + "\0", declaredRawSize);
    }

    private static string ReadSyntheticClipboardTextAt(string charsWithTerminator, ulong declaredRawSize)
    {
        char[] chars = charsWithTerminator.ToCharArray();
        int bytes = chars.Length * 2;
        IntPtr buffer = Marshal.AllocHGlobal(bytes);
        try
        {
            Marshal.Copy(chars, 0, buffer, chars.Length);
            return ReadNulTerminatedUni(buffer, declaredRawSize);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // ---- 纯函数自测（--selftest-clipboard）----
    // **不调用任何 Win32 剪贴板 API**：宿主上真实剪贴板可能装着用户正在复制的内容，绝不碰。
    // 只验参数上限边界、回执 JSON 形状与错误文案带下一步。
    internal static int RunSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;
        Program.CheckString(failures, ref cases, "空文本长度合法", null, ValidateTextLength(0));
        Program.CheckString(failures, ref cases, "上限正好合法", null, ValidateTextLength(MaxChars));
        string over = ValidateTextLength(MaxChars + 1);
        Program.CheckTrue(failures, ref cases, "超过上限拒绝", over != null && over.IndexOf("超过上限", StringComparison.Ordinal) >= 0);
        Program.CheckTrue(failures, ref cases, "超过上限文案给出上限数字",
            over != null && over.IndexOf(MaxChars.ToString(), StringComparison.Ordinal) >= 0);
        Program.CheckTrue(failures, ref cases, "上限文案不截断也不泄露文本", over != null && over.IndexOf("截断", StringComparison.Ordinal) < 0);

        string emptyGet = FormatGet("");
        Program.CheckString(failures, ref cases, "空剪贴板回执 text 为空串且 length=0",
            "{\"ok\":true,\"text\":\"\",\"length\":0}", emptyGet);
        string mangled = "a\"b\\c\n";
        string quoted = FormatGet(mangled);
        Program.CheckTrue(failures, ref cases, "文本里的引号/反斜杠/换行被 JSON 转义",
            quoted.IndexOf("\\\"") >= 0 && quoted.IndexOf("\\\\") >= 0 && quoted.IndexOf("\\n") >= 0);
        Program.CheckString(failures, ref cases, "clipboard-set 成功回执带 readbackMatch:true",
            "{\"ok\":true,\"text\":\"hi\",\"length\":2,\"readbackMatch\":true}", FormatSet("hi"));
        Program.CheckString(failures, ref cases, "错误回执 ok:false 且带 error",
            "{\"ok\":false,\"error\":\"boom\"}", FormatError("boom"));
        Program.CheckTrue(failures, ref cases, "缺 text 字段的错误提示字段名",
            ExecuteSet("{}").IndexOf("text", StringComparison.Ordinal) >= 0);
        Program.CheckTrue(failures, ref cases, "超长 text 在进入 Win32 前就拒绝",
            ExecuteSet("{\"text\":\"" + new string('a', MaxChars + 1) + "\"}").IndexOf("超过上限", StringComparison.Ordinal) >= 0);
        Program.CheckTrue(failures, ref cases, "上限与宿主 shared 常量同值", MaxChars == 10000);
        Program.CheckString(failures, ref cases, "上限字符边界：9999 合法", null, ValidateTextLength(9999));
        Program.CheckString(failures, ref cases, "上限字符边界：10000 合法", null, ValidateTextLength(10000));
        Program.CheckNumber(failures, ref cases, "GlobalSize 堆对齐取整不误拒 10000 字符", "10001",
            ReadProbeChars(((ulong)MaxChars + 1UL) * 2UL + 8UL).ToString());
        Program.CheckNumber(failures, ref cases, "GlobalSize 较小时按可用字符数探测", "5",
            ReadProbeChars(10UL).ToString());
        Program.CheckString(failures, ref cases, "空串缓冲区按 NUL 终止读回空串", "",
            ReadSyntheticClipboardText("", 2UL));
        Program.CheckString(failures, ref cases, "9999 字符带 NUL 终止读回真实长度", "9999",
            ReadSyntheticClipboardText(new string('a', 9999), ((ulong)9999 + 1UL) * 2UL).Length.ToString());
        Program.CheckString(failures, ref cases, "10000 字符带 NUL 终止不被堆对齐读成 10001",
            "10000", ReadSyntheticClipboardText(new string('b', 10000), ((ulong)10000 + 1UL) * 2UL + 8UL).Length.ToString());
        Program.CheckString(failures, ref cases, "NUL 终止后的内容不被读入（即使 GlobalSize 更大）", "hi",
            ReadSyntheticClipboardTextAt("hi\0ignored", 20UL));
        string overBuffer = ReadSyntheticClipboardText(new string('c', MaxChars + 1), ((ulong)MaxChars + 1UL) * 2UL);
        Program.CheckTrue(failures, ref cases, "超限内容由真实长度校验拒绝",
            overBuffer.Length == MaxChars + 1 && ValidateTextLength(overBuffer.Length) != null);

        Console.WriteLine(Program.BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }
}
