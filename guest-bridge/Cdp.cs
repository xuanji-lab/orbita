// Orbita guest bridge —— 沙箱内 Edge 的 CDP 通道（桥版本 0.4.0 新增）。
//
// 0.6.0 起**一个会话一个实例**：CdpSession 是每个会话自己的 Edge（各自的 --user-data-dir 与
// --remote-debugging-port=0）。0.7.0 起执行者换成**该会话自己的 worker 子进程**（WorkerHost.cs）：
// 一个 worker 进程里只有一个 CdpSession，因而这里不再需要会话表 / 空闲回收——上来的是
// 「会话」这件事已经由「哪个 worker 进程」表达了，worker 被杀 = 它的 Edge 一起死。
// CdpSessions 因此只剩纯函数与常量：会话 id 安全化（两边必须逐字一致）、命令名白名单、
// 实例上限那句话、profile 目录的路径与删除。
//
// 为什么是「语义原子命令」而不是裸 CDP 转发：
//   ① CDP 是事件驱动的（导航完成是 Page.loadEventFired 事件，不是 navigate 的回执），
//      文件协议没有流，裸转发就得在 guest 里造一个可回放的事件缓冲；
//   ② 截图回执是内联 base64（实测 71KB 回执 / 5 帧到达），塞进 resp JSON 会把宿主侧的
//      JSON.parse 与 IPC 拖垮——所以 cdp-shot 写同名 .jpg 兄弟文件，与 screenshot 同款；
//   ③ 裸转发等于把「任意 CDP 命令」交给模型（Runtime.evaluate 只是其中一条）。
//   于是：一条命令内部 3~4 条 CDP 消息，只算一次文件往返。cdp-eval 不进工具面。
//
// 拓扑（2026-10-24 沙箱真机验过）：browser 级 WebSocket + Target.createTarget +
//   Target.attachToTarget{flatten:true}。一个 socket 管所有 target，事件也在这条上。
//
// 三个必须照做的坑（真机踩过，不做就是「握手 403 / 底层连接已关闭」）：
//   ① Proxy = null（HttpWebRequest 与 ClientWebSocket.Options 两处）：沙箱里的系统代理
//      会把 127.0.0.1 也送进代理，报错完全不像代理问题；
//   ② 不设 Origin：Chromium 校验 WS 握手的 Origin，ClientWebSocket 默认不发，保持默认；
//   ③ 跳过所有没有 id 的消息：Page.enable 之后事件会插在回复之间，「下一次读到的就是
//      回复」这个假设在开启任何 domain 之后立刻失效。
//
// 0.11.0 起**起 Edge 不留下被抢走的前台**（Foreground）：浏览车道与像素车道并行时，
//   会话 B 的 cdp-start 弹出 Edge 会抢走前台，而会话 A 正在用 SendInput 打字——那些字符
//   落进了 B 的网页（脏输入）。现在 cdp-start（含重启那条路）在回执之前把前台还给
//   起 Edge 之前的那个窗口，并在回执里给出 prevForeground / foregroundRestored。
//   真机实测与三条路的选择理由写在文件末尾的 Foreground 类头部。
//
// 0.12.0 起**浏览器不写死**：cdp-start 认一个可选的 `browser`（edge / chrome / brave /
// chromium / auto，或一条绝对路径），默认仍是 Edge——沙箱预装它，启动到 CDP 就绪实测
// 2152ms；Chrome 从宿主映射直跑要 3198ms，拷进沙箱本地盘能追平但每台沙箱多 3 秒。所以
// 「可配」是为了不把选择权焊死，不是为了换默认。找不到请求的那个就**回退 Edge 并在回执里
// 说清**（browserFallbackFrom），绝不静默当成请求的浏览器成功。
// 探测顺序与理由见 BrowserChoice / ResolveBrowser。
//
// 编译约束不变：csc v4.0.30319 = C# 5（禁字符串插值 / ?. / out var / using 声明 / 枚举）。
// 全程同步 .Wait(ms)：桥本来就是 while(true) 轮询循环，铺 async 状态机没有收益。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

/**
 * 一次「用哪个浏览器」的解析结果（纯数据：自测直接断言字段，不碰进程、不碰真实文件）。
 *
 * 为什么把「请求」与「实际」分成两个字段：宿主下发的是**用户的选择**，而沙箱里未必装着它。
 * 只回实际用的那个，宿主就没法解释「我配了 Chrome，为什么回执里是 Edge」；只回请求值，
 * 又会让模型以为它真的在 Chrome 里点（于是排查全跑偏）。两个都回，加上 FallbackFrom，
 * 一句话就能说清这次到底跑的是谁。
 */
internal sealed class BrowserChoice
{
    /** 规范化后的请求值：edge / chrome / brave / chromium / auto，或一条绝对路径 */
    internal string Requested;
    /** 实际用的名字：edge / chrome / brave / chromium / custom；null = 一个都没找到 */
    internal string Name;
    /** 实际 exe 的绝对路径；null = 一个都没找到 */
    internal string Path;
    /** 回显给人 / 模型看的名字：Edge / Chrome / Brave / Chromium，自定义路径用它自己的文件名 */
    internal string Label;
    /** 请求的浏览器没找到、回退到别的时 = 请求的名字（如 "chrome"）；没回退 = null */
    internal string FallbackFrom;
    /** 找不到时给人看的一句话（点名找过哪些路径）；找到了 = null */
    internal string MissingNote;
}

internal sealed class CdpSession
{
    // ── 沙箱内的固定落点 ──────────────────────────────────────────────────────
    // 这些路径**不是**「宿主的浏览器路径」：沙箱是独立 VM，只有装进 / 映射进 VM 的东西才可见。
    // Edge 是镜像预装的，所以这里是它的默认位置；Chrome / Brave / Chromium 只在用户自己
    // 映射进来之后才存在（设置 › 电脑使用 › 沙箱浏览器）。
    private const string EdgePathX86 = @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
    private const string EdgePathX64 = @"C:\Program Files\Microsoft\Edge\Application\msedge.exe";
    private const string ChromePathX64 = @"C:\Program Files\Google\Chrome\Application\chrome.exe";
    private const string ChromePathX86 = @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe";
    private const string BravePathX64 = @"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe";
    private const string BravePathX86 = @"C:\Program Files (x86)\BraveSoftware\Brave-Browser\Application\brave.exe";
    private const string ChromiumPathX64 = @"C:\Program Files\Chromium\Application\chrome.exe";
    private const string ChromiumPathX86 = @"C:\Program Files (x86)\Chromium\Application\chrome.exe";
    private const string ChromiumExePathX64 = @"C:\Program Files\Chromium\Application\chromium.exe";
    private const string ChromiumExePathX86 = @"C:\Program Files (x86)\Chromium\Application\chromium.exe";
    private const string UploadRoot = @"C:\orbita-out\upload";
    private const string DownloadRoot = @"C:\orbita-out\downloads";

    /** 起 Edge 到 CDP 可用的上限。真机实测 2555ms 就绪；给冷启动 / 首启解压留余量 */
    private const int LaunchTimeoutMs = 25000;
    /** 单条 CDP 消息的默认等待 */
    private const int DefaultTimeoutMs = 10000;
    /** 导航默认等待（页内资源多的站点要更久） */
    private const int NavTimeoutMs = 20000;
    /**
     * `Page.navigate` **自己**等回执的上限。与 NavTimeoutMs（等页面加载）分开：
     * navigate 正常是立刻回的，等满 20s 只发生在浏览器卡死时，而“卡死”的处置是判死重启，
     * 不是继续等——12s + 重启/验过（约 10s）仍在 worker 的 40s 杀线内。
     * 真机 2026-10-25：不可路由地址的一次导航用 20s 拿不到回执，再重试 12.9s，
     * 加起来 34s 把预算吃光，重启那条路根本没跑到。
     */
    private const int PageNavigateTimeoutMs = 12000;
    /**
     * 错误页正文里原因码的等待窗口（另见 WaitForErrorCode）。为什么是 2s：
     * 错误页的 DOM 是本地资源，正常一两帧就好；超过 2s 说明这页不会渲染正文了，
     * 继续等就是在把「省下的 20 秒」还回去。每 300ms 一轮 = 最多 7 次读正文。
     */
    private const int ErrorCodeWaitMs = 2000;
    private const int ErrorCodePollMs = 300;
    /**
     * 导航分段日志的两条打印线（只影响日志，不影响任何等待）：任一段 ≥ 200ms 或整条 ≥ 500ms
     * 才打一行。快导航（真机上 ~340ms 的那条）一行都不留。
     */
    private const int NavTraceSegmentMs = 200;
    private const int NavTraceTotalMs = 500;
    /** 错误页的诊断日志只打这么多字（一整行日志，读的时候不用翻页） */
    private const int ErrorPageLogChars = 120;
    /** 错误文案里回显 URL 的上限：data: / 长查询串会把一句话撑成一屏（真机见过几百字符） */
    private const int NavUrlInMessageMax = 80;
    /** 截图默认上限宽度（长边），与像素截图同值 */
    private const int ShotMaxWidth = 1280;

    // ── 连接层重试的预算（真机 2026-10-25：一条导航超时之后，紧接着的下一条必失败一次）────

    /**
     * 一条命令里「丢弃 session → 重连 → 重发」的上限（不含重启 Edge 之后那一次）。
     * 2 是被观测到的故障形状决定的：现场只需要一次重连就能自愈，第二次留给「重连撞上
     * 半死的渲染器」那种更坏的现场。再多就只是在同一个坏状态上反复出拳。
     */
    private const int MaxChannelRetries = 2;

    /**
     * 单条命令的连接层总预算。
     *
     * worker 的杀线是 CommandTimeoutMs = 40000（见 WorkerHost.cs），它从主桥把 req 写进
     * 命令目录的那一刻开始算；被杀掉之后连回执都写不出去，模型只会看到一句笼统的
     * 「没有响应」。所以这里 34s 收手，留 6s 给「挑 target / 写回执 / 映射目录同步抖动」。
     * 宿主那条线是 70s（COMPUTER_USE_CDP_TIMEOUT_MS），远在 40s 之外，不用管。
     */
    private const int ChannelBudgetMs = 34000;

    /** 余下不足这么多就不再重连：一次「重连 + attach + 重发」至少要这么久 */
    private const int MinRetryRoomMs = 6000;

    /** 重启 Edge（杀进程树 + 冷启动 + attach）至少要先有这么多余量，否则宁可回错也别撞杀线 */
    private const int RestartRoomMs = 18000;
    /** extract / observe 正文单次上限（resp 是整读整写的文件，超了宿主吃不下） */
    private const int TextLimit = 20000;

    // ── 会话状态：**一个实例一个会话**（v1.5-1 起；一个 worker 进程只有它）────────────────
    /** 安全化之后的会话键（等于 profile 目录名）。诊断日志与回执里的 session 字段都用它 */
    internal readonly string Key;
    /** 这个会话的 profile 目录（guest 绝对路径，C:\orbita-browser\sessions\<Key>） */
    private readonly string _profileDir;
    private ClientWebSocket _ws;
    /** CDP 的 flatten sessionId（不是我们的会话键；同名不同物，别混） */
    private string _sessionId = "";
    private string _targetId = "";
    private int _port = 0;
    private string _product = "";
    private Process _edge;
    private int _nextId = 0;
    private bool _connecting = false;
    /**
     * iframe target → 它在**这条连接**上的 flatten sessionId（遮罩车道用）。
     * 同一张截图会重复用到同一批 iframe（滚动一屏再拍一次很常见），每次重 attach 会
     * 在浏览器里堆一堆无人回收的 session。连接一断这些 id 就全废了——InvalidateSession 清空。
     */
    private readonly Dictionary<string, string> _iframeSessions = new Dictionary<string, string>();

    // ── 连接层自愈的状态（每条命令在 Execute 里重置）──────────────────────────────
    /** 本条命令的连接层重试截止时刻（超过就不再重连 / 重启） */
    private DateTime _channelDeadline = DateTime.MaxValue;
    /** 本条命令已经「丢弃 session → 重连」几次 */
    private int _channelRetries = 0;
    /** 本条命令是否已经重启过这个会话的 Edge（只重启一次，免得无限杀进程） */
    private bool _edgeRestarted = false;
    /**
     * 被判定为「自己坏了」的 target（Page.enable / Page.navigate 在它上面超时、
     * 方法不在它上面、或者它就是刚超时的那一条）。**跨命令保留**：真机上一条导航超时之后，
     * 下一条命令会“很自然地”又挑回同一个卡死的标签页（`_targetId` 还指着它），于是再白输一次。
     * 所以这个标记不能随命令清零：它要么等 Edge 重启，要么等模型显式切换标签页。
     */
    private string _deadTargetId = "";
    /** 上次启动用的参数（重启 Edge 时照原样再来一遍：headless 与固定端口都别丢） */
    private bool _headless = false;
    private int _launchPort = 0;
    /**
     * 本次起 Edge 的前台守卫（null = headless，没有新窗口）。
     * **每条命令重置**：Launch 里重新快照，FinishForeground 里给出判定。
     */
    private ForegroundStats _foreground;
    /** 起 Edge 之前的前台窗口（0 = 当时沙箱里没有前台窗口） */
    private long _foregroundPrev;

    // ── 浏览器选择（0.12.0：cdp-start 的 browser 字段）────────────────────────────
    /** 宿主下发的原始请求值（重启浏览器时照原样再解析一遍）；null = 没给 */
    private string _browserRequested;
    /** 本次实际用哪个浏览器（Launch 里解析；还没起过 = null） */
    private BrowserChoice _browserChoice;

    // ── PR5：JS 对话框 / 自动附着 / 下载完成事件（都是连接内状态，CloseSocket 清空）────────
    /** 是否自动处理 JS 对话框（缺省 true：不处理就会把页面卡死） */
    private bool _autoDialog = true;
    /** 当前是否有一个已打开、尚未处理的对话框 */
    private bool _dialogOpen = false;
    /** 这个待处理对话框属于哪个 flatten session（popup 的对话框要回到它自己的 session 上处理） */
    private string _dialogSessionId = "";
    /** 最近一次见到的对话框（类型 / 消息摘录 / 处理动作 / 是否已处理） */
    private string _lastDialogType = "";
    private string _lastDialogMessage = "";
    private string _lastDialogAction = "";
    private bool _lastDialogHandled = false;
    /** 每见一次对话框 +1：命令回执据此判断「这条命令路上弹过框」 */
    private int _dialogSerial = 0;
    /** 正在处理对话框（防止处理过程中又收到事件造成重入） */
    private bool _handlingDialog = false;
    /** 本条命令开始时的对话框序号：回执只报“这条命令路上”弹过的框 */
    private int _dialogStartSerial = 0;
    /** 这条命令期间是否允许自动处理（Dialog 命令会临时关掉，先看清再按模型说的做） */
    private bool _allowAutoThisCall = true;
    /** Target.setAutoAttach 这连接上是否已经设过 */
    private bool _autoAttachSet = false;
    /** popup target → 它在连接上的 flatten sessionId（只用于诊断 / 续跑） */
    private readonly Dictionary<string, string> _popupSessions = new Dictionary<string, string>();
    /** 收件箱：Inline 调用期间收到的、不属于自己的消息（外层命令的回执 / 事件） */
    private readonly List<string> _queuedMessages = new List<string>();
    /** 是否见过下载事件（见过就必须等 completed，不能拿「文件出现」冒充完成） */
    private bool _sawDownloadEvent = false;
    /** 已完成的下载文件名（按事件顺序；同一批下载可能多个） */
    private readonly List<string> _completedDownloads = new List<string>();
    /** completed 事件计数（Download 循环靠它判断「等到完成」而不是「文件出现」） */
    private int _downloadCompletedTicks = 0;
    /** 下载被取消（canceled 事件） */
    private bool _downloadCanceled = false;
    /** download guid → 页面建议的文件名 */
    private readonly Dictionary<string, string> _downloadNames = new Dictionary<string, string>();

    public CdpSession(string key)
    {
        Key = key;
        _profileDir = CdpSessions.ProfileDir(key);
    }

    // ── 入口：worker（或没有 worker 时的临时实例）按命令分派 ─────────────────────

    internal string Execute(string command, string raw, string baseName, string cmdDir)
    {
        // 重试预算与计数**每条命令重置**：一条命令最多烧掉 ChannelBudgetMs，不跨命令累积
        //（“哪个 target 死了”不重置：那是跨越命令的事实，见 _deadTargetId）
        _channelDeadline = DateTime.UtcNow.AddMilliseconds(ChannelBudgetMs);
        _channelRetries = 0;
        _edgeRestarted = false;
        // 每条命令重新允许自动处理对话框（cdp-dialog 自己会在内部临时关掉）
        _allowAutoThisCall = true;
        _dialogStartSerial = _dialogSerial;
        try
        {
            if (command == "cdp-start") return Start(raw);
            if (command == "cdp-status") return Status();
            if (command == "cdp-nav") return Nav(raw);
            if (command == "cdp-observe") return Observe(raw);
            if (command == "cdp-click") return Click(raw);
            if (command == "cdp-type") return TypeText(raw);
            if (command == "cdp-extract") return ExtractText(raw);
            if (command == "cdp-value") return ReadValue(raw);
            if (command == "cdp-wait") return WaitFor(raw);
            if (command == "cdp-shot") return Shot(raw, baseName, cmdDir);
            if (command == "cdp-upload") return Upload(raw);
            if (command == "cdp-download") return Download(raw);
            if (command == "cdp-tabs") return Tabs(raw);
            // ── PR5 ─────────────────────────────────────────────────────────
            if (command == "cdp-key") return PressKey(raw);
            if (command == "cdp-reload") return Reload(raw);
            if (command == "cdp-scroll") return Scroll(raw);
            if (command == "cdp-select") return SelectOption(raw);
            if (command == "cdp-dialog") return Dialog(raw);
            if (command == "cdp-pdf") return PrintPdf(raw);
            return Fail("未知的 CDP 命令：" + command);
        }
        catch (DialogPendingException)
        {
            return DialogPendingFail(command);
        }
        catch (Exception ex)
        {
            // **任何失败都不能弄死桥**：回一句人话，命令循环继续。模型看不见 UI，
            // 所以错误里要带「下一步」——CDP 不可用时提示可以退回像素工具。
            Program.Log("CDP " + command + " 失败：" + ex.Message);
            return Fail(Describe(command, ex.Message));
        }
    }

    /**
     * 手动模式下还有未处理对话框时，哪些路径会让页面 JS 一直挂着：返回 true 的命令当场回
     * 可恢复错误（保留 `_sessionId`，不白等超时、不把 session 作废）。`cdp-dialog` / `cdp-tabs`
     * 不走这里（它们要么处理对话框，要么先只读列标签页 / 单独判 pending）。
     */
    private bool PendingDialogBlocksSession(string sessionId)
    {
        return DialogBlocksSession(_dialogOpen, _autoDialog, _allowAutoThisCall, _dialogSessionId, sessionId);
    }

    /** 纯判定（--selftest-cdp 直接验）：只有手动待处理且属于当前 session 才挡。 */
    internal static bool DialogBlocksSession(bool dialogOpen, bool autoDialog, bool allowAuto,
        string dialogSessionId, string sessionId)
    {
        if (!dialogOpen) return false;
        if (autoDialog && allowAuto) return false;
        if (sessionId == null || sessionId.Length == 0) return false; // browser 级命令永远不挡
        if (dialogSessionId != null && dialogSessionId.Length > 0
            && !string.Equals(sessionId, dialogSessionId, StringComparison.Ordinal)) return false;
        return true;
    }

    /**
     * 哪些 session 级 CDP 方法在 pending dialog 时会被 renderer 卡住。**纯函数**（--selftest-cdp）。
     * `Page.enable` / `bringToFront` / `handleJavaScriptDialog` 与 browser 级 Target/Browser 永远放行：
     * 否则重连后的 `Target.attachToTarget` 会被附带的 `Target.attachedToTarget` 事件短路成空回执——
     * 真机 D11 的 `Target.attachToTarget 没有回 sessionId` 就是这么来的。
     */
    internal static bool IsDialogBlockedMethod(string method)
    {
        if (method == null || method.Length == 0) return false;
        if (method == "Page.enable" || method == "Page.bringToFront" || method == "Page.handleJavaScriptDialog") return false;
        if (method.StartsWith("Target.", StringComparison.Ordinal)) return false;
        if (method.StartsWith("Browser.", StringComparison.Ordinal)) return false;
        return true;
    }

    /** 结构化、可恢复的 dialog-pending 回执（宿主按 errorCode / recoverable / dialog 透传）。 */
    private string DialogPendingFail(string action)
    {
        JObj d = new JObj().Str("type", _lastDialogType).Str("message", _lastDialogMessage)
            .Str("action", _lastDialogAction).Bool("handled", false);
        return new JObj().Bool("ok", false)
            .Str("errorCode", "dialog-pending")
            .Bool("recoverable", true)
            .Str("error", "当前标签页还有一个未处理的 JS 对话框（" + _lastDialogType
                + "）：先 cdp-dialog accept / dismiss 处理它，再执行 " + action
                + "；当前会话与标签页保持不变")
            .Raw("dialog", d.ToString()).ToString();
    }

    /** 把底层异常翻成模型能照着做的句子（裸异常名对模型没有信息量） */
    private string Describe(string command, string message)
    {
        if (message != null && message.IndexOf("没有在运行", StringComparison.Ordinal) >= 0) return message;
        return "沙箱里的浏览器命令 " + command + " 失败：" + message;
    }

    // ── cdp-start ────────────────────────────────────────────────────────────────

    /**
     * 等 CDP 连接就绪的期限与节奏。
     *
     * **必须重试**：超时杀掉 worker 之后重开同一个会话时，profile 里可能还留着上一只 Edge 的
     * DevToolsActivePort（ClearStalePortFile 会先删它，但删不掉 / Edge 自己写一半都可能留下旧端口），
     * 于是第一条命令去连一个死端口，.NET 只回一句「Unable to connect to the remote server」
     * ——模型看不懂也修不了（2026-10-25 真机就这么挂在超时之后的自愈路上）。
     * 这种「端口还没就绪」的阶段在 guest 内轮询掉，别把异常扔给模型。
     * 8s 与 LaunchTimeoutMs 加起来仍在主桥的 40s 命令线之下。
     */
    private const int ConnectRetryMs = 8000;
    private const int ConnectRetryIntervalMs = 400;

    private string Start(string raw)
    {
        bool headless = Program.ExtractBool(raw, "headless");
        int port = ReadInt(raw, "port", 0, 0, 65535);
        string url = Program.ExtractJsonString(raw, "url");
        // 浏览器选择：缺省 / 不认识都按 Edge（理由见 ResolveBrowser）。存原始值而不是解析结果：
        // 重启浏览器时还要再解析一次（用户可能在这中间把 Chrome 映射进来了）
        string browser = Program.ExtractJsonString(raw, "browser");
        if (browser != null && browser.Trim().Length > 0) _browserRequested = browser.Trim();

        if (IsAlive())
        {
            // 幂等：已经在跑就直接回现状；带 url 就当作一次导航
            if (url != null && url.Trim().Length > 0) return Nav(raw);
            return OkWithStatus(true);
        }

        // 记下来：这条重试路径上如果连续失败要重启 Edge，得照原样再起一遍
        _headless = headless;
        _launchPort = port;
        _deadTargetId = ""; // 新的一只 Edge，旧的 target id 全都作废
        ResetDialogState();
        Launch(headless, port, LaunchTimeoutMs);
        try
        {
            ConnectAndAttachWithRetry();
        }
        catch
        {
            // 连不上就把我们刚起的进程收掉，别留一个「起了但没用」的 Edge
            KillOurEdge();
            throw;
        }
        // 回执之前把前台还回去**并验过**（连 Edge 那段时间也可能再被抢一次）
        FinishForeground("cdp-start", Foreground.SettleBudgetMs);
        if (url != null && url.Trim().Length > 0) return Nav(raw);
        // 这条路上我们**刚起了**一只 Edge：alreadyRunning 必须是 false。旧代码在这里也写死 true，
        // 于是「全新启动」与「已经在跑」在回执里长得一模一样——而前台字段（foregroundStolen 等）
        // 要靠它区分「这次有没有新窗口、有没有抢过前台」。
        return OkWithStatus(false);
    }

    /**
     * 回执之前的前台收尾：在预算内等到「连续几轮前台都 == prev」，并把结果记在 _foreground 上。
     *
     * 为什么不把浏览器失败当成命令失败：Edge 确实起来了，前台没还回去是另一个会话的输入安全问题
     * （像素车道）。把 cdp-start 判成失败会让宿主/模型去重试一个已经可用的浏览器，
     * 还可能把模型推向像素车道——而那正是被污染的那条。所以回执里 **foregroundRestored:false +
     * foregroundError** 明说，日志里也留一行，绝不写成 true。
     */
    private void FinishForeground(string where, int budgetMs)
    {
        if (_foreground == null) return; // headless：没有新窗口
        if (_foregroundPrev == 0)
        {
            _foreground.Restored = true; // 没有可还原的对象（沙箱刚登录时就是 0）
            Program.Log("CDP " + where + "：起 " + BrowserLabel() + " 之前沙箱里没有前台窗口，无需还原（起之后的前台 hwnd "
                + _foreground.Final + "）");
            return;
        }
        bool restored = Foreground.SettleInGuest(_foreground, budgetMs);
        _foreground.Restored = restored;
        if (restored)
        {
            if (_foreground.Steals > 0)
            {
                // 「已派发未验证」那一半：发生过抢占 → 中间有一个窗口期，那一刻的像素输入可能落进新窗口。
                // 只记这一行与回执字段，**不改**像素命令的回执语义（那是另一个 PR）。
                // 窗口期 = 上一次采样（15ms 前）到这里被抢回来：我们只能看到「检测到 → 抢回」这一段，
                // 真正的起点在两次采样之间，所以报**上界**（采样间隔 + 检测到抢回的反应时间），
                // 而不是报一个看起来很精确的 0ms。
                long windowUpperMs = _foreground.WindowMs() + Foreground.PollMs;
                Program.Log("CDP " + where + " 曾短暂抢走前台 " + _foreground.Steals + " 次（起之前 hwnd "
                    + _foregroundPrev + "，已还原；前台离开它不超过 " + windowUpperMs + "ms"
                    + "，即一个采样间隔 " + Foreground.PollMs + "ms 内被发现）："
                    + "那段时间的像素输入（computer_type / computer_click）可能落进了新窗口（已派发未验证）");
            }
            else
            {
                Program.Log("CDP " + where + " 没有抢前台（起之前 hwnd " + _foregroundPrev + " 一直是前台）");
            }
            return;
        }
        Program.Log("CDP " + where + " 前台**没有还回去**：起之前 hwnd " + _foregroundPrev + "，现在 hwnd "
            + _foreground.Final + "（置前尝试 " + _foreground.Raises + " 次，失败 " + _foreground.RaiseFailures
            + " 次）——像素输入可能落在 " + BrowserLabel() + " 上");
    }

