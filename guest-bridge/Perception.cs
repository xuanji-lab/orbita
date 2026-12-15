// Perception.cs —— 像素回执的「画面变没变」、安全桌面 / 完整性预检，以及窗口 / 文件对话框 / 剪贴板助手
//（0.18.0，PR4 的 P0-5 与 P0-6）。
//
// 为什么需要它：
//   · 像素点击的旧回执只有 dispatched——那说的是「事件进了窗口队列」，不是「画面变了」。
//     模型读成「点到了」就继续往下走。这里在点击前后各取一小块 ROI（默认 96×96），
//     等画面稳定后做 diff，回 changed / unchanged / uncertain 三档。
//   · 注入前必须有安全预检：安全桌面（UAC / 登录屏）上 SendInput 要么无效、要么把消息
//     送到一个用户不该被自动操作的地方；目标进程完整性级别高于桥时同样拒绝。
//   · 窗口 activate/minimize/maximize/restore/close、文件对话框填路径、剪贴板读写都是
//     「感知与动作补全」里模型最常缺的几块。
//
// 纪律：C# 5（csc v4.0.30319），禁字符串插值 / ?. / out var / using 声明。
// 纯函数（DiffRatio / Classify / ParseWindowAction / DialogKindOf）由 --selftest-perception 覆盖。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

/** 一次 ROI diff 的结论（纯数据） */
internal sealed class PixelDelta
{
    /** 0..1：每个采样通道的平均绝对差 / 255 */
    public double Ratio;
    /** 等到的画面是不是稳定了（连续两帧自己之间也不再变） */
    public bool Stable;
    /** changed / unchanged / uncertain */
    public string Changed = "uncertain";
    public int Samples;
}

internal static class Perception
{
    // ---- 阈值 ----------------------------------------------------------------

    /** ROI 边长（物理像素）：96 足够覆盖按钮 / 输入框的焦点态，又不至于每次读 2MB 像素 */
    internal const int RoiSize = 96;

    /** 点击后最多等这么久让画面稳定 */
    internal const int SettleBudgetMs = 600;

    /** 每帧间隔 */
    internal const int FrameIntervalMs = 60;

    /** 两帧之间平均差小于这个值 → 认为画面稳定 */
    internal const double StableDelta = 0.002;

    /** 相对点击前变化超过这个值 → changed */
    internal const double ChangedThreshold = 0.01;

    /** 稳定且变化小于这个值 → unchanged */
    internal const double UnchangedThreshold = 0.001;

    // ---- 纯函数 --------------------------------------------------------------

    /**
     * 两帧同尺寸 BGRA 的平均绝对差（0..1）。step = 采样步长（隔几个像素取一个）。
     * 空 / 尺寸不一致回 1（「不能证明没变」不能当 unchanged）。
     */
    internal static double DiffRatio(byte[] before, byte[] after, int length, int step, out int samples)
    {
        samples = 0;
        if (before == null || after == null || length <= 0) return 1;
        if (before.Length < length || after.Length < length) return 1;
        int stride = step < 1 ? 1 : step;
        long sum = 0;
        long count = 0;
        for (int i = 0; i + 3 < length; i += 4 * stride)
        {
            int db = Math.Abs(before[i] - after[i]);
            int dg = Math.Abs(before[i + 1] - after[i + 1]);
            int dr = Math.Abs(before[i + 2] - after[i + 2]);
            sum += db + dg + dr;
            count += 3;
        }
        if (count == 0) return 1;
        samples = (int)(count / 3);
        return (double)sum / (count * 255.0);
    }

    /**
     * 档位判定（纯函数）：
     *   · 画面稳定 + 变化 >= ChangedThreshold → changed
     *   · 画面稳定 + 变化 <  UnchangedThreshold → unchanged
     *   · 其余（没稳定 / 变化在中间）→ uncertain（**不冒充已生效**）
     */
    internal static string Classify(double ratio, bool stable)
    {
        if (!stable) return "uncertain";
        if (ratio >= ChangedThreshold) return "changed";
        if (ratio < UnchangedThreshold) return "unchanged";
        return "uncertain";
    }

    /** win-act 的合法动作 */
    internal static bool IsWindowAction(string action)
    {
        return action == "activate" || action == "minimize" || action == "maximize"
            || action == "restore" || action == "close";
    }