    /** portWaitMs 是等 DevToolsActivePort 的上限（重启 Edge 时会按剩余预算压低它） */
    private void Launch(bool headless, int port, int portWaitMs)
    {
        // 测试缝：在宿主上跑 bridge.test.mjs 时绝不能去 Process.Start msedge.exe
        //（那是用户真实的浏览器）。生产不带 --no-browser。
        if (Program.BrowserDisabled)
            throw new Exception("测试模式（--no-browser）：不在这个进程里启动浏览器。"
                + "真机请用 sandbox_navigate；如不能起 CDP，改用 computer_screenshot / computer_click 像素工具");
        // 解析「这次到底起谁」：请求的那个没装就回退 Edge，一个都没找到才报错
        BrowserChoice choice = ResolveBrowser(_browserRequested, new Func<string, bool>(File.Exists));
        if (choice.Path == null)
        {
            // 先写进状态：回执 / 日志里都要能看到「试过哪些」
            _browserChoice = choice;
            throw new Exception(choice.MissingNote
                + "CDP 通道在这个沙箱里用不了：请改用 computer_screenshot / computer_click 像素工具操作网页");
        }
        _browserChoice = choice;
        if (choice.FallbackFrom != null)
        {
            // 绝不静默回退：用户在设置里选了 Chrome，回执与日志都得说「这次其实用的 Edge」
            Program.Log("CDP 回退：请求的 " + DisplayName(choice.FallbackFrom) + " 在沙箱里没找到，本次用 "
                + choice.Label + "（" + choice.Path + "）");
        }
        string exe = choice.Path;
        try
        {
            Directory.CreateDirectory(_profileDir);
        }
        catch (Exception ex)
        {
            // profile 目录建不起来 = 这个会话的浏览器必定起不来，说清楚是哪条路、下一步做什么
            throw new Exception("沙箱里的浏览器 profile 目录建不起来：" + _profileDir + "（" + ex.Message + "）。"
                + "这个会话的浏览器用不了：先 cdp-stop 这个会话，再 sandbox_navigate 重试；连续失败就改用 computer_screenshot 像素工具");
        }
        string args = BuildArgs(port, headless, false);
        // 起 Edge 之前记下前台窗口：新 Edge 的窗口会把它抢走（真机 +326ms 与 +740ms 各一次），
        // 而另一个会话可能正用 SendInput 打字。headless 不建窗口，不必付这份开销。
        if (!headless)
        {
            _foregroundPrev = Foreground.Current();
            _foreground = new ForegroundStats();
            _foreground.Prev = _foregroundPrev;
            _foreground.Final = _foregroundPrev;
        }
        else
        {
            _foregroundPrev = 0;
            _foreground = null;
        }
        // 开场之前先清掉**上一只 Edge 留下的端口文件**：超时杀 worker 只杀进程树（不删 profile，
        // 免得把登录态一起扔了），而 DevToolsActivePort 会活下来。留着它的后果：新 Edge 刚起来、
        // WaitForPortFile 一进循环就看见「文件已存在」立刻回 true，然后把**旧端口**当成本次端口，
        // 之后去连一个死 socket——真机 2026-10-25 的「cdp-start 失败：Unable to connect to the remote server」。
        ClearStalePortFile(_profileDir);
        Program.Log("CDP 启动 " + choice.Label + "：" + exe + " " + args);
        _edge = Process.Start(new ProcessStartInfo(exe, args));
        if (_edge == null) throw new Exception("启动 " + choice.Label + " 失败（进程没有起来）");

        // 首启偶尔会因为沙箱里嵌套的 Chromium sandbox 冲突秒退：重试一次。
        // **只有 WSB 允许带 --no-sandbox**（它本身就是一台 VM）；L2b（isolation-session）跑在用户
        // 自己的 Windows 上，拆掉 Chromium 沙箱等于把宿主上的一层隔离也拆了，所以它只做一次
        // 不带 --no-sandbox 的普通重试；旧启动脚本未声明后端同样按安全默认禁止。
        if (!WaitForPortFile(8000))
        {
            if (_edge.HasExited || !PortFileReady())
            {
                bool noSandbox = AllowNoSandboxRetry;
                Program.Log(noSandbox
                    ? "CDP 首启未就绪，带 --no-sandbox 重试一次"
                    : "CDP 首启未就绪，不带 --no-sandbox 重试一次（后端："
                        + (Program.Backend.Length > 0 ? Program.Backend : "未声明") + "）");
                KillOurEdge();
                _edge = Process.Start(new ProcessStartInfo(exe, BuildArgs(port, headless, noSandbox)));
                if (_edge == null) throw new Exception("启动 " + choice.Label + " 失败（重试也没有起来）");
            }
        }

        if (portWaitMs < 3000) portWaitMs = 3000;
        string content = ReadPortFile(portWaitMs);
        if (content.Length == 0)
        {
            throw new Exception(
                choice.Label + " 进程起来了，但 " + portWaitMs / 1000 + " 秒内没有打开调试端口（"
                + Path.Combine(_profileDir, "DevToolsActivePort") + " 没出现）。"
                + BackendRetryHint()
                + "可以再试一次 sandbox_navigate；连续失败就改用 computer_screenshot / computer_click 像素工具");
        }
        string[] lines = content.Replace("\r", "").Split('\n');
        string portText = lines.Length > 0 ? lines[0].Trim() : "";
        int parsed = ParsePortFileContent(content);
        if (parsed <= 0)
            throw new Exception("DevToolsActivePort 的首行不是端口号（读到「" + portText + "」）——这个 "
                + choice.Label + " 版本的端口文件格式不同");
        _port = parsed;
        Program.Log("CDP 端口 " + _port + "（来自 DevToolsActivePort）");
    }

    /**
     * 端口文件正文 → 端口（首行）。不能解析回 0。**纯函数**：自测在宿主上直接验它，不碰 Edge。
     * 格式固定是「端口\n/devtools/browser/<id>」。
     */
    internal static int ParsePortFileContent(string content)
    {
        if (content == null) return 0;
        string[] lines = content.Replace("\r", "").Split('\n');
        string portText = lines.Length > 0 ? lines[0].Trim() : "";
        int port;
        if (!int.TryParse(portText, out port) || port <= 0 || port > 65535) return 0;
        return port;
    }

    /**
     * 起 Edge **之前**删掉旧的 DevToolsActivePort。返回 true = 现在可以放心起了（文件不在）。
     *
     * 为什么不能只靠「新 Edge 会重写它」：写是晚于我们读的。旧文件在场时，新 Edge 刚被拉起、
     * 还没监听，等待循环却已经把旧端口交回去了。**删不掉不算失败**（记日志，继续起）——
     * 后面的连接重试与重读端口文件是第二道防线。
     */
    internal static bool ClearStalePortFile(string profileDir)
    {
        string path = Path.Combine(profileDir, "DevToolsActivePort");
        try
        {
            if (!File.Exists(path)) return true;
            File.Delete(path);
            if (File.Exists(path))
            {
                Program.Log("旧的 DevToolsActivePort 删不掉（还在）：" + path);
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            Program.Log("删除旧的 DevToolsActivePort 失败（" + path + "）：" + ex.Message);
            return false;
        }
    }

    /**
     * 首启未就绪时能不能带 `--no-sandbox` 重试。**纯函数**：自测在宿主上直接验它，不碰 Edge。
     * 只有 WSB（它本身就是一台 VM）允许；`isolation`（L2b 跑在用户自己的内核上）与未声明
     * 后端（旧启动脚本）都不允许。
     */
    internal static bool ShouldRetryWithNoSandbox(string backend)
    {
        return string.Equals(backend, "wsb", StringComparison.OrdinalIgnoreCase);
    }

    /** 这只桥现在允不允许 no-sandbox 重试（读 Program.Backend，进程级参数） */
    internal static bool AllowNoSandboxRetry
    {
        get { return ShouldRetryWithNoSandbox(Program.Backend); }
    }

    /** 端口一直不出现时，按后端补一句「为什么没有再用 no-sandbox / 下一步能做什么」 */
    private static string BackendRetryHint()
    {
        if (string.Equals(Program.Backend, "wsb", StringComparison.OrdinalIgnoreCase)) return "";
        if (string.Equals(Program.Backend, "isolation", StringComparison.OrdinalIgnoreCase))
        {
            return "已在不带 --no-sandbox 的情况下重试过一次——L2b 后端运行在你自己的 Windows 上，"
                + "不能为了拉起浏览器拆掉它的沙箱。建议在设置 › 电脑使用 › 隔离后端里切回 Windows 沙箱档（L2）再试。";
        }
        return "已在不带 --no-sandbox 的情况下重试过一次——启动参数没有声明后端，按安全默认不再带 "
            + "--no-sandbox（旧启动脚本请补上 --backend=wsb 或 --backend=isolation）。";
    }

    private string BuildArgs(int port, bool headless, bool noSandbox)
    {
        StringBuilder a = new StringBuilder();
        a.Append("--remote-debugging-port=").Append(port).Append(" ");
        a.Append("--user-data-dir=\"").Append(_profileDir).Append("\" ");
        a.Append("--no-first-run --no-default-browser-check ");
        a.Append("--disable-sync --disable-background-networking --disable-component-update ");
        // 这三条是 Edge 专用的首启体验开关（欢迎页 / 侧栏 / 首次运行向导）：对 Chrome / Brave /
        // Chromium 是未知 feature，Chromium 只打一行 warning、行为不受影响，所以不按浏览器分叉。
        a.Append("--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2,msEdgeWelcomePage ");
        a.Append("--disable-gpu ");
        a.Append("--window-size=1366,900 ");
        // 0.11.0 起这只浏览器的窗口**故意不再占前台**（cdp-start 会把前台还给先前台窗口）。
        // Chromium 对被遮住 / 非前台的窗口会降频：定时器变 1Hz、renderer 被标记为 backgrounded。
        // 那会让 cdp-wait 的 readyState 轮询、页面动画与「加载完成」判定变慢，看起来像“卡死”。
        // 这三个开关就是自动化工具（Puppeteer / Playwright）为同一件事加的，这里跟着加。
        a.Append("--disable-background-timer-throttling --disable-renderer-backgrounding ");
        a.Append("--disable-backgrounding-occluded-windows ");
        if (headless) a.Append("--headless=new ");
        if (noSandbox) a.Append("--no-sandbox ");
        a.Append("about:blank");
        return a.ToString();
    }

    /** 自测用：BuildArgs 吃实例字段（profile 目录），宿主上用一个临时会话实例就能验参数 */
    internal string BuildArgsForTest(int port, bool headless, bool noSandbox)
    {
        return BuildArgs(port, headless, noSandbox);
    }

    // ── 浏览器探测（0.12.0）──────────────────────────────────────────────────────────────

    /**
     * 请求值规范化。**宽进**：手改 enum 成大写的 `Chrome` / 末尾带空格都认；
     * 不认识的字符串落回 edge——一个拼错的字符串不该把整条 CDP 通道挡死（宿主解析层
     * 也做同样的事并留一行日志，这里是第二道）。
     * 绝对路径原样保留（自定义路径的后门：不提供 UI，但允许手改 settings.json）。
     */
    internal static string NormalizeBrowserRequest(string requested)
    {
        string want = requested == null ? "" : requested.Trim();
        if (want.Length == 0) return "edge";
        if (LooksLikePath(want)) return want;
        string lower = want.ToLowerInvariant();
        if (lower == "auto" || lower == "chrome" || lower == "brave" || lower == "chromium") return lower;
        return "edge";
    }

    /** 是不是一条 Windows 绝对路径（盘符或 UNC）。不用 Path.IsPathRooted：它对坏字符会抛 */
    internal static bool LooksLikePath(string value)
    {
        if (value == null) return false;
        string v = value.Trim();
        if (v.Length >= 3 && char.IsLetter(v[0]) && v[1] == ':' && (v[2] == '\\' || v[2] == '/')) return true;
        return v.Length >= 2 && v[0] == '\\' && v[1] == '\\';
    }

    /** 一个浏览器名字 → 沙箱里可能的落点（顺序就是探测顺序）。不认识的按 Edge。 */
    internal static string[] Candidates(string name)
    {
        if (name == "chrome")
            return new string[] { ChromePathX64, ChromePathX86 };
        if (name == "brave")
            return new string[] { BravePathX64, BravePathX86 };
        if (name == "chromium")
            return new string[] { ChromiumPathX64, ChromiumPathX86, ChromiumExePathX64, ChromiumExePathX86 };
        // Edge 先查 x86（真机上 Edge 就装在 Program Files (x86)），与改动前 EdgePath() 的顺序一致
        return new string[] { EdgePathX86, EdgePathX64 };
    }

    /** 实际用了谁 → 给人 / 模型看的名字 */
    internal static string DisplayName(string name)
    {
        if (name == null || name.Length == 0) return "浏览器";
        string lower = name.ToLowerInvariant();
        if (lower == "edge") return "Edge";
        if (lower == "chrome") return "Chrome";
        if (lower == "brave") return "Brave";
        if (lower == "chromium") return "Chromium";
        if (lower == "auto") return "自动选择的浏览器";
        return name; // 自定义路径：原样回显那条路径
    }

    /** 从 exe 路径反推浏览器名（自定义路径的 name：能给真名的就给，给不了就算 custom） */
    internal static string NameFromPath(string path)
    {
        string file = FileNameOf(path).ToLowerInvariant();
        if (file == "msedge.exe") return "edge";
        if (file == "chrome.exe") return "chrome";
        if (file == "brave.exe" || file == "brave-browser.exe") return "brave";
        if (file == "chromium.exe") return "chromium";
        return "custom";
    }

    /** 路径末段（反斜杠、正斜杠都认） */
    private static string FileNameOf(string path)
    {
        if (path == null) return "";
        string v = path.Trim();
        int cut = v.LastIndexOf('\\');
        int cut2 = v.LastIndexOf('/');
        if (cut2 > cut) cut = cut2;
        return cut >= 0 ? v.Substring(cut + 1) : v;
    }

    /**
     * 请求值 + 「文件存在吗」 → 这次到底起谁。**纯函数**：自测注入假的 exists，绝不碰真实文件。
     *
     * 规则（设置页 / 宿主文档同一份语义）：
     *   - 绝对路径且存在 → 用它（自定义路径后门）；
     *   - chrome / brave / chromium → 各自的常见落点，**没找到就回退 Edge**，并记下 FallbackFrom；
     *   - edge / 缺省 / 不认识 → Edge 的两条落点；
     *   - auto → 按 edge → chrome → brave → chromium 依次探，第一个存在的就用（不算回退：
     *     它本来就没指定是谁）；
     *   - 一个都没找到 → Path = null，MissingNote 点名找过哪些路径。
     *
     * 回退而不是报错：这类沙箱里绝大多数请求都是「想用 Chrome 但还没映射进来」，回退 Edge
     * 能让这一轮网页任务继续跑（Edge 的 CDP 能力与 Chrome 完全一样），同时回执把真相说清楚。
     */
    internal static BrowserChoice ResolveBrowser(string requested, Func<string, bool> exists)
    {
        if (exists == null) exists = new Func<string, bool>(File.Exists);
        string want = NormalizeBrowserRequest(requested);
        BrowserChoice choice = new BrowserChoice();
        choice.Requested = want;

        if (LooksLikePath(want))
        {
            if (exists(want))
            {
                choice.Name = NameFromPath(want);
                choice.Path = want;
                choice.Label = LabelFor(want, choice.Name);
                return choice;
            }
            // 自定义路径不存在：与「请求的浏览器没装」同一条处置——能回退就回退
            BrowserChoice fallback = FindFirst(Candidates("edge"), "edge", exists);
            if (fallback != null)
            {
                fallback.Requested = want;
                fallback.FallbackFrom = want;
                fallback.MissingNote = MissingNoteFor(want, new string[] { want }, true);
                return fallback;
            }
            choice.MissingNote = MissingNoteFor(want, new string[] { want }, false);
            return choice;
        }

        List<string> tried = new List<string>();
        if (want == "auto")
        {
            string[] order = new string[] { "edge", "chrome", "brave", "chromium" };
            for (int i = 0; i < order.Length; i++)
            {
                string[] candidates = Candidates(order[i]);
                for (int c = 0; c < candidates.Length; c++) tried.Add(candidates[c]);
                BrowserChoice hit = FindFirst(candidates, order[i], exists);
                if (hit != null)
                {
                    hit.Requested = want;
                    return hit;
                }
            }
            choice.MissingNote = MissingNoteFor(want, tried.ToArray(), false);
            return choice;
        }

        string[] primary = Candidates(want);
        for (int c = 0; c < primary.Length; c++) tried.Add(primary[c]);
        BrowserChoice found = FindFirst(primary, want, exists);
        if (found != null)
        {
            found.Requested = want;
            return found;
        }
        if (want != "edge")
        {
            string[] edgeCandidates = Candidates("edge");
            for (int c = 0; c < edgeCandidates.Length; c++) tried.Add(edgeCandidates[c]);
            BrowserChoice edge = FindFirst(edgeCandidates, "edge", exists);
            if (edge != null)
            {
                edge.Requested = want;
                edge.FallbackFrom = want;
                edge.MissingNote = MissingNoteFor(want, tried.ToArray(), true);
                return edge;
            }
        }
        choice.MissingNote = MissingNoteFor(want, tried.ToArray(), false);
        return choice;
    }

    /** 按顺序找第一个存在的落点；一个都没有 = null */
    private static BrowserChoice FindFirst(string[] candidates, string name, Func<string, bool> exists)
    {
        for (int i = 0; i < candidates.Length; i++)
        {
            if (!exists(candidates[i])) continue;
            BrowserChoice hit = new BrowserChoice();
            hit.Name = name;
            hit.Path = candidates[i];
            hit.Label = LabelFor(candidates[i], name);
            return hit;
        }
        return null;
    }

    /** 回显名：认识的给真名，自定义路径给文件名（"thorium.exe"） */
    private static string LabelFor(string path, string name)
    {
        if (name == "custom" || name == null)
        {
            string file = FileNameOf(path);
            return file.Length > 0 ? file : "自定义浏览器";
        }
        return DisplayName(name);
    }

    /**
     * 「一个都没找到」时的那句话。**要点名试过哪些路径**：用户按提示把 Chrome 映射进来时，
     * 需要知道该放到哪里；只说「没找到」会让他去猜。
     */
    private static string MissingNoteFor(string want, string[] tried, bool edgePresent)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("沙箱里没有找到 ").Append(DisplayName(want)).Append("（找过：");
        for (int i = 0; i < tried.Length; i++)
        {
            if (i > 0) sb.Append("；");
            sb.Append(tried[i]);
        }
        sb.Append("）。");
        if (want == "edge")
        {
            sb.Append("这个沙箱里没有可用的浏览器。");
            return sb.ToString();
        }
        if (edgePresent)
            sb.Append("沙箱默认只带 Edge，所以这次回退到 Edge：");
        else
            sb.Append("沙箱默认只带 Edge，而这次连 Edge 也没找到：");
        sb.Append("要用 ").Append(DisplayName(want))
            .Append(" 需要先把它映射（或拷贝）进沙箱，或者把「设置 › 电脑使用 › 沙箱浏览器」改回 Edge。");
        return sb.ToString();
    }

    /** 回执 / 日志里提当前浏览器用的名字（还没起过 = 浏览器） */
    private string BrowserLabel()
    {
        if (_browserChoice == null || _browserChoice.Label == null) return "浏览器";
        return _browserChoice.Label;
    }

    /**
     * 回执里的浏览器字段。**键名是宿主（cdp.ts）与模型侧的契约**，自测断言它们不漂：
     *   browser            实际用的名字（edge / chrome / brave / chromium / custom）
     *   browserPath        实际 exe 的 guest 绝对路径
     *   browserFallbackFrom 请求的浏览器没找到时的请求名（有它 = 这次是回退的结果）
     */
    internal static void AppendBrowserFields(JObj o, BrowserChoice choice)
    {
        if (choice == null) return;
        o.Str("browser", choice.Name == null ? "" : choice.Name);
        o.Str("browserPath", choice.Path == null ? "" : choice.Path);
        if (choice.FallbackFrom != null) o.Str("browserFallbackFrom", choice.FallbackFrom);
    }

    private bool PortFileReady()
    {
        try { return File.Exists(Path.Combine(_profileDir, "DevToolsActivePort")); }
        catch { return false; }
    }