    /** 动作 → ShowWindow 的 nCmdShow；activate / close 不用它，回 -1 */
    internal static int ShowCommandOf(string action)
    {
        if (action == "minimize") return 6; // SW_MINIMIZE
        if (action == "maximize") return 3; // SW_MAXIMIZE
        if (action == "restore") return 9;  // SW_RESTORE
        return -1;
    }

    /** 文件对话框的类别：open / save / folder / unknown（按标题与类名判） */
    internal static string DialogKindOf(string title, string className)
    {
        if (className == null || className.IndexOf("#32770", StringComparison.Ordinal) < 0) return "unknown";
        string text = title == null ? "" : title;
        if (text.IndexOf("另存", StringComparison.Ordinal) >= 0
            || text.IndexOf("Save", StringComparison.OrdinalIgnoreCase) >= 0) return "save";
        if (text.IndexOf("文件夹", StringComparison.Ordinal) >= 0
            || text.IndexOf("Folder", StringComparison.OrdinalIgnoreCase) >= 0) return "folder";
        if (text.IndexOf("打开", StringComparison.Ordinal) >= 0
            || text.IndexOf("Open", StringComparison.OrdinalIgnoreCase) >= 0) return "open";
        return "unknown";
    }

    // ---- 安全预检（P0-5）------------------------------------------------------

    private const uint DESKTOP_READOBJECTS = 0x0001;
    private const uint DESKTOP_SWITCHDESKTOP = 0x0100;
    private const int UOI_NAME = 2;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenIntegrityLevel = 25;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;

    [DllImport("user32.dll")]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder info, int length, out int needed);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int needed);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        public SID_AND_ATTRIBUTES Label;
    }

    /**
     * 完整性级别：0x1000 中 / 0x2000 高 / 0x3000 系统；读不到回 -1。
     * 读不到不当成「不安全」——预检的目的是拒绝**确定更高**的进程，不是让桥在旧系统上不能用。
     */
    internal static int IntegrityLevelOf(uint pid)
    {
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return -1;
        IntPtr token = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return -1;
            int needed;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out needed);
            if (needed <= 0) return -1;
            IntPtr buffer = Marshal.AllocHGlobal(needed);
            try
            {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, needed, out needed)) return -1;
                TOKEN_MANDATORY_LABEL label = (TOKEN_MANDATORY_LABEL)Marshal.PtrToStructure(buffer, typeof(TOKEN_MANDATORY_LABEL));
                if (label.Label.Sid == IntPtr.Zero) return -1;
                IntPtr countPtr = GetSidSubAuthorityCount(label.Label.Sid);
                if (countPtr == IntPtr.Zero) return -1;
                byte count = Marshal.ReadByte(countPtr);
                if (count == 0) return -1;
                IntPtr sub = GetSidSubAuthority(label.Label.Sid, (uint)(count - 1));
                if (sub == IntPtr.Zero) return -1;
                return Marshal.ReadInt32(sub);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally
        {
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }

    /**
     * 注入前的预检。回 null = 可以注入；否则回一句给模型的人话（**不回传剪贴板 / 屏幕内容**）。
     *
     * 三件事：
     *   ① 安全桌面：OpenInputDesktop 拿到的是不是 "Default"。UAC / 登录屏 / 锁屏上 SendInput
     *      会把事件送到一个用户并不在操作的桌面，必须拒绝；
     *   ② 前台窗口存在；③ 前台进程的完整性级别不高于桥（更高 = 我们的 SendInput 会被 UIPI 丢掉，
     *      而且那是「另一个权限级别」的进程，不该被自动操作）。
     */
    internal static string InjectionPrecheck()
    {
        StringBuilder name = new StringBuilder(256);
        IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_READOBJECTS | DESKTOP_SWITCHDESKTOP);
        if (desktop == IntPtr.Zero)
            return "当前不在可注入的桌面（安全桌面 / 登录屏 / UAC 提示）——先让用户回到正常桌面再操作，不要重试。";
        try
        {
            int needed;
            if (GetUserObjectInformation(desktop, UOI_NAME, name, name.Capacity * 2, out needed))
            {
                string desktopName = name.ToString();
                if (desktopName.Length > 0 && !string.Equals(desktopName, "Default", StringComparison.OrdinalIgnoreCase))
                    return "当前桌面是「" + desktopName + "」（不是 Default：可能是 UAC / 登录 / 锁屏）——"
                        + "这里不能注入输入，先让用户回到正常桌面。";
            }
        }
        finally { CloseDesktop(desktop); }

        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero)
            return "现在没有前台窗口——先激活目标窗口（win-act activate）再注入输入。";
        uint pid;
        GetWindowThreadProcessId(foreground, out pid);
        if (pid == 0)
            return "读不到前台窗口的进程——先让用户确认桌面状态，不要重试注入。";
        uint session;
        uint selfSession;
        if (ProcessIdToSessionId(pid, out session) && ProcessIdToSessionId(GetCurrentProcessId(), out selfSession)
            && session != selfSession)
            return "前台窗口在另一个登录会话里（session " + session + "，桥在 " + selfSession
                + "）——跨会话注入不可用，先让用户在本会话里操作。";
        int target = IntegrityLevelOf(pid);
        int self = IntegrityLevelOf(GetCurrentProcessId());
        if (target >= 0 && self >= 0 && target > self)
            return "前台进程的完整性级别更高（0x" + target.ToString("X", CultureInfo.InvariantCulture)
                + " > 0x" + self.ToString("X", CultureInfo.InvariantCulture)
                + "）——UIPI 会丢掉桥的输入；以管理员身份运行的窗口请让用户自己操作。";
        return null;
    }

    // ---- ROI 取帧与稳定判定（P0-5）--------------------------------------------

    /**
     * 截一小块屏幕（物理像素）。越界部分裁掉；整块在图外回 null。
     * 返回 BGRA 字节 + 实际宽高（调用方按同一块前后比较）。
     */
    internal static byte[] CaptureRoi(int centerX, int centerY, out int width, out int height)
    {
        width = 0;
        height = 0;
        int screenW = GetSystemMetrics(SM_CXSCREEN);
        int screenH = GetSystemMetrics(SM_CYSCREEN);
        int left = centerX - RoiSize / 2;
        int top = centerY - RoiSize / 2;
        if (left < 0) left = 0;
        if (top < 0) top = 0;
        int right = centerX + RoiSize / 2;
        int bottom = centerY + RoiSize / 2;
        if (right > screenW) right = screenW;
        if (bottom > screenH) bottom = screenH;
        width = right - left;
        height = bottom - top;
        if (width <= 0 || height <= 0) return null;
        using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.CopyFromScreen(left, top, 0, 0, new Size(width, height));
            }
            BitmapData data = bitmap.LockBits(new Rectangle(0, 0, width, height),
                ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                int bytes = Math.Abs(data.Stride) * height;
                byte[] buffer = new byte[bytes];
                Marshal.Copy(data.Scan0, buffer, 0, bytes);
                return buffer;
            }
            finally { bitmap.UnlockBits(data); }
        }
    }

    /**
     * 点击后等画面稳定，并给出与点击前的 diff。耗时上限 SettleBudgetMs。
     *
     * 稳定判据：连续两帧（间隔 FrameIntervalMs）彼此差 < StableDelta；一旦稳定就停止轮询。
     * **不以「时间到了」冒充稳定**：到点还没稳定就回 uncertain。
     */
    internal static PixelDelta SettleAndDiff(int centerX, int centerY, byte[] before, int width, int height)
    {
        PixelDelta result = new PixelDelta();
        result.Changed = "uncertain";
        if (before == null || width <= 0 || height <= 0) return result;
        int length = Math.Min(before.Length, width * height * 4);
        byte[] previous = before;
        int elapsed = 0;
        bool stable = false;
        double lastRatio = 1;
        while (elapsed < SettleBudgetMs)
        {
            Thread.Sleep(FrameIntervalMs);
            elapsed += FrameIntervalMs;
            int w;
            int h;
            byte[] current = CaptureRoi(centerX, centerY, out w, out h);
            if (current == null || w != width || h != height) continue;
            int samples;
            double frameDelta = DiffRatio(previous, current, Math.Min(length, current.Length), 2, out samples);
            samples = 0;
            double ratio = DiffRatio(before, current, Math.Min(length, current.Length), 2, out samples);
            result.Ratio = ratio;
            result.Samples = samples;
            lastRatio = ratio;
            previous = current;
            if (frameDelta < StableDelta)
            {
                stable = true;
                break;
            }
        }
        result.Stable = stable;
        result.Changed = Classify(lastRatio, stable);
        return result;
    }

    /** 像素命令回执里的字段（与 ResultChanged 契约同名） */
    internal static string DeltaFields(PixelDelta delta)
    {
        if (delta == null) return "";
        return ",\"changed\":" + Program.JsonQuote(delta.Changed)
            + ",\"roiChangedRatio\":" + delta.Ratio.ToString("0.0000", CultureInfo.InvariantCulture)
            + ",\"roiStable\":" + (delta.Stable ? "true" : "false");
    }

    // ---- 窗口动作 + 新窗口检测（P0-6）------------------------------------------

    private const uint WM_CLOSE = 0x0010;
    private const int SW_SHOWNOACTIVATE = 4;

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hwnd, int command);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    /** 当前所有可见顶层窗口（新窗口检测用） */
    private static HashSet<long> VisibleWindows()
    {
        HashSet<long> set = new HashSet<long>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
        {
            if (IsWindowVisible(hwnd)) set.Add(hwnd.ToInt64());
            return true;
        }, IntPtr.Zero);
        return set;
    }

    private static string TitleOf(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(300);
        int len = GetWindowText(hwnd, sb, sb.Capacity);
        return len <= 0 ? "" : sb.ToString();
    }

    private static IntPtr ResolveWindow(long hwnd, string title)
    {
        if (hwnd > 0) return new IntPtr(hwnd);
        if (title == null || title.Trim().Length == 0) return IntPtr.Zero;
        string needle = title.Trim();
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr candidate, IntPtr lParam)
        {
            if (!IsWindowVisible(candidate)) return true;
            string text = TitleOf(candidate);
            if (text.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                found = candidate;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    internal static string ExecuteWinAct(string raw)
    {
        string action = Program.ExtractString(raw, "action");
        action = action == null ? "" : action.Trim().ToLowerInvariant();
        if (!IsWindowAction(action))
            return "{\"ok\":false,\"error\":" + Program.JsonQuote(
                "win-act 的 action 必须是 activate / minimize / maximize / restore / close 之一") + "}";
        long hwnd = 0;
        string hwndRaw = Program.ExtractNumber(raw, "hwnd");
        if (hwndRaw != null) long.TryParse(hwndRaw, out hwnd);
        string title = Program.ExtractJsonString(raw, "title");
        IntPtr target = ResolveWindow(hwnd, title);
        if (target == IntPtr.Zero || !IsWindow(target))
            return "{\"ok\":false,\"error\":" + Program.JsonQuote(
                "没找到这个窗口（先用 win-list 看现在有哪些）") + "}";

        HashSet<long> before = VisibleWindows();
        string name = TitleOf(target);
        if (action == "activate")
        {
            if (IsIconic(target)) ShowWindow(target, SW_SHOWNOACTIVATE);
            SetForegroundWindow(target);
            Thread.Sleep(150);
            bool front = GetForegroundWindow() == target;
            return "{\"ok\":true,\"action\":\"activate\",\"hwnd\":" + target.ToInt64()
                + ",\"title\":" + Program.JsonQuote(name)
                + ",\"activated\":" + (front ? "true" : "false")
                + ",\"frontHwnd\":" + GetForegroundWindow().ToInt64() + "}";
        }
        if (action == "close")
        {
            PostMessage(target, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            long until = Environment.TickCount + 1200;
            while (Environment.TickCount < until && IsWindow(target)) Thread.Sleep(60);
            bool gone = !IsWindow(target);
            return "{\"ok\":true,\"action\":\"close\",\"hwnd\":" + target.ToInt64()
                + ",\"title\":" + Program.JsonQuote(name)
                + ",\"closed\":" + (gone ? "true" : "false")
                + ",\"note\":" + Program.JsonQuote(gone
                    ? "窗口已关闭" : "WM_CLOSE 已发出但窗口 1.2 秒内没消失——可能弹了「保存吗」对话框，先截图看一眼") + "}";
        }
        int command = ShowCommandOf(action);
        bool result = ShowWindow(target, command);
        Thread.Sleep(120);
        HashSet<long> after = VisibleWindows();
        List<string> fresh = new List<string>();
        foreach (long id in after)
        {
            if (before.Contains(id)) continue;
            IntPtr handle = new IntPtr(id);
            if (IsWindowVisible(handle))
            {
                string text = TitleOf(handle);
                if (text.Trim().Length > 0) fresh.Add(text);
            }
        }
        StringBuilder json = new StringBuilder();
        json.Append("{\"ok\":true,\"action\":").Append(Program.JsonQuote(action))
            .Append(",\"hwnd\":").Append(target.ToInt64())
            .Append(",\"title\":").Append(Program.JsonQuote(name))
            .Append(",\"applied\":").Append(result ? "true" : "false")
            .Append(",\"minimized\":").Append(IsIconic(target) ? "true" : "false")
            .Append(",\"newWindows\":[");
        for (int i = 0; i < fresh.Count && i < 5; i++)
        {
            if (i > 0) json.Append(",");
            json.Append(Program.JsonQuote(fresh[i]));
        }
        json.Append("],\"newWindowCount\":").Append(fresh.Count).Append("}");
        return json.ToString();
    }

    // ---- 文件对话框（P0-6）------------------------------------------------------

    /**
     * dialog {action: fill|accept|cancel, path?}
     *
     * 通用文件对话框（#32770）的控件定位与写入都在 Uia.ExecuteDialogAction（STA 线程）里：
     * 按 UIA 找到「文件名 / File name」那个 Edit（排除搜索框），优先 ValuePattern.SetValue，
     * 退路才对**那个元素自己的 HWND** 发 WM_SETTEXT；确认优先 UIA 按钮 Invoke，退路
     * WM_COMMAND(IDOK)。这里只负责找对话框窗口与拼回执。
     *
     * 2026-12-12 真机教训：直接 SetWindowText(GetDlgItem(1148)) 会回 pathSet=true，
     * 但经典 / 现代对话框的文件名框其实都没变（1148 是 ComboBoxEx 外壳），accept 自然关不掉。
     */
    internal static string ExecuteDialog(string raw)
    {
        string action = Program.ExtractString(raw, "action");
        action = action == null ? "" : action.Trim().ToLowerInvariant();
        if (action != "fill" && action != "accept" && action != "cancel")
            return "{\"ok\":false,\"error\":" + Program.JsonQuote("dialog 的 action 必须是 fill / accept / cancel") + "}";
        // 找最近一个可见的 #32770（通用对话框类名）。标题先不猜，回执里报出来。
        IntPtr dialog = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
        {
            if (!IsWindowVisible(hwnd)) return true;
            StringBuilder cls = new StringBuilder(256);
            GetClassName(hwnd, cls, cls.Capacity);
            if (!string.Equals(cls.ToString(), "#32770", StringComparison.Ordinal)) return true;
            StringBuilder text = new StringBuilder(300);
            GetWindowText(hwnd, text, text.Capacity);
            string kind = DialogKindOf(text.ToString(), cls.ToString());
            if (kind == "unknown") return true;
            dialog = hwnd;
            return false;
        }, IntPtr.Zero);
        if (dialog == IntPtr.Zero)
            return "{\"ok\":false,\"error\":" + Program.JsonQuote(
                "现在没有可见的文件对话框（#32770）——先触发打开 / 保存，再截图确认它出来了") + "}";
        string title = TitleOf(dialog);
        StringBuilder classBuf = new StringBuilder(256);
        GetClassName(dialog, classBuf, classBuf.Capacity);
        string kindName = DialogKindOf(title, classBuf.ToString());

        string path = null;
        if (action == "fill")
        {
            path = Program.ExtractJsonString(raw, "path");
            if (path == null || path.Trim().Length == 0)
                return "{\"ok\":false,\"error\":" + Program.JsonQuote(
                    "dialog fill 需要 path（要填进文件名框的完整路径）") + "}";
        }
        // 真正的控件定位与写入交给 UIA 线程（经典 / 现代对话框都按「文件名」Edit 找，
        // 不再拿 1148 那个 ComboBoxEx 外壳当编辑框）。
        string inner = Uia.ExecuteDialogAction(dialog.ToInt64(), action, path, 12000);
        return SpliceDialogReceipt(inner, action, kindName, title);
    }

    /**
     * 把 Uia.ExecuteDialogAction 的内层 JSON 拼进外层回执（action / dialogKind / title）。
     * 内层已带 ok 与 pathSet / readback / closed，外层不重复解释它的语义。
     */
    private static string SpliceDialogReceipt(string inner, string action, string kindName, string title)
    {
        string body = inner == null ? "" : inner.Trim();
        if (body.StartsWith("{", StringComparison.Ordinal)) body = body.Substring(1);
        if (body.EndsWith("}", StringComparison.Ordinal)) body = body.Substring(0, body.Length - 1);
        if (body.Length == 0) body = "\"ok\":false,\"error\":\"文件对话框操作没有回执\"";
        return "{\"action\":" + Program.JsonQuote(action)
            + ",\"dialogKind\":" + Program.JsonQuote(kindName)
            + ",\"title\":" + Program.JsonQuote(title)
            + "," + body + "}";
    }

    // ---- 剪贴板（P0-6）--------------------------------------------------------

    [DllImport("user32.dll")]
    private static extern bool OpenClipboard(IntPtr owner);

    [DllImport("user32.dll")]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll")]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll")]
    private static extern IntPtr GetClipboardData(uint format);

    [DllImport("user32.dll")]
    private static extern IntPtr SetClipboardData(uint format, IntPtr data);

    private const uint CF_UNICODETEXT = 13;

    /** 剪贴板文本上限：避免一次读回把一条回执撑爆（超出截断并标注） */
    internal const int ClipboardMaxChars = 20000;

    /** 读剪贴板文本；失败回 null（打开失败 / 不是文本） */
    internal static string ReadClipboardText(out bool truncated)
    {
        truncated = false;
        if (!OpenClipboard(IntPtr.Zero)) return null;
        try
        {
            IntPtr handle = GetClipboardData(CF_UNICODETEXT);
            if (handle == IntPtr.Zero) return null;
            IntPtr ptr = GlobalLock(handle);
            if (ptr == IntPtr.Zero) return null;
            try
            {
                string text = Marshal.PtrToStringUni(ptr) ?? "";
                if (text.Length > ClipboardMaxChars)
                {
                    truncated = true;
                    text = text.Substring(0, ClipboardMaxChars);
                }
                return text;
            }
            finally { GlobalUnlock(handle); }
        }
        finally { CloseClipboard(); }
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalLock(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern bool GlobalUnlock(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalFree(IntPtr handle);

    private const uint GMEM_MOVEABLE = 0x0002;

    internal static bool WriteClipboardText(string text)
    {
        if (text == null) text = "";
        if (!OpenClipboard(IntPtr.Zero)) return false;
        try
        {
            if (!EmptyClipboard()) return false;
            int bytes = (text.Length + 1) * 2;
            IntPtr memory = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes);
            if (memory == IntPtr.Zero) return false;
            IntPtr target = GlobalLock(memory);
            if (target == IntPtr.Zero)
            {
                GlobalFree(memory);
                return false;
            }
            try
            {
                char[] chars = text.ToCharArray();
                Marshal.Copy(chars, 0, target, chars.Length);
                Marshal.WriteInt16(target, chars.Length * 2, 0);
            }
            finally { GlobalUnlock(memory); }
            if (SetClipboardData(CF_UNICODETEXT, memory) == IntPtr.Zero)
            {
                GlobalFree(memory);
                return false;
            }
            return true;
        }
        finally { CloseClipboard(); }
    }

    /**
     * clipboard {action: read|write, text?, allowClipboard}
     *
     * **只有宿主显式声明 allowClipboard=true 时才工作**（对应 WSB 设置里的剪贴板开关；
     * 宿主没开就不会发这个字段）。关闭时连读都不读——回一句拒绝，不回传任何剪贴板内容。
     */
    internal static string ExecuteClipboard(string raw)
    {
        bool allowed = Program.ExtractBool(raw, "allowClipboard");
        if (!allowed)
            return "{\"ok\":false,\"errorCode\":\"clipboard-disabled\",\"error\":" + Program.JsonQuote(
                "剪贴板共享在设置里是关闭的——桥不会读也不会写剪贴板。"
                + "需要传文件请用 sandbox_upload，需要用户复制内容请让用户在沙箱里自己操作。") + "}";
        string action = Program.ExtractString(raw, "action");
        action = action == null ? "" : action.Trim().ToLowerInvariant();
        if (action == "read")
        {
            bool truncated;
            string text = ReadClipboardText(out truncated);
            if (text == null)
                return "{\"ok\":true,\"action\":\"read\",\"hasText\":false,"
                    + "\"note\":" + Program.JsonQuote("剪贴板里没有文本（或正被别的程序占用）") + "}";
            return "{\"ok\":true,\"action\":\"read\",\"hasText\":true,\"truncated\":"
                + (truncated ? "true" : "false") + ",\"length\":" + text.Length
                + ",\"text\":" + Program.JsonQuote(text) + "}";
        }
        if (action == "write")
        {
            string text = Program.ExtractJsonString(raw, "text");
            if (text == null)
                return "{\"ok\":false,\"error\":" + Program.JsonQuote("clipboard write 需要 text") + "}";
            if (text.Length > ClipboardMaxChars)
                return "{\"ok\":false,\"error\":" + Program.JsonQuote(
                    "要写进剪贴板的文本太长（上限 " + ClipboardMaxChars + " 字符）——分几次写或改用文件") + "}";
            bool ok = WriteClipboardText(text);
            return "{\"ok\":" + (ok ? "true" : "false") + ",\"action\":\"write\",\"length\":" + text.Length
                + (ok ? "" : ",\"error\":" + Program.JsonQuote("剪贴板正被别的程序占用，写入失败（可以重试一次）"))
                + "}";
        }
        return "{\"ok\":false,\"error\":" + Program.JsonQuote("clipboard 的 action 必须是 read 或 write") + "}";
    }

    // ---- 自测（--selftest-perception）----------------------------------------

    private static void Check(List<string> failures, ref int cases, string name, bool ok)
    {
        cases++;
        if (!ok) failures.Add(name);
    }

    internal static int RunSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // ① DiffRatio：同一帧 / 全变 / 长度不符 / 采样
        byte[] black = new byte[96 * 96 * 4];
        byte[] white = new byte[96 * 96 * 4];
        for (int i = 0; i < white.Length; i++) white[i] = 255;
        int samples;
        Check(failures, ref cases, "同一帧 diff = 0", DiffRatio(black, black, black.Length, 2, out samples) == 0);
        Check(failures, ref cases, "全黑 vs 全白 diff = 1",
            Math.Abs(DiffRatio(black, white, black.Length, 2, out samples) - 1.0) < 0.0001);
        Check(failures, ref cases, "null 帧不能当 unchanged",
            DiffRatio(null, white, white.Length, 1, out samples) == 1);
        Check(failures, ref cases, "长度不足不能当 unchanged",
            DiffRatio(new byte[8], white, white.Length, 1, out samples) == 1);

        // ② Classify 三档
        Check(failures, ref cases, "稳定 + 大变化 → changed", Classify(0.2, true) == "changed");
        Check(failures, ref cases, "稳定 + 几乎无变化 → unchanged", Classify(0.0001, true) == "unchanged");
        Check(failures, ref cases, "不稳定 → uncertain（不冒充已生效）", Classify(0.2, false) == "uncertain");
        Check(failures, ref cases, "中间值 → uncertain", Classify(0.004, true) == "uncertain");

        // ③ 窗口动作 / 对话框类别（纯判定）
        Check(failures, ref cases, "activate 是合法动作", IsWindowAction("activate"));
        Check(failures, ref cases, "close 是合法动作", IsWindowAction("close"));
        Check(failures, ref cases, "drag 不是合法动作", !IsWindowAction("drag"));
        Check(failures, ref cases, "minimize → SW_MINIMIZE", ShowCommandOf("minimize") == 6);
        Check(failures, ref cases, "maximize → SW_MAXIMIZE", ShowCommandOf("maximize") == 3);
        Check(failures, ref cases, "restore → SW_RESTORE", ShowCommandOf("restore") == 9);
        Check(failures, ref cases, "open 对话框识别", DialogKindOf("打开", "#32770") == "open");
        Check(failures, ref cases, "save 对话框识别", DialogKindOf("另存为", "#32770") == "save");
        Check(failures, ref cases, "非 #32770 不算文件对话框", DialogKindOf("打开", "Chrome_WidgetWin_1") == "unknown");

        // ③b 文件对话框控件选择（纯判定，真机 WSB 经典/现代两种对话框都用这一条）
        int fileNameScore = Uia.DialogEditScore(true, "文件名(N):", "", "Edit", 300, 24);
        int ordinaryScore = Uia.DialogEditScore(true, "blockingprobe", "", "Edit", 300, 24);
        int searchScore = Uia.DialogEditScore(true, "搜索框", "", "Edit", 300, 24);
        Check(failures, ref cases, "文件名 Edit 得分最高", fileNameScore > ordinaryScore);
        Check(failures, ref cases, "搜索框被排除", searchScore < 0 && searchScore < ordinaryScore);
        Check(failures, ref cases, "非 Edit 不参与", Uia.DialogEditScore(false, "文件名", "", "Button", 10, 10) < 0);
        Check(failures, ref cases, "AutomationId 1001 也能认", Uia.DialogEditScore(true, "", "1001", "Edit", 10, 10) >= 90);
        Check(failures, ref cases, "accept 认「打开(O)」", Uia.DialogButtonMatches("打开(O)", true));
        Check(failures, ref cases, "accept 认 Open", Uia.DialogButtonMatches("Open", true));
        Check(failures, ref cases, "cancel 认「取消」", Uia.DialogButtonMatches("取消", false));
        Check(failures, ref cases, "cancel 不认「打开」", !Uia.DialogButtonMatches("打开", false));
        Check(failures, ref cases, "对话框路径逐字相等才通过（中文 + 空格）",
            Uia.DialogPathExact("C:\\out\\保存 结果.txt", "C:\\out\\保存 结果.txt"));
        Check(failures, ref cases, "少反斜杠不算逐字相等",
            !Uia.DialogPathExact("C:out\\保存 结果.txt", "C:\\out\\保存 结果.txt"));
        Check(failures, ref cases, "尾部多空格不算逐字相等",
            !Uia.DialogPathExact("C:\\out\\a.txt ", "C:\\out\\a.txt"));
        Check(failures, ref cases, "空读回 / 空目标不算",
            !Uia.DialogPathExact("", "C:\\out\\a.txt") && !Uia.DialogPathExact(null, null));

        // ④ 剪贴板字段校验（不碰真实剪贴板：关掉时连读都不读）
        string disabled = ExecuteClipboard("{\"action\":\"read\"}");
        Check(failures, ref cases, "剪贴板关闭时拒绝", disabled.IndexOf("\"ok\":false") >= 0);
        Check(failures, ref cases, "剪贴板关闭时不给内容", disabled.IndexOf("\"text\":") < 0);
        Check(failures, ref cases, "剪贴板关闭时给原因码", disabled.IndexOf("clipboard-disabled") >= 0);

        // ⑤ 回执字段名（宿主按名字取值）
        PixelDelta delta = new PixelDelta();
        delta.Changed = "changed";
        delta.Ratio = 0.25;
        delta.Stable = true;
        string fields = DeltaFields(delta);
        Check(failures, ref cases, "回执含 changed", fields.IndexOf("\"changed\":\"changed\"") >= 0);
        Check(failures, ref cases, "回执含 roiChangedRatio", fields.IndexOf("roiChangedRatio") >= 0);
        Check(failures, ref cases, "回执含 roiStable", fields.IndexOf("roiStable") >= 0);

        StringBuilder json = new StringBuilder();
        json.Append("{\"ok\":").Append(failures.Count == 0 ? "true" : "false")
            .Append(",\"cases\":").Append(cases.ToString(CultureInfo.InvariantCulture));
        if (failures.Count > 0)
        {
            json.Append(",\"failures\":[");
            for (int i = 0; i < failures.Count; i++)
            {
                if (i > 0) json.Append(",");
                json.Append(Program.JsonQuote(failures[i]));
            }
            json.Append("]");
        }
        json.Append("}");
        Console.WriteLine(json.ToString());
        return failures.Count == 0 ? 0 : 1;
    }
}