    /** 等 DevToolsActivePort 出现（true = 出现）。进程秒退时提前返回 false。
     *  等待期间每 15ms 盯一次前台（见 Foreground）：Edge 窗口就是在这儿抢走前台的。 */
    private bool WaitForPortFile(int timeoutMs)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            WatchForeground();
            if (PortFileReady()) return true;
            if (_edge != null && _edge.HasExited) return false;
            Thread.Sleep(_foreground != null ? Foreground.PollMs : 200);
        }
        WatchForeground();
        return PortFileReady();
    }

    private string ReadPortFile(int timeoutMs)
    {
        string path = Path.Combine(_profileDir, "DevToolsActivePort");
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        string content = "";
        while (DateTime.UtcNow < deadline)
        {
            WatchForeground();
            try
            {
                if (File.Exists(path)) content = File.ReadAllText(path);
            }
            catch
            {
                // 端口文件可能正被 Edge 写一半，下一轮再读
            }
            if (content.Trim().Length > 0) return content;
            Thread.Sleep(_foreground != null ? Foreground.PollMs : 200);
        }
        return content;
    }

    /**
     * 启动等待期间的顺手采样：被抢就立刻抢回来。
     * 把它塞进等端口文件的循环里（而不是起一条后台线程）是因为那两段循环本来就占了启动的
     * 绝大部分时间（真机 ~2.5s），而多一条线程只为了每 15ms 看一眼不值得：线程的可见性、
     * 退出时机与异常都得管，收益只是覆盖 ConnectAndAttach 那一小段（那段由回执前的
     * FinishForeground 兜住）。
     */
    private void WatchForeground()
    {
        if (_foreground == null) return;
        Foreground.PollInGuest(_foregroundPrev, _foreground);
    }

    // ── 停一个会话（worker 收到 worker-stop / 被主桥杀掉之前调它）─────────────────

    /** 清连接、清状态、杀我们自己起的那个进程树。不删 profile 目录（那个由主桥在收尾时删） */
    internal void Shutdown()
    {
        CloseSocket();
        _sessionId = "";
        _targetId = "";
        _deadTargetId = "";
        _product = "";
        _port = 0;
        ResetDialogState();
        KillOurEdge();
    }

    /** 是否还在跑我们起的 Edge：worker 用它判断「启动失败不占着这个 worker」 */
    internal bool HasLiveProcess()
    {
        return _edge != null && !_edge.HasExited;
    }

    /**
     * 只杀 `_edge` 记录下来的那一条进程树。
     *
     * **绝不按镜像名杀**（沙箱里可能还有用户自己开的 Edge，宿主上更是别人的应用）。
     * /T 是必须的：msedge.exe 只是父进程，renderer / gpu 都是子进程，单杀父进程会留孤儿。
     */
    private void KillOurEdge()
    {
        Process edge = _edge;
        _edge = null;
        if (edge == null) return;
        int pid = 0;
        try { pid = edge.Id; } catch { pid = 0; }
        try { if (!edge.HasExited) edge.Kill(); } catch { }
        if (pid > 0) RunQuiet("taskkill.exe", "/PID " + pid + " /T /F");
    }

    private void RunQuiet(string file, string args)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(file, args);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process p = Process.Start(psi);
            if (p != null) p.WaitForExit(5000);
        }
        catch
        {
            // 杀不掉不是命令失败：调用方已经先把 ws / 状态清了
        }
    }

    /**
     * 丢掉 socket。**iframe 的 flatten session 一并作废**（它们属于这条连接）：清理放在这里
     * 而不是只放在 InvalidateSession，是因为 ReceiveMessage 超时会直接 CloseSocket。
     *
     * 已知残留（认领，不回收）：`cdp-tabs` 切到别的标签页后，旧标签页的 iframe 条目还留在
     * `_iframeSessions` 里——它们对这条连接仍然有效、只是再也不会用到（每条约几百字节）。
     * 复用同一个 targetId 时 stale 检测（Session with given id not found）会把它换掉。
     */
    private void CloseSocket()
    {
        ClientWebSocket ws = _ws;
        _ws = null;
        _iframeSessions.Clear();
        // popup 的 session / 收件箱 / 自动附着标记都绑在这条连接上：断开就全作废
        _popupSessions.Clear();
        _queuedMessages.Clear();
        _autoAttachSet = false;
        if (ws == null) return;
        try { ws.Dispose(); } catch { }
    }

    private bool IsAlive()
    {
        if (_edge == null || _edge.HasExited) return false;
        if (_ws != null && _ws.State == WebSocketState.Open) return true;
        // 进程在、socket 断了（Edge 自己重开过 target）：算活着，交给 EnsureConnection 重连
        return _port > 0;
    }

    // ── cdp-status ───────────────────────────────────────────────────────────────

    private string Status()
    {
        if (!IsAlive()) return NotRunningStatus();
        for (int attempt = 1; ; attempt++)
        {
            try
            {
                ConnectAndAttachWithRetry();
                string href = EvalString("location.href", 5000);
                string title = EvalString("document.title", 5000);
                List<TargetInfo> pages = PageTargets();
                JObj o = new JObj().Bool("ok", true).Str("session", Key).Bool("running", true).Num("port", _port)
                    .Str("product", _product).Str("url", href).Str("title", title)
                    .Num("active", ActiveIndex(pages)).Raw("tabs", TabsJson(pages));
                // 回执里也带上「这次跑的是谁」：配了 Chrome 却回退 Edge 时，cdp-status 是模型自查的那一眼
                AppendBrowserFields(o, _browserChoice);
                return o.ToString();
            }
            catch (DialogPendingException)
            {
                // 查询状态也不能把 session 作废：pending 对话框还挂着，先回可恢复错误。
                return DialogPendingFail("cdp-status");
            }
            catch (Exception ex)
            {
                // CDP 通道坏了不等于浏览器没了。旧行为在这里一律回 running:false，于是宿主看到
                // 「没在跑」而进程其实好好的（自相矛盾），「下一条命令能不能用」也没人处理。
                // 真机 2026-10-25 第二轮：导航超时之后 cdp-status 回 `running:true` + error
                //（Runtime.evaluate 5s 超时）—— 宿主看到它就分不清「上一条卡过」与「现在还卡着」。
                // 所以这里也走一次判死恢复，能把真状态拿回来就拿回来。
                if (attempt == 1 && IsChannelFailure(ex.Message))
                {
                    Program.Log("CDP cdp-status 通道失败（" + ex.Message + "），先尝试判死恢复");
                    if (EnsureHealthyChannel("cdp-status：" + ex.Message)) continue;
                }
                InvalidateSession();
                // 先确认真相：没等到的这段时间 Edge 也可能真的退了（那就是真的没在跑）
                if (!IsAlive()) return NotRunningStatus();
                JObj broken = new JObj().Bool("ok", true).Str("session", Key).Bool("running", true).Num("port", _port)
                    .Str("error", ex.Message)
                    .Str("hint", "浏览器进程还活着，但 CDP 通道刚断过一次（上一条命令超时 / 页面崩了）。"
                        + "下一条 sandbox_navigate 会自动重连；连续失败就改用 computer_screenshot / computer_click 像素工具");
                AppendBrowserFields(broken, _browserChoice);
                return broken.ToString();
            }
        }
    }

    private string NotRunningStatus()
    {
        return new JObj().Bool("ok", true).Str("session", Key).Bool("running", false).Num("port", _port)
            .Str("hint", "沙箱里的 " + BrowserLabel() + " 没有在运行，当前页面已重置。"
                + "sandbox_navigate 会自动把它拉起来并重新打开网址——重新 navigate 之前不要发选择器命令；"
                + "如果拉不起来，改用 computer_screenshot / computer_click 像素工具").ToString();
    }

    private string OkWithStatus(bool alreadyRunning)
    {
        JObj o = new JObj().Bool("ok", true).Str("session", Key).Num("port", _port).Str("product", _product)
            .Bool("alreadyRunning", alreadyRunning);
        // 实际用的浏览器 + 路径（+ 回退来源）：宿主与模型靠这三个字段知道「这次到底跑的谁」
        AppendBrowserFields(o, _browserChoice);
        try
        {
            Process edge = _edge;
            if (edge != null) o.Num("pid", edge.Id);
        }
        catch
        {
            // pid 只是给现场排查看的，取不到不影响命令结果
        }
        AppendForeground(o, alreadyRunning);
        return o.ToString();
    }

    /**
     * 回执里的前台字段。宿主不翻译它们（resp 原样透传），它们存在的意义是：
     * 这次 cdp-start 到底有没有把前台还回去、中间有没有一个被抢的窗口期。
     *
     *   prevForeground     起 Edge 之前的那个窗口（hwnd；0 = 当时没有前台窗口）
     *   foregroundRestored 回执前 GetForegroundWindow() == prevForeground
     *   foregroundStolen   期间被抢过（就算还原了也记 true：那一段是「已派发未验证」的窗口期）
     *   foregroundSamples  采样次数（排查用：0 说明根本没盯）
     *   foregroundError    只在没还回去时出现
     */
    private void AppendForeground(JObj o, bool alreadyRunning)
    {
        if (alreadyRunning)
        {
            // 幂等路径：没有新窗口，也就不可能抢前台
            o.Num("prevForeground", Foreground.Current()).Bool("foregroundRestored", true)
                .Bool("foregroundStolen", false);
            return;
        }
        if (_foreground == null)
        {
            o.Num("prevForeground", 0).Bool("foregroundRestored", true).Bool("foregroundStolen", false)
                .Str("foregroundNote", "headless 启动：不建窗口，不会抢前台");
            return;
        }
        o.Num("prevForeground", _foregroundPrev)
            .Bool("foregroundRestored", _foreground.Restored)
            .Bool("foregroundStolen", _foreground.Steals > 0)
            .Num("foregroundSamples", _foreground.Samples);
        if (_foregroundPrev == 0)
        {
            o.Str("foregroundNote", "起 " + BrowserLabel() + " 之前沙箱里没有前台窗口（0）：没有可还原的对象，按不涉及处理");
            return;
        }
        if (_foreground.Restored) return;
        o.Str("foregroundError", BrowserLabel() + " 已经起来，但前台没有还回去（起之前 hwnd " + _foregroundPrev
            + "，现在 hwnd " + _foreground.Final + "）：这一刻的像素输入（computer_type / computer_click）"
            + "可能落在 " + BrowserLabel() + " 上。可以再发一次 sandbox_navigate 让它重试；持续这样就用 sandbox_* 车道操作网页");
    }

    // ── WebSocket 连接与 target 附着 ─────────────────────────────────────────────

    private void ConnectAndAttach()
    {
        ConnectAndAttach(null);
    }

    /**
     * **显式指定 target** 时不用 ChooseTargetId 再挑一次：模型刚点了「切到第 N 个标签页」，
     * 目标就是那一个（包括 chrome-error:// 页面——它的 URL 不能成为「换一个标签页」的理由）。
     * 同一 target 被 attach 两次会让 Page 域事件投递两遍（真机：对话框事件两份、
     * Page.handleJavaScriptDialog 5s 无回执、页面永久卡住），所以切换路径只准 attach 一次。
     */
    private void ConnectAndAttach(string forcedTargetId)
    {
        if (_ws != null && _ws.State == WebSocketState.Open && _sessionId.Length > 0) return;
        if (_edge == null || _edge.HasExited)
            throw new Exception("沙箱里的 " + BrowserLabel() + " 没有在运行（或已经退出）：当前页面已重置，"
                + "需要重新 sandbox_navigate 打开网址（旧页面和旧选择器都已失效，重新 navigate 之前不要发选择器命令）；"
                + "连续失败就改用 computer_screenshot / computer_click 像素工具");
        if (_connecting) throw new Exception("CDP 连接正在建立中（上一条命令还没收尾）");
        _connecting = true;
        try
        {
            if (_port <= 0) throw new Exception("不知道 CDP 端口（DevToolsActivePort 没读到）");
            OpenSocket();
            AttachPage(forcedTargetId);
        }
        finally
        {
            _connecting = false;
        }
    }

    /**
     * 拿 browser 级 WebSocket（/json/version → webSocketDebuggerUrl → 连接）。
     *
     * **连不上就重试**（理由见 ConnectRetryMs）：真机上这只 Edge 可能刚被重新拉起、
     * 端口文件里还是上一只的旧端口，或监听还没就绪。这两种都是秒级自愈的，
     * 不该变成模型看到的一句「Unable to connect to the remote server」。
     * 每次重试前**重读端口文件**：旧端口 → 新端口的切换就靠它。
     */
    private void OpenSocket()
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(ConnectRetryMs);
        while (true)
        {
            string version;
            try
            {
                version = HttpGet("http://127.0.0.1:" + _port + "/json/version", 5000);
            }
            catch (Exception ex)
            {
                if (RetryConnection(ex, deadline)) continue;
                throw new Exception("沙箱里的 " + BrowserLabel() + " 调试端口 " + _port + " 连不上（" + BaseMessage(ex) + "）。"
                    + "可能是 " + BrowserLabel() + " 刚重启、调试端口还没就绪：稍后重试一次 sandbox_navigate；"
                    + "连续失败就改用 computer_screenshot / computer_click 像素工具");
            }
            string wsUrl = Program.ExtractString(version, "webSocketDebuggerUrl");
            if (wsUrl == null || wsUrl.Length == 0)
                throw new Exception(BrowserLabel() + " 的 /json/version 里没有 webSocketDebuggerUrl（端口 " + _port + " 可能被别的进程占了）");
            _product = Program.ExtractString(version, "Browser");
            CloseSocket();
            try
            {
                _ws = Connect(wsUrl, 5000);
            }
            catch (Exception ex)
            {
                if (RetryConnection(ex, deadline)) continue;
                throw;
            }
            Program.Log("CDP 已连接：" + wsUrl + " product=" + _product);
            return;
        }
    }

    /**
     * 一次连接失败之后：还能等就重读端口、睡一下、回 true（调用方 continue）；
     * 超期限回 false（调用方报错）；**Edge 已经退了就直接说「没有在运行」**——宿主的
     * 缓存自愈就是按这句话触发的。
     */
    private bool RetryConnection(Exception cause, DateTime deadline)
    {
        if (_edge == null || _edge.HasExited)
            throw new Exception("沙箱里的浏览器没有在运行（" + BrowserLabel() + " 在等调试端口时退出了）。"
                + "先 sandbox_navigate 把它重新拉起来；连续失败就改用 computer_screenshot / computer_click 像素工具");
        if (DateTime.UtcNow >= deadline) return false;
        RefreshPortFromFile();
        Program.Log("CDP 连接还没就绪（" + BaseMessage(cause) + "），" + ConnectRetryIntervalMs
            + "ms 后重试（端口 " + _port + "）");
        Thread.Sleep(ConnectRetryIntervalMs);
        return true;
    }

    /** 重读端口文件：上次读到的可能是上一只 Edge 留下的旧端口（换了就跟着改，并记一笔） */
    private void RefreshPortFromFile()
    {
        try
        {
            string path = Path.Combine(_profileDir, "DevToolsActivePort");
            if (!File.Exists(path)) return;
            int port = ParsePortFileContent(File.ReadAllText(path));
            if (port <= 0 || port == _port) return;
            Program.Log("CDP 端口从 " + _port + " 改成 " + port + "（端口文件被新的 Edge 重写过）");
            _port = port;
        }
        catch
        {
            // 端口文件可能正被写一半，下一轮再读
        }
    }

    /** 底层异常取最内层原因（WebException 自己的 Message 只有「远程服务器返回错误」这类套话） */
    private static string BaseMessage(Exception ex)
    {
        if (ex == null) return "未知原因";
        Exception inner = ex.GetBaseException();
        string message = inner == null ? ex.Message : inner.Message;
        return message == null || message.Length == 0 ? "未知原因" : message;
    }

    /**
     * 建连 + attach，失败就按连接层重试规则再来（Status / Tabs 这种直接摸 attach 的路径用它）。
     *
     * 为什么 Status 也要重试：真机现场 `cdp-status` 在一轮导航超时之后回的就是
     * `running:true` + error（通道半死），宿主看到它就没法区分「浏览器好好的、只是上一条命令卡过」
     * 与「现在还卡着」。重试之后它要么拿到真的状态，要么明说救不回来。
     */
    private void ConnectAndAttachWithRetry()
    {
        ConnectAndAttachWithRetry(null);
    }

    /** 带重试版本；forcedTargetId 在每一次重连都保持同一个目标（切换标签页的语义） */
    private void ConnectAndAttachWithRetry(string forcedTargetId)
    {
        while (true)
        {
            try
            {
                ConnectAndAttach(forcedTargetId);
                return;
            }
            catch (Exception ex)
            {
                if (!IsChannelFailure(ex.Message)) throw;
                if (!RecoverChannel("attach", ex.Message, true, _targetId, true)) throw;
            }
        }
    }

    /**
     * 选一个 target 并 attach（flatten）。**挑错的代价已经真机付过**：2026-10-25 出现过
     * `'Page.navigate' wasn't found`（会话被挂到了一个没有 Page 域的 target 上），也出现过
     * 挂回一个卡死的标签页、把 Page.enable 拖到 8s 超时。所以规则是：
     *   ① 只认 `type === "page"`（PageTargets 已过滤，ChooseTargetId 再守一次边）；
     *   ② 已知 target 还在、还是 page、**没被判为可疑**就回到它——模型正在操作的就是它，
     *      换一个标签页等于把它的上下文挪走（`history.back` 也会落到错的页上）；
     *   ③ 否则挑第一个不是错误页（`chrome-error://`）的 page；
     *   ④ 挑不到就**新建一个标签页**，而不是放弃——挑不到时旧标签页也已经不可用了。
     */
    private void AttachPage()
    {
        AttachPage(null);
    }

    private void AttachPage(string forcedTargetId)
    {
        if (forcedTargetId != null && forcedTargetId.Length > 0)
        {
            // 显式切换：**精确 attach 这一次**（不过 ChooseTargetId 的错误页 / 已知页过滤）
            Attach(forcedTargetId);
            return;
        }
        List<TargetInfo> pages = PageTargets();
        string chosen = ChooseTargetId(pages, _targetId, _deadTargetId);
        if (chosen == null)
        {
            Program.Log("CDP 挑不到可用标签页（page target " + pages.Count + " 个，已知 " + SafeLogId(_targetId)
                + "，已判死 " + SafeLogId(_deadTargetId) + "），新建一个");
            chosen = CreateTarget();
        }
        Attach(chosen);
    }

    /**
     * 挑 target 的**纯函数**（自测在宿主上直接验它，不碰 Edge）。
     * 返回 null = 一个能用的都没有，调用方应该 Target.createTarget。
     *
     * 规则（第 ④ 条是 2026-10-25 第二轮真机改的）：
     *   ① 只认 `type === "page"`；
     *   ② **被判死的 target（`deadId`）一律不挑**——包括它同时是已知 target 的时候。
     *      真机就是这样坏连两条命令的：`_targetId` 还指着刚超时的那个标签页，下一条命令
     *      又挂回去，于是 `Page.enable` 拖 8s / `'Page.navigate' wasn't found`；
     *   ③ **错误页（chrome-error://）也不挑**：从错误页继续没有意义（拿不到正文、
     *      回执里只有一个假 title）。代价是「错误页上再 `cdp-nav back`」要重新导航回那一页，
     *      但那个场景比「下一条命令直接失败」罕见得多；
     *   ④ 已知 target 仍在且可用就优先它（保住模型的标签页与 `history.back`），
     *      否则第一个可用的 page，一个都没有就新建。
     */
    internal static string ChooseTargetId(List<TargetInfo> pages, string knownId, string deadId)
    {
        if (pages == null) return null;
        string fallback = null;
        for (int i = 0; i < pages.Count; i++)
        {
            TargetInfo p = pages[i];
            if (p == null || p.Id == null || p.Id.Length == 0) continue;
            if (p.Type != null && p.Type.Length > 0 && p.Type != "page") continue;
            if (deadId != null && deadId.Length > 0 && p.Id == deadId) continue;
            if (IsBrowserErrorPageUrl(p.Url)) continue;
            if (knownId != null && knownId.Length > 0 && p.Id == knownId) return p.Id;
            if (fallback == null) fallback = p.Id;
        }
        return fallback;
    }

    /**
     * 是不是浏览器的错误页地址（`chrome-error://chromewebdata/`，老版本 / Edge 变体还有
     * `edge-error://`）。只在**挑别的 target** 时避开它们：从错误页继续操作没有意义。**纯函数**。
     */
    internal static bool IsBrowserErrorPageUrl(string url)
    {
        if (url == null) return false;
        string v = url.Trim().ToLowerInvariant();
        return v.StartsWith("chrome-error://", StringComparison.Ordinal)
            || v.StartsWith("edge-error://", StringComparison.Ordinal);
    }

    private string CreateTarget()
    {
        string created = CallBrowser("Target.createTarget", "{\"url\":\"about:blank\"}", 10000);
        string newId = Program.ExtractString(created, "targetId");
        if (newId == null || newId.Length == 0) throw new Exception("Target.createTarget 没有回 targetId");
        Program.Log("CDP 新建标签页：target " + newId);
        return newId;
    }

    /** 日志里用的 target id（空串写成 none，一行日志看得出版面） */
    private static string SafeLogId(string id)
    {
        return id == null || id.Length == 0 ? "none" : id;
    }

    private void Attach(string targetId)
    {
        string attached = CallBrowser(
            "Target.attachToTarget",
            "{\"targetId\":" + Program.JsonQuote(targetId) + ",\"flatten\":true}",
            10000);
        string sessionId = Program.ExtractString(attached, "sessionId");
        if (sessionId == null || sessionId.Length == 0)
            throw new Exception("Target.attachToTarget 没有回 sessionId（这个 " + BrowserLabel() + " 的 flatten 拓扑可能不同）");
        bool sameTarget = string.Equals(_targetId, targetId, StringComparison.Ordinal);
        _sessionId = sessionId;
        _targetId = targetId;
        // 对话框挂在 page/target 上，不随 CDP session 重建而消失：同一 target 重连时把属主
        // 换到新 session；换到别的 target（旧 target 没了）就清掉旧状态，避免 stale 挡住新页。
        if (_dialogOpen)
        {
            if (sameTarget) _dialogSessionId = sessionId;
            else { _dialogOpen = false; _dialogSessionId = ""; }
        }
        // Page 域要先 enable 才有事件与 captureScreenshot 的完整能力；每个新 session 一次
        CallSession(true, "Page.enable", "{}", 8000);
        // PR5：新 page / popup 自动附着并续跑（waitForDebuggerOnStart + flatten）。
        // 不设它，target=_blank 弹出的是**停在调试器上的**空窗口，模型看不到也操作不了。
        if (!_autoAttachSet)
        {
            try
            {
                CallBrowser("Target.setAutoAttach",
                    "{\"autoAttach\":true,\"waitForDebuggerOnStart\":true,\"flatten\":true}", 8000);
                _autoAttachSet = true;
            }
            catch (Exception ex)
            {
                // 设不上不阻碍主车道：popup 仍可在 cdp-tabs 里切过去；只记一行
                Program.Log("CDP Target.setAutoAttach 失败（popup 不会自动续跑）：" + Snippet(ex.Message));
            }
        }
        Program.Log("CDP 已附着 target " + targetId + " session " + sessionId);
    }

    private List<TargetInfo> PageTargets()
    {
        string reply = CallBrowser("Target.getTargets", "{}", 8000);
        List<TargetInfo> all = ParseTargets(reply);
        List<TargetInfo> pages = new List<TargetInfo>();
        for (int i = 0; i < all.Count; i++)
        {
            if (all[i].Type == "page") pages.Add(all[i]);
        }
        return pages;
    }

    /**
     * 解析 Target.getTargets 的 reply。没有 JSON 库，按 `"targetId":"` 切块再逐字段取：
     * 一个 targetInfo 的字段顺序是 targetId → type → title → url，块内取不会串到下一个。
     */
    private List<TargetInfo> ParseTargets(string reply)
    {
        List<TargetInfo> list = new List<TargetInfo>();
        string marker = "\"targetId\":\"";
        int at = reply.IndexOf(marker, StringComparison.Ordinal);
        while (at >= 0)
        {
            int next = reply.IndexOf(marker, at + marker.Length, StringComparison.Ordinal);
            string chunk = next > 0 ? reply.Substring(at, next - at) : reply.Substring(at);
            TargetInfo info = new TargetInfo();
            info.Id = Program.ExtractString(chunk, "targetId");
            info.Type = Program.ExtractString(chunk, "type");
            info.Title = Program.ExtractString(chunk, "title");
            info.Url = Program.ExtractString(chunk, "url");
            // 跨进程 iframe 靠 parentFrameId 认领「它是本标签页的哪个帧」的（见 ShotMask.PickIframeTargets）
            info.ParentFrameId = Program.ExtractString(chunk, "parentFrameId");
            if (info.ParentFrameId == null) info.ParentFrameId = "";
            if (info.Id == null) info.Id = "";
            if (info.Type == null) info.Type = "";
            if (info.Title == null) info.Title = "";
            if (info.Url == null) info.Url = "";
            list.Add(info);
            if (next < 0) break;
            at = next;
        }
        return list;
    }

    private int ActiveIndex(List<TargetInfo> pages)
    {
        for (int i = 0; i < pages.Count; i++)
        {
            if (pages[i].Id == _targetId) return i;
        }
        return pages.Count > 0 ? 0 : -1;
    }

    private string TabsJson(List<TargetInfo> pages)
    {
        StringBuilder sb = new StringBuilder("[");
        int active = ActiveIndex(pages);
        for (int i = 0; i < pages.Count; i++)
        {
            if (i > 0) sb.Append(",");
            JObj o = new JObj().Num("index", i).Str("id", pages[i].Id)
                .Str("url", pages[i].Url).Str("title", pages[i].Title)
                .Bool("active", i == active);
            sb.Append(o.ToString());
        }
        return sb.Append("]").ToString();
    }

    // ── CDP 调用核心 ─────────────────────────────────────────────────────────────

    private string Call(string method, string paramsJson, int timeoutMs)
    {
        return CallSession(true, method, paramsJson, timeoutMs);
    }

    private string CallBrowser(string method, string paramsJson, int timeoutMs)
    {
        return CallSession(false, method, paramsJson, timeoutMs);
    }

    /**
     * 一条 CDP 消息，**带连接层重试**。
     *
     * 真机现场（2026-10-25，三次）：一条导航超时之后，该会话的通道就半死了，
     * 紧接着的下一条命令必失败一次，再下一条才自愈。三种形态：
     *   ① 重连时 `Page.enable` 在卡死的标签页上超时 8s，整条导航报「连接超时（8 秒内没有回应）」；
     *   ② 新 session 根本没建成，下一条拿到 `Session with given id not found`；
     *   ③ 会话被挂到一个没有 Page 域的 target 上，拿到 `'Page.navigate' wasn't found`。
     * 三种都是**连接层**的坏，命令本身没有错，重来一次就好。所以这里：
     *
     *   * 回执层说「会话 / 方法不在这个 target 上」→ 命令根本没执行过，**任何方法都能重发**；
     *   * 异常（超时 / 发送失败 / 建连失败）→ 不知道命令跑没跑过，只重发幂等名单里的
     *     （Page.navigate / Page.enable / Target.* 等），`Input.insertText`
     *     `Runtime.evaluate` `Input.dispatchMouseEvent` 一律不重发；
     *   * 页面层的真实结果（`net::ERR_*`、脚本报错、选择器没匹配到）**一句都不重发**。
     *
     * 重试预算见 ChannelBudgetMs：一条命令总共 34s，不把 worker 的 40s 杀线撞掉。
     *
     * **sessionLevel 必须由调用方声明，不能靠 `_sessionId` 是否为空来猜**（2026-10-25 第二轮
     * 真机事故）：上一条命令超时之后 `_sessionId` 已经被丢掉了，`Call()` 把当时的空串当“浏览器级”
     * 发出去，于是一条 `Page.navigate` 打到了 browser session 上，回
     * `'Page.navigate' wasn't found`——接连两条命令都坏在这里，看起来像“重试又回到坏 target”。
     */
    private string CallSession(bool sessionLevel, string method, string paramsJson, int timeoutMs)
    {
        return CallSession(sessionLevel, method, paramsJson, timeoutMs, null);
    }

    /** 同上，**顺手收集这条命令期间到达的事件**（见 Exchange 的 5 参版本） */
    private string CallSession(bool sessionLevel, string method, string paramsJson, int timeoutMs, List<string> events)
    {
        while (true)
        {
            string reply = null;
            Exception failure = null;
            // 失败在「发之前」还是「发之后」：前者命令一定没执行过（重发绝对安全）
            bool attachPhase = false;

            // ① 先备好通道
            if (!_connecting)
            {
                try { ConnectAndAttach(); }
                catch (Exception ex) { failure = ex; attachPhase = true; }
            }

            // ② 再发命令。重连之后要用**新的** `_sessionId`；空串绝不能当 session 发出去
            //（那会变成 browser 级命令）。
            if (failure == null)
            {
                try
                {
                    if (_ws == null || _ws.State != WebSocketState.Open) throw new Exception("CDP 连接已断开");
                    string useSession = null;
                    if (sessionLevel)
                    {
                        useSession = _sessionId;
                        if (useSession == null || useSession.Length == 0) throw new Exception("CDP 连接已断开（没有 session）");
                        // 手动 pending dialog 会卡住 renderer：别发出去白等超时（那会把 session 作废），
                        // 直接回可恢复错误，保留 session 让 accept / dismiss 还能用。
                        if (IsDialogBlockedMethod(method) && PendingDialogBlocksSession(useSession))
                            throw new DialogPendingException();
                    }
                    reply = Exchange(useSession, method, paramsJson, timeoutMs, events);
                }
                catch (Exception ex)
                {
                    failure = ex;
                }
            }

            bool channel = failure == null
                ? (sessionLevel && IsRetryableChannelReply(reply))
                : IsChannelFailure(failure.Message);
            if (!channel)
            {
                if (failure != null) throw failure;
                return reply;
            }

            string reason = failure != null ? failure.Message : CdpErrorOrNull(reply);
            // 回执层说「这条命令没执行过」或命令还没发出去 → 重发安全；
            // 已经发出去的异常（超时 / 发送失败）只有幂等方法才能重发。
            bool safeResend = failure == null || attachPhase || IsRetryableMethod(method);
            if (!RecoverChannel(method, reason, safeResend, sessionLevel ? _targetId : "", attachPhase))
            {
                if (failure != null) throw failure;
                return reply;
            }
            timeoutMs = RetryTimeoutMs(timeoutMs);
        }
    }

    /**
     * 连接层失败之后的重试决策（重连 / 重启 Edge / 放弃）。返回 true = 调用方可以重发。
     *
     * 顺序是刻意的：先用「丢弃 session + 重连」赌两次（真机上一次就够），还不行才杀 Edge 进程树
     * 重拉。**profile 目录一律保留**（登录态在里面）——这与 cdp-stop 的「停即删」不是一回事。
     */
    private bool RecoverChannel(string method, string reason, bool safeResend, string currentTarget, bool attachPhase)
    {
        if (_connecting) return false; // 本来就在建连：重入只会害自己
        if (!safeResend)
        {
            Program.Log("CDP " + method + " 连接层失败但不重发（命令可能已经执行过）：" + reason);
            return false;
        }
        if (_channelRetries < MaxChannelRetries && RemainingMs() > MinRetryRoomMs)
        {
            _channelRetries++;
            if (ShouldSuspectTarget(method, reason, attachPhase) && currentTarget != null && currentTarget.Length > 0)
            {
                _deadTargetId = currentTarget;
                Program.Log("CDP 重连：丢弃旧 session（" + method + " 在 target " + currentTarget + " 上失败："
                    + reason + "），这个标签页不再用，重试第 " + _channelRetries + " 次");
            }
            else
            {
                Program.Log("CDP 重连：丢弃旧 session（" + method + " 失败：" + reason
                    + "），重试第 " + _channelRetries + " 次");
            }
            InvalidateSession();
            return true;
        }
        if (!_edgeRestarted && RemainingMs() > RestartRoomMs && RestartEdge(reason))
        {
            _channelRetries = MaxChannelRetries - 1; // 重启之后只再给一次
            return true;
        }
        Program.Log("CDP 放弃重试（" + method + " 连续失败：" + reason + "，剩余 " + RemainingMs() + "ms）");
        return false;
    }

    /**
     * 该不该把这个标签页判死（跨命令不再用它）。
     *   * 结构性的（session / target 没了、方法不在它上面）→ 一定是它；
     *   * **attach 阶段失败**（典型是 Page.enable 超时）→ 浏览器还答得上 `Target.getTargets`，
     *     却在它上面 enable 不动：它的渲染器卡住了，换标签页比重试它快得多；
     *   * 非导航方法在它上面超时 → 同上；
     *   * 导航自己超时 → 第一次先不判死（慢站点不代表坏了），第二次才剔掉。
     */
    private bool ShouldSuspectTarget(string method, string reason, bool attachPhase)
    {
        if (attachPhase) return true;
        if (IsStructuralChannelError(reason)) return true;
        if (method != "Page.navigate") return true;
        return _channelRetries >= MaxChannelRetries;
    }

    /**
     * 回执里的错误句子。caller 要一句可以进日志 / 人话的原因，不要把整条 JSON 叉进日志。
     */
    private string CdpErrorOrNull(string reply)
    {
        string message = CdpError(reply);
        if (message != null) return message;
        return reply == null ? "没有回执" : ShortUrl(reply, 120);
    }

    /** 剩余预算（毫秒，不会为负） */
    private int RemainingMs()
    {
        double ms = (_channelDeadline - DateTime.UtcNow).TotalMilliseconds;
        if (ms < 0) return 0;
        if (ms > int.MaxValue) return int.MaxValue;
        return (int)ms;
    }

    /** 重发时把单次超时压到剩余预算之内（首次尝试的超时不变） */
    private int RetryTimeoutMs(int requested)
    {
        int remaining = RemainingMs();
        if (remaining < 1500) return 1500;
        if (requested <= remaining - 1000) return requested;
        return remaining - 1000;
    }

    /**
     * 重启这个会话自己的 Edge：杀进程树、**保留 profile**（登录态），再拉起来。
     * 两条路会走这里：连续连接层失败（见 RecoverChannel）、以及导航超时之后的判死恢复
     *（见 EnsureHealthyChannel）。
     */
    private bool RestartEdge(string reason)
    {
        Program.Log("CDP 重启 Edge（保留 profile）：会话 " + Key + "，原因「" + reason + "」，杀进程树（原端口 "
            + _port + "，profile " + _profileDir + "）");
        _edgeRestarted = true; // 一条命令最多重启一次（RecoverChannel 靠它不再重启）
        InvalidateSession();
        KillOurEdge();
        // 给 Windows 一点时间真的放开 profile 的锁（taskkill 返回 ≠ 子进程全没）：400ms 换的是
        // 「新 Edge 一启就报 profile 在用、然后秒退」这种最难查的形态。
        Thread.Sleep(400);
        _targetId = "";
        _deadTargetId = "";
        _port = 0;
        _product = "";
        ResetDialogState(); // 旧 Edge 已被杀：挂在旧页面上的对话框也一起没了
        // 等端口文件的窗口按剩余预算压：冷启动实测 2.5s，但也不能让 Launch 吃光预算撞上杀线
        //（留 12s 给后面的 attach + 验过；它们自己也会被 Exchange 的预算夹住）
        int wait = RemainingMs() - 12000;
        if (wait > LaunchTimeoutMs) wait = LaunchTimeoutMs;
        try
        {
            Launch(_headless, _launchPort, wait);
        }
        catch (Exception ex)
        {
            Program.Log("CDP 重启 Edge 失败（会话 " + Key + "）：" + ex.Message);
            return false;
        }
        // 重启也是「起一只新的 Edge」：前台一样会被抢走（Launch 里已经边等边抢回），
        // 返回前再验一次并落日志。这条路上没有 cdp-start 的回执可以挂字段，所以只靠日志。
        // 重启发生在一条命令的中段（nav / observe 的自愈路），预算按 600ms 压：
        // 再长就有撞上 worker 40s 杀线的风险，换来的只是「再等半秒看第二波」。
        FinishForeground("重启 Edge", Foreground.RestartSettleBudgetMs);
        Program.Log("CDP 已重启 Edge（会话 " + Key + "，端口 " + _port + "），profile 留在 " + _profileDir);
        return true;
    }

    /**
     * 把「这具 Edge 的通道」判死、换一具干净的，并把新 session **验过**。
     *
     * 三段日志（真机排障只看这三行就够）：
     *   ① `CDP 判死：…` —— 哪个 target 被剔除候选、剩余预算多少；
     *   ② `CDP 重启 Edge（保留 profile）…` → `CDP 已重启 Edge…` —— 杀进程树 + 同一 profile 重拉；
     *   ③ `CDP 验过：…` —— 新 session 上真的跑通了一条短求值，才把 `_targetId` 交给下一条命令。
     *
     * 为何是**重启**而不是「连接重试」：真机（2026-10-25 第二轮）一条 `Page.navigate` 超时之后，
     * 浏览器还能回 `Target.getTargets`，但 `Page.enable` 要 6–8s、`Runtime.evaluate` 直接 5s 超时，
     * 下一条、下下条的 `Page.navigate` 全落在同一个坏 target 上。这具 Edge 的渲染 / IO 线程已经被
     * 卡死的导航拖住了，重连多少次都是同一具尸体——只有换进程才是确定性的。
     *
     * 返回 true = `_sessionId` 现在可用（已验过）；false = 没预算 / 重启失败 / 验不过（调用方回错就行）。
     */
    private bool EnsureHealthyChannel(string reason)
    {
        if (_targetId.Length > 0) _deadTargetId = _targetId;
        Program.Log("CDP 判死：会话 " + Key + " 的 Edge 通道在「" + reason + "」之后不能再用；target "
            + SafeLogId(_targetId) + " 剔出候选，剩余预算 " + RemainingMs() + "ms");
        if (RemainingMs() < RestartRoomMs)
        {
            Program.Log("CDP 判死：剩余预算不够重启（要 " + RestartRoomMs + "ms），留给下一条命令重连");
            InvalidateSession();
            return false;
        }
        if (!RestartEdge(reason)) return false;

        for (int attempt = 1; attempt <= 2; attempt++)
        {
            if (RemainingMs() < 5000)
            {
                Program.Log("CDP 验过：剩余预算不够（" + RemainingMs() + "ms），不再试第 " + attempt + " 次验证");
                break;
            }
            try
            {
                ConnectAndAttach();
                int probeMs = RemainingMs() - 2000;
                if (probeMs > 4000) probeMs = 4000;
                if (probeMs < 1500) probeMs = 1500;
                string probe = Exchange(_sessionId, "Runtime.evaluate",
                    "{\"expression\":\"1\",\"returnByValue\":true}", probeMs);
                string err = CdpError(probe);
                if (err == null)
                {
                    Program.Log("CDP 验过：新 Edge 的 session 可用（target " + _targetId + "，session "
                        + _sessionId + "，第 " + attempt + " 次验证）");
                    return true;
                }
                Program.Log("CDP 验证失败（第 " + attempt + " 次）：新 session 里的求值回了错误 " + err);
            }
            catch (Exception ex)
            {
                Program.Log("CDP 验证失败（第 " + attempt + " 次）：" + ex.Message);
            }
            // 验不过：这个 target 也不能用（下一条命令会新开一个）
            if (_targetId.Length > 0) _deadTargetId = _targetId;
            InvalidateSession();
        }
        Program.Log("CDP 判死：重启之后仍然验不过——这一轮就回错，下一条命令会自己重连");
        return false;
    }

    /** 发一条 CDP 消息并等它自己的回执（只发、不重试、不解释错误） */
    private string Exchange(string sessionId, string method, string paramsJson, int timeoutMs)
    {
        return Exchange(sessionId, method, paramsJson, timeoutMs, null);
    }

    /**
     * 同上，**顺手收集事件**（`events` 非 null 时）。
     *
     * 为什么必须有这一条：`Runtime.enable` 的回执只是一句 `{}`，真正的信息在它之前发出的
     * `Runtime.executionContextCreated` 事件里（每个帧的默认上下文 id）——原来的循环把事件
     * 一律丢掉，于是注入脚本根本没有 `contextId` 可用。只收这一条命令自己的事件，
     * 不建全局事件缓冲：命令之间的事件（Page.loadEventFired 等）仍然照旧丢掉。
     */
    private string Exchange(string sessionId, string method, string paramsJson, int timeoutMs, List<string> events)
    {
        // 单条消息也不许活过这条命令的预算：否则一次判死恢复里「8s 端口 + 8s attach + 4s 验过」
        // 就能把整条命令拖过 worker 的 40s 杀线（杀掉就连回执都写不出去）。
        int budgetLeft = RemainingMs() - 1200;
        if (timeoutMs > budgetLeft)
            timeoutMs = budgetLeft < 1500 ? 1500 : budgetLeft;
        int id = ++_nextId;
        StringBuilder m = new StringBuilder();
        m.Append("{\"id\":").Append(id).Append(",\"method\":\"").Append(method).Append("\",\"params\":").Append(paramsJson);
        if (sessionId != null && sessionId.Length > 0)
            m.Append(",\"sessionId\":").Append(Program.JsonQuote(sessionId));
        m.Append("}");

        byte[] bytes = Encoding.UTF8.GetBytes(m.ToString());
        Task send = _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None);
        if (!send.Wait(timeoutMs))
        {
            // 超时的 SendAsync 会让 socket 进入不可用状态：丢掉引用，下一条命令重连
            InvalidateSession();
            throw new Exception("CDP 发送超时（" + method + "）");
        }
        if (send.IsFaulted)
        {
            InvalidateSession();
            throw new Exception("CDP 发送失败（" + method + "）：" + BaseMessage(send));
        }

        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            string text = TakeQueued();
            if (text == null)
            {
                int left = (int)Math.Max(1, (deadline - DateTime.UtcNow).TotalMilliseconds);
                text = ReceiveMessage(left);
                if (text == null) break;
            }
            // **没有 id 的是事件**（Page.loadEventFired / 浏览器事件等）：
            if (HasId(text, id)) return text;
            // PR5：事件不再一律丢掉。对话框事件**必须当场处理**（否则 renderer 一直挂着，
            // 后面每条 evaluate 都超时）；下载 / 自动附着事件记进会话状态。
            NoteEvent(text);
            if (events != null) events.Add(text);
            // 手动模式下对话框**保持打开**，页面 JS 被它挡住：这条 CDP 命令的回执可能永远不来
            // （真机：Input.dispatchMouseEvent 5s 超时，连带 session 作废）。对话框已经记在
            // _lastDialog 里，合成一条空回执让调用方继续走「回执 + pending dialog」那条路；
            // 真正的回执之后到达时会被当成无主消息丢掉（幂等命令不依赖它）。
            if (IsDialogBlockedMethod(method) && !_handlingDialog && PendingDialogBlocksSession(sessionId))
                return "{\"id\":" + id + ",\"result\":{}}";
        }
        // 超时之后这条 session 也可能已经废了（真机：下一条命令会撞 Session not found），
        // 连同 socket 一起丢掉；_targetId 留着，重连时回到同一个标签页。
        InvalidateSession();
        throw new Exception("CDP 命令超时（" + method + "，" + timeoutMs + "ms 内没有回执）");
    }

    /** 取一条 Inline 期间攒下的消息（先到先得）；没有就回 null */
    private string TakeQueued()
    {
        if (_queuedMessages.Count == 0) return null;
        string text = _queuedMessages[0];
        _queuedMessages.RemoveAt(0);
        return text;
    }

    /** 消息里有没有顶层 `id` 字段（事件没有 id，命令回执有） */
    private static bool HasAnyId(string json)
    {
        if (json == null) return false;
        int at = json.IndexOf("\"id\":", StringComparison.Ordinal);
        return at >= 0 && at < 2;
    }

    /**
     * **连接内部的同步调用**（PR5）：在事件处理进行中再发一条 CDP 消息（处理对话框 /
     * 续跑 popup）。与外层 Exchange 的区别：不回重连、不解释错误；收到的其它消息（包括
     * 外层命令的回执）放进 `_queuedMessages`，外层循环会自己取到。
     */
    private string CallInline(string sessionId, string method, string paramsJson, int timeoutMs)
    {
        if (_ws == null || _ws.State != WebSocketState.Open) return null;
        int id = ++_nextId;
        StringBuilder m = new StringBuilder();
        m.Append("{\"id\":").Append(id).Append(",\"method\":\"").Append(method).Append("\",\"params\":").Append(paramsJson);
        if (sessionId != null && sessionId.Length > 0)
            m.Append(",\"sessionId\":").Append(Program.JsonQuote(sessionId));
        m.Append("}");
        try
        {
            byte[] bytes = Encoding.UTF8.GetBytes(m.ToString());
            Task send = _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None);
            if (!send.Wait(timeoutMs) || send.IsFaulted) return null;
        }
        catch
        {
            return null;
        }
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            string text = TakeQueued();
            if (text == null)
            {
                int left = (int)Math.Max(1, (deadline - DateTime.UtcNow).TotalMilliseconds);
                text = ReceiveMessage(left);
                if (text == null) return null;
            }
            if (HasId(text, id)) return text;
            // 外层命令的回执（有 id 但不是我们的）：放回收件箱，外层循环自己取
            if (HasAnyId(text)) _queuedMessages.Add(text);
            else NoteEvent(text); // 事件在这里就消费掉，不再入队（否则会被处理两遍）
        }
        return null;
    }

    /**
     * 一条**事件**消息的处理（PR5）。只有三类需要动作：
     *   ① `Page.javascriptDialogOpening` —— **必须当场处理**，否则 renderer 一直挂着（模型
     *      下一条 evaluate 只会超时，看起来像「浏览器坏了」）；
     *   ② `Target.attachedToTarget` —— popup / target=_blank 自动附着，等调试器时立刻续跑；
     *   ③ `Browser.downloadProgress` / `downloadWillBegin` —— 下载完成判定（大文件不能拿
     *      「文件出现了」冒充完成）。
     * 其余事件照旧忽略。
     */
    private void NoteEvent(string text)
    {
        string method = Program.ExtractString(text, "method");
        if (method == null) return;
        if (method == "Page.javascriptDialogOpening")
        {
            string type = Program.ExtractString(text, "type");
            string message = Program.ExtractString(text, "message");
            if (type == null) type = "alert";
            if (message == null) message = "";
            string eventSession = Program.ExtractString(text, "sessionId");
            _dialogOpen = true;
            _dialogSessionId = (eventSession == null || eventSession.Length == 0) ? _sessionId : eventSession;
            _dialogSerial++;
            _lastDialogType = type;
            // 消息摘要进回执：网页自己写的字，不是用户的输入；仍截短（resp 是一整个文件）
            _lastDialogMessage = Snippet(message);
            _lastDialogHandled = false;
            _lastDialogAction = "";
            bool auto = _allowAutoThisCall && _autoDialog;
            Program.Log("CDP 对话框：" + type + "（" + _lastDialogMessage + "），" + (auto ? "自动处理" : "等待模型处理"));
            if (auto && !_handlingDialog)
            {
                // alert / confirm 接受；prompt / beforeunload 取消（不带输入，永不把输入当密码记）
                bool accept = type != "prompt" && type != "beforeunload";
                // 事件里带 sessionId（popup 的对话框也得在它自己的 session 上处理）
                HandleDialogInternal(_dialogSessionId, accept, null);
            }
            return;
        }
        if (method == "Page.javascriptDialogClosed")
        {
            _dialogOpen = false;
            _dialogSessionId = "";
            return;
        }
        if (method == "Target.attachedToTarget")
        {
            string targetId = Program.ExtractString(text, "targetId");
            string sid = Program.ExtractString(text, "sessionId");
            string targetType = Program.ExtractString(text, "type");
            bool waiting = text.IndexOf("\"waitingForDebugger\":true", StringComparison.Ordinal) >= 0;
            if (targetId == null) targetId = "";
            if (sid != null && sid.Length > 0)
            {
                _popupSessions[targetId] = sid;
                if (waiting)
                {
                    CallInline(sid, "Runtime.runIfWaitingForDebugger", "{}", 4000);
                    Program.Log("CDP popup 已自动附着并续跑：target " + SafeLogId(targetId)
                        + "（type " + (targetType == null ? "?" : targetType) + "）");
                }
            }
            return;
        }
        if (method == "Target.detachedFromTarget")
        {
            string targetId = Program.ExtractString(text, "targetId");
            if (targetId != null) _popupSessions.Remove(targetId);
            return;
        }
        if (method == "Browser.downloadWillBegin")
        {
            _sawDownloadEvent = true;
            string guid = Program.ExtractString(text, "guid");
            string name = Program.ExtractString(text, "suggestedFilename");
            if (guid != null && name != null) _downloadNames[guid] = name;
            return;
        }
        if (method == "Browser.downloadProgress")
        {
            _sawDownloadEvent = true;
            string state = Program.ExtractString(text, "state");
            string guid = Program.ExtractString(text, "guid");
            if (state == "completed")
            {
                _downloadCompletedTicks++;
                string name;
                if (guid != null && _downloadNames.TryGetValue(guid, out name) && name != null) _completedDownloads.Add(name);
                return;
            }
            if (state == "canceled") _downloadCanceled = true;
            return;
        }
    }

    /** 处理当前对话框（accept / 带 prompt 输入的 accept）。回 true = 浏览器接受了这条命令 */
    private bool HandleDialogInternal(string sessionId, bool accept, string promptText)
    {
        _handlingDialog = true;
        try
        {
            string paramsJson = "{\"accept\":" + (accept ? "true" : "false");
            // promptText 只在 accept=true 且给了文本时出现；**永不写日志原文**
            if (accept && promptText != null)
                paramsJson += ",\"promptText\":" + Program.JsonQuote(promptText);
            paramsJson += "}";
            string reply = CallInline(sessionId, "Page.handleJavaScriptDialog", paramsJson, 5000);
            bool ok = reply != null && CdpError(reply) == null;
            if (ok)
            {
                _dialogOpen = false;
                _dialogSessionId = "";
                _lastDialogHandled = true;
                _lastDialogAction = accept ? (promptText != null ? "input" : "accept") : "dismiss";
            }
            else
            {
                Program.Log("CDP 处理对话框失败：" + Snippet(CdpErrorOrNull(reply)));
            }
            return ok;
        }
        finally
        {
            _handlingDialog = false;
        }
    }

    /** 丢掉对话框状态（旧连接 / 旧 Edge / 换 target 之后；_dialogSerial 保留单调递增） */
    private void ResetDialogState()
    {
        _dialogOpen = false;
        _dialogSessionId = "";
        _lastDialogType = "";
        _lastDialogMessage = "";
        _lastDialogAction = "";
        _lastDialogHandled = false;
    }

    /**
     * 把「这条命令路上弹过对话框」写进回执（`dialog` 对象）。只在 _dialogSerial 变了时才写：
     * 模型需要知道“刚才那一下被一个 alert 拦过”，而不是每次都在回执里重复一段旧消息。
     */
    private void AppendDialog(JObj o)
    {
        if (_dialogSerial <= _dialogStartSerial) return;
        JObj d = new JObj().Str("type", _lastDialogType).Str("message", _lastDialogMessage)
            .Str("action", _lastDialogAction).Bool("handled", _lastDialogHandled);
        o.Raw("dialog", d.ToString());
    }

    /**
     * 丢掉 CDP 连接与会话，但**不杀 Edge、也不丢 _targetId**：下次用到时重连 + 重新 attach，
     * 仍然回到原来那个标签页。用在「上一条命令超时 / session 已失效 / 状态查询失败」之后。
     */
    private void InvalidateSession()
    {
        // iframe / popup 的 flatten session 由 CloseSocket 一并清掉（它们绑在这条连接上）
        CloseSocket();
        _sessionId = "";
    }



    /**
     * 回执里是不是「这个 flatten session 已经不存在了」。真机原文：
     * `Session with given id not found.`（target 没了时是 `No target with given id found`）。
     * **纯函数**：自测在宿主上直接验它。
     */
    internal static bool IsStaleSessionError(string reply)
    {
        if (reply == null) return false;
        return reply.IndexOf("Session with given id not found", StringComparison.OrdinalIgnoreCase) >= 0
            || reply.IndexOf("No target with given id", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    /**
     * 回执是不是「连接层坏了」——可以丢弃 session 重发的那一种。**纯函数**。
     *
     * 判据只有一条：这条命令**根本没在这个 target 上执行过**。四种现场：
     *   * `Session with given id not found` / `No target with given id` —— session 没了（真机形态②）；
     *   * `'Page.navigate' wasn't found` —— 方法不在这个 target 的域里，会话挂错了地方
     *     （真机形态③：被挂到了没有 Page 域的 target）；
     *   * `Target closed` / `Session closed`；
     *   * `Not attached to an active page`。
     *
     * **真实导航结果一律不算**：`net::ERR_*` / `ERR_*` 是 Page.navigate 已经跑完了（页面确实没打开），
     * 重发只会把同一个失败再等一遍；`Invalid URL` / `Cannot navigate` 同理。
     */
    internal static bool IsRetryableChannelReply(string reply)
    {
        if (reply == null) return false;
        // 先排除「真的跑过」：页面层的错误里也可能带 ERR_ 字样
        if (NavErrorCode(reply) != null) return false;
        if (reply.IndexOf("Invalid URL", StringComparison.OrdinalIgnoreCase) >= 0) return false;
        if (reply.IndexOf("Cannot navigate", StringComparison.OrdinalIgnoreCase) >= 0) return false;
        if (IsStaleSessionError(reply)) return true;
        if (reply.IndexOf("\"error\":", StringComparison.Ordinal) < 0) return false;
        return Contains(reply, "wasn't found")
            || Contains(reply, "Target closed")
            || Contains(reply, "Session closed")
            || Contains(reply, "Not attached to an active page");
    }

    private static bool Contains(string text, string needle)
    {
        return text.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;
    }

    /**
     * 结构性的连接层错误（session / target 没了、方法不在这个 target 上）。
     * 与「超时」的区别：这种失败 100% 说明命令没执行过，而且 100% 说明那个 target 不能再用。**纯函数**。
     */
    internal static bool IsStructuralChannelError(string reason)
    {
        if (reason == null) return false;
        if (IsStaleSessionError(reason)) return true;
        return Contains(reason, "wasn't found")
            || Contains(reason, "Target closed")
            || Contains(reason, "Session closed")
            || Contains(reason, "Not attached to an active page")
            || Contains(reason, "没有回 sessionId");
    }

    /**
     * 异常句子是不是连接层坏了（可以丢弃 session 之后重试）。**纯函数**。
     *
     * 刻意**不包括**两类：
     *   * 「Edge 调试端口连不上」：OpenSocket 自己已经重试了 8s，再重试就是再等 8s 一个死端口；
     *   * 「Edge 没有在运行」：那是宿主的缓存自愈信号（cdp.ts 的「清缓存重试一次」），
     *     不能在这层吃掉它。
     */
    internal static bool IsChannelFailure(string message)
    {
        if (message == null) return false;
        if (Contains(message, "CDP 命令超时")) return true;
        if (Contains(message, "CDP 发送超时")) return true;
        if (Contains(message, "CDP 发送失败")) return true;
        if (Contains(message, "CDP 连接已断开")) return true;
        if (Contains(message, "CDP 连接超时")) return true;
        if (Contains(message, "CDP 连接失败")) return true;
        return Contains(message, "没有回 sessionId");
    }

    /**
     * 超时的命令能不能重发：只有**幂等名单**里的。**纯函数**。
     *
     * 为什么不能全重发：超时只说明我们没等到回执，不知道命令跑没跑过。
     * `Input.insertText` 重发会在输入框里打两遍，`Input.dispatchMouseEvent` 重发会把按钮点两下
     * （下单 / 删除都可能），`Runtime.evaluate` 重发会让带副作用的脚本跑两遍。
     *
     * **`Page.navigate` 故意不在名单里**（真机 2026-10-25 第二轮改的）：导航拿不到回执只有两种原因
     * ——地址不可达、或这具浏览器的通道卡死。前者换标签页也是同一个结果（只会再花 12s），
     * 后者要的是判死重启（见 EnsureHealthyChannel）。所以 Nav 接住超时后自己做恢复，
     * 不在这里重发。而「命令根本没发出去」（attach 阶段失败、回执层说会话不在）不靠名单，
     * 那两条路径重发永远安全。
     */
    internal static bool IsRetryableMethod(string method)
    {
        if (method == null) return false;
        return method == "Page.enable"
            || method == "Page.captureScreenshot"
            || method == "Target.getTargets"
            || method == "Target.createTarget"
            || method == "Target.attachToTarget"
            || method == "Browser.setDownloadBehavior"
            || method == "DOM.getDocument"
            || method == "DOM.querySelector";
    }

    /**
     * 读**一整条** WebSocket 消息：截图回执会被拆成多帧（真机实测 5 帧、最大帧 16KB），
     * 只读一次就是半截 JSON。循环到 EndOfMessage 再拼。
     */
    private string ReceiveMessage(int timeoutMs)
    {
        ClientWebSocket ws = _ws;
        if (ws == null) return null;
        byte[] buf = new byte[64 * 1024];
        MemoryStream acc = new MemoryStream();
        CancellationTokenSource cts = new CancellationTokenSource(timeoutMs);
        try
        {
            while (true)
            {
                Task<WebSocketReceiveResult> t = ws.ReceiveAsync(new ArraySegment<byte>(buf), cts.Token);
                if (!t.Wait(timeoutMs))
                {
                    // 超时的 ReceiveAsync 会把 socket 作废：丢掉引用，下次命令重连
                    CloseSocket();
                    return null;
                }
                if (t.IsFaulted)
                {
                    CloseSocket();
                    return null;
                }
                WebSocketReceiveResult r = t.Result;
                if (r.MessageType == WebSocketMessageType.Close)
                {
                    CloseSocket();
                    return null;
                }
                acc.Write(buf, 0, r.Count);
                if (r.EndOfMessage) return Encoding.UTF8.GetString(acc.ToArray());
            }
        }
        finally
        {
            cts.Dispose();
            acc.Dispose();
        }
    }

    private bool HasId(string json, int id)
    {
        string needle = "\"id\":" + id;
        int i = json.IndexOf(needle, StringComparison.Ordinal);
        if (i < 0) return false;
        int after = i + needle.Length;
        if (after >= json.Length) return true;
        char c = json[after];
        return c == ',' || c == '}' || c == ' ' || c == '\r' || c == '\n';
    }

    private string BaseMessage(Task task)
    {
        try
        {
            if (task.Exception != null) return task.Exception.GetBaseException().Message;
        }
        catch { }
        return "未知原因";
    }

    private ClientWebSocket Connect(string wsUrl, int timeoutMs)
    {
        ClientWebSocket ws = new ClientWebSocket();
        ws.Options.Proxy = null;                       // 关键 1：别让系统代理吃掉 127.0.0.1
        ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        // 关键 2：不设 Origin（Chromium 会拒绝不匹配的 Origin，ClientWebSocket 默认不发）
        CancellationTokenSource cts = new CancellationTokenSource(timeoutMs);
        try
        {
            Task t = ws.ConnectAsync(new Uri(wsUrl), cts.Token);
            if (!t.Wait(timeoutMs + 500)) throw new Exception("CDP 连接超时（" + wsUrl + "）");
            if (t.IsFaulted)
                throw new Exception("CDP 连接失败：" + BaseMessage(t)
                    + "（若是 403，先确认没设 Origin；报「底层连接已关闭」通常是代理没关）");
            return ws;
        }
        finally
        {
            cts.Dispose();
        }
    }

    // ── 小工具：HTTP（loopback）──────────────────────────────────────────────────

    private string HttpGet(string url, int timeoutMs)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.Timeout = timeoutMs;
        req.Proxy = null;                              // 关键 1 的 HTTP 侧
        req.KeepAlive = false;
        using (WebResponse resp = req.GetResponse())
        using (Stream s = resp.GetResponseStream())
        using (StreamReader r = new StreamReader(s, Encoding.UTF8))
            return r.ReadToEnd();
    }

    // ── 求值 helper ──────────────────────────────────────────────────────────────

    private string Eval(string expression, int timeoutMs)
    {
        string reply = Call("Runtime.evaluate",
            "{\"expression\":" + Program.JsonQuote(expression) + ",\"returnByValue\":true}", timeoutMs);
        string err = CdpError(reply);
        if (err != null) throw new Exception("页面里的脚本报错：" + err);
        return reply;
    }

    private string EvalString(string expression, int timeoutMs)
    {
        string reply = Eval(expression, timeoutMs);
        string value = Program.ExtractJsonString(reply, "value");
        return value == null ? "" : value;
    }

    private bool EvalBool(string expression, int timeoutMs)
    {
        string reply = Eval(expression, timeoutMs);
        return reply.IndexOf("\"value\":true", StringComparison.Ordinal) >= 0;
    }

    /** CDP 回执里的 error.message（没有 error 回 null）。裸异常对模型没有信息量，要带 message */
    private string CdpError(string reply)
    {
        if (reply == null) return "没有回执";
        if (reply.IndexOf("\"error\":{", StringComparison.Ordinal) < 0) return null;
        string message = Program.ExtractString(reply, "message");
        return message == null || message.Length == 0 ? "CDP 返回了错误但没有 message" : message;
    }

    // ── cdp-nav ──────────────────────────────────────────────────────────────────

    private string Nav(string raw)
    {
        string url = Program.ExtractJsonString(raw, "url");
        if (url == null || url.Trim().Length == 0) return Fail("cdp-nav 需要 url 字段");
        url = url.Trim();
        int timeoutMs = ReadInt(raw, "timeoutMs", NavTimeoutMs, 2000, 60000);
        Stopwatch sw = Stopwatch.StartNew();

        string lower = url.ToLowerInvariant();
        if (lower == "back" || lower == "forward")
        {
            try { EvalString("(function(){history." + lower + "();return 'ok';})()", 5000); }
            catch (DialogPendingException) { throw; }
            catch
            {
                // 导航会把执行上下文销毁，Runtime.evaluate 可能就在那一刻回不来了；
                // 这是正常现场，不要因为历史前进/后退把整条命令判死
            }
            NavTiming historyTiming = new NavTiming();
            long historyStartMs = sw.ElapsedMilliseconds;
            int moved = WaitForReady(null, timeoutMs, historyTiming, null);
            historyTiming.ReadyMs = sw.ElapsedMilliseconds - historyStartMs;
            return NavResult(sw, moved == ReadyOk ? null : "历史" + (lower == "back" ? "后退" : "前进") + "后页面在 "
                + timeoutMs + "ms 内没有加载完成（可能已经没有上一页 / 下一页）", historyTiming);
        }

        string target = NormalizeUrl(url);
        NavTiming timing = new NavTiming();
        // 导航前的当前 URL：**只用来决定首睡长度**（同一个 URL 重新加载时没有 URL 兜底，
        // 见 FirstReadySleepMsFor）。读不到当「不知道」，走快档——真机上第一探看到的还是旧页面，
        // URL 对不上目标，照样继续等。
        string beforeHref = SafeEvalString("location.href", ReadyEvalTimeoutMs);
        // navigate 的回执等待单独压（理由见 PageNavigateTimeoutMs）：只有它卡死时才等满
        int replyTimeoutMs = timeoutMs < PageNavigateTimeoutMs ? timeoutMs : PageNavigateTimeoutMs;
        if (replyTimeoutMs < timeoutMs)
            Program.Log("CDP 导航的回执等待压到 " + replyTimeoutMs + "ms（timeoutMs=" + timeoutMs
                + "，留出判死重启的预算）");
        string navReply;
        long callStartMs = sw.ElapsedMilliseconds;
        try
        {
            navReply = Call("Page.navigate", "{\"url\":" + Program.JsonQuote(target) + "}", replyTimeoutMs);
        }
        catch (Exception ex)
        {
            if (!IsCdpTimeoutMessage(ex.Message)) throw;
            long seconds = Math.Max(1, sw.ElapsedMilliseconds / 1000);
            string failure = NavErrorMessage("连接超时（浏览器在 " + seconds + " 秒内没有回应）");
            // 导航没拿到回执 = 这具 Edge 的通道卡死了。**不重发同一堵墙**（换标签页、加时间
            // 都不会让一个不可达的地址变得可达，只会再花一遍 12s）。直接判死换一具干净的：
            // 判死 → 重启（保留 profile）→ 验过，然后回这句人话。下一条命令于是在干净的
            // target 上第一次就开始干活（真机旧行为是接着坏两条）。
            //
            // 例外：失败发生在 attach 阶段（Page.enable / Target.*）——那是导航**根本没发出去**，
            // 换干净之后把这条导航补上是对的（不是“重试同一堵墙”，而是第一次真的发送）。
            bool navNeverSent = ex.Message.IndexOf("Page.navigate", StringComparison.Ordinal) < 0;
            if (!EnsureHealthyChannel(ex.Message)) return NavFailureReceipt(sw, failure);
            if (!navNeverSent) return NavFailureReceipt(sw, failure);
            Program.Log("CDP 导航：上一条卡在通道准备（" + ex.Message + "），在干净的 Edge 上补发一次");
            int retryTimeoutMs = RetryTimeoutMs(replyTimeoutMs);
            try
            {
                navReply = Call("Page.navigate", "{\"url\":" + Program.JsonQuote(target) + "}", retryTimeoutMs);
            }
            catch (Exception again)
            {
                if (!IsCdpTimeoutMessage(again.Message)) throw;
                EnsureHealthyChannel(again.Message);
                long againSeconds = Math.Max(1, sw.ElapsedMilliseconds / 1000);
                return NavFailureReceipt(sw, NavErrorMessage("连接超时（浏览器在 " + againSeconds + " 秒内没有回应）"));
            }
        }
        timing.NavigateMs = sw.ElapsedMilliseconds - callStartMs;
        string navError = CdpError(navReply);
        if (navError != null) return Fail("无法打开这个网址（" + ShortUrl(target, NavUrlInMessageMax) + "）：" + navError);
        // Page.navigate 在导航**提交前**就失败时自己带一份原因码（net::ERR_NAME_NOT_RESOLVED）。
        // 真机 2026-10-25：错误页 DOM 里一句文本也取不到，这是唯一能拿到码的来源。
        // 只拿它**解释**已经判定的错误页，不拿它判失败——页内下载会回 net::ERR_ABORTED，
        // 那不是导航失败。
        string navErrorText = Program.ExtractJsonString(navReply, "errorText");
        // 重试过的话「等页面加载」也不能再拿满 20s：剩下的预算要留给写回执（worker 的 40s 杀线）
        int readyTimeoutMs = _channelRetries > 0 ? RetryTimeoutMs(timeoutMs) : timeoutMs;
        long readyStartMs = sw.ElapsedMilliseconds;
        int ready = WaitForReady(target, readyTimeoutMs, timing, beforeHref);
        timing.ReadyMs = sw.ElapsedMilliseconds - readyStartMs;
        // 落在浏览器的错误页 = 这一页没有打开。不能报 ok:true：错误页也是「加载完成」的
        // 普通页面，模型拿到 ok 会接着 observe / click 去操作「你似乎未连接到 Internet」。
        if (ready == ReadyErrorPage) return NavFailure(sw, navErrorText, timing);
        return NavResult(sw, ready == ReadyOk ? null : "页面在 " + readyTimeoutMs + "ms 内没有加载完成，"
            + "可能还在渲染。可以先 sandbox_wait 一下，或 sandbox_observe 看看当前结构", timing);
    }

    /**
     * 导航落在错误页时的回执：**ok:false + 人话**，但 url / title / ms 照留——排查要看这些
     *（真机上 title 甚至还是主机名，那正是「假成功」的来源）。
     *
     * 不回 `chrome-error://chromewebdata/` 这种内部串：模型只会照着它去猜一个不存在的页面。
     */
    private string NavFailure(Stopwatch sw, string navErrorText, NavTiming timing)
    {
        long metaStartMs = sw.ElapsedMilliseconds;
        string href = SafeEvalString("location.href", 3000);
        string title = SafeEvalString("document.title", 3000);
        if (timing != null) timing.ResultMs = sw.ElapsedMilliseconds - metaStartMs;
        // 先看 Page.navigate 自带的 errorText：导航一失败它就在手上了，而错误页正文往往根本
        // 拿不到（真机 2026-10-25）。既然码已经有了，就**只读一次**正文留证据，不为抠码再等 2s。
        string code = NavErrorCode(navErrorText);
        string dump;
        long dumpStartMs = sw.ElapsedMilliseconds;
        if (code != null)
        {
            dump = ReadErrorPageDump();
            if (timing != null) timing.RecordErrorDump(1, sw.ElapsedMilliseconds - dumpStartMs);
        }
        else
        {
            int rounds = 0;
            dump = WaitForErrorDump(ref rounds);
            if (timing != null) timing.RecordErrorDump(rounds, sw.ElapsedMilliseconds - dumpStartMs);
            code = NavErrorReason(dump, navErrorText);
        }
        LogErrorPageEvidence(code, dump, navErrorText);
        LogNavTrace(timing, sw.ElapsedMilliseconds);
        return new JObj().Bool("ok", false).Str("error", NavErrorMessage(code))
            .Str("url", href).Str("title", title).Num("ms", sw.ElapsedMilliseconds).ToString();
    }

    /**
     * 错误页的原因码，两张牌按顺序打：
     *   ① 页面本体（innerText / textContent / shadow / outerHTML）；
     *   ② Page.navigate 自带的 `errorText`（`net::ERR_NAME_NOT_RESOLVED`）。
     * 真机 2026-10-25：错误页的 DOM 里一句文本都取不到，② 是唯一能拿到码的来源——所以
     * 不能因为「页面里有码」就把 ② 删了。**纯函数**。
     */
    internal static string NavErrorReason(string dump, string navErrorText)
    {
        string code = NavErrorCode(dump);
        if (code != null) return code;
        return NavErrorCode(navErrorText);
    }

    /** 同一形状的失败回执，但不去读页面（超时后页面多半也读不到，再读就是又一轮卡死） */
    private string NavFailureReceipt(Stopwatch sw, string error)
    {
        return new JObj().Bool("ok", false).Str("error", error).Num("ms", sw.ElapsedMilliseconds).ToString();
    }

    /**
     * 错误页的正文/源码，带一个**很短的等待窗口**（返回窗口内最后一次读到的内容）。
     *
     * 为什么不能一判出错误页就直接读：`chrome-error://` 一出现就判失败（那一步很早就完成了），
     * 而那一刻错误页的 DOM 往往还没渲染好，正文是空的——真机 2026-10-25 的回执就是
     * 「页面加载失败（没有拿到内容）」。
     * 为什么要设上限：错误页的 DOM 是本地资源，正常一两帧（<300ms）就好；等超过 2s 说明
     * 这一页根本不会渲染正文（该换路，而不是加时间），再等就是把「省下的 20 秒」还回去了。
     */
    private string WaitForErrorDump(ref int rounds)
    {
        rounds = 0;
        string dump = "";
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(ErrorCodeWaitMs);
        while (true)
        {
            rounds++;
            dump = ReadErrorPageDump();
            if (NavErrorCode(dump) != null) return dump;
            if (DateTime.UtcNow >= deadline) return dump;
            Thread.Sleep(ErrorCodePollMs);
        }
    }

    /**
     * 真的机上错误页取到的证据，单独一行日志（**只走错误页路径**，不吵）。
     *
     * 为什么要它：真机第一次修这里时「页面明明在（status 里能看到 chrome-error://），
     * 正文却一个字也读不到」，靠猜改了两轮。这行日志把「取不到」与「取到了但没码」分开：
     * 每路来源的字符数都在 dump 开头（`[body.innerText=0] [html.outerHTML=18302] …`）。
     */
    private void LogErrorPageEvidence(string code, string dump, string navErrorText)
    {
        string head = dump == null ? "" : dump.Replace("\r", " ").Replace("\n", " ");
        if (head.Length > ErrorPageLogChars) head = head.Substring(0, ErrorPageLogChars);
        Program.Log("错误页诊断：会话 " + Key + "，抓到码=" + (code == null ? "(无)" : code)
            + "，Page.navigate 的 errorText=" + (navErrorText == null || navErrorText.Length == 0 ? "(无)" : navErrorText)
            + "，取到的内容（前 " + ErrorPageLogChars + " 字）：" + (head.Length == 0 ? "(空)" : head));
    }

    /**
     * 连接层重试的总预算（毫秒）。自测用它断言「预算 + 收尾余量 ≤ worker 的 40s 杀线」——
     * 这两个数字分别在 Cdp.cs 与 WorkerHost.cs，改一个忘了另一个就靠这条断言报。
     */
    internal static int ChannelBudgetMsForTest
    {
        get { return ChannelBudgetMs; }
    }

    /** 导航回执等待上限（自测断言「第一次超时 + 重启恢复」能装进 40s 杀线） */
    internal static int PageNavigateTimeoutMsForTest
    {
        get { return PageNavigateTimeoutMs; }
    }

    /** 重启 Edge 所需的最小余量（同上） */
    internal static int RestartRoomMsForTest
    {
        get { return RestartRoomMs; }
    }

    /** 错误页正文的取法自测用：不让它悄悄退化成只读 body.innerText */
    internal static string ErrorPageDumpScriptForTest
    {
        get { return ErrorPageDumpJs; }
    }

    /**
     * 错误页的取正文脚本：**多路都取**，不等只取一个地方。
     *
     * 2026-10-25 真机：错误页确实在（status 里看到 chrome-error://chromewebdata/、title 是主机名），
     * 但 `document.body.innerText` 一个字也没读到，于是 ERR_NAME_NOT_RESOLVED 白白丢了。
     * Chromium 的错误页 UI 不必落在 body 的普通文本里（自定义元素 / 隐藏到渲染后才可见 / 只存于源码），
     * 所以这里把能拿到的都拿上，任一处有码即可：innerText → textContent →#main-message
     * → 打开 shadow root 的正文 → 整页 outerHTML。
     *
     * 每路开头先写一个 `[来源=字符数]`：真机日志里能一眼看出是「空」还是「有文本但没码」。
     * 总长封顶 60000（头尾各留一段，错误文案不会被截掉）。
     */
    private const string ErrorPageDumpJs = @"
(function(){
  var parts=[];
  function add(label,text){
    var s=text||'';
    parts.push('['+label+'='+s.length+']');
    if(s.length>0) parts.push(s);
  }
  var body=document.body, root=document.documentElement;
  try{ add('body.innerText', body?body.innerText:''); }catch(e){}
  try{ add('body.textContent', body?body.textContent:''); }catch(e){}
  try{ add('html.innerText', root?root.innerText:''); }catch(e){}
  try{ var m=document.getElementById('main-message'); add('main-message', m?m.innerText:''); }catch(e){}
  var shadow='';
  try{
    var all=document.querySelectorAll('*'), n=all.length>500?500:all.length;
    for(var i=0;i<n;i++){
      var sr=all[i].shadowRoot;
      if(!sr) continue;
      try{ var t=sr.textContent; if(t) shadow+=t+' '; }catch(e2){}
    }
  }catch(e){}
  add('shadow', shadow);
  try{ add('html.outerHTML', root?root.outerHTML:''); }catch(e){}
  var out=parts.join(' ');
  if(out.length>60000) out=out.substring(0,58000)+' '+out.substring(out.length-2000);
  return out;
})()";

    /** 读错误页的全部可用取径（已截断）：原因码只关心那一串字，不关心排版 */
    private string ReadErrorPageDump()
    {
        try
        {
            return EvalString(ErrorPageDumpJs, 4000);
        }
        catch
        {
            // 错误页也可能在换上下文的一瞬间不响应：这轮拿不到就交给下一轮（窗口内会重试），
            // 不要把「这是错误页」这个判定一起丢掉。
            return "";
        }
    }

    private string SafeEvalString(string expression, int timeoutMs)
    {
        try { return EvalString(expression, timeoutMs); }
        catch { return ""; }
    }

    private string NavResult(Stopwatch sw, string warning)
    {
        return NavResult(sw, warning, null);
    }

    private string NavResult(Stopwatch sw, string warning, NavTiming timing)
    {
        long readStartMs = sw.ElapsedMilliseconds;
        string href = EvalString("location.href", 8000);
        string title = EvalString("document.title", 8000);
        if (timing != null) timing.ResultMs = sw.ElapsedMilliseconds - readStartMs;
        JObj o = new JObj().Bool("ok", true).Str("url", href).Str("title", title).Num("ms", sw.ElapsedMilliseconds);
        if (warning != null) o.Str("warning", warning);
        AppendDialog(o);
        LogNavTrace(timing, sw.ElapsedMilliseconds);
        return o.ToString();
    }

    /** 裸域名补协议（与 browser_navigate 的语义一致：裸域名按 https） */
    private string NormalizeUrl(string url)
    {
        string lower = url.ToLowerInvariant();
        if (lower.StartsWith("http://") || lower.StartsWith("https://") || lower.StartsWith("file:")
            || lower.StartsWith("about:") || lower.StartsWith("data:") || lower.StartsWith("chrome:"))
            return url;
        return "https://" + url;
    }

    /** WaitForReady 的三个结果（C# 5 禁枚举，用常量） */
    internal const int ReadyOk = 0;
    private const int ReadyTimeout = 1;
    private const int ReadyErrorPage = 2;

    /**
     * 一条导航的分段耗时。**只用于日志，不参与任何控制流**（-1 = 这一段没跑）。
     *
     * 为什么要有它（2026-10-25 真机）：宿主量到「Edge 已起好之后的导航」整条 2649ms，
     * 而 worker 回执里 ms=343 —— 时间不在导航里，可日志只有一个总数，猜不出在哪一段。
     * 分段之后下一次慢就能直接读出来：是 Page.navigate 的回执、是等就绪的轮询
     * （首睡 / 轮数 / eval 自身 / sleep），还是错误页正文那 2s 窗口。
     */
    internal sealed class NavTiming
    {
        /** Page.navigate 从发出到回执（含首次 attach / Page.enable 的开销） */
        internal long NavigateMs = -1;
        /** WaitForReady 整段 */
        internal long ReadyMs = -1;
        /** 等就绪的首睡（让 navigate 真的开始） */
        internal long FirstSleepMs = -1;
        /** 等就绪打了几轮 */
        internal int ReadyRounds;
        /** 轮询里 Runtime.evaluate 自己占的 ms（不含 sleep） */
        internal long ReadyEvalMs;
        /** 轮询里 sleep 的总和 */
        internal long ReadySleepMs;
        /** 「complete 但 URL 对不上」时读了几次整页正文 */
        internal int DumpReads;
        /** 错误页正文窗口（WaitForErrorDump） */
        internal long ErrorDumpMs = -1;
        internal int ErrorDumpRounds;
        /** 回执里 url / title 的读取 */
        internal long ResultMs = -1;

        internal void RecordErrorDump(int rounds, long ms)
        {
            ErrorDumpRounds = rounds;
            ErrorDumpMs = ms;
        }

        internal void RecordReadyRound(int round, long evalMs)
        {
            ReadyRounds = round;
            ReadyEvalMs += evalMs;
        }
    }

    /**
     * 是不是该为这条导航留一行分段日志：任一段 ≥ 200ms 或整条 ≥ 500ms。**纯函数**
     *（自测在宿主上直接验；阈值与 Program 的文件往返计量同一套规矩）。
     */
    internal static bool NavTraceNeeded(NavTiming timing, long totalMs)
    {
        if (timing == null) return false;
        long[] segments = new long[] {
            timing.NavigateMs, timing.ReadyMs, timing.ErrorDumpMs, timing.ResultMs };
        if (Program.HopNeedsLog(NavTraceSegmentMs, segments)) return true;
        return totalMs >= NavTraceTotalMs;
    }

    /**
     * 一行分段日志。**纯函数**（自测直接验文本）。格式：
     * `cdp-nav 分段：Page.navigate 回执 8ms + 等就绪 2410ms（首睡 300ms + 5 轮 / eval 12ms
     *  / sleep 1500ms）+ 取 url/title 3ms = 2445ms`
     */
    internal static string FormatNavSegmentLine(string command, NavTiming timing, long totalMs)
    {
        StringBuilder sb = new StringBuilder(command).Append(" 分段：");
        bool first = true;
        if (timing.NavigateMs >= 0)
            AppendSegment(sb, ref first, "Page.navigate 回执 " + timing.NavigateMs + "ms");
        if (timing.ReadyMs >= 0)
        {
            StringBuilder detail = new StringBuilder("（首睡 ").Append(timing.FirstSleepMs).Append("ms + ")
                .Append(timing.ReadyRounds).Append(" 轮 / eval ").Append(timing.ReadyEvalMs)
                .Append("ms / sleep ").Append(timing.ReadySleepMs).Append("ms");
            if (timing.DumpReads > 0) detail.Append(" / 正文兜底 ").Append(timing.DumpReads).Append(" 次");
            detail.Append("）");
            AppendSegment(sb, ref first, "等就绪 " + timing.ReadyMs + "ms" + detail.ToString());
        }
        if (timing.ErrorDumpMs >= 0)
            AppendSegment(sb, ref first, "错误页正文窗口 " + timing.ErrorDumpMs + "ms（" + timing.ErrorDumpRounds + " 轮）");
        if (timing.ResultMs >= 0)
            AppendSegment(sb, ref first, "取 url/title " + timing.ResultMs + "ms");
        return sb.Append(" = ").Append(totalMs).Append("ms").ToString();
    }

    private static void AppendSegment(StringBuilder sb, ref bool first, string text)
    {
        if (!first) sb.Append(" + ");
        sb.Append(text);
        first = false;
    }

    /** 到线才打：快导航一行都不留（理由同 NavTraceNeeded） */
    private void LogNavTrace(NavTiming timing, long totalMs)
    {
        if (!NavTraceNeeded(timing, totalMs)) return;
        Program.Log(FormatNavSegmentLine("cdp-nav", timing, totalMs) + "（会话 " + Key + "）");
    }

    /**
     * 等 page readyState === 'complete' 且 URL 对上（expected == null 就只看 readyState）。
     *
     * 为什么不用 Page.loadEventFired：事件没有 id，要和普通回执混在一条 socket 上抢读；
     * 而「加载完了」本来就有一个可轮询的真值（readyState）。轮询多几条 CDP 消息，换来的是
     * 不会因为一次事件迟到 / 丢失把整条命令判死。
     *
     * 落成错误页时**立刻**返回 ReadyErrorPage，不空转到 timeoutMs：错误页是导航失败的那一刻
     * 就出现的（2026-10-25 真机：离线时每条导航白等满 20 秒才回）。它是「已经失败」，不是
     * 「还没到」——再等下去，这个页面也不会变成用户要的那一页。
     *
     * 正文只在「complete 但 URL 对不上」时读，且同一个 href 只读一次（重定向到别的路径的
     * 慢站点不该每一轮读一遍整页正文）。
     */
    /**
     * timing / currentHref 只服务计量与首睡长度，**判定顺序一个字未改**：错误页判定仍然
     * **先于** readyState，正文兜底仍然只在「complete 但 URL 对不上」时读、同一个 href 只读一次。
     * 变的只有两处等待：首睡从固定 300ms 改成两档（见 FirstReadySleepMsFor），轮询从固定
     * 300ms 改成前密后疏（见 ReadyPollIntervalMs）——总预算仍是 timeoutMs（慢站点一秒不少）。
     */
    private int WaitForReady(string expected, int timeoutMs, NavTiming timing, string currentHref)
    {
        Stopwatch clock = Stopwatch.StartNew();
        int firstSleepMs = FirstReadySleepMsFor(expected, currentHref);
        if (timing != null) timing.FirstSleepMs = firstSleepMs;
        Thread.Sleep(firstSleepMs); // 让 navigate 真正开始（否则第一轮读到的还是旧页面的 complete）
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        string checkedHref = null;
        int round = 0;
        int dumpReads = 0;
        while (DateTime.UtcNow < deadline)
        {
            round++;
            long evalStartMs = clock.ElapsedMilliseconds;
            int result = -1; // -1 = 还没有结论，继续轮询
            // 错误页的判定**不挂在 readyState 上**：chrome-error:// 一旦出现就说明导航已经失败了，
            // 不必先相信「这个 Chromium 会在哪个时刻把错误页报成 complete」（我们只有真机回执，
            // 回执里只有「URL 一直对不上」，没有 readyState 的时间线）。
            string href = expected == null ? null : SafeEvalString("location.href", ReadyEvalTimeoutMs);
            if (href != null && IsNavErrorPage(href, null))
            {
                result = ReadyErrorPage;
            }
            else
            {
                bool complete;
                try { complete = EvalString("document.readyState", ReadyEvalTimeoutMs) == "complete"; }
                catch { complete = false; }
                if (complete)
                {
                    if (expected == null) result = ReadyOk;
                    else if (UrlMatches(expected, href)) result = ReadyOk;
                    // 正文兜底：Chromium 版本 / 证书拦截页的 scheme 不一定是 chrome-error
                    else if (href != checkedHref)
                    {
                        checkedHref = href;
                        dumpReads++;
                        if (IsNavErrorPage(null, ReadErrorPageDump())) result = ReadyErrorPage;
                    }
                }
            }
            if (timing != null)
            {
                timing.RecordReadyRound(round, clock.ElapsedMilliseconds - evalStartMs);
                timing.DumpReads = dumpReads;
            }
            if (result >= 0) return result;
            int waitMs = ReadyPollIntervalMs(round);
            if (timing != null) timing.ReadySleepMs += waitMs;
            Thread.Sleep(waitMs);
        }
        return ReadyTimeout;
    }

    /** 等就绪轮询里单次 Runtime.evaluate 的超时（真卡住由外层 timeoutMs 与 12s 判死兜底） */
    private const int ReadyEvalTimeoutMs = 1500;

    /**
     * 等就绪的轮询间隔（**纯函数**，自测断言序列与上限）。
     *
     * 为什么不是固定 300ms：一轮只有两条 CDP 消息（真机 cdp-status 量过：两条 eval 加
     * Target.getTargets 一共 4ms），间隔里除了这 4ms 全是白等。已经加载好的页面应该**立刻**
     * 返回（真机 warm 导航 343ms 里最大的一块就是这个固定睡眠）；慢站点靠的是总预算
     * （timeoutMs 默认 20s），不是靠探得勤。所以：前几轮密（40/60/100/150/250），之后 400ms 封顶。
     */
    internal static int ReadyPollIntervalMs(int round)
    {
        if (round <= 0) return 40;
        if (round == 1) return 60;
        if (round == 2) return 100;
        if (round == 3) return 150;
        if (round == 4) return 250;
        return 400;
    }

    /** 首睡的两档（见 FirstReadySleepMsFor） */
    private const int ReadyFirstSleepFastMs = 100;
    private const int ReadyFirstSleepSlowMs = 300;

    /**
     * 导航之后的第一探要等多久（**纯函数**）。为什么分两档：
     *   ① 目标是**另一个** URL：URL 比对本身就是兜底——首探看到的是旧页面（URL 对不上目标），
     *      不会误判成「已就绪」，所以可以短（100ms）。旧行为一律 300ms，而真机 warm 导航
     *      343ms 里最大的一块就是它；
     *   ② 目标是**当前这一个** URL（重新加载同一页）/ back / forward：没有这个兜底（旧页面的
     *      readyState 也是 complete、URL 也一样），必须留 300ms 让导航真的开始。语义不动。
     */
    internal static int FirstReadySleepMsFor(string expected, string currentHref)
    {
        if (expected == null) return ReadyFirstSleepSlowMs;
        if (UrlMatches(expected, currentHref)) return ReadyFirstSleepSlowMs;
        return ReadyFirstSleepFastMs;
    }

    // ── 浏览器错误页的判定（纯函数：自测在宿主上直接验，不碰 Edge）──────────────────

    /**
     * 导航是不是落在了 Chromium 的「打不开」错误页上。
     *
     * 为什么错误页必须算**失败**：错误页本身也是一个加载完成的普通页面——readyState 是
     * complete、`document.title` 还是主机名，于是旧行为只会在「URL 对不上」里空转到超时，
     * 再回 ok:true + 「可能还在渲染」。对模型是假成功：它会接着 sandbox_observe / sandbox_click
     * 去操作一个正文写着「你似乎未连接到 Internet」的页面（2026-10-25 真机，三个站点全这样）。
     *
     * 两个信号，都只认「这确实是错误页」，不认「看起来奇怪」：
     *   ① 地址是 chrome-error:// —— 这个 scheme 只有 Chromium 的错误页在用，几乎不可能误判；
     *   ② 正文里有 ERR_* 原因码 —— 只在「URL 对不上」时才看，所以停在旧页面上等新页面的
     *      那几百毫秒不会把旧正文当成本次导航的结果。
     */
    internal static bool IsNavErrorPage(string url, string bodyText)
    {
        if (url != null && url.Trim().ToLowerInvariant().StartsWith("chrome-error://", StringComparison.Ordinal))
            return true;
        return NavErrorCode(bodyText) != null;
    }

    /**
     * 从错误页正文里抠原因码（`ERR_INTERNET_DISCONNECTED` 这种），没有就回 null。**纯函数**。
     *
     * 边界：码必须由一个不属于 [A-Z0-9_] 的字符开头（`NETERR_FOO` 不算 `ERR_FOO`）；
     * 后面必须真跟着码字符（正文里孤零零一个 `ERR_` 不算一个码）。
     */
    internal static string NavErrorCode(string bodyText)
    {
        if (bodyText == null) return null;
        const string prefix = "ERR_";
        int from = 0;
        while (true)
        {
            int at = bodyText.IndexOf(prefix, from, StringComparison.Ordinal);
            if (at < 0) return null;
            from = at + 1;
            if (at > 0 && IsErrorCodeChar(bodyText[at - 1])) continue;
            int end = at + prefix.Length;
            while (end < bodyText.Length && IsErrorCodeChar(bodyText[end])) end++;
            if (end > at + prefix.Length) return bodyText.Substring(at, end - at);
        }
    }

    private static bool IsErrorCodeChar(char c)
    {
        return (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
    }

    /**
     * 导航失败给模型看的人话：原因 + 怎么确认 + 还能做什么。
     *
     * `reason` 要么是错误页的原因码（ERR_INTERNET_DISCONNECTED），要么是一句人说的原因
     *（「连接超时（浏览器在 20 秒内没有回应）」）——两种都是「页面没有加载」的后半句。
     *
     * 不写「设置 › … › 允许沙箱出网」：这个开关现在不存在（.wsb 固定 `<Networking>Default`），
     * 指一条不存在的路比不指更坏。拿不到原因时不编一个，就说没有拿到内容。
     */
    internal static string NavErrorMessage(string reason)
    {
        string head = reason == null || reason.Length == 0
            ? "页面加载失败（没有拿到内容）"
            : "页面没有加载：" + reason;
        return head + "（沙箱可能没有出网、宿主机没联网，或这个地址不可达）。"
            + "确认方式：换一个一定能打开的地址试一次；如果所有站点都是这个错，那是网络的问题，不是这一页的问题。"
            + "仍要操作当前界面时改用 computer_screenshot / computer_click 像素工具。";
    }

    /**
     * 错误文案里回显 URL 的截断（80 字符 + `…`）。
     * 真机现场：一条 data: URL 的失败把「无法打开这个网址（…）：…」撑成一屏，
     * 真正有用的后半句（错误原因）被挤到看不见。**纯函数**。
     */
    internal static string ShortUrl(string url, int max)
    {
        if (url == null) return "";
        string v = url.Trim();
        if (max <= 0 || v.Length <= max) return v;
        return v.Substring(0, max) + "…";
    }

    /**
     * 底部异常是不是 CDP 自己的超时（连接 / 发送 / 等回执），而不是页面或 bridge 的错误。
     * 是的话导航把它翻成一句人话（「连接超时」），不再把 `CDP 命令超时（Page.navigate，…）`
     * 这种内部措辞甩给模型。**纯函数**。
     */
    internal static bool IsCdpTimeoutMessage(string message)
    {
        if (message == null) return false;
        return message.IndexOf("CDP ", StringComparison.Ordinal) >= 0
            && message.IndexOf("超时", StringComparison.Ordinal) >= 0;
    }

    internal static bool UrlMatches(string expected, string actual)
    {
        if (actual == null) return false;
        string a = TrimSlash(expected);
        string b = TrimSlash(actual);
        if (a == b) return true;
        // data: URL 很长，页面可能把空格 / 引号规范化过；比前 64 字符足够判定「到了同一页」
        if (a.Length > 64 || b.Length > 64)
            return a.Substring(0, Math.Min(64, a.Length)) == b.Substring(0, Math.Min(64, b.Length));
        return false;
    }

    internal static string TrimSlash(string value)
    {
        string v = value.Trim();
        while (v.Length > 0 && v[v.Length - 1] == '/') v = v.Substring(0, v.Length - 1);
        return v;
    }

    // ── cdp-observe ──────────────────────────────────────────────────────────────

    /**
     * 页面结构：正文文本 + 可交互元素清单（每行带一个可直接回传的选择器与中心坐标）。
     *
     * 返回值的编码：JS 返回一个用控制字符分节的字符串（\u0003 分节、\u0001 分元素行、
     * \u0002 分字段），桥再把它拼成合法 JSON。
     * 桥再把它拼成合法 JSON。为什么不直接让 JS 返回 JSON：桥没有 JSON 库，嵌套的
     * `\"value\":\"{\\\"a\\\"…}\"` 用 ExtractString 取不出来。平面编码 + 桥侧重拼最省事。
     */
    private string Observe(string raw)
    {
        int maxElements = ReadInt(raw, "maxElements", 120, 10, 400);
        string js = ObserveJs.Replace("__MAX__", maxElements.ToString());
        string payload = EvalString(js, 15000);
        if (payload.Length == 0) return Fail("页面没有返回可读内容（可能还在加载，或是一个空白页）");

        // 分节符 、元素行分隔 、字段分隔  —— 三个不同的控制字符，
        // 不能用同一个（元素块内部的行会与分节撞车）
        string[] sections = payload.Split((char)3);
        string url = sections.Length > 0 ? sections[0] : "";
        string title = sections.Length > 1 ? sections[1] : "";
        string text = sections.Length > 2 ? sections[2] : "";
        int totalText = text.Length;
        int parsedTotal;
        if (sections.Length > 3 && int.TryParse(sections[3], out parsedTotal)) totalText = parsedTotal;
        string block = sections.Length > 4 ? sections[4] : "";

        JObj o = new JObj().Bool("ok", true).Str("url", url).Str("title", title)
            .Str("text", text).Num("totalTextLength", totalText).Bool("truncated", totalText > text.Length);

        List<string> lines = new List<string>();
        if (block.Length > 0) lines.AddRange(block.Split((char)1));

        StringBuilder els = new StringBuilder("[");
        int count = 0;
        for (int i = 0; i < lines.Count; i++)
        {
            if (lines[i].Length == 0) continue;
            string[] f = lines[i].Split((char)2);
            if (f.Length < 7) continue;
            if (count > 0) els.Append(",");
            els.Append(new JObj().Str("selector", f[0]).Str("tag", f[1]).Str("text", f[2])
                .Num("x", ParseLong(f[3], 0)).Num("y", ParseLong(f[4], 0))
                .Str("role", f[5]).Bool("editable", f[6] == "1").ToString());
            count++;
        }
        els.Append("]");
        o.Raw("elements", els.ToString());
        o.Num("elementCount", count);
        return o.ToString();
    }

    /**
     * observe 的 JS。选择器只靠 id 与 nth-of-type 链（不拼属性选择器）：链从 body 往下
     * 逐级限定，天然唯一，也不用在 C# 里给属性值里的引号找转义。
     */
    private const string ObserveJs = @"
(function(){
  function cssEsc(s){ try { return (window.CSS && CSS.escape) ? CSS.escape(s) : s; } catch(e){ return s; } }
  function sel(el){
    if(el.id) return '#'+cssEsc(el.id);
    var parts=[], cur=el, depth=0;
    while(cur && cur.nodeType===1 && cur!==document.body && depth<6){
      if(cur.id){ parts.unshift('#'+cssEsc(cur.id)); break; }
      var tag=cur.tagName.toLowerCase(), part=tag, par=cur.parentNode;
      if(par && par.children){
        var same=[];
        for(var i=0;i<par.children.length;i++){ if(par.children[i].tagName===cur.tagName) same.push(par.children[i]); }
        if(same.length>1) part += ':nth-of-type(' + (same.indexOf(cur)+1) + ')';
      }
      parts.unshift(part);
      cur=par; depth++;
    }
    return parts.join(' > ');
  }
  var nodes=document.querySelectorAll('a,button,input,select,textarea,summary,[role=""button""],[role=""link""],[contenteditable=""true""]');
  var lines=[];
  var MAX=__MAX__;
  for(var i=0;i<nodes.length && lines.length<MAX;i++){
    var el=nodes[i];
    var r=el.getBoundingClientRect();
    if(r.width<=0||r.height<=0) continue;
    // 注意：**不读 el.value**。输入框里可能就是用户刚打的密码 / token，这个 label 会进 observe 回执，
    // 而回执会写进会话 JSONL。宁可给空标签，让模型用选择器与 aria-label / placeholder 认元素。
    var label=el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.getAttribute('title')||el.innerText||'';
    label=String(label).replace(/\s+/g,' ');
    label=label.replace(/\u0001/g,' ').replace(/\u0002/g,' ').replace(/\u0003/g,' ').trim();
    if(label.length>80) label=label.slice(0,80);
    var role=el.getAttribute('role')||'';
    var ed=(el.tagName==='INPUT'||el.tagName==='TEXTAREA'||el.getAttribute('contenteditable')==='true')?'1':'0';
    var t=el.tagName.toLowerCase();
    if(t==='input') t='input['+(el.getAttribute('type')||'text')+']';
    lines.push([sel(el),t,label,Math.round(r.left+r.width/2),Math.round(r.top+r.height/2),role,ed].join('\u0002'));
  }
  var txt=document.body?String(document.body.innerText||''):'';
  return [location.href,document.title,txt.slice(0,20000),String(txt.length),lines.join('\u0001')].join('\u0003');
})()";

    // ── cdp-click ────────────────────────────────────────────────────────────────

    private string Click(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        if (selector == null || selector.Trim().Length == 0)
            return Fail("cdp-click 需要 selector 字段（用 cdp-observe 拿可用的选择器）");
        string point = ResolvePoint(selector);
        if (point == null)
            return Fail("选择器「" + selector + "」在页面上没有匹配到可见元素。"
                + "重新 sandbox_observe 看当前页面结构，用它给的 selector；页面导航后旧选择器可能已失效");
        string[] parts = point.Split((char)2);
        int x = (int)ParseLong(parts[0], 0);
        int y = (int)ParseLong(parts[1], 0);
        // PR5：右键 / 中键 / 双击 / 悬停。缺省行为与改前逐字一致（左键单击）
        string button = Program.ExtractJsonString(raw, "button");
        if (button == null || button.Trim().Length == 0) button = "left";
        button = button.Trim().ToLowerInvariant();
        if (button != "left" && button != "right" && button != "middle")
            return Fail("cdp-click 的 button 只能是 left / right / middle，收到：" + button);
        bool dbl = Program.ExtractBool(raw, "double");
        bool hover = Program.ExtractBool(raw, "hover");
        string action = hover ? "hover" : (dbl ? "double" : button);
        DispatchClick(x, y, button, dbl, hover);
        Thread.Sleep(250);
        // 先把这期间到达的事件读出来：手动模式下对话框**不会被自动处理**，
        // 后面再去页面里求值就会被它一直挡住（整条 click 超时）。所以先泵一次事件，
        // 再决定要不要读页面。
        PumpEvents(2000);
        string href = "";
        string title = "";
        if (!_dialogOpen)
        {
            href = EvalString("location.href", 5000);
            title = EvalString("document.title", 5000);
        }
        JObj o = new JObj().Bool("ok", true).Num("x", x).Num("y", y)
            .Str("tag", parts.Length > 2 ? parts[2] : "").Str("text", parts.Length > 3 ? parts[3] : "")
            .Str("url", href).Str("title", title).Str("action", action);
        AppendDialog(o);
        return o.ToString();
    }

    /** 滚动到元素可见并回它的中心点 / 标签 / 文本；没匹配到回 null��JS 侧分开返回（避免多一次往返） */
    private string ResolvePoint(string selector)
    {
        string js = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return 'NOTFOUND';"
            + "try{el.scrollIntoView({block:'center',inline:'center'});}catch(e){el.scrollIntoView();}"
            + "var r=el.getBoundingClientRect();"
            + "if(r.width<=0||r.height<=0) return 'NOTFOUND';"
            // 同 observe：**不读 el.value**（输入框里可能是密码 / token，这个 label 会进回执 → 页面回执）
            + "var label=String(el.innerText||'').replace(/\\s+/g,' ').slice(0,80);"
            + "return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2),el.tagName.toLowerCase(),label].join('\\u0002');})()";
        string result = EvalString(js, 8000);
        if (result == "NOTFOUND" || result.Length == 0) return null;
        return result;
    }

    private void DispatchClick(int x, int y)
    {
        DispatchClick(x, y, "left", false, false);
    }

    /** PR5：button / double / hover 都走同一条真实输入管线（CDP Input.dispatchMouseEvent） */
    private void DispatchClick(int x, int y, string button, bool dbl, bool hover)
    {
        string moved = "{\"type\":\"mouseMoved\",\"x\":" + x + ",\"y\":" + y + "}";
        Call("Input.dispatchMouseEvent", moved, 5000);
        if (hover) return;
        int clicks = dbl ? 2 : 1;
        for (int i = 1; i <= clicks; i++)
        {
            string press = "{\"type\":\"mousePressed\",\"x\":" + x + ",\"y\":" + y
                + ",\"button\":\"" + button + "\",\"clickCount\":" + i + "}";
            string release = "{\"type\":\"mouseReleased\",\"x\":" + x + ",\"y\":" + y
                + ",\"button\":\"" + button + "\",\"clickCount\":" + i + "}";
            Call("Input.dispatchMouseEvent", press, 5000);
            Call("Input.dispatchMouseEvent", release, 5000);
        }
    }

    // ── cdp-type ─────────────────────────────────────────────────────────────────

    /**
     * 密码框判定的 JS 片段（**唯一出处**，--selftest-cdp 直接验）。
     * 必须在 clear 之前执行：页面值不变是这条拒绝的硬要求。
     * autocomplete 单列：站点的「显示密码」只翻 type，不动 autocomplete。
     */
    internal static string PasswordGateJs()
    {
        return "var t=(el.getAttribute&&el.getAttribute('type')||'').toLowerCase();"
            + "var ac=(el.getAttribute&&el.getAttribute('autocomplete')||'').toLowerCase();"
            + "if(t==='password'||ac.indexOf('password')>=0) return 'PASSWORD';";
    }

    private string TypeText(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        string text = Program.ExtractJsonString(raw, "text");
        if (selector == null || selector.Trim().Length == 0) return Fail("cdp-type 需要 selector 字段");
        if (text == null) return Fail("cdp-type 需要 text 字段（字符串）");
        bool submit = Program.ExtractBool(raw, "submit");
        // clear 缺省 true：模型多半想「把这个框填成 X」，追加会让它把旧值也提交上去
        bool clear = raw.IndexOf("\"clear\":false", StringComparison.Ordinal) < 0;

        string focusJs = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return 'NOTFOUND';"
            // 密码框三车道统一拒绝的第一步：**在清空旧值之前**判。先 clear 再判 = 页面已经被改过，
            // 「页面值不变」这条断言当场就破了。
            + PasswordGateJs()
            + "el.focus();"
            + (clear
                ? "if('value' in el){el.value='';} else if(el.isContentEditable){el.textContent='';}"
                : "")
            + "return 'OK';})()";
        string focused = EvalString(focusJs, 8000);
        if (focused == "PASSWORD")
        {
            // 不回显 text：这条回执会进会话 JSONL，密码原文一个字都不能出现。
            Program.Log("cdp-type 拒绝：目标是密码框（未清空、未发送文本）");
            return new JObj().Bool("ok", false).Str("delivery", "refused")
                .Str("errorCode", "password-field")
                .Str("error", "选择器「" + selector + "」是密码框（type=password 或 autocomplete 含 password）："
                    + "已拒绝输入，页面内容没有任何改动。不要尝试读取或填写密码，让用户自己输入。")
                .ToString();
        }
        if (focused == "NOTFOUND" || focused.Length == 0)
            return Fail("选择器「" + selector + "」在页面上没有匹配到输入框。"
                + "先 sandbox_observe 确认哪个元素可以输入（它会在输入控件上标 editable）");

        Call("Input.insertText", "{\"text\":" + Program.JsonQuote(text) + "}", 8000);
        bool submitted = false;
        if (submit)
        {
            DispatchEnter();
            submitted = true;
            Thread.Sleep(250);
        }
        Thread.Sleep(120);
        // 提交可能弹确认框（手动模式下会一直挂着）：先泵事件，挂着就别去读输入框
        PumpEvents(2000);

        // 读回只取**长度**：这是模型 / 用户打进去的原文（登录页上就是密码），回执会进会话 JSONL，
        // 落盘就收不回来。要回答的是「打进去了没有」——字符数对得上就够，值本身一个字都不回。
        // **必须回字符串**：EvalString 用 ExtractJsonString 读 `result.value`，裸数字（return 9）
        // 会被读成 null，fieldChars 恒为 -1（2026-12-12 真机 P1）。String(...) 包一层。
        string readJs = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return String(-1);"
            + "var n=(el.value !== undefined && el.value !== null) ? String(el.value).length : String(el.innerText||'').length;"
            + "return String(n);})()";
        long fieldChars = _dialogOpen ? -1 : ParseLong(EvalString(readJs, 5000), -1);
        JObj o = new JObj().Bool("ok", true).Bool("typed", true)
            .Num("chars", text.Length).Num("fieldChars", fieldChars)
            .Bool("submitted", submitted);
        AppendDialog(o);
        return o.ToString();
    }

    private void DispatchEnter()
    {
        Call("Input.dispatchKeyEvent",
            "{\"type\":\"keyDown\",\"key\":\"Enter\",\"code\":\"Enter\",\"windowsVirtualKeyCode\":13,\"nativeVirtualKeyCode\":13,\"text\":\"\\r\"}",
            5000);
        Call("Input.dispatchKeyEvent",
            "{\"type\":\"keyUp\",\"key\":\"Enter\",\"code\":\"Enter\",\"windowsVirtualKeyCode\":13,\"nativeVirtualKeyCode\":13}",
            5000);
    }

    // ── cdp-extract ──────────────────────────────────────────────────────────────

    private string ExtractText(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        string js;
        if (selector != null && selector.Trim().Length > 0)
        {
            js = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
                + "return el?String(el.innerText||el.textContent||''):'';})()";
        }
        else
        {
            js = "(function(){return document.body?String(document.body.innerText||''):'';})()";
        }
        string text = EvalString(js, 15000);
        int total = text.Length;
        bool truncated = total > TextLimit;
        if (truncated) text = text.Substring(0, TextLimit);
        if (selector != null && selector.Trim().Length > 0 && total == 0)
        {
            return new JObj().Bool("ok", true).Str("text", "")
                .Num("totalLength", 0).Bool("truncated", false)
                .Str("warning", "选择器「" + selector + "」没有匹配到元素，或它没有文本").ToString();
        }
        return new JObj().Bool("ok", true).Str("text", text)
            .Num("totalLength", total).Bool("truncated", truncated).ToString();
    }

    // ── cdp-value（PR6 验收补充）────────────────────────────────────────────────

    /**
     * 一个控件能不能被读 value。**纯函数**：--selftest-cdp 直接验（不启 Edge、不碰页面）。
     *
     * 规则只有三条：input / textarea / select 有 value；input 的 password 先拒；
     * 其余控件（div / contenteditable / 按钮）不是「可读值控件」。
     * autocomplete 单列：站点的「显示密码」只翻 type、不动 autocomplete。
     */
    internal enum ValueGateKind
    {
        Ok,
        Password,
        NotValue
    }

    internal static ValueGateKind ValueGateFor(string tag, string type, string autocomplete)
    {
        if (tag == "textarea" || tag == "select") return ValueGateKind.Ok;
        if (tag != "input") return ValueGateKind.NotValue;
        if (type == "password") return ValueGateKind.Password;
        if (autocomplete != null && autocomplete.IndexOf("password", StringComparison.Ordinal) >= 0)
            return ValueGateKind.Password;
        // file 的 value 是浏览器的假路径，不是用户输入的内容；按「没有可读值」处理
        if (type == "file") return ValueGateKind.NotValue;
        return ValueGateKind.Ok;
    }

    /** SHA-256 over UTF-8（.NET 4.0 / C# 5：SHA256Managed） */
    private static string Sha256Hex(string value)
    {
        using (SHA256Managed sha = new SHA256Managed())
        {
            byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
            StringBuilder text = new StringBuilder(bytes.Length * 2);
            for (int i = 0; i < bytes.Length; i++) text.Append(bytes[i].ToString("x2"));
            return text.ToString();
        }
    }

    /**
     * 只读一个表单控件的 value，回执**只有长度与 SHA-256**：原文不返回、不记日志。
     *
     * 两段式：先取标签 / type / autocomplete（**不碰 value**），C# 侧判定密码框；
     * 只有判定为可读才发第二条 JS 读 value，且那条 JS 再查一次密码门（防探测与读取之间
     * 页面把 type 翻成 password 的竞态）。这样密码框在任何路径上都不会被读出来。
     */
    private string ReadValue(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        if (selector == null || selector.Trim().Length == 0) return Fail("cdp-value 需要 selector 字段");

        string probeJs = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return 'NOTFOUND';"
            + "var tag=String(el.tagName||'').toLowerCase();"
            + "var t=String((el.getAttribute&&el.getAttribute('type'))||el.type||'').toLowerCase();"
            + "var ac=String((el.getAttribute&&el.getAttribute('autocomplete'))||'').toLowerCase();"
            + "return 'META\u0002'+tag+'\u0002'+t+'\u0002'+ac;})()";
        string probe = EvalString(probeJs, 8000);
        if (probe == "NOTFOUND")
            return Fail("选择器「" + selector + "」在页面上没有匹配到元素；先 sandbox_observe 确认它还在");
        string[] parts = probe.Split((char)2);
        if (parts.Length < 4 || parts[0] != "META")
            return Fail("cdp-value 读取控件信息失败（页面返回了意外结果）；先 sandbox_observe 再看一眼");

        ValueGateKind gate = ValueGateFor(parts[1], parts[2], parts[3]);
        if (gate == ValueGateKind.Password)
        {
            // 只在日志里记 selector：值没有读，也不许出现。
            Program.Log("cdp-value 拒绝：目标是密码框（未读取 value）");
            return PasswordRefusal(selector);
        }
        if (gate == ValueGateKind.NotValue)
        {
            return new JObj().Bool("ok", false).Str("errorCode", "not-value-field")
                .Str("error", "选择器「" + selector + "」不是可读值控件（只有 input / textarea / select 有 value）")
                .ToString();
        }

        string valueJs = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return 'NOTFOUND';"
            + "var t=String((el.getAttribute&&el.getAttribute('type'))||el.type||'').toLowerCase();"
            + "var ac=String((el.getAttribute&&el.getAttribute('autocomplete'))||'').toLowerCase();"
            + "if(t==='password'||ac.indexOf('password')>=0) return 'PASSWORD';"
            + "return 'OK\u0002'+String(el.value);})()";
        string result = EvalString(valueJs, 8000);
        if (result == "NOTFOUND")
            return Fail("选择器「" + selector + "」在页面上没有匹配到元素；先 sandbox_observe 确认它还在");
        if (result == "PASSWORD")
        {
            Program.Log("cdp-value 拒绝：读取前页面把目标翻成了密码框（未读取 value）");
            return PasswordRefusal(selector);
        }
        if (result == null || result.Length < 3 || !result.StartsWith("OK", StringComparison.Ordinal))
            return Fail("cdp-value 读取失败（页面返回了意外结果）；先 sandbox_observe 再看一眼");
        string value = result.Substring(3);
        string hash = Sha256Hex(value);
        // 日志只记 selector / 长度 / 哈希——永远不记 value。
        Program.Log("cdp-value：" + selector + "（" + value.Length + " 字符，sha256 " + hash + "）");
        return new JObj().Bool("ok", true).Num("chars", value.Length).Str("sha256", hash).ToString();
    }

    private static string PasswordRefusal(string selector)
    {
        return new JObj().Bool("ok", false).Str("delivery", "refused").Str("errorCode", "password-field")
            .Str("error", "选择器「" + selector + "」是密码框：已拒绝读取，页面内容没有任何改动。"
                + "不要读取或填写密码，让用户自己输入。")
            .ToString();
    }

    // ── cdp-wait ─────────────────────────────────────────────────────────────────

    private string WaitFor(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        string msText = Program.ExtractNumber(raw, "ms");
        int timeoutMs = ReadInt(raw, "timeoutMs", 8000, 250, 15000);
        Stopwatch sw = Stopwatch.StartNew();

        if (selector != null && selector.Trim().Length > 0)
        {
            string js = "(function(){return !!document.querySelector(" + Program.JsonQuote(selector) + ");})()";
            bool appeared = false;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                try { appeared = EvalBool(js, 4000); }
                catch (DialogPendingException) { throw; }
                catch { appeared = false; }
                if (appeared) break;
                Thread.Sleep(250);
            }
            return new JObj().Bool("ok", true).Bool("appeared", appeared)
                .Num("waitedMs", sw.ElapsedMilliseconds).Str("selector", selector).ToString();
        }

        if (msText != null)
        {
            long ms;
            if (!long.TryParse(msText, out ms) || ms < 0) return Fail("ms 必须是非负整数");
            if (ms > 10000) ms = 10000; // 再长就把宿主的 45s 命令线吃掉了：宁可让模型重试
            Thread.Sleep((int)ms);
            return new JObj().Bool("ok", true).Bool("appeared", true)
                .Num("waitedMs", sw.ElapsedMilliseconds).ToString();
        }

        return Fail("cdp-wait 需要 selector 或 ms 其中一个");
    }

    // ── cdp-shot ─────────────────────────────────────────────────────────────────

    // ── 截图前的密码框遮罩（浏览器车道）──────────────────────────────────────
    //
    // 为什么在出图前遮：模型吃进去的是**像素**。像素车道（Mask.cs：UIA 控件矩形 + 涂黑）
    // 看不见网页里的密码框——那是 DOM，不是 Win32 控件；只能进页面自己盖一层。遮罩只挡像素、
    // 不挡 DOM（`sandbox_extract` 仍读得到值），这条在工具描述里也写着。
    //
    // 为什么按帧注入、以及三条坑（真机 + 小样实测，照抄别重新发明）：
    //   ① 真跨进程 iframe（OOPIF）不在父帧的 `Page.getFrameTree` 里：只能从 `Target.getTargets`
    //      按 `type:"iframe"` 枚举 → `attachToTarget(flatten)` → 在那个 session 里 `Runtime.enable`
    //      → 用 `executionContextCreated` 报出的**默认上下文**注入；
    //   ② `Page.createIsolatedWorld(子帧)` 是假成功（上下文落在主帧），一次都不用；
    //   ③ 同一 frameId 有多个默认上下文（导航残留），按 origin 过滤取最新（ShotMask.PickContext）。
    //
    // 注入单位是 **document**：一个 OOPIF session 会报出多个默认上下文（它自己 + 它内部同源的
    // 嵌套子帧，后者不在父帧的帧树里），每一个都要注入——只挑 frameId == targetId 那一份，
    // 嵌套那一帧就完全不遮（验收实测那个框像素 #FFFFFF，回执却说全遮了）。
    //
    // 回执给两组数字（checked / covered）+ 一张没遮到的清单，不给「main+iframes」那种布尔：
    // 布尔会被读成「所有 iframe 都盖住了」，而事实只是「枚举到的每个 target 都试过」。
    //
    // 硬规矩：遮罩失败**绝不连坐截图**。任何一帧遮不上就记进清单并写原因，截图照拍——
    // 模型宁可拿到一张没遮的图和一句真话，也不要一条没有截图的报错。

    /** 余下预算低于这个就不进遮罩（要给 captureScreenshot 留够时间，worker 杀线 40s） */
    private const int MaskMinBudgetMs = 12000;
    /** 单帧注入 / 撤除的求值上限：iframe 的脚本卡住不能把整条命令拖到杀线 */
    private const int MaskEvalTimeoutMs = 4000;
    /** 注入之后等一帧再拍（合成器要拿到新的一帧，overlay 才会进图） */
    private const int MaskSettleMs = 160;
    /**
     * iframe 嵌套的轮数上限。一轮 = 认领当前认得出来的 OOPIF；它们的帧树里可能又有
     * 更深的 OOPIF（parentFrameId 落在外一层的树里）。真站点两三轮就到底，8 轮只是防病态环。
     */
    private const int MaskMaxIframeRounds = 8;

    /**
     * 给这一张截图按帧注入遮罩，账记进调用方的 `report`（**调用方持有它**：中途抛异常时已经
     * 注入的帧不能丢，见 Shot()）。
     *
     * 注入单位是 **document**，不是 target：一个 OOPIF session 会报出多个默认上下文
     * （它自己 + 它内部同源的嵌套子帧），每一个都要注入；注入计划由
     * `ShotMask.PlanSessionInjections` 算（自测直接验「2 个默认上下文 → 注入 2 次」）。
     */
    private void MaskForShot(ShotMaskReport report, string maskLabel)
    {
        if (RemainingMs() < MaskMinBudgetMs)
        {
            report.Note("时间预算不足（剩 " + RemainingMs() + "ms），这张没遮");
            return;
        }

        // ① 本标签页的帧清单（主帧 + 同进程子帧）。根帧是第一个。
        List<MaskFrame> tree;
        try { tree = ShotMask.ParseFrameTree(Call("Page.getFrameTree", "{}", 6000)); }
        catch (Exception ex)
        {
            report.Note("取帧树失败：" + Snippet(ex.Message));
            return;
        }
        if (tree.Count == 0)
        {
            report.Note("帧树是空的（Page.getFrameTree 没回 frame）");
            return;
        }
        string baseSession = _sessionId;
        string mainFrameId = tree[0].FrameId;

        // ② 页面 session 的上下文：主帧与同进程子帧都在它上面
        List<MaskContext> pageContexts = new List<MaskContext>();
        if (!CollectMaskContexts("", true, pageContexts, report)) return;
        // enable 期间可能重连过：以现在的 session 为准（事件就是它报的）
        List<string> known = new List<string>();
        for (int i = 0; i < tree.Count; i++) known.Add(tree[i].FrameId);
        InjectPlan(ShotMask.PlanSessionInjections(tree, pageContexts), mainFrameId, report, maskLabel);
        if (_sessionId != baseSession)
        {
            report.Note("连接重建过，跨源 iframe 这一轮没遮");
            SettleAndLogMask(report);
            return;
        }

        // ③ 本标签页的 iframe target：按 parentFrameId 认领（别的标签页的不碰），
        //    逐轮往里走——嵌套 OOPIF 的 parentFrameId 是外一层 OOPIF 帧树里的帧 id，
        //    要等外那一个的帧树拿到之后才认得出来。
        List<TargetInfo> targets = new List<TargetInfo>();
        try { targets = ParseTargets(CallBrowser("Target.getTargets", "{}", 8000)); }
        catch (Exception ex)
        {
            // 枚举不到就别假装「本页没有 iframe」：记一条整体原因（帧清单里没有可逐条列的帧）
            report.Note("Target.getTargets 失败，跨源 iframe 未遮：" + Snippet(ex.Message));
        }
        List<string> visited = new List<string>();
        for (int round = 0; round < MaskMaxIframeRounds; round++)
        {
            List<TargetInfo> batch = new List<TargetInfo>();
            List<TargetInfo> picked = ShotMask.PickIframeTargets(targets, known);
            for (int i = 0; i < picked.Count; i++)
            {
                if (HasString(visited, picked[i].Id)) continue;
                batch.Add(picked[i]);
            }
            if (batch.Count == 0) break;
            for (int i = 0; i < batch.Count; i++)
            {
                // 每个 iframe 最多 6s(enable) + 5s(帧树) + N×4s(注入)：碰到一堆卡死的 iframe
                // 时宁可少遮几个并如实报，也不能把 captureScreenshot 的时间啃掉
                if (RemainingMs() < MaskMinBudgetMs)
                {
                    // 没走到的那几个也要进「没遮到」清单：只写一句 note 的话，读者会以为
                    // 清单是完整的（与上一轮 P1 同类：说了「没遮到的都列出来了」，其实没有）
                    for (int j = i; j < batch.Count; j++)
                        report.AddMissing(batch[j].Url, "时间预算不足，这一轮没遮");
                    report.Note("时间预算不足，剩下的 iframe 没遮（" + (batch.Count - i) + " 个）");
                    SettleAndLogMask(report);
                    return;
                }
                TargetInfo t = batch[i];
                visited.Add(t.Id);
                known.Add(t.Id);
                List<string> subFrames = new List<string>();
                MaskIframe(t, subFrames, report, maskLabel);
                for (int j = 0; j < subFrames.Count; j++)
                {
                    if (!HasString(known, subFrames[j])) known.Add(subFrames[j]);
                }
                if (_sessionId != baseSession)
                {
                    report.Note("连接重建过，剩下的 iframe 这一轮没遮");
                    SettleAndLogMask(report);
                    return;
                }
            }
        }

        // 轮数用尽时更深的 OOPIF 既没遮也不在清单里——病态页面也要诚实：逐个补进清单。
        // 正常收敛（batch 空而 break）时这里一定是空的。
        List<TargetInfo> leftover = ShotMask.PickIframeTargets(targets, known);
        for (int i = 0; i < leftover.Count; i++)
        {
            if (HasString(visited, leftover[i].Id)) continue;
            report.AddMissing(leftover[i].Url,
                "嵌套层数超过 " + MaskMaxIframeRounds + " 轮上限，这一层没遮");
        }
        SettleAndLogMask(report);
    }

    /** 有帧真的盖上了吗（一块都没有就没必要等那一帧） */
    private static bool ShotMaskReportHasRegions(ShotMaskReport report)
    {
        for (int i = 0; i < report.Frames.Count; i++)
        {
            if (report.Frames[i].Injected && report.Frames[i].Regions > 0) return true;
        }
        return false;
    }

    /** 等一帧 + 一行日志（「检查了几个帧 / 盖了几个字段 / 哪几个没到」） */
    private void SettleAndLogMask(ShotMaskReport report)
    {
        if (ShotMaskReportHasRegions(report)) Thread.Sleep(MaskSettleMs);
        Program.Log("CDP 截图遮罩：检查 " + report.FramesChecked + " 帧，盖住 " + report.FieldsCovered
            + " 个字段（成功注入 " + report.FramesCovered + " 帧）"
            + (report.Error == null ? "" : "；" + report.Error));
    }

    /**
     * 一条注入计划落到实际动作：每个条目一个 document。没有上下文的条目**不跳过**——
     * 它要进回执的「没遮到」清单（否则「这个帧不存在」与「我没遮上」看起来一样）。
     */
    private void InjectPlan(List<MaskPlanItem> plan, string mainFrameId, ShotMaskReport report, string maskLabel)
    {
        for (int i = 0; i < plan.Count; i++)
        {
            MaskPlanItem item = plan[i];
            MaskFrameOutcome outcome = new MaskFrameOutcome();
            outcome.Main = mainFrameId != null && mainFrameId.Length > 0
                && string.Equals(item.FrameId, mainFrameId, StringComparison.Ordinal);
            outcome.Url = item.Url != null && item.Url.Length > 0 ? item.Url : LabelOfFrame(item.FrameId);
            if (item.Context == null)
            {
                outcome.Error = "没有可用的执行上下文";
                report.Note((outcome.Main ? "主帧" : "子帧") + "没找到默认上下文");
            }
            else
            {
                InjectMask(outcome, item.Context, report, maskLabel);
            }
            report.Frames.Add(outcome);
        }
    }

    /** 没有 url 的帧在回执里也要可辨认（只留前 8 位） */
    private static string LabelOfFrame(string frameId)
    {
        if (frameId == null || frameId.Length == 0) return "(未知帧)";
        return "(帧 " + (frameId.Length > 8 ? frameId.Substring(0, 8) : frameId) + ")";
    }

    /**
     * 一个 OOPIF：attach（或复用）它自己的 session → `Runtime.enable` → 拿**它自己的**
     * `Page.getFrameTree`（OOPIF 内部的同源嵌套子帧只在这棵树里）→ 按注入计划逐 document 注入。
     *
     * 为什么还要帧树（而不是「看到几个默认上下文就注入几次」）：树里带 url 与 parentId，
     * 回执能说出「是哪一帧没遮到」；origin 过滤也才有依据。帧树拿不到时退回纯上下文计划
     * （PlanSessionInjections 在 tree 为空时就是「每个默认上下文一份」）。
     *
     * `frameIdsOut` 回填这棵树里的帧 id（调用方拿去认领更深的嵌套 OOPIF）。
     */
    private void MaskIframe(TargetInfo target, List<string> frameIdsOut, ShotMaskReport report, string maskLabel)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            try
            {
                string sid = IframeSession(target);
                List<MaskContext> contexts = new List<MaskContext>();
                List<string> events = new List<string>();
                string reply = Exchange(sid, "Runtime.enable", "{}", 6000, events);
                string enableError = ShotMask.ScriptError(reply);
                if (enableError != null) throw new Exception(enableError);
                // 收尾要 disable 的就是这一份名单：**iframe 与页面同一套清理**，
                // 漏登记就会让这个域一直开着，导航时持续往 socket 报 executionContextCreated。
                RegisterMaskSession(report, sid);
                ShotMask.ParseContexts(events, sid, contexts);

                List<MaskFrame> subTree = new List<MaskFrame>();
                try
                {
                    string treeReply = Exchange(sid, "Page.getFrameTree", "{}", 5000, null);
                    string treeError = ShotMask.ScriptError(treeReply);
                    if (treeError == null) subTree = ShotMask.ParseFrameTree(treeReply);
                    else report.Note("iframe 帧树取不到：" + Snippet(treeError));
                }
                catch (Exception ex)
                {
                    report.Note("iframe 帧树取不到，按上下文逐个注入：" + Snippet(ex.Message));
                }

                List<MaskPlanItem> plan = ShotMask.PlanSessionInjections(subTree, contexts);
                if (plan.Count == 0) throw new Exception("iframe 里没有可用的默认上下文");
                for (int i = 0; i < plan.Count; i++)
                {
                    MaskPlanItem item = plan[i];
                    if (item.FrameId != null && item.FrameId.Length > 0 && !HasString(frameIdsOut, item.FrameId))
                        frameIdsOut.Add(item.FrameId);
                }
                InjectPlan(plan, "", report, maskLabel);
                return;
            }
            catch (Exception ex)
            {
                // 缓存的 session 可能已被浏览器收走：忘掉它，重 attach 一次
                if (attempt == 0 && ShotMask.IsStaleSessionError(ex.Message))
                {
                    _iframeSessions.Remove(target.Id);
                    continue;
                }
                MaskFrameOutcome outcome = new MaskFrameOutcome();
                outcome.Url = target.Url;
                outcome.Error = Snippet(ex.Message);
                report.Frames.Add(outcome);
                report.Note("iframe 未遮：" + Snippet(target.Url) + "（" + outcome.Error + "）");
                return;
            }
        }
    }

    /** iframe target 的 flatten session（同一连接内复用；退役的 session 由调用方的 stale 重试兜住） */
    private string IframeSession(TargetInfo target)
    {
        string sid;
        if (_iframeSessions.TryGetValue(target.Id, out sid) && sid != null && sid.Length > 0) return sid;
        string attached = CallBrowser("Target.attachToTarget",
            "{\"targetId\":" + Program.JsonQuote(target.Id) + ",\"flatten\":true}", 8000);
        sid = Program.ExtractString(attached, "sessionId");
        if (sid == null || sid.Length == 0) throw new Exception("attachToTarget 没有回 sessionId");
        _iframeSessions[target.Id] = sid;
        Program.Log("CDP 遮罩挂上 iframe：" + Snippet(target.Url) + " session " + sid);
        return sid;
    }

    /** 收尾要 disable 的 session 登记（页面与 iframe 用同一份名单） */
    private static void RegisterMaskSession(ShotMaskReport report, string sessionId)
    {
        if (sessionId == null || sessionId.Length == 0) return;
        for (int i = 0; i < report.Sessions.Count; i++)
        {
            if (string.Equals(report.Sessions[i], sessionId, StringComparison.Ordinal)) return;
        }
        report.Sessions.Add(sessionId);
    }

    private static bool HasString(List<string> list, string value)
    {
        if (value == null) return false;
        for (int i = 0; i < list.Count; i++)
        {
            if (string.Equals(list[i], value, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    /**
     * 在一个 session 上 `Runtime.enable` 并把 `executionContextCreated` 收下来。
     * `sessionOwned` = 这是页面自己的 session（走 CallSession 的重连路径；`sessionId` 忽略）；
     * 否则 `sessionId` 是某个 OOPIF 的 session（只发、不走重连）。
     * 回 false = 连 enable 都没成（这一轮就不用继续了）。
     */
    private bool CollectMaskContexts(string sessionId, bool sessionOwned, List<MaskContext> into, ShotMaskReport report)
    {
        List<string> events = new List<string>();
        string reply;
        try
        {
            if (sessionOwned) reply = CallSession(true, "Runtime.enable", "{}", 6000, events);
            else reply = Exchange(sessionId, "Runtime.enable", "{}", 6000, events);
        }
        catch (Exception ex)
        {
            report.Note("Runtime.enable 失败（" + (sessionOwned ? "主帧" : "iframe") + "）：" + Snippet(ex.Message));
            return false;
        }
        string enableError = ShotMask.ScriptError(reply);
        if (enableError != null)
        {
            report.Note("Runtime.enable 失败（" + (sessionOwned ? "主帧" : "iframe") + "）：" + Snippet(enableError));
            return false;
        }
        ShotMask.ParseContexts(events, sessionOwned ? _sessionId : sessionId, into);
        RegisterMaskSession(report, sessionOwned ? _sessionId : sessionId);
        return true;
    }

    /** 在一个已挑好的上下文里跑注入脚本，把结果记进 outcome */
    private void InjectMask(MaskFrameOutcome outcome, MaskContext ctx, ShotMaskReport report, string maskLabel)
    {
        outcome.SessionId = ctx.SessionId;
        outcome.ContextId = ctx.Id;
        try
        {
            string reply = EvalInContext(ctx.SessionId, ctx.Id, ShotMask.MaskScriptFor(maskLabel), MaskEvalTimeoutMs, null);
            string scriptError = ShotMask.ScriptError(reply);
            if (scriptError != null)
            {
                outcome.Error = Snippet(scriptError);
                report.Note((outcome.Main ? "主帧" : "子帧") + "注入失败：" + outcome.Error);
                return;
            }
            outcome.Injected = true;
            outcome.Regions = ShotMask.RegionsOf(reply);
        }
        catch (Exception ex)
        {
            outcome.Error = Snippet(ex.Message);
            report.Note((outcome.Main ? "主帧" : "子帧") + "注入失败：" + outcome.Error);
        }
    }

    /** 在指定上下文里跑一段脚本（sessionId 空串 = 页面 session，走正常重连路径） */
    private string EvalInContext(string sessionId, int contextId, string expression, int timeoutMs, List<string> events)
    {
        string paramsJson = ShotMask.EvalParams(contextId, expression);
        if (sessionId == null || sessionId.Length == 0)
            return CallSession(true, "Runtime.evaluate", paramsJson, timeoutMs, events);
        return Exchange(sessionId, "Runtime.evaluate", paramsJson, timeoutMs, events);
    }

    /**
     * 撤遮罩：把这一轮插进去的 overlay 删掉（`data-orbita-masked` 标记留着——下一次的线索）。
     * **尽力而为**：撤不掉只记日志。
     *
     * 为什么没走「重连再撤」：求值要带 `contextId`，而上下文 id 是**随 session 一起生灭**的
     * ——断链重连拿到的是新 id，旧 id 一定报 "Cannot find context"，重连帮不上忙。真正的
     * 保障在别处：MaskScriptFor 生成的脚本开头先清上一轮遗留的 `[data-orbita-mask]`，所以断链留下的
     * 残留会在**下一张截图**注入时被清掉，不会越积越多，也不挡点击（pointer-events:none）。
     */
    private void ClearShotMask(ShotMaskReport report)
    {
        if (report == null) return;
        int cleared = 0;
        for (int i = 0; i < report.Frames.Count; i++)
        {
            MaskFrameOutcome f = report.Frames[i];
            if (!f.Injected || f.ContextId <= 0) continue;
            try
            {
                EvalInContext(f.SessionId, f.ContextId, ShotMask.CleanupScript, 3000, null);
                cleared++;
            }
            catch (Exception ex)
            {
                Program.Log("CDP 撤遮罩失败（下一次注入会先清旧的）：" + ex.Message);
            }
        }
        if (cleared > 0) Program.Log("CDP 截图遮罩已撤除：" + cleared + " 帧");
        // 把 Runtime 域关回去。**页面 session 与每个 iframe session 一视同仁**：漏了 iframe
        // 这一个，它导航时会持续往这条 socket 报 executionContextCreated（验收实测：开着时
        // 持续报、disable 后为 0）。不 detach：`_iframeSessions` 是缓存，下一张截图还要用它，
        // detach 反而要重 attach（多一次往返，且会让缓存里留下失效 id）。
        for (int i = 0; i < report.Sessions.Count; i++)
        {
            string sid = report.Sessions[i];
            if (sid == null || sid.Length == 0) continue;
            try { Exchange(sid, "Runtime.disable", "{}", 3000, null); }
            catch (Exception ex)
            {
                // 回执不受影响（那张图已经拍完了）；但现场排查要知道哪个域没关回去
                Program.Log("CDP 遮罩收尾：Runtime.disable 失败（session " + sid
                    + "），下次截图会重新 enable：" + Snippet(ex.Message));
            }
        }
    }

    /** 回执 / 日志里的一句话摘要：留短、不带换行（resp 是一整读整写的文件） */
    private static string Snippet(string text)
    {
        if (text == null) return "";
        string v = text.Replace("\r", " ").Replace("\n", " ").Trim();
        if (v.Length > 120) v = v.Substring(0, 120) + "…";
        return v;
    }

    /**
     * 从 layout metrics 的某个对象里取一个整数字段（cssContentSize 的 width / height）。
     * 只在本文件用：整页截图需要页面内容尺寸，`ExtractNumber` 按字段名取会先撞上
     * layoutViewport 的 width。
     */
    private static int ExtractSizeField(string json, string section, string field)
    {
        if (json == null) return 0;
        int at = json.IndexOf("\"" + section + "\"", StringComparison.Ordinal);
        if (at < 0) return 0;
        int end = json.IndexOf('}', at);
        if (end < 0) end = json.Length;
        int fieldAt = json.IndexOf("\"" + field + "\"", at, StringComparison.Ordinal);
        if (fieldAt < 0 || fieldAt > end) return 0;
        int colon = json.IndexOf(':', fieldAt);
        if (colon < 0 || colon > end) return 0;
        int start = colon + 1;
        while (start < end && (json[start] == ' ' || json[start] == '	')) start++;
        int stop = start;
        while (stop < end && (char.IsDigit(json[stop]) || json[stop] == '.' || json[stop] == '-')) stop++;
        string text = json.Substring(start, stop - start);
        double value;
        if (!double.TryParse(text, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out value))
            return 0;
        return (int)Math.Round(value);
    }

    private string Shot(string raw, string baseName, string cmdDir)
    {
        int maxWidth = ReadInt(raw, "maxWidth", ShotMaxWidth, 320, 4096);
        // 整页截图（PR7）：captureBeyondViewport + clip = 页面内容尺寸。默认 false，逐字同旧行为。
        bool fullPage = raw != null && raw.IndexOf("\"fullPage\":true", StringComparison.Ordinal) >= 0;
        string captureArgs = "{\"format\":\"jpeg\",\"quality\":70}";
        int contentW = 0;
        int contentH = 0;
        if (fullPage)
        {
            try
            {
                string metrics = Call("Page.getLayoutMetrics", "{}", 8000);
                contentW = ExtractSizeField(metrics, "cssContentSize", "width");
                contentH = ExtractSizeField(metrics, "cssContentSize", "height");
                if (contentW <= 0 || contentH <= 0)
                    return Fail("整页截图失败：Page.getLayoutMetrics 没有给出 cssContentSize");
                captureArgs = "{\"format\":\"jpeg\",\"quality\":70,\"captureBeyondViewport\":true"
                    + ",\"clip\":{\"x\":0,\"y\":0,\"width\":" + contentW + ",\"height\":" + contentH + ",\"scale\":1}}";
            }
            catch (Exception ex)
            {
                return Fail("整页截图失败：取页面尺寸失败（" + Snippet(ex.Message) + "）");
            }
        }
        // 先遮、再拍、后撤：遮罩失败也要把图画出来（见 MaskForShot 的硬规矩）
        // overlay 上那行字由宿主按界面语言给（桥不猜语言；见 ShotMask.DefaultMaskLabel）。
        // 它拼进脚本之前会过 NormalizeMaskLabel + JsSingleQuote：长度截到 32 字，引号/反斜杠转义，
        // 换行与 U+2028 换空格——一个标签不能把整段脚本拼坏。
        string maskLabel = Program.ExtractJsonString(raw, "maskLabel");
        ShotMaskReport mask = new ShotMaskReport();
        try { MaskForShot(mask, maskLabel); }
        catch (Exception ex) { mask.Note("遮罩流程中断：" + Snippet(ex.Message)); }
        string reply;
        try
        {
            reply = Call("Page.captureScreenshot", captureArgs, 30000);
        }
        finally
        {
            ClearShotMask(mask);
        }
        string b64 = Program.ExtractJsonString(reply, "data");
        if (b64 == null || b64.Length < 1000)
            return Fail("页面截图失败：回执里没有图像数据（页面可能还在合成中，稍等再试一次）");

        byte[] jpeg = Convert.FromBase64String(b64);
        int width, height;
        Bitmap bmp = new Bitmap(new MemoryStream(jpeg));
        try
        {
            width = bmp.Width;
            height = bmp.Height;
            int longEdge = Math.Max(width, height);
            if (longEdge > maxWidth)
            {
                double scale = (double)maxWidth / longEdge;
                int outW = Math.Max(1, (int)Math.Round(width * scale));
                int outH = Math.Max(1, (int)Math.Round(height * scale));
                Bitmap scaled = new Bitmap(outW, outH);
                try
                {
                    Graphics g = Graphics.FromImage(scaled);
                    try
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.DrawImage(bmp, new Rectangle(0, 0, outW, outH),
                            new Rectangle(0, 0, width, height), GraphicsUnit.Pixel);
                    }
                    finally { g.Dispose(); }
                    jpeg = Program.EncodeJpeg(scaled, 80);
                    width = outW;
                    height = outH;
                }
                finally { scaled.Dispose(); }
            }
        }
        finally
        {
            bmp.Dispose();
        }

        string jpgName = baseName + ".jpg";
        Program.AtomicWrite(Path.Combine(cmdDir, jpgName), jpeg);

        int viewW = fullPage && contentW > 0
            ? contentW
            : (int)ParseLong(EvalString("String(window.innerWidth)", 5000), width);
        int viewH = fullPage && contentH > 0
            ? contentH
            : (int)ParseLong(EvalString("String(window.innerHeight)", 5000), height);
        Program.Log("CDP 截图完成：" + width + "x" + height + "，" + jpeg.Length + " 字节");
        JObj o = new JObj().Bool("ok", true).Str("jpeg", jpgName).Num("width", width).Num("height", height)
            .Num("nativeWidth", viewW).Num("nativeHeight", viewH)
            .Str("url", EvalString("location.href", 5000)).Str("title", EvalString("document.title", 5000));
        // 遮罩的实话：检查了几帧 / 盖住几个字段 / 哪几个没到（宿主据此给模型一句话）
        if (mask != null) mask.AppendTo(o);
        return o.ToString();
    }

    // ── cdp-upload ───────────────────────────────────────────────────────────────

    private string Upload(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        string path = Program.ExtractJsonString(raw, "path");
        if (selector == null || selector.Trim().Length == 0) return Fail("cdp-upload 需要 selector 字段");
        if (path == null || path.Trim().Length == 0) return Fail("cdp-upload 需要 path 字段（guest 绝对路径）");
        // 白名单：只认映射目录的上传子目录。DOM.setFileInputFiles 能读 guest 任意文件，
        // 不设边界的话一份被篡改的 req 就能把沙箱里读得到的东西塞进页面。
        if (!path.StartsWith(UploadRoot + "\\", StringComparison.OrdinalIgnoreCase))
            return Fail("这个文件不在允许上传的目录里：只接受 " + UploadRoot + " 下的文件（宿主会先把文件拷到这里）");
        if (!File.Exists(path)) return Fail("沙箱里看不到这个文件：" + path + "（映射目录可能还没同步完，稍等重试）");

        string doc = Call("DOM.getDocument", "{\"depth\":1}", 10000);
        string rootText = Program.ExtractNumber(doc, "nodeId");
        long rootNode = ParseLong(rootText, 0);
        if (rootNode <= 0) return Fail("取页面根节点失败（DOM.getDocument 没有回 nodeId）");
        string query = Call("DOM.querySelector",
            "{\"nodeId\":" + rootNode + ",\"selector\":" + Program.JsonQuote(selector) + "}", 8000);
        long inputNode = ParseLong(Program.ExtractNumber(query, "nodeId"), 0);
        if (inputNode <= 0)
            return Fail("选择器「" + selector + "」没有匹配到元素。先 sandbox_observe 找到文件输入框");

        string files = "[\"" + path.Replace("\\", "\\\\") + "\"]";
        string setReply = Call("DOM.setFileInputFiles",
            "{\"nodeId\":" + inputNode + ",\"files\":" + files + "}", 15000);
        string err = CdpError(setReply);
        if (err != null) return Fail("设置上传文件失败：" + err);

        JObj o = new JObj().Bool("ok", true).Str("path", path).Str("fileName", Path.GetFileName(path));
        return o.ToString();
    }

    // ── cdp-download ─────────────────────────────────────────────────────────────

    private string Download(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        string dir = Program.ExtractJsonString(raw, "dir");
        if (selector == null || selector.Trim().Length == 0) return Fail("cdp-download 需要 selector 字段");
        if (dir == null || dir.Trim().Length == 0) dir = DownloadRoot;
        if (!dir.StartsWith(@"C:\orbita-out\", StringComparison.OrdinalIgnoreCase))
            return Fail("下载目录必须是映射目录（C:\\orbita-out\\）之下，宿主才能拿到文件");
        try { Directory.CreateDirectory(dir); }
        catch (Exception ex) { return Fail("建下载目录失败：" + ex.Message); }

        // 不设这个就是 bug：默认会弹「另存为」对话框，headed 下等于把命令卡死
        string setReply = CallBrowser("Browser.setDownloadBehavior",
            "{\"behavior\":\"allow\",\"downloadPath\":" + Program.JsonQuote(dir) + ",\"eventsEnabled\":true}",
            8000);
        string setErr = CdpError(setReply);
        if (setErr != null) return Fail("设置下载行为失败：" + setErr);

        string point = ResolvePoint(selector);
        if (point == null) return Fail("选择器「" + selector + "」没有匹配到可点击的下载链接");
        string[] parts = point.Split((char)2);
        // 先记下计数：这次点击之后新完成的下载才算数
        int completedBefore = _downloadCompletedTicks;
        bool sawEventBefore = _sawDownloadEvent;
        _downloadCanceled = false;
        DispatchClick((int)ParseLong(parts[0], 0), (int)ParseLong(parts[1], 0));

        // PR5：等 `Browser.downloadProgress.state=completed`，**不是**等「目录里出现文件」。
        // 大文件在写的时候同样会在目录里出现（.crdownload），拿“文件出现”冒充完成是
        // 本 PR 要消灭的那类谎报。每轮用一条廉价的 browser 级命令把已有事件读出来。
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(DownloadWaitMs);
        bool completed = false;
        Exception pumpFailure = null;
        while (DateTime.UtcNow < deadline)
        {
            try { CallBrowser("Browser.getVersion", "{}", 2500); pumpFailure = null; }
            catch (Exception ex) { pumpFailure = ex; /* 读事件的副作用，失败就下一轮 */ }
            if (_downloadCompletedTicks > completedBefore) { completed = true; break; }
            if (_downloadCanceled) break;
            Thread.Sleep(250);
        }

        List<string> landed = ScanDownloaded(dir);
        // 没收到任何下载事件（老 Edge / 不是 Browser 域事件）时保留改前的目录轮询兼容：
        // 目录扫描已经跳过了 .crdownload / .tmp，只认写完整的文件。
        if (!completed && !_downloadCanceled) completed = !sawEventBefore && !_sawDownloadEvent && landed.Count > 0;
        if (completed) landed = ScanDownloaded(dir);
        // 浏览器中途没了：把「没有在运行」原样抛出去（宿主的缓存自愈靠这句话），
        // 不能让模型等满 25 秒后收到一条下载失败。
        if (!completed && !_downloadCanceled && pumpFailure != null && landed.Count == 0
            && pumpFailure.Message.IndexOf("没有在运行", StringComparison.Ordinal) >= 0)
            throw pumpFailure;

        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < landed.Count; i++)
        {
            if (i > 0) sb.Append(",");
            sb.Append(Program.JsonQuote(landed[i]));
        }
        sb.Append("]");
        bool ok = completed;
        JObj o = new JObj().Bool("ok", ok).Str("dir", dir).Raw("files", sb.ToString())
            .Bool("completed", completed);
        if (!ok)
        {
            o.Str("error", _downloadCanceled
                ? "下载被浏览器取消了（链接可能失效 / 服务器拒绝），没有完整文件。先 sandbox_observe 看页面状态"
                : "下载在 " + (DownloadWaitMs / 1000) + " 秒内没有完成（大文件还在写）。这不是完成："
                    + "稍后到下载目录里找写完整的文件，或重新点一次链接；不要拿半成品当结果");
        }
        return o.ToString();
    }

    /** 下载等待上限：仍在 worker 的 40s 杀线内（34s 通道预算之下） */
    private const int DownloadWaitMs = 25000;

    /** 列出目录里“写完整”的文件（放过 Chromium 的中间产物） */
    private List<string> ScanDownloaded(string dir)
    {
        List<string> landed = new List<string>();
        try
        {
            string[] files = Directory.GetFiles(dir);
            for (int i = 0; i < files.Length; i++)
            {
                string name = Path.GetFileName(files[i]);
                if (name.EndsWith(".crdownload", StringComparison.OrdinalIgnoreCase)) continue;
                if (name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)) continue;
                landed.Add(name);
            }
        }
        catch
        {
            // 目录同步抖动：回空列表，由调用方按未完成处理
        }
        return landed;
    }

    // ── cdp-key（PR5）──────────────────────────────────────────────────

    /** 键名 → CDP 的 key / code / windowsVirtualKeyCode（纯函数，--selftest-cdp 可验） */
    internal static void MapKey(string name, out string key, out string code, out int vk)
    {
        string n = name == null ? "" : name.Trim().ToLowerInvariant();
        key = n; code = ""; vk = 0;
        if (n == "enter" || n == "return") { key = "Enter"; code = "Enter"; vk = 13; return; }
        if (n == "tab") { key = "Tab"; code = "Tab"; vk = 9; return; }
        if (n == "escape" || n == "esc") { key = "Escape"; code = "Escape"; vk = 27; return; }
        if (n == "backspace") { key = "Backspace"; code = "Backspace"; vk = 8; return; }
        if (n == "delete" || n == "del") { key = "Delete"; code = "Delete"; vk = 46; return; }
        if (n == "space") { key = " "; code = "Space"; vk = 32; return; }
        if (n == "home") { key = "Home"; code = "Home"; vk = 36; return; }
        if (n == "end") { key = "End"; code = "End"; vk = 35; return; }
        if (n == "pageup") { key = "PageUp"; code = "PageUp"; vk = 33; return; }
        if (n == "pagedown") { key = "PageDown"; code = "PageDown"; vk = 34; return; }
        if (n == "insert") { key = "Insert"; code = "Insert"; vk = 45; return; }
        if (n == "up" || n == "arrowup") { key = "ArrowUp"; code = "ArrowUp"; vk = 38; return; }
        if (n == "down" || n == "arrowdown") { key = "ArrowDown"; code = "ArrowDown"; vk = 40; return; }
        if (n == "left" || n == "arrowleft") { key = "ArrowLeft"; code = "ArrowLeft"; vk = 37; return; }
        if (n == "right" || n == "arrowright") { key = "ArrowRight"; code = "ArrowRight"; vk = 39; return; }
        if (n.Length >= 2 && n[0] == 'f')
        {
            int fn;
            if (int.TryParse(n.Substring(1), out fn) && fn >= 1 && fn <= 12)
            {
                key = "F" + fn; code = "F" + fn; vk = 111 + fn; return;
            }
        }
        if (n.Length == 1)
        {
            char c = n[0];
            key = c.ToString(); code = "";
            if (c >= 'a' && c <= 'z') { code = "Key" + char.ToUpperInvariant(c); vk = char.ToUpperInvariant(c); return; }
            if (c >= '0' && c <= '9') { code = "Digit" + c; vk = c; return; }
            vk = c; return;
        }
    }

    /** 修饰键位掩码：Alt=1, Ctrl=2, Meta=4, Shift=8（CDP 约定） */
    private static int ModifierBit(string token)
    {
        if (token == "alt") return 1;
        if (token == "ctrl" || token == "control" || token == "controlormeta" || token == "meta" || token == "cmd" || token == "command") return 2;
        if (token == "shift") return 8;
        return 0;
    }

    private string PressKey(string raw)
    {
        string combo = Program.ExtractJsonString(raw, "key");
        if (combo == null || combo.Trim().Length == 0) return Fail("cdp-key 需要 key 字段（如 Enter / Tab / Control+A）");
        int repeat = ReadInt(raw, "repeat", 1, 1, 20);
        string[] tokens = combo.Split('+');
        int modifiers = 0;
        string keyName = null;
        for (int i = 0; i < tokens.Length; i++)
        {
            string t = tokens[i].Trim().ToLowerInvariant();
            if (t.Length == 0) continue;
            if (i < tokens.Length - 1) modifiers |= ModifierBit(t);
            else keyName = t;
        }
        if (keyName == null) keyName = combo.Trim().ToLowerInvariant();
        string key, code;
        int vk;
        MapKey(keyName, out key, out code, out vk);
        bool printable = keyName.Length == 1 && (modifiers & 7) == 0;
        string json = "{\"type\":\"rawKeyDown\",\"key\":" + Program.JsonQuote(key)
            + (code.Length > 0 ? ",\"code\":" + Program.JsonQuote(code) : "")
            + (vk > 0 ? ",\"windowsVirtualKeyCode\":" + vk + ",\"nativeVirtualKeyCode\":" + vk : "")
            + ",\"modifiers\":" + modifiers
            + (printable ? ",\"text\":" + Program.JsonQuote(key) : "") + "}";
        string up = "{\"type\":\"keyUp\",\"key\":" + Program.JsonQuote(key)
            + (code.Length > 0 ? ",\"code\":" + Program.JsonQuote(code) : "")
            + (vk > 0 ? ",\"windowsVirtualKeyCode\":" + vk + ",\"nativeVirtualKeyCode\":" + vk : "")
            + ",\"modifiers\":" + modifiers + "}";
        for (int i = 0; i < repeat; i++)
        {
            Call("Input.dispatchKeyEvent", json, 5000);
            Call("Input.dispatchKeyEvent", up, 5000);
        }
        Thread.Sleep(120);
        PumpEvents(2000);
        JObj o = new JObj().Bool("ok", true).Str("key", combo).Num("repeat", repeat);
        AppendDialog(o);
        return o.ToString();
    }

    // ── cdp-reload（PR5）────────────────────────────────────────────────

    private string Reload(string raw)
    {
        bool ignoreCache = Program.ExtractBool(raw, "ignoreCache");
        Stopwatch sw = Stopwatch.StartNew();
        string reply = Call("Page.reload", ignoreCache ? "{\"ignoreCache\":true}" : "{}", 12000);
        string err = CdpError(reply);
        if (err != null) return Fail("重新加载失败：" + err);
        int ready = WaitForReady(null, 15000, null, null);
        JObj o = new JObj().Bool("ok", true).Num("ms", sw.ElapsedMilliseconds)
            .Str("url", SafeEvalString("location.href", 4000))
            .Str("title", SafeEvalString("document.title", 4000));
        if (ready != ReadyOk)
            o.Str("warning", "页面在 15 秒内没有报告加载完成，可能还在渲染。先 sandbox_wait 或 sandbox_observe 看看");
        AppendDialog(o);
        return o.ToString();
    }

    // ── cdp-scroll（PR5）────────────────────────────────────────────────

    private string Scroll(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        int deltaY = (int)ParseLong(Program.ExtractNumber(raw, "deltaY"), 0);
        int deltaX = (int)ParseLong(Program.ExtractNumber(raw, "deltaX"), 0);
        if (deltaY == 0 && deltaX == 0) return Fail("cdp-scroll 需要 deltaY 或 deltaX（非 0；正值向下 / 向右）");
        int x, y;
        if (selector != null && selector.Trim().Length > 0)
        {
            string point = ResolvePoint(selector);
            if (point == null) return Fail("选择器「" + selector + "」没有匹配到可见元素；先 sandbox_observe 确认它还在");
            string[] parts = point.Split((char)2);
            x = (int)ParseLong(parts[0], 0);
            y = (int)ParseLong(parts[1], 0);
        }
        else
        {
            x = (int)ParseLong(SafeEvalString("String(Math.round(window.innerWidth/2))", 4000), 400);
            y = (int)ParseLong(SafeEvalString("String(Math.round(window.innerHeight/2))", 4000), 300);
        }
        string json = "{\"type\":\"mouseWheel\",\"x\":" + x + ",\"y\":" + y
            + ",\"deltaX\":" + deltaX + ",\"deltaY\":" + deltaY + "}";
        Call("Input.dispatchMouseEvent", json, 8000);
        Thread.Sleep(150);
        JObj o = new JObj().Bool("ok", true).Num("x", x).Num("y", y)
            .Num("deltaY", deltaY).Num("deltaX", deltaX)
            .Str("where", selector == null ? "viewport" : selector);
        AppendDialog(o);
        return o.ToString();
    }

    // ── cdp-select（PR5）────────────────────────────────────────────────

    private string SelectOption(string raw)
    {
        string selector = Program.ExtractJsonString(raw, "selector");
        if (selector == null || selector.Trim().Length == 0) return Fail("cdp-select 需要 selector 字段");
        string value = Program.ExtractJsonString(raw, "value");
        string label = Program.ExtractJsonString(raw, "label");
        string indexText = Program.ExtractNumber(raw, "index");
        if (value == null && label == null && indexText == null)
            return Fail("cdp-select 需要 value、label 或 index 之一：要选哪一项");
        string js = "(function(){var el=document.querySelector(" + Program.JsonQuote(selector) + ");"
            + "if(!el) return 'NOTFOUND';"
            + "if(String(el.tagName).toLowerCase()!=='select') return 'NOTSELECT';"
            + "var idx=-1;"
            + (value != null ? "for(var i=0;i<el.options.length;i++){if(el.options[i].value===" + Program.JsonQuote(value) + "){idx=i;break;}}" : "")
            + (label != null ? "if(idx<0){for(var j=0;j<el.options.length;j++){if(String(el.options[j].text).trim()===" + Program.JsonQuote(label) + "){idx=j;break;}}}" : "")
            + (indexText != null ? "if(idx<0)idx=" + ParseLong(indexText, -1) + ";" : "")
            + "if(idx<0||idx>=el.options.length) return 'NOOPTION';"
            + "el.selectedIndex=idx;"
            + "try{el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}catch(e){}"
            + "return [el.options[idx].value,String(el.options[idx].text),String(idx)].join('\\u0002');})()";
        string result = EvalString(js, 8000);
        if (result == "NOTFOUND") return Fail("选择器「" + selector + "」没有匹配到元素；先 sandbox_observe 确认它是那个 <select>");
        if (result == "NOTSELECT") return Fail("选择器「" + selector + "」不是 <select>（原生下拉框）。自绘下拉菜单请用 sandbox_click");
        if (result == "NOOPTION") return Fail("没有匹配到要选的那一项：检查 value / label / index 是否真的存在（sandbox_observe 看页面）");
        PumpEvents(2000);
        string[] f = result.Split((char)2);
        JObj o = new JObj().Bool("ok", true).Str("selector", selector)
            .Str("value", f.Length > 0 ? f[0] : "").Str("label", f.Length > 1 ? f[1] : "")
            .Num("index", (int)ParseLong(f.Length > 2 ? f[2] : "-1", -1));
        AppendDialog(o);
        return o.ToString();
    }

    /**
     * 把 socket 里已经到达的事件读出来（下载 / 对话框 / popup 附着）。
     * 用一条 browser 级命令当泵：事件会在它的回执之前被 Exchange 读到并处理。
     * 失败吞掉（通道坏了由后续命令按「没有在运行」自愈）。
     */
    private void PumpEvents(int timeoutMs)
    {
        try { CallBrowser("Browser.getVersion", "{}", timeoutMs); }
        catch { }
    }

    // ── cdp-dialog（PR5）────────────────────────────────────────────────

    private string Dialog(string raw)
    {
        string perform = Program.ExtractJsonString(raw, "perform");
        if (perform == null || perform.Trim().Length == 0) perform = "policy";
        perform = perform.Trim().ToLowerInvariant();
        if (perform != "accept" && perform != "dismiss" && perform != "input" && perform != "policy")
            return Fail("cdp-dialog 的 perform 只能是 accept / dismiss / input / policy，收到：" + perform);

        // policy：只改后续策略；不碰当前对话框
        if (perform == "policy")
        {
            // auto 是布尔字段：缺省 true，给了就必须按 true/false/1/0/yes/no/on/off 解析。
            // 以前用 ExtractString 读它：裸 false 读成 null → 静默回落 true，手动模式整个失效。
            bool auto = true;
            if (Program.HasField(raw, "auto")) auto = Program.ExtractBool(raw, "auto");
            _autoDialog = auto;
            Program.Log("CDP 对话框策略：" + (auto ? "自动处理" : "等待手动处理"));
            return new JObj().Bool("ok", true).Str("perform", "policy").Bool("auto", auto).ToString();
        }

        // 先把已经到达的事件读出来（可能就有一条 dialogOpening 躺在 socket 里），
        // 但**不自动处理**：模型明确说要自己处理这一个。
        _allowAutoThisCall = false;
        try { CallBrowser("Browser.getVersion", "{}", 2500); }
        catch { }
        finally { _allowAutoThisCall = true; }

        if (!_dialogOpen)
        {
            JObj none = new JObj().Bool("ok", true).Bool("open", false).Bool("handled", false)
                .Str("perform", perform).Bool("auto", _autoDialog)
                .Str("lastType", _lastDialogType).Str("lastMessage", _lastDialogMessage)
                .Str("lastAction", _lastDialogAction)
                .Num("lastInputChars", _lastDialogAction == "input" ? -1 : 0);
            return none.ToString();
        }

        string text = Program.ExtractJsonString(raw, "text");
        string dialogSession = _dialogSessionId.Length > 0 ? _dialogSessionId : _sessionId;
        bool ok;
        if (perform == "dismiss") ok = HandleDialogInternal(dialogSession, false, null);
        else if (perform == "input") ok = HandleDialogInternal(dialogSession, true, text == null ? "" : text);
        else ok = HandleDialogInternal(dialogSession, true, null);
        JObj o = new JObj().Bool("ok", ok).Bool("open", false).Bool("handled", ok)
            .Str("perform", perform).Bool("auto", _autoDialog)
            .Str("type", _lastDialogType).Str("message", _lastDialogMessage)
            .Str("action", _lastDialogAction)
            // prompt 输入的**长度**可以回，原文一个字都不回（可能被当成密码）
            .Num("inputChars", perform == "input" && text != null ? text.Length : 0);
        if (!ok) o.Str("error", "浏览器没有接受处理这个对话框（可能它已经不在 / 页面已导航）。先 sandbox_screenshot 看一眼");
        return o.ToString();
    }

    // ── cdp-pdf（PR5）───────────────────────────────────────────────────

    private string PrintPdf(string raw)
    {
        string dir = Program.ExtractJsonString(raw, "dir");
        if (dir == null || dir.Trim().Length == 0) dir = DownloadRoot;
        if (!dir.StartsWith(@"C:\orbita-out\", StringComparison.OrdinalIgnoreCase))
            return Fail("PDF 目录必须是映射目录（C:\\orbita-out\\）之下，宿主才能拿到文件");
        try { Directory.CreateDirectory(dir); }
        catch (Exception ex) { return Fail("建 PDF 目录失败：" + ex.Message); }

        string name = Program.ExtractJsonString(raw, "fileName");
        string checkedName = CheckPdfName(name);
        if (checkedName == null)
            return Fail("fileName 只能是单纯文件名（不能带路径分隔符、.. 或保留字符），扩展名 .pdf 会自动补上");
        bool landscape = Program.ExtractBool(raw, "landscape");
        bool background = true;
        string bg = Program.ExtractString(raw, "printBackground");
        if (bg != null) background = bg.Trim().ToLowerInvariant() != "false";

        string paramsJson = "{\"printBackground\":" + (background ? "true" : "false")
            + ",\"landscape\":" + (landscape ? "true" : "false")
            + ",\"paperWidth\":8.27,\"paperHeight\":11.69"
            + ",\"marginTop\":0.4,\"marginBottom\":0.4,\"marginLeft\":0.4,\"marginRight\":0.4,"
            + "\"preferCSSPageSize\":false}";
        string reply = Call("Page.printToPDF", paramsJson, 20000);
        string err = CdpError(reply);
        if (err != null) return Fail("打印 PDF 失败：" + err);
        string b64 = Program.ExtractJsonString(reply, "data");
        if (b64 == null || b64.Length < 100)
            return Fail("打印 PDF 失败：回执里没有 PDF 数据（页面可能还在加载，稍等重试一次）");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(b64); }
        catch (Exception ex) { return Fail("打印 PDF 失败：回执数据不是合法 base64（" + ex.Message + "）"); }
        string full = Path.Combine(dir, checkedName);
        try { Program.AtomicWrite(full, bytes); }
        catch (Exception ex) { return Fail("写 PDF 失败：" + ex.Message); }
        Program.Log("CDP 打印 PDF 完成：" + checkedName + "，" + bytes.Length + " 字节");
        return new JObj().Bool("ok", true).Str("dir", dir).Str("file", checkedName)
            .Str("path", full).Num("bytes", bytes.Length)
            .Str("url", SafeEvalString("location.href", 3000))
            .Str("title", SafeEvalString("document.title", 3000)).ToString();
    }

    /** PDF 文件名校验（纯函数）：只允许单纯名字，不合法回 null；缺省补 .pdf */
    internal static string CheckPdfName(string name)
    {
        string n = name == null ? "" : name.Trim();
        if (n.Length == 0) n = "page-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".pdf";
        if (n.Length > 120) return null;
        if (n.IndexOf('\\') >= 0 || n.IndexOf('/') >= 0 || n.IndexOf(':') >= 0) return null;
        if (n.IndexOf("..", StringComparison.Ordinal) >= 0) return null;
        char[] bad = new char[] { '<', '>', '"', '|', '?', '*' };
        for (int i = 0; i < bad.Length; i++) if (n.IndexOf(bad[i]) >= 0) return null;
        if (!n.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) n += ".pdf";
        return n;
    }

    // ── cdp-tabs ─────────────────────────────────────────────────────────────────

    private string Tabs(string raw)
    {
        string op = Program.ExtractString(raw, "op");
        if (op == null || op.Length == 0) op = "list";
        // 先校验 op 再碰 CDP：否则一个写错的 op 会把 Edge 拉起来（且报错说的是别的事）
        if (op != "list" && op != "switch")
            return Fail("cdp-tabs 的 op 只能是 list 或 switch，收到：" + op);
        List<TargetInfo> pages = PageTargets();

        if (op == "switch")
        {
            int index = ReadInt(raw, "index", 0, 0, 100);
            if (index >= pages.Count)
                return Fail("没有第 " + index + " 个标签页（当前一共 " + pages.Count + " 个）");
            // D11：手动 pending dialog 时**不能** CloseSocket + 清 _sessionId 重建：
            // 旧页面的对话框还在，重连时 Target.attachedToTarget 事件会让新 attach 丢掉回执，
            // 之后每条命令都死在同一句。直接回可恢复错误、原样保留 session，模型先 accept/dismiss。
            if (_dialogOpen)
                return DialogPendingFail("cdp-tabs switch");
            string switchTarget = pages[index].Id;
            CloseSocket();
            _sessionId = "";
            _deadTargetId = ""; // 模型显式要换到这个标签页：它就不再被剔除了
            // 只 attach 一次：把目标交给 ConnectAndAttachWithRetry，不要紧跟着再 Attach 一遍。
            // 同一 target 双 attach 会让 dialogOpening 投递两次，手动对话框从此处理不掉。
            _targetId = switchTarget;
            ConnectAndAttachWithRetry(switchTarget);
            // 把目标标签页**带到前台**：后台页的 Input.dispatchMouseEvent / wheel 会被 Blink
            // 节流（真机：切回主页面后 scroll/right/double 5–8s 超时且不生效）。
            // 失败不阻断切换（attach 已经成功），只记一行。
            try
            {
                string frontReply = Call("Page.bringToFront", "{}", 5000);
                string frontErr = CdpError(frontReply);
                if (frontErr != null) Program.Log("CDP 切换标签页后 bringToFront 返回错误：" + Snippet(frontErr));
            }
            catch (Exception ex)
            {
                Program.Log("CDP 切换标签页后 bringToFront 失败：" + Snippet(ex.Message));
            }
            pages = PageTargets();
        }

        return new JObj().Bool("ok", true).Raw("tabs", TabsJson(pages))
            .Num("active", ActiveIndex(pages)).Num("count", pages.Count).ToString();
    }

    // ── 通用小工具 ───────────────────────────────────────────────────────────────

    private int ReadInt(string raw, string field, int fallback, int min, int max)
    {
        string text = Program.ExtractNumber(raw, field);
        int value;
        if (text == null || !int.TryParse(text, out value)) return fallback;
        if (value < min) value = min;
        if (value > max) value = max;
        return value;
    }

    private long ParseLong(string text, long fallback)
    {
        long value;
        if (text == null || !long.TryParse(text, out value)) return fallback;
        return value;
    }

    private string Fail(string message)
    {
        return new JObj().Bool("ok", false).Str("error", message).ToString();
    }
}

/** pending dialog 挡住了本次 session 级命令（由 Execute 转成结构化可恢复回执）。 */
internal sealed class DialogPendingException : Exception
{
    public DialogPendingException() : base("页面还有未处理的 JS 对话框") { }
}

/**
 * 一个 CDP target（Target.getTargets 的一条）。
 *
 * 从 CdpSession 里提出来是为了让「挑 target 的规则」（CdpSession.ChooseTargetId）能被宿主上的
 * 自测直接验：那三条规则是纯函数，不启 Edge 也能测。
 */
internal sealed class TargetInfo
{
    public string Id = "";
    public string Type = "";
    public string Url = "";
    public string Title = "";
    /** 只对 `type:"iframe"` 有意义：这个 iframe 挂在哪个帧下面（用来认领「属于本标签页」） */
    public string ParentFrameId = "";
}

/** 极简 JSON 对象构造器：只为了不用手数逗号（手拼 `,,` 是 cupprobe 踩过的坑） */
internal sealed class JObj
{
    private readonly StringBuilder _sb = new StringBuilder("{");
    private bool _first = true;

    private void Next(string key)
    {
        if (!_first) _sb.Append(",");
        _first = false;
        _sb.Append(Program.JsonQuote(key)).Append(":");
    }

    public JObj Str(string key, string value)
    {
        Next(key);
        _sb.Append(Program.JsonQuote(value == null ? "" : value));
        return this;
    }

    public JObj Num(string key, long value)
    {
        Next(key);
        _sb.Append(value);
        return this;
    }

    public JObj Bool(string key, bool value)
    {
        Next(key);
        _sb.Append(value ? "true" : "false");
        return this;
    }

    /** 已经序列化好的 JSON 片段（数组 / 嵌套对象） */
    public JObj Raw(string key, string json)
    {
        Next(key);
        _sb.Append(json == null ? "null" : json);
        return this;
    }

    public override string ToString()
    {
        return _sb.ToString() + "}";
    }
}

/**
 * CDP 侧的两个纯函数与常量（0.7.0 起不再是「会话注册表」）。
 *
 * 0.6.0 之前这里是一张会话表：按 session 路由、执行 4 个实例的上限、空闲回收。
 * 0.7.0 把执行搬进了**每会话一个 worker 子进程**（WorkerHost.cs）之后，那张表就由
 * 「哪个 worker 进程」本身表达了——资源上限也在主桥（谁负责拉 worker，谁计数）。
 * 留在这里的只有：命令名白名单（主桥据此判「未知的 CDP 命令」）、会话 id 安全化
 * （**与宿主 shared/computer-use.ts 的 safeBrowserSessionId 逐字一致**）、上限那句话
 * （模型看得见的文案，自测断言它）、以及删 profile 目录。
 */
internal static class CdpSessions
{
    /** 与 shared/computer-use.ts 的 COMPUTER_USE_BROWSER_MAX 同值（桥是执行者，宿主只是转述） */
    internal const int MaxBrowsers = 4;

    /** 与 shared/computer-use.ts 的 COMPUTER_USE_BROWSER_IDLE_MS 同值 */
    internal const int IdleReapMs = 5 * 60 * 1000;

    /** 与 COMPUTER_USE_DEFAULT_BROWSER_SESSION 同值 */
    private const string DefaultKey = "default";

    /** 会话 id 进目录名之前截断到这么长（Windows 路径长度 + 可读性的折中） */
    private const int MaxKeyLength = 48;

    internal static bool IsKnown(string command)
    {
        return command == "cdp-start" || command == "cdp-stop" || command == "cdp-status"
            || command == "cdp-nav" || command == "cdp-observe" || command == "cdp-click"
            || command == "cdp-type" || command == "cdp-extract" || command == "cdp-value" || command == "cdp-wait"
            || command == "cdp-shot" || command == "cdp-upload" || command == "cdp-download"
            || command == "cdp-tabs" || command == "cdp-key" || command == "cdp-reload"
            || command == "cdp-scroll" || command == "cdp-select" || command == "cdp-dialog"
            || command == "cdp-pdf";
    }

    /**
     * 上限文案。**自测断言它**提到 cdp-stop 与「最多 4 个」——模型只有这句话能照着做：
     * 它看不见 UI，也不知道还有几个实例、该停哪一个。宿主 cdp.ts 里有一份同义的中文
     * （computerUseBrowserErrors.tooMany），两边都在模型看得见的路径上。
     */
    internal static string TooManyMessage()
    {
        return "沙箱里同时最多 " + MaxBrowsers + " 个浏览器，先 cdp-stop 一个再开新的（不用的实例在空闲 "
            + (IdleReapMs / 60000) + " 分钟后自动回收）";
    }

    /** 桥在 guest 里的 out 目录（.wsb 把宿主的 computerUseDir 映射到这里；与 LogonCommand 的 junction 一致） */
    internal const string GuestOutDir = @"C:\orbita-out";

    /**
     * guest 本地的 worker 命令目录根。与 profile 同源（`C:\orbita-browser`）：那里**不是**
     * 映射文件夹，文件系统操作不经过 RDP 驱动器重定向。
     */
    internal const string LocalWorkerRoot = @"C:\orbita-browser\worker";

    /**
     * 这个会话的 worker 命令目录（桥与 worker 之间那一跳）。
     *
     * 为什么真机上必须挪出映射目录（2026-10-25，两侧各自的证据）：
     *   worker 的回执里写着 `"ms":343`（它自己量的导航），而宿主等到的是 2652ms——那 2.3s
     *   在 worker 写完回执之后；反过来，桥写进 req 之后 worker 侧也要 0.2–0.9s 才看见。
     *   映射文件夹走 RDP 驱动器重定向，元数据（包括「这个文件不存在」）是缓存过的，
     *   刚写出来的文件在一两秒内看不见。这一跳是 guest 里两个进程之间的事，没有任何理由
     *   经过一张重定向的盘。
     *
     * 回落：本地目录建不出来（权限 / 盘满）就回到 `out\worker\<键>\cmd`——行为与 0.7.x
     * 逐字一致，只是慢。日志里会说清用的是哪一个。
     */
    internal static string WorkerCmdDir(string outDir, string key)
    {
        if (!IsGuestOutDir(outDir)) return WorkerCmdDirPath(outDir, key, false); // 宿主自测 / 别的挂载点
        string mapped = WorkerCmdDirPath(outDir, key, false);
        string local = WorkerCmdDirPath(outDir, key, true);
        try
        {
            System.IO.Directory.CreateDirectory(local);
            return local;
        }
        catch (Exception ex)
        {
            Program.Log("worker 命令目录建不到本地盘（" + local + "：" + ex.Message + "），回落到映射目录 " + mapped);
            return mapped;
        }
    }

    /** 两个候选位置（**纯函数**，不做任何 IO；自测直接验字符串）：local 与否只决定根目录 */
    internal static string WorkerCmdDirPath(string outDir, string key, bool local)
    {
        if (local) return System.IO.Path.Combine(LocalWorkerRoot, key);
        return System.IO.Path.Combine(System.IO.Path.Combine(outDir, "worker", key), "cmd");
    }

    /** 是不是真机的 out 目录（只有它才把 worker 的命令目录挪到本地盘）。**纯函数** */
    internal static bool IsGuestOutDir(string outDir)
    {
        if (outDir == null) return false;
        string value = outDir.Trim().TrimEnd('\\', '/');
        return string.Equals(value, GuestOutDir, StringComparison.OrdinalIgnoreCase);
    }

    /** 删掉一个会话的本地 worker 命令目录（stop / 空闲回收）。删不掉只记日志，下次启动会复用 */
    internal static void DeleteWorkerCmdDir(string dir)
    {
        if (dir == null || dir.Length == 0) return;
        try
        {
            if (System.IO.Directory.Exists(dir)) System.IO.Directory.Delete(dir, true);
        }
        catch (Exception ex)
        {
            Program.Log("删除 worker 命令目录失败（" + dir + "）：" + ex.Message);
        }
    }

    /** 会话键 → profile 目录（两边同一个规则：C:\orbita-browser\sessions\<键>） */
    internal static string ProfileDir(string key)
    {
        return System.IO.Path.Combine(@"C:\orbita-browser\sessions", key);
    }

    /**
     * 删掉一个会话的 profile 目录（显式 stop / 空闲回收）。**删不掉只记日志**：
     * Edge 刚被杀时文件句柄可能还没全放开，删不动是常态；残留目录不占名额，
     * 下次同会话启动时会被自己复用。
     */
    internal static void DeleteProfile(string key)
    {
        string dir = ProfileDir(key);
        try
        {
            if (System.IO.Directory.Exists(dir)) System.IO.Directory.Delete(dir, true);
        }
        catch (Exception ex)
        {
            Program.Log("删除 profile 目录失败（" + dir + "）：" + ex.Message);
        }
    }

    /**
     * 安全化（与 shared/computer-use.ts 的 safeBrowserSessionId **逐字一致**）：
     * 只允许 `[A-Za-z0-9_-]`，其余换 `_`，最长 48；空 / 缺省回落 `default`。
     *
     * 为什么必须有这一关：键会拼进 `C:\orbita-browser\sessions\<键>`——带 `..` 或 `\`
     * 的会话 id 能把 profile 目录指到 guest 的任意位置（那目录里全是可执行配置）。
     * 同时它也是「两个宿主会话不会在桥侧撞成同一个浏览器」的保证，以及 worker 目录名
     * （`out\worker\<键>`）与命令文件名前缀的来源。
     */
    internal static string SafeSessionId(string raw)
    {
        if (raw == null || raw.Length == 0) return DefaultKey;
        StringBuilder sb = new StringBuilder(MaxKeyLength);
        for (int i = 0; i < raw.Length && sb.Length < MaxKeyLength; i++)
        {
            char c = raw[i];
            bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                || c == '_' || c == '-';
            sb.Append(ok ? c : '_');
        }
        return sb.Length == 0 ? DefaultKey : sb.ToString();
    }
}

/**
 * 前台窗口守卫（0.11.0）：把「起 Edge 时被抢走的前台」还回去。
 *
 * 要解决的问题（真机，不是理论）：浏览车道（sandbox_*）与像素车道（computer_*）用不同的
 * 租约键，可以并行。会话 A 正抓着 desktop:exclusive 用 SendInput 打字，会话 B 的 cdp-start
 * 弹出自己的 Edge 窗口——Edge 把前台抢走，于是 A 后面那些字符落进了 B 的网页（脏输入，
 * 而 A 以为自己还在往原来的窗口里写）。
 *
 * 真机实测（2026-10-27，Windows Sandbox / Edge 154，脚本见会话工作台）：
 *   · 起第二个 Edge：+326ms 与 +740ms **各抢一次**前台（第二次是首帧/导航之后）；
 *   · `SetForegroundWindow(prev)` 两次都立刻成功（返回 TRUE，下一次 GetForegroundWindow 就是 prev）；
 *   · STARTUPINFO.wShowWindow = SW_SHOWNOACTIVATE 起 Edge：**仍然抢**（+236ms）——所以不走
 *     CreateProcess 那条重路；
 *   · 起完后只对 Edge 窗口 ShowWindow(SW_SHOWNOACTIVATE)：不改变前台，窗口照样是前台。
 * 因此唯一有效且便宜的做法是「抢回来」，而且要盯住第二波——所以判定循环要求连续几轮
 * 都读到 prev 才算稳定，不是「调过一次 SetForegroundWindow」就算完。
 *
 * 三条硬约束（来自像素车道，不能推翻）：窗口必须可见、不最小化、在屏幕内——
 * 所以「最小化 / 挪到屏幕外」都不是答案；允许窗口出现，只有键盘焦点 / 前台必须还回去。
 *
 * 判定是**纯函数**（Poll / Settle 收 read 与 raise 两个委托），宿主上用 --selftest-foreground
 * 注入假 GetForegroundWindow 就能测；真机只验「它真的把前台还回去了」。
 */
internal sealed class ForegroundStats
{
    /** 起 Edge 之前的前台窗口（0 = 当时没有前台窗口） */
    internal long Prev;
    /** 最近一次读到的前台窗口 */
    internal long Final;
    /** 采样次数（含抢回来之后的复读） */
    internal int Samples;
    /** 被抢的次数（每次采样发现 ≠ prev 记一次） */
    internal int Steals;
    /** 尝试置前的次数 */
    internal int Raises;
    /** 置前 API 都失败过的次数（最终判据仍看 GetForegroundWindow） */
    internal int RaiseFailures;
    /** 第一次被抢的时刻（DateTime.UtcNow.Ticks：Environment.TickCount 只有 15.6ms 粒度，窗口期实测十几毫秒，会全被读成 0） */
    internal long FirstStealTick;
    /** 判定通过的时刻（同上） */
    internal long RestoredTick;
    /** 回执前的判定结果：true = 返回时前台就是 prev */
    internal bool Restored;

    /** 窗口期时长（毫秒）：从第一次被抢到重新回到 prev。日志用它说清「已派发未验证」有多长 */
    internal long WindowMs()
    {
        if (FirstStealTick == 0 || RestoredTick == 0) return 0;
        long diff = (RestoredTick - FirstStealTick) / TimeSpan.TicksPerMillisecond;
        return diff < 0 ? 0 : diff;
    }
}

internal static class Foreground
{
    /** 采样间隔：真机上抢前台是窗口创建那一拍的事，10–20ms 是「压得住」与「不烧 CPU」的折中 */
    internal const int PollMs = 15;

    /** 判定稳定所需的连续轮数（4 × 15ms ≈ 60ms：第二波抢前台在第一波之后 ~400ms，由预算兜住） */
    internal const int StableRounds = 4;

    /** 回执前收尾的预算：Edge 起完到真正落定约 700ms（真机），给到 1.2s 仍远小于主桥 40s 命令线 */
    internal const int SettleBudgetMs = 1200;

    /** 重启那条路的收尾预算（它夹在一条命令中段，压到 600ms） */
    internal const int RestartSettleBudgetMs = 600;

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    /** 当前前台窗口的 hwnd（0 = 没有前台窗口：沙箱刚登录时就是这样） */
    internal static long Current()
    {
        return GetForegroundWindow().ToInt64();
    }

    /**
     * 把 hwnd 置为前台。第一次失败时**attach 到当前前台线程**再试一次：
     * Windows 的前台锁会拒绝「不在前台的进程」调用 SetForegroundWindow，
     * 而 attach 之后调用线程被视为前台线程的一部分（这是这个限制的常规绕法）。
     * 返回值只是 API 的结果，**判据永远是 GetForegroundWindow() == hwnd**。
     */
    internal static bool Raise(long hwnd)
    {
        IntPtr target = new IntPtr(hwnd);
        if (SetForegroundWindow(target)) return true;
        long fg = Current();
        if (fg == 0) return false;
        uint fgThread = GetWindowThreadProcessId(new IntPtr(fg), IntPtr.Zero);
        if (fgThread == 0) return false;
        uint self = GetCurrentThreadId();
        bool attached = AttachThreadInput(fgThread, self, true);
        bool ok = SetForegroundWindow(target);
        if (attached) AttachThreadInput(fgThread, self, false);
        return ok;
    }

    /**
     * 一次采样（纯逻辑）：读到 prev 就什么都不做；读到别的就抢回来并复读一次。
     * 返回采样后的前台窗口。
     */
    internal static long Poll(long prev, Func<long> read, Func<long, bool> raise, ForegroundStats stats)
    {
        long fg = read();
        stats.Samples++;
        stats.Final = fg;
        // prev == 0：起 Edge 之前就没有前台窗口，没有可还原的对象（不把「有新窗口」记成被抢）
        if (prev == 0 || fg == prev) return fg;
        stats.Steals++;
        if (stats.FirstStealTick == 0) stats.FirstStealTick = DateTime.UtcNow.Ticks;
        stats.Raises++;
        if (!raise(prev)) stats.RaiseFailures++;
        else stats.RestoredTick = DateTime.UtcNow.Ticks;
        fg = read();
        stats.Samples++;
        stats.Final = fg;
        if (fg == prev) stats.RestoredTick = DateTime.UtcNow.Ticks;
        return fg;
    }

    /** 生产用：拿真窗口 + 真置前 + 真睡眠 */
    internal static long PollInGuest(long prev, ForegroundStats stats)
    {
        return Poll(prev, Current, Raise, stats);
    }

    /**
     * 等「前台稳定在 prev」的判定循环（纯逻辑，注入 read / raise / sleep 可在宿主上测）。
     *
     * 为什么要求**连续 stableRounds 轮**：真机实测第二波抢前台在第一波之后约 400ms 才到，
     * 只验一次会当场判「已还原」，然后前台又被抢走——回执就变成假成功。
     *
     * 返回 true = 返回时前台就是 prev（判据是 GetForegroundWindow，不是 API 返回值）。
     */
    internal static bool Settle(long prev, Func<long> read, Func<long, bool> raise, int stableRounds,
        int maxRounds, Action<int> sleep, ForegroundStats stats)
    {
        if (prev == 0) return true; // 没有可还原的对象
        if (stableRounds < 1) stableRounds = 1;
        if (maxRounds < stableRounds) maxRounds = stableRounds;
        int stable = 0;
        for (int i = 0; i < maxRounds; i++)
        {
            long fg = Poll(prev, read, raise, stats);
            if (fg == prev)
            {
                stable++;
                if (stable >= stableRounds) return true;
            }
            else
            {
                stable = 0;
            }
            if (sleep != null) sleep(PollMs);
        }
        return stats.Final == prev;
    }

    /** 生产用：在 guest 里把前台还回去并验过（预算 budgetMs） */
    internal static bool SettleInGuest(ForegroundStats stats, int budgetMs)
    {
        if (stats == null) return true;
        if (budgetMs < PollMs * StableRounds) budgetMs = PollMs * StableRounds;
        int maxRounds = budgetMs / PollMs;
        return Settle(stats.Prev, Current, Raise, StableRounds, maxRounds, Sleep, stats);
    }

    private static void Sleep(int ms)
    {
        Thread.Sleep(ms);
    }
}
