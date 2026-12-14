// Orbita guest bridge —— 跑在 Windows Sandbox 内的极简命令执行器。
//
// 通道 = **两条，一条语义**（0.8.0）。
//
//   ① TCP（优先）：桥在 guest 里监听一个系统分配的端口，把 port / token / ipv4 通告到
//      bridge.json；宿主主动连进来，一行一条 JSON（TcpChannel.cs）。为什么换：文件协议
//      每一跳传播实测 2.9–7.5 秒（guest 内部只有毫秒级），而 2026-10-25 的隔离沙箱实验里
//      宿主→guest 的 TCP 是握手 30ms、小包中位 1ms、64KB 往返 2–6ms，两侧都不用动防火墙。
//   ② 文件（回退 + 老宿主）：宿主防火墙曾把宿主↔沙箱的 TCP 当成不可测（2026-10-10 真机：
//      ICMP 通、TCP 被丢），而 .wsb 读写映射文件夹双向实时同步、每次都可靠。宿主把命令写进
//      out/cmd/<名字>.req.json（tmp+rename），桥轮询执行，结果写 <名字>.resp.json（截图的
//      JPEG 是同名 .jpg 兄弟文件），然后删掉 req；宿主读完响应后负责清理 resp/jpg。
//      这条通道的一条行为都没改：它就是没有 TCP 时的唯一通道，也是升级/降级时的安全网。
//
// 命令：ping（就绪探针）、screenshot（截主屏）、win-list / win-shot（按窗口截图，WinShot.cs）、
// uia-list / uia-act（按控件动作，Uia.cs）、click / type / key / scroll（SendInput 注入），
// 以及 PR3 的 cdp-*（沙箱内 Edge 的 CDP 语义命令，实现在 Cdp.cs 的 CdpSession）。
// CDP 的 WebSocket 只在 guest 内（桥 ↔ 同机 Edge 的 127.0.0.1 端口），不过映射目录。
//
// ⚠ 0.7.0 起 **cdp-* 由该会话自己的 worker 子进程执行**（WorkerHost.cs）：桥是单线程轮询，
//   一条卡住的导航 / 截图会把整条桥堵死（队头阻塞），而一个会话的浏览器卡住不该拖累别的会话。
//   所以主桥只做转写 + 后台等待，超时就把 worker 连它的 Edge 一起杀掉。宿主侧协议**未变**。
//
// 轮询：**直探下一个序号的文件名**（File.Exists），不是目录枚举——映射文件夹的目录枚举
//   会被 RDP 驱动器重定向的缓存卡住（win+r 后 ~20s 看不见新文件，2026-10-14 真机实测）。
//   为什么、实测数据与兜底对齐都在 PollOnce 的注释里。
//
// ⚠ 输入类命令（click / type / key / scroll）**只允许在沙箱里执行**：SendInput 注入的是
//   当前会话的真实输入流，在宿主上跑就会劫持用户正在用的鼠标键盘（用户可能在开会、
//   共享屏幕）。桥的设计前提就是「跑在沙箱内」，宿主侧代码一律不得在宿主机上跑这些命令。
//
// 测试缝：请求里带 "dryRun":true 时，输入类命令**只解析不注入**，回执带解析结果
//   （坐标 / 键名→VK / 原文）。宿主上跑 guest-bridge/bridge.test.mjs 验键名映射与参数校验
//   就走它——宿主上真注入是红线。宿主主进程永远不发这个字段。
//
// 测试缝 2：桥启动时带 `--no-browser` 时，CDP 命令的**启动 Edge**那一步直接报错，
//   已经跑着的会话仍然工作。为什么需要：在宿主上跑 bridge.test.mjs 时，一条
//   cdp-nav / cdp-observe 就会去 Process.Start msedge.exe——那是用户的真实浏览器进程，
//   属于红线。带这个参数就能把参数校验、错误文案、幂等分派全验一遍，而不碰 Edge。
//   生产（.wsb 的 LogonCommand）不带它。
//
// 测试缝 3：桥启动时带 `--test-hooks` 时，像素命令认 "forceInsertCount": N——**真的只送
//   前 N 个事件**（截数组后照常调 SendInput），于是 partial 分支（补发 UP + delivery:partial）
//   能在真桌面上跑通。真机不放这条缝时 partial 几乎触发不了（SendInput 一般整批插完）。
//   生产不带 --test-hooks，永远到不了那一段；验收脚本在沙箱里用它，可以用 GetKeyState
//   之类的手段证明「卡住的 Ctrl 真的被松开了」。
//
// 就绪通告：启动完成后写 out/bridge.json（tmp+rename）——它出现即代表命令循环已上线。
//
// 编译：node build.mjs（用 Windows 自带的 .NET Framework 4.x csc.exe，零第三方依赖）。
// 约束：单 exe、单进程、无持久化——沙箱每次重置即消失，不需要任何清理逻辑。
//   源码七个文件：Program.cs（文件协议与像素命令）+ Cdp.cs（浏览器通道）+
//   WorkerHost.cs / TcpChannel.cs（worker 与 TCP 通道）+ WinShot.cs（按窗口截图）+
//   Uia.cs（UI Automation 车道）+ InputHook.cs（输入让路与归属判定），一起用 build.mjs 编。
// 注意：csc.exe v4.0.30319 是 C# 5 编译器，禁止字符串插值 / ?. / out var / using 声明。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class Program
{
    // ---- 协议常量：与宿主侧（Orbita 主进程）严格对齐，一个字母都不能差 ----
    // ⚠ 0.4.0 起多了 cdp-*（浏览器通道），0.5.0 起多了 launch / kill / screenshot-stats
    //（打包版 UI 冒烟：在沙箱里启动一份只读映射进来的 orbita.exe 并用像素统计判断它渲染没渲染），
    // 0.6.0 起**一个会话一个 Edge 实例**（cdp-* 带 session 字段，各自 profile / 端口，上限 4，
    // 空闲 5 分钟回收），0.7.0 起 cdp-* 由**该会话自己的 worker 子进程**执行（可超时杀；
    // 慢命令不再堵住整条桥，宿主侧协议不变），0.7.1 修了「超时杀完 worker、重开同一会话时
    // 读到上一只 Edge 的旧端口」那条自愈路上的 bug（起 Edge 前清端口文件 + 连接重试）。
    // 0.7.2 只加计量（命令行耗时分解 + 枚举兜底耗时 + 实验用 --align-every），协议与行为未变。
    // 0.8.0 多了一条 **TCP 命令通道**（TcpChannel.cs）：bridge.json 里通告 port / token / ipv4，
    //   宿主优先走它（文件协议每一跳 2.9–7.5s，TCP 只有毫秒级）。文件轮询循环与全部命令语义
    //   一个字都没改——它仍是老宿主的唯一通道、也是 TCP 不可用时的回退通道。
    // 0.8.1 修监听的结构性缺陷：accept 线程只管收连接（握手/命令/日志全在每条连接自己的线程里），
    //   hello 读 1s 硬超时，backlog 64，接入与心跳各有日志。文件协议与命令语义**未变**。
    // 0.8.2 启动时自己建一条防火墙入站允许规则：真机上「TCP 间歇不可达」的真因就是沙箱弹了
    //   防火墙提示、没人点「允许」（点了立刻 4ms 就通）。
    // 0.8.3 按**程序路径**的规则在真机被证明不放行（netsh 成功、连接仍全超时——桥从 junction
    //   出来的路径启动，镜像路径对不上），改成按**端口**放行 + 关掉沙箱内防火墙兜底；
    //   结果写进 bridge.json 的 fwAllowed / fwStateOff，宿主据此解释「为什么连不上」。
    // 0.8.4 把「关防火墙」提到**开始监听之前**（那个「是否允许」的提示框是 Windows 在程序第一次
    //   开始监听入站时弹的，之后再关防火墙收不回它，还抢焦点），并在监听后起一条 ~2s 的短任务
    //   把可能已经弹出的那个框收掉（枚举顶层窗口 → 精确匹配 → WM_CLOSE，只做一次）。
    // 0.9.0 多了 **win-list / win-shot**（WinShot.cs）：按**窗口**截图。PrintWindow 读的是
    //   窗口自己的 surface，被别的窗口遮住也拍得到（真沙箱实测逐像素一致），所以宿主侧的
    //   窗口截图路径**不占桌面租约**——多个会话可以各拍各的窗口。黑帧自检与最小化恢复见
    //   WinShot.cs 的文件头。screenshot（整桌面）与输入注入一条行为都没变。
    // 0.10.0 多了 **uia-list / uia-act**（Uia.cs）：UI Automation 车道。按控件调模式
    //   （InvokePattern / ValuePattern / SelectionItemPattern），不需要目标窗口在前台，也不需要
    //   抢焦点——桥在 COM 层把 IUIAutomation2 的 AutoSetFocus 置 false 并读回确认；UIA 调用放在
    //   专用 STA 线程上，5 秒看门狗超时就放弃那条线程（不拖死桥）。于是宿主的 UIA 路径
    //   **也不占桌面租约**。像素输入（SendInput）一条行为都没变，仍然必须独占桌面。
    // 0.11.0 删掉 uia-act 的 **focus** 动作：Element.SetFocus 移动的是整块桌面的键盘焦点，
    //   是这条车道唯一的桌面级副作用（并发会话的 SendInput 会打进被聚焦的控件）。现在 uia-act
    //   只接受 invoke / setValue / selection；focus 回一句带替代路径的拒绝（computer_click 点
    //   过去，或直接 invoke / setValue）。这是**收缩**，其他命令与回执字段不变。
    // 0.11.0 多了**应用级准入**（Admission.cs）：click / scroll / uia-act 先把目标窗口解析成
    //   guest 内 pid，判它是不是我们自己起的进程（或 exe 在白名单里），结果写进回执与
    //   bridge.log（`admission` / `targetExe`）。**观察模式：bypassed 不拒**——先把模型实际会点
    //   哪些 exe 量清楚。纯判定有 --selftest-admission，不需要沙箱。
    // 0.11.0 多了**输入让路**（InputHook.cs）：低级钩子（WH_MOUSE_LL / WH_KEYBOARD_LL）判定
    //   「这一下是人在动还是我们注入」，用户在沙箱里真打字/点鼠标时，像素动作在**动作边界**上
    //   推迟（等静默，最多 4s），超时就让出并回一句人话。回执多 yielded / waitedMs 两个字段
    //   （只有真推迟过才有）。注入事件带 dwExtraInfo 魔数，供钩子与后续的审计归属识别。
    // 0.12.0 多了**密码框遮罩**（Mask.cs）与**审计归属的两档信号**：uia-list 顺手记下密码框矩形
    //   （Mask.PasswordRects，按 hwnd 索引、30s 过期），screenshot / win-shot 在出图之前把它们
    //   涂黑；回执多 maskedRegions / maskListed / maskStale / maskCacheAgeMs / userTyping
    //   五个字段（老宿主不读也不会坏，只多几个键）。uia-list 的每一项多 isPassword、回执多
    //   passwordFields。命令语义与坐标没有任何变化。
    // 0.13.0 多了**关机请求**（shutdown 命令 + out\shutdown.request 文件）：宿主关沙箱时不再
    //   去点窗口上的确认框，而是让 guest 自己 shutdown——VM 停了窗口自然消失。为什么：
    //   真机实测关窗脚本 33 秒里有 18.7 秒花在 Add-Type 加载 WinForms（还没算 PowerShell
    //   自己 7–29 秒的启动），而 UIA 还会对确认框无限期阻塞；两者叠加必然撞穿任何超时。
    // 宿主不逐字比版本，但 bridge.json 里的版本是排查现场的第一行证据：抬了能力就抬它。
    // 0.14.0（感知层）：uia-list 的 ref 从纯序号变成**带代次的 token**（"g12:r3"），每一项多一个
    //   stableId（RuntimeId 优先）；uia-act 的 ref 路径校验代次，旧代次**明确拒绝**并让它重新 list。
    //   uia-list 多一个可选 since：只回变化（新增 / 消失 / 改了 / unchanged），每个窗口只留最近 5 代。
    //   命令名、name 匹配路径、passwordFields / isPassword / admission 与像素工具一个字都没改。
    // 0.15.0（证据）：两条路终于真的产出读回/部分档。① uia-act setValue 成功后读回该元素当前值
    //   （ValuePattern.Current.Value → TextPattern.DocumentRange.GetText），相等回 confirmed、
    //   不等回 suspected_noop，都带 evidence{kind:"value",detail}；读回拿不到回 unverifiable
    //   （不猜）。密码框的证据只写「一致/不一致」，**绝不带值本身**。② SendInput 一次只插入部分
    //   事件时回 partial，并把已插入的按下键/按钮按相反顺序补发 UP（不留卡住的修饰键）；
    //   插入数为 0 或 Win32 报错仍是 refused。回执多 delivery / evidence / inserted /
    //   requested / released 几个字段，老宿主不读也不会坏。
    // 0.15.1（回环）：多了启动参数 `--loopback`——只绑 127.0.0.1、**一次 netsh 都不跑**
    //   （不关防火墙、不加 profile=any 的入站规则、不装弹框兜底），bridge.json 的 ipv4 只通告
    //   127.0.0.1，并多一个 loopback 字段。为什么：L2b 后端（isolation-session）跑在**用户自己
    //   这台 Windows 的另一个登录会话**里，同一套防火墙——在那里关防火墙就是改用户整机设置
    //   （红线）。.wsb（Windows Sandbox）那条路**不带**它，行为与 0.15.0 逐字一致。
    // 0.16.0（后端门控）：多了启动参数 `--backend=wsb|isolation`。CDP 首启失败时**只有 WSB**
    //   允许带 `--no-sandbox` 重试（沙箱本身是 VM）；L2b（isolation-session）跑在用户自己的
    //   内核上，那会把 Chromium 的沙箱拆掉，所以它只做一次不带 `--no-sandbox` 的普通重试，
    //   仍失败就建议切回 WSB。**未传后端的旧启动脚本默认不允许** no-sandbox（安全默认）。
    // 0.17.0（取消协议）：宿主撤销 / 急停时往 `out\cancel\<安全化会话 id>.json` 写一枚标记
    //   （原子写，不等待回执）。桥的轻量 watcher 消费它：像素命令在 chunk / 注入之间停止，
    //   CDP worker 按 pid 整棵树杀掉并给在飞的宿主命令回 cancelled；下一条命令会自动重新拉起。
    //   标记一次性消费，新命令开始前先清掉该会话的旧标记——旧 cancel 不许误伤下一轮。
    // 0.19.0（局部截图 + 完整性）：screenshot 多 regionX/regionY/regionWidth/regionHeight，
    // 回执带 regionX/regionY；宿主据它把点击坐标补回整屏。桥完整性由宿主按 bridge-pin.json 校验。
    private const string Version = "0.19.0";
    private const string CmdDirName = "cmd";          // out 下的命令目录
    internal const string CancelDirName = "cancel";   // out 下的取消标记目录（0.17.0）
    internal const string ReqSuffix = ".req.json";    // 宿主写：命令请求
    internal const string RespSuffix = ".resp.json";  // 桥写：执行结果
    private const int PollIntervalMs = 250;           // 命令轮询间隔
    private const int CancelPollIntervalMs = 200;     // 取消标记的检查间隔

    // TCP 行协议的握手标记（与 shared/computer-use.ts 的 bridgeTcpHello 严格一致，一个字母都不能差）
    internal const string TcpHelloType = "hello";
    internal const string TcpHelloOkType = "hello-ok";
    internal const string TcpHelloFailType = "hello-fail";

    /**
     * 命令执行的串行闸门：文件轮询线程与每条 TCP 连接线程共用这一把锁。
     *
     * 为什么必须有：CdpSession 的状态在两个通道里是同一份（同一个会话的端口 / 标签页），
     * 两条命令并行进 Execute 就是互相踩。文件协议原本靠「单线程轮询」天然串行，加了 TCP
     * 就不再天然了——锁是这件事唯一便宜的保证。
     *
     * 锁只包 Execute 本身（cdp-* 在锁里只是投递 + 返回 null），等 worker 回执在锁外：
     * 否则一条 40 秒的导航会把别的会话（以及文件协议）整块堵住，正是 0.7.0 要消灭的队头阻塞。
     */
    internal static readonly object ExecuteGate = new object();

    private static string _outDir = "";
    private static string _cmdDir = "";
    /** --no-browser：测试模式，CDP 的“启动 Edge”直接报错（绝不 Process.Start msedge.exe） */
    internal static bool BrowserDisabled = false;
    /**
     * 桥跑在哪个隔离后端上（`--backend=wsb|isolation`；空串 = 旧启动脚本没传）。
     * **安全默认是空串**：只有显式 `wsb` 才允许 CDP 的 `--no-sandbox` 重试——
     * 未传参数时默认禁止（见 CdpSession.AllowNoSandboxRetry）。
     */
    internal static string Backend = "";

    // ---- 取消（0.17.0）--------------------------------------------------------
    //
    // 取消标记按**安全化会话 id** 落在 out\cancel\<key>.json。watcher 只检查「已知会话」
    // （像素命令 / CDP 命令里出现过的 key），不做目录枚举——映射目录的枚举会被 RDP 驱动器
    // 重定向缓存卡住（见 PollOnce 的文件头），取消通道不能踩同一个坑。
    private static readonly object CancelGate = new object();
    /** 取消标记文件的读 / 删串行化：命令开始与 watcher 不能同时读同一枚标记判新旧 */
    private static readonly object CancelFileGate = new object();
    /**
     * 已被取消的会话 → 取消标记的 cancelledAt（毫秒）。**不再只是布尔**：命令开始时要拿它
     * 和请求里的 sentAt 比，小于 sentAt 的是上一轮遗留，不能吃掉本轮的取消。
     */
    private static readonly Dictionary<string, long> PixelCancelled =
        new Dictionary<string, long>(StringComparer.Ordinal);
    /** 每个会话当前正在执行的命令的 sentAt（缺省 long.MinValue = 旧宿主没带时间戳） */
    private static readonly Dictionary<string, long> ActiveSentAt =
        new Dictionary<string, long>(StringComparer.Ordinal);
    /** watcher 要盯的会话（命令里出现过就登记；进程重启后自然清空） */
    private static readonly HashSet<string> CancelSessions = new HashSet<string>(StringComparer.Ordinal);

    // ---- 命令幂等（0.18.0）-----------------------------------------------------
    //
    // 宿主给每条内部桥请求带一个可选的 commandId；同一个 id 的重试必须回原回执、不重复执行。
    // 有界 LRU 与取消终态都在 CommandLedger.cs（纯逻辑），这里只负责接进两条命令通道。
    /** 账本容量：32 条近期回执（含截图字节）足够盖住宿主重试窗口，又不会把内存吃胖 */
    private const int CommandCacheCapacity = 32;
    /** 截图字节总预算：超过先淘汰最老的带图条目（LRU 仍按容量兜底） */
    private const long CommandCacheJpegBytes = 8 * 1024 * 1024;
    /** 同一个 commandId 的在飞重复请求最多等这么久（宿主一侧的命令预算都在这之下） */
    private const int CommandDuplicateWaitMs = 50000;
    private static CommandLedger _commandLedger =
        new CommandLedger(CommandCacheCapacity, CommandCacheJpegBytes);
    /** 已转给 worker 的命令：baseName → commandId。worker 写回执时靠它把终态记进账本 */
    private static readonly Dictionary<string, string> ForwardedCommandIds =
        new Dictionary<string, string>(StringComparer.Ordinal);
    private static readonly object ForwardCommandGate = new object();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    private const int SM_CXSCREEN = 0; // 主屏宽（进程 DPI aware 后为物理像素）
    private const int SM_CYSCREEN = 1; // 主屏高

    // ---- 桌面截图的进一步：“这个密码框现在真的露在屏幕上吗” ----

    [StructLayout(LayoutKind.Sequential)]
    private struct MaskScreenPoint
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(MaskScreenPoint point);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);

    /** GA_ROOT = 2（GetAncestor 取顶层窗口） */
    private const uint GA_ROOT = 2;

    /**
     * 屏幕上这一点最上层的**顶层**窗口，是不是 hwnd 那一个。**Mask.VisiblePart 的注入口**。
     *
     * 为什么要有它（真机 bug，验收两次复现）：整桌面截图把**所有**窗口缓存的密码框
     * 按屏幕坐标画到图上。被遮的窗口不在前台时，那些坐标上现在是**别的窗口**——黑块就
     * 落到了无关内容上（验收图：黑块画在设置窗口的左侧导航上）。
     * 按窗口截图不走这一道（它拍的是那个窗口自己的 surface，遮挡与它无关）。
     */
    private static bool MaskPointStillOnWindow(long hwnd, int x, int y)
    {
        MaskScreenPoint point;
        point.X = x;
        point.Y = y;
        IntPtr at = WindowFromPoint(point);
        if (at == IntPtr.Zero) return false;
        IntPtr root = GetAncestor(at, GA_ROOT);
        if (root == IntPtr.Zero) return false;
        IntPtr target = GetAncestor(new IntPtr(hwnd), GA_ROOT);
        if (target == IntPtr.Zero) target = new IntPtr(hwnd);
        return root == target;
    }

    /** 窗口标题（与 uia-list 记缓存时用的是同一个来源，才能比得上） */
    private static string MaskWindowTitle(long hwnd)
    {
        StringBuilder sb = new StringBuilder(300);
        int len = GetWindowText(new IntPtr(hwnd), sb, sb.Capacity);
        return len <= 0 ? "" : sb.ToString().Trim();
    }

    // ---- SendInput：输入注入（click / type / key / scroll）----

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    private const int INPUT_MOUSE = 0;
    private const int INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const int WHEEL_DELTA = 120; // 滚轮一格的单位
    /** 一次 SendInput 最多送多少个字符的注入事件（长文本分批发，单次数组不无限长） */
    private const int TYPE_CHUNK_CHARS = 64;

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)]
        public MOUSEINPUT mi;
        [FieldOffset(0)]
        public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    private static int Main(string[] args)
    {
        // worker 入口：同一个 exe、另一条命令流（0.7.0）。必须在 ParseArgs 之前分流——
        // 它不写 bridge.json、不读 cmd\ 的主命令流，参数也与主桥不同。
        if (args.Length > 0 && args[0] == "--cdp-worker") return RunWorkerMode(args);
        // 测试专用入口（宿主上跑 bridge.test.mjs）：只验 JSON 取值器，不碰协议、不碰桌面。
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--selftest-json") return RunJsonSelfTest();
            // 打包产物冒烟的路径闸门自测（纯函数：不启动任何进程、不碰桌面）
            if (args[i] == "--selftest-launch") return RunLaunchSelfTest();
            // 会话 id 安全化的自测（纯函数：CDP 会话键直接拼进 profile 目录，这一关失守就是路径穿越）
            if (args[i] == "--selftest-session") return RunSessionSelfTest();
            // 取消标记的纯函数自测（按会话隔离 / 一次性消费 / 路径安全化；不注入、不启进程）
            if (args[i] == "--selftest-cancel") return RunCancelSelfTest();
            // 命令幂等的自测（有界 LRU / 命中不重执行 / 取消终态；dryRun，不注入）
            if (args[i] == "--selftest-command-id") return RunCommandIdSelfTest();
            // 浏览器选择的自测（纯函数：注入假的「文件存在性」，不碰真实磁盘、不起任何进程）
            if (args[i] == "--selftest-browser") return RunBrowserSelfTest();
            // 浏览器错误页判定的自测（纯函数：不启动任何进程、不碰 Edge）
            if (args[i] == "--selftest-cdp") return RunCdpSelfTest();
            // 前台还原判定 + 起 Edge 参数的自测（纯函数：注入假的 GetForegroundWindow，
            // 不启动任何进程、不碰桌面）
            if (args[i] == "--selftest-foreground") return RunForegroundSelfTest();
            // 耗时计量的自测（纯函数 + 临时目录里一条真 ping；不启动任何进程、不碰桌面）
            if (args[i] == "--selftest-metrics") return RunMetricsSelfTest();
            // worker 层的自测（起真进程、不碰 Edge）：拉起 / 超时被杀 / 崩了能重启 / 自己退出
            if (args[i] == "--selftest-worker") return WorkerHost.RunSelfTest();
            // TCP 通道的自测（本进程里起监听、127.0.0.1 连回来；不启 Edge、不碰桌面）
            if (args[i] == "--selftest-tcp") return TcpChannel.RunSelfTest();
            // 按窗口截图的纯函数自测（过滤 / 标题匹配 / 黑帧判定 / 缩放；不启进程、不碰桌面）
            if (args[i] == "--selftest-shot") return WinShot.RunSelfTest();
            // UIA 车道的纯函数自测（ref 编号 / 动作→模式 / 参数校验 / 超时与降级文案；
            // **不启 COM、不碰桌面**——在宿主上对任何用户窗口做 UIA 写操作都是红线）
            if (args[i] == "--selftest-uia") return Uia.RunSelfTest();
            // PostMessage 车道的纯函数自测（动作/文本/MAKELPARAM/中心点；不碰任何窗口）
            if (args[i] == "--selftest-wm") return WmPost.RunSelfTest();
            // UIA 客户端自检：只建 in-proc 客户端、关 AutoSetFocus 并读回（不取窗口、不调模式）。
            // 验的是 CLSID / IID / vtable 槽这三件纯函数测不到的东西；不碰用户桌面。
            if (args[i] == "--selftest-uia-client") return Uia.RunClientSelfTest();
            // 应用级准入的纯函数自测（假 pid 树 + 假白名单；不碰真实窗口、不起进程）
            if (args[i] == "--selftest-admission") return Admission.RunSelfTest();
            // 输入让路的纯函数自测（判定表 / tick 回绕 / 归属判定 / 放弃文案）。
            // **不装钩子、不碰桌面、不启进程**：装全局钩子会碰用户的真实键盘，宿主上不许。
            if (args[i] == "--selftest-yield") return InputHook.RunSelfTest();
            // 密码框遮罩的纯函数自测（平移 / 裁剪 / DPI 不换算 / 过期策略 / 缓存）。
            // **不碰桌面、不碰 Bitmap**：遮罩算法是纯整数运算，在宿主上就能验完。
            if (args[i] == "--selftest-mask") return Mask.RunSelfTest();
            // 浏览器截图遮罩的纯函数自测（选择器 / 注入脚本 / 帧树与上下文挑选 / 回执字段）。
            // **不启 Edge、不碰桌面**：这里验的是「注入什么、命中哪些、怎么报」。
            if (args[i] == "--selftest-shotmask") return ShotMask.RunSelfTest();
            if (args[i] == "--selftest-perception") return Perception.RunSelfTest();
            // 像素注入的 partial 规划自测（哪几个按下事件卡住了 / 补发顺序 / 文案条数上限）。
            // **纯函数：不调 SendInput、不碰桌面**——在宿主上真注入是红线。
            if (args[i] == "--selftest-input") return RunInputSelfTest();
        }
        if (!ParseArgs(args)) return 1;
        try { Console.OutputEncoding = Encoding.UTF8; } catch { } // 无控制台句柄时可能抛异常，忽略
        try { SetProcessDPIAware(); } catch { } // 拿物理像素而不是 DPI 缩放后的逻辑像素

        // 应用级准入的树根之一：桥自己。worker / Edge 在下面各自登记（WorkerHost.cs）
        Admission.RegisterRoot(Process.GetCurrentProcess().Id);

        _cmdDir = Path.Combine(_outDir, CmdDirName);
        try
        {
            Directory.CreateDirectory(_cmdDir);
        }
        catch (Exception ex)
        {
            Log("创建命令目录失败：" + ex.Message);
            return 1;
        }

        // 关机请求（0.13.0）：宿主在「停止」时先落这个文件，再补一条 shutdown 命令。
        // **刚起就关**那一刻命令通道还没通（宿主发不出去），只有这个文件能把意图带进来——
        // 桥登入后第一件事就是把它兑现，VM 自己停，不用等宿主点任何按钮。
        if (ConsumeShutdownRequest()) return 0;

        Log("启动：版本 " + Version + "，命令目录 " + _cmdDir + "，轮询 " + PollIntervalMs + "ms"
            + "，对齐枚举周期：每 " + AlignEveryPolls + " 轮，耗时日志阈值 " + HopLogThresholdMs + "ms");

        // 输入让路（0.11.0）：低级钩子要一条自己的消息泵线程（理由见 InputHook.cs 文件头）。
        // **装不上也照常跑**：让路闸门停用，像素命令退回改前的行为——不能让钩子决定桥可不可用。
        InputHook.Start();
        AppDomain.CurrentDomain.ProcessExit += OnProcessExit;

        // TCP 命令行通道：起不来只记一行日志，文件协议照旧是主路
        // 必须在通告之前——bridge.json 里带了端口才代表 TCP 可用（宿主靠这个字段判断）
        TcpChannel.Start();

        // 旧取消标记的清理（2026-12-11 P1 回归）：上一次沙箱生命周期里宿主写下、桥没来得及
        // 消费的标记，在本次启动时已经失去意义；不先清掉的话 watcher 一看到已知会话的旧
        // 标记就会把刚拉起的 worker 连同 Edge 杀掉。**只在启动时枚举一次**——稳态的 watcher
        // 仍然只直探已知会话的文件，不做目录枚举。
        ClearStaleCancelMarkers();

        // 取消通道（0.17.0）：独立线程盯 out\cancel\<key>.json。必须在命令循环之前起来，
        // 否则一条正在分块发送的长文本没有任何机会被叫停。
        StartCancelWatch();

        // 就绪通告：bridge.json 出现 = 命令循环已上线（宿主据此宣布沙箱 running）
        WriteBridgeJson();

        CommandLoop(); // 永续轮询，直到沙箱销毁
        return 0;
    }

    /** out 目录（映射文件夹的 guest 侧根）：worker 目录、启动通告都落在它下面 */
    internal static string OutDir
    {
        get { return _outDir; }
    }

    /** 主命令目录（out\cmd）：宿主的文件协议入口，也是回执的落点 */
    internal static string CmdDir
    {
        get { return _cmdDir; }
    }

    // ---- 取消协议（0.17.0）----------------------------------------------------

    /** 像素命令的会话键：缺省与 CDP 一致回落 default（老宿主不带 session 也照常工作） */
    internal static string PixelSessionKey(string raw)
    {
        return CdpSessions.SafeSessionId(ExtractString(raw, "session"));
    }

    private static string CancelMarkerPath(string key)
    {
        return Path.Combine(_outDir, CancelDirName, key + ".json");
    }

    /**
     * 启动时清空 out\cancel 下的旧标记（一次性 Directory.GetFiles，失败只记日志）。
     * 旧标记属于上一个沙箱生命周期：桥重启后它既不是「本轮取消」，也没有在飞命令可停，
     * 留着只会让 watcher 在第一条命令登记会话时杀掉新建的 worker。
     */
    internal static void ClearStaleCancelMarkers()
    {
        string dir = Path.Combine(_outDir, CancelDirName);
        try
        {
            if (!Directory.Exists(dir)) return;
            string[] files = Directory.GetFiles(dir);
            for (int i = 0; i < files.Length; i++)
            {
                try { File.Delete(files[i]); }
                catch (Exception ex) { Log("清理旧取消标记失败（" + files[i] + "）：" + ex.Message); }
            }
        }
        catch (Exception ex)
        {
            Log("清理旧取消标记目录失败：" + ex.Message);
        }
    }

    /** 命令里出现过这个会话：watcher 从这一刻起替它看取消标记 */
    internal static void RegisterCancelSession(string key)
    {
        if (key == null || key.Length == 0) return;
        lock (CancelGate) { CancelSessions.Add(key); }
    }

    /**
     * 新命令开始：先按 **sentAt / cancelledAt** 判断取消标记是这一轮还是上一轮遗留。
     * 返回 true = 这条命令已被本轮取消（调用方回 cancelled，不许下发）。
     *
     * 竞态背景：宿主可能先写 req、再写 cancel，而桥这时还没轮询到 req。旧实现无条件消费
     * 标记，会把「本轮取消」当旧标记吃掉。现在：cancelledAt >= sentAt = 本轮；< sentAt = 旧标记。
     * watcher 抢先消费掉文件时也安全——内存里的取消位同样带时间戳。
     *
     * 旧宿主（请求里没有 sentAt）沿用改动前的语义：命令开始一律消费 / 清位（它无法区分先后）。
     */
    internal static bool BeginPixelCommand(string key, string raw)
    {
        RegisterCancelSession(key);
        long sentAt;
        bool hasSentAt = TryExtractTimestamp(raw, "sentAt", out sentAt);

        long markerAt;
        bool hasMarker = ConsumeCancelMarker(key, out markerAt);

        lock (CancelGate)
        {
            // 在飞期间的取消检查用它：旧宿主的命令按 long.MinValue 算，任何已记录的取消都命中。
            ActiveSentAt[key] = hasSentAt ? sentAt : long.MinValue;

            if (hasMarker)
            {
                long known;
                // watcher 可能刚记录过同一枚标记；取较新的那个，不把取消时刻改小。
                if (!PixelCancelled.TryGetValue(key, out known) || markerAt > known)
                    PixelCancelled[key] = markerAt;
            }

            long cancelledAt;
            if (!PixelCancelled.TryGetValue(key, out cancelledAt)) return false;

            if (!hasSentAt)
            {
                // 旧宿主：与改动前一致，新命令开始就清掉（它没有时间戳可判新旧）
                PixelCancelled.Remove(key);
                return false;
            }
            if (cancelledAt >= sentAt) return true; // 本轮取消：命令不下发
            PixelCancelled.Remove(key);             // 旧标记：消费掉，这条命令放行
            return false;
        }
    }

    /**
     * 吃掉这个会话遗留的取消标记（一次性消费），并取出它的 cancelledAt。
     * 没有标记 / 读失败 / 删不掉都回 false（删不掉时 watcher 下一轮还会再试）。
     * 标记里没有 cancelledAt（旧宿主 / 旧格式）= long.MaxValue：按「本轮取消」处理，宁可停一轮。
     */
    internal static bool ConsumeCancelMarker(string key, out long cancelledAt)
    {
        cancelledAt = 0;
        // 与 watcher 的「看 / 读 / 删」串行：否则 watcher 可能先看见文件、命令开始这边又把它
        // 判成旧标记放行，watcher 随后才置位并杀掉刚转给 worker 的新命令。
        lock (CancelFileGate)
        {
            try
            {
                string path = CancelMarkerPath(key);
                if (!File.Exists(path)) return false;
                string text = null;
                try { text = File.ReadAllText(path, Encoding.UTF8); }
                catch (Exception ex) { Log("读取消标记失败（" + key + "）：" + ex.Message); }
                if (!TryExtractTimestamp(text, "cancelledAt", out cancelledAt)) cancelledAt = long.MaxValue;
                try { File.Delete(path); }
                catch (Exception ex)
                {
                    // 删不掉仍按「已看见」处理：如果它是本轮取消，必须停；旧标记留着也无害
                    // （时间戳小于后续命令的 sentAt，下一次开始会再消费）。
                    Log("清理旧取消标记失败（" + key + "）：" + ex.Message);
                }
                return true;
            }
            catch (Exception ex)
            {
                Log("清理旧取消标记失败（" + key + "）：" + ex.Message);
                return false;
            }
        }
    }

    /** 数字字段（毫秒时间戳）：有且能解析才算数。旧宿主没有这个字段。 */
    private static bool TryExtractTimestamp(string json, string field, out long value)
    {
        value = 0;
        if (json == null) return false;
        string raw = ExtractNumber(json, field);
        if (raw == null) return false;
        return long.TryParse(raw, System.Globalization.NumberStyles.Integer, null, out value);
    }

    /** 这条命令是不是本轮取消：取消时刻不早于命令发出时刻。 */
    internal static bool IsPixelCancelled(string key)
    {
        lock (CancelGate)
        {
            long cancelledAt;
            if (!PixelCancelled.TryGetValue(key, out cancelledAt)) return false;
            long sentAt;
            if (!ActiveSentAt.TryGetValue(key, out sentAt)) sentAt = long.MinValue;
            return cancelledAt >= sentAt;
        }
    }

    internal static void MarkPixelCancelled(string key, long cancelledAt)
    {
        lock (CancelGate) { PixelCancelled[key] = cancelledAt; }
    }

    /** 取消回执（与 ok:false 同一条路；cancelled 是新字段，老宿主不读也不坏） */
    internal static string CancelledReceipt()
    {
        return "{\"ok\":false,\"cancelled\":true,\"delivery\":\"failed\",\"error\":"
            + JsonQuote("用户撤销了这一轮：后续注入已停止（已经发生的动作不会回滚）") + "}";
    }

    private static void StartCancelWatch()
    {
        Thread thread = new Thread(CancelWatchLoop);
        thread.IsBackground = true;
        thread.Name = "cancel-watch";
        thread.Start();
    }

    /**
     * 只检查已知会话的标记文件（File.Exists 直探，不做目录枚举——理由见 PollOnce）。
     * 消费顺序：删文件成功之后才置位 / 杀 worker；删不掉就下一轮再试，避免标记永远留着
     * 把后续每一只新 worker 都杀死。
     */
    private static void CancelWatchLoop()
    {
        while (true)
        {
            try
            {
                List<string> keys;
                lock (CancelGate) { keys = new List<string>(CancelSessions); }
                for (int i = 0; i < keys.Count; i++)
                {
                    string key = keys[i];
                    string path = CancelMarkerPath(key);
                    // 看 / 读 / 删 与命令开始处的消费串行（防止旧标记被两边同时判成不同结果）
                    lock (CancelFileGate)
                    {
                        bool exists;
                        try { exists = File.Exists(path); }
                        catch { continue; }
                        if (!exists) continue;
                        long markerAt = long.MaxValue;
                        // 先读时间戳再删（删掉之后就没法判新旧了）：读失败按「本轮取消」处理。
                        try
                        {
                            string text = File.ReadAllText(path, Encoding.UTF8);
                            long parsed;
                            if (TryExtractTimestamp(text, "cancelledAt", out parsed)) markerAt = parsed;
                        }
                        catch { }
                        try { File.Delete(path); }
                        catch (Exception ex)
                        {
                            Log("删除取消标记失败（" + key + "）：" + ex.Message);
                            continue;
                        }
                        MarkPixelCancelled(key, markerAt);
                    }
                    Log("收到取消标记：会话 " + key + "（停止像素注入，杀 CDP worker）");
                    // 命令幂等（0.18.0）：这个会话的在飞 commandId 全部标成取消终态，
                    // 同一个 commandId 重试时直接回 cancelled，绝不重新执行已撤销的动作。
                    _commandLedger.CancelSession(key);
                    WorkerHost.CancelSession(key);
                }
            }
            catch (Exception ex)
            {
                Log("取消监视异常：" + ex.Message);
            }
            Thread.Sleep(CancelPollIntervalMs);
        }
    }

    /**
     * worker 入口（0.7.0）：`--cdp-worker <outDir> <session> [--no-browser] [--test-hooks] [--parent-pid N]
     * [--worker-cmd-dir <目录>]`。
     *
     * 与主桥共用同一个 exe，但**不做**主桥的任何事：不写 bridge.json、不读 cmd\、不碰输入注入。
     * `--no-browser` 必须由主桥传下来——真正会 Process.Start msedge.exe 的是这个进程。
     */
    private static int RunWorkerMode(string[] args)
    {
        string outDir = args.Length > 1 ? args[1] : "";
        string session = args.Length > 2 ? args[2] : "";
        if (outDir.Length == 0 || session.Length == 0)
        {
            Log("--cdp-worker 需要 <outDir> <session>");
            return 1;
        }
        bool testHooks = false;
        int parentPid = 0;
        string cmdDir = null;
        for (int i = 3; i < args.Length; i++)
        {
            if (args[i] == "--worker-cmd-dir" && i + 1 < args.Length)
            {
                cmdDir = args[i + 1];
                i++;
                continue;
            }
            if (args[i] == "--no-browser")
            {
                BrowserDisabled = true;
                continue;
            }
            if (args[i] == "--test-hooks")
            {
                testHooks = true;
                WorkerHost.TestHooks = true;
                continue;
            }
            if (args[i].StartsWith("--backend=", StringComparison.Ordinal))
            {
                string value = args[i].Substring("--backend=".Length);
                if (!SetBackend(value))
                {
                    Log("--backend 只认 wsb / isolation，实得：" + value);
                    return 1;
                }
                continue;
            }
            if (args[i] == "--parent-pid" && i + 1 < args.Length)
            {
                int.TryParse(args[i + 1], out parentPid);
                i++;
                continue;
            }
            Log("worker 收到未知参数：" + args[i]);
            return 1;
        }
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        // worker 自己的日志落到映射目录：这是宿主**唯一**能看见 guest 内部发生了什么的通道
        RedirectWorkerLog(outDir, session);
        return WorkerHost.RunWorker(outDir, session, testHooks, parentPid, cmdDir);
    }

    /**
     * worker.log 的单文件上限。超了清空重写（长跑的 worker 不能把映射目录撑爆）；
     * 1 MB 按一行 ~100 字节算是一万行，足够一个会话一局的诊断量。
     */
    private const long WorkerLogMaxBytes = 1024 * 1024;

    /**
     * 把 worker 的 Console 输出（stdout / stderr）接到 `out\worker\<会话>\worker.log`。
     *
     * 为什么要它（2026-10-25 真机）：`.wsb` 的 LogonCommand 只把**主桥**的 stdout 重定向进
     * out\bridge.log；worker 是 Process.Start 起的子进程，它自己的 Console 输出在真机上哪里都
     * 看不到——「CDP 启动 Edge…」「CDP 端口…」「错误页诊断」「注入失败原因」全部丢掉，宿主侧
     * 只能靠猜（错误页正文拿不到码，猜了三轮）。现在 worker 自己把输出写进映射目录，
     * 宿主直接读得到。
     *
     * 为什么不是主桥 RedirectStandardOutput + 转发：那是同步管道，父进程不读干子进程就阻塞，
     * 而主桥是单线程轮询循环（0.7.0 存在的理由就是不许被一条慢命令堵住）。**主桥一个
     * RedirectStandard* 都没加，没有新增任何同步等待**。
     *
     * 每次 worker 启动覆盖重建（每次重启只看这一次的现场，不会与上一具尸体的话搵在一起）。
     */
    private static void RedirectWorkerLog(string outDir, string session)
    {
        string key = CdpSessions.SafeSessionId(session);
        string dir = Path.Combine(outDir, WorkerHost.WorkerDirName, key);
        string path = Path.Combine(dir, "worker.log");
        try
        {
            Directory.CreateDirectory(dir);
            CappedFileWriter writer = new CappedFileWriter(path, WorkerLogMaxBytes);
            Console.SetOut(writer);
            Console.SetError(writer);
            Log("worker 日志文件：" + path);
        }
        catch (Exception ex)
        {
            // 落不了盘就退回 stdout（不能因为日志把 worker 弄死，它还有活儿要干）
            Log("worker 日志文件建不起来（" + path + "）：" + ex.Message + "，退回 stdout");
        }
    }

    /**
     * 写 worker.log 的 TextWriter：只接管 Write(string) / Write(char)——Console.Write / WriteLine
     * 的所有重载最终都落到这两条（base 的 WriteLine 先 Write(string) 再写换行）。
     * 超过上限就 dispose 重开（FileMode.Create = 清空），不会在文件里留洞。
     */
    private sealed class CappedFileWriter : TextWriter
    {
        private readonly string _path;
        private readonly long _maxBytes;
        private readonly object _gate = new object();
        private StreamWriter _inner;

        internal CappedFileWriter(string path, long maxBytes)
        {
            _path = path;
            _maxBytes = maxBytes;
            _inner = Create(_path);
        }

        private static StreamWriter Create(string path)
        {
            FileStream fs = new FileStream(path, FileMode.Create, FileAccess.Write,
                FileShare.ReadWrite | FileShare.Delete);
            StreamWriter w = new StreamWriter(fs, new UTF8Encoding(false));
            w.AutoFlush = true; // 被 taskkill 也要留下已经写过的行
            return w;
        }

        public override Encoding Encoding
        {
            get { return Encoding.UTF8; }
        }

        public override void Write(string value)
        {
            if (value == null) return;
            lock (_gate)
            {
                RotateIfNeeded();
                _inner.Write(value);
            }
        }

        public override void Write(char value)
        {
            lock (_gate)
            {
                RotateIfNeeded();
                _inner.Write(value);
            }
        }

        public override void Flush()
        {
            lock (_gate)
            {
                try { _inner.Flush(); } catch { }
            }
        }

        private void RotateIfNeeded()
        {
            try
            {
                if (_inner.BaseStream.Length < _maxBytes) return;
            }
            catch
            {
                return;
            }
            try { _inner.Dispose(); } catch { }
            _inner = Create(_path);
            _inner.Write("[" + DateTime.Now.ToString("HH:mm:ss") + "] [bridge] （日志超过 "
                + (_maxBytes / 1024) + " KB，已清空重写）\r\n");
        }
    }

    // ---- 参数解析 ----

    /** 后端参数的唯一入口：只认 wsb / isolation（大小写不敏感），其余返回 false。 */
    private static bool SetBackend(string value)
    {
        string normalized = value == null ? "" : value.Trim().ToLowerInvariant();
        if (normalized == "wsb" || normalized == "isolation")
        {
            Backend = normalized;
            return true;
        }
        return false;
    }

    private static bool ParseArgs(string[] args)
    {
        int i = 0;
        while (i < args.Length)
        {
            string flag = args[i];
            i++;
            if (flag == "--no-browser")
            {
                BrowserDisabled = true;
                continue;
            }
            // 测试缝（只有宿主上的 bridge.test.mjs 带）：**不跑 netsh**。宿主机上改用户防火墙
            // 是红线，而集成测试要起真桥。生产（.wsb 的 LogonCommand）永不带它。
            if (flag == "--no-firewall")
            {
                TcpChannel.SkipFirewallForSelfTest();
                // 同一个理由管输入钩子：宿主上装 WH_KEYBOARD_LL 就是钩住用户真实的键盘，
                // 哪怕回调只读标记也是一条红线。带了 --no-firewall 就一定是宿主测试模式。
                InputHook.Disabled = true;
                continue;
            }
            // 测试缝：显式关掉输入让路（不装任何钩子）。宿主上跑桥一律带上它。
            if (flag == "--no-input-hook")
            {
                InputHook.Disabled = true;
                continue;
            }
            // L2b（isolation-session）专用：只绑回环、**一次 netsh 都不跑**。
            // 那条后端跑在**用户自己这台 Windows 的另一个登录会话**里——同一个内核、同一套
            // 防火墙；在那里关防火墙 / 加 profile=any 的入站规则就是改用户整机的系统设置
            // （红线）。宿主与会话共享回环（真机实测宿主直连会话里的端口全通），直连
            // 127.0.0.1 就够。
            // Windows Sandbox 后端（.wsb 的 LogonCommand）**永不带**它：那边宿主在 VM 外面，
            // 必须 0.0.0.0 + guest 内放行。输入让路不受它影响（钩子钩的只是那个会话的桌面）。
            if (flag == "--loopback")
            {
                TcpChannel.LoopbackOnly = true;
                continue;
            }
            // 桥跑在哪个后端上（0.16.0）：决定 CDP 首启失败时能不能带 --no-sandbox 重试。
            // WSB 是 VM，可以是；L2b（isolation-session）在用户自己的内核上，绝不能。
            // 旧启动脚本不传 → 空串 → 安全默认禁止。
            if (flag.StartsWith("--backend=", StringComparison.Ordinal))
            {
                if (!SetBackend(flag.Substring("--backend=".Length)))
                {
                    Log("--backend 只认 wsb / isolation，实得：" + flag.Substring("--backend=".Length));
                    return false;
                }
                continue;
            }
            // 测试缝（只有 --selftest-worker 起子桥时带）：认 worker-* 命令，并把一条 worker
            // 命令的放弃线缩到 2.5s（自测不能等 40 秒）。生产（.wsb 的 LogonCommand）永不带它。
            if (flag == "--test-hooks")
            {
                WorkerHost.TestHooks = true;
                WorkerHost.CommandTimeoutMs = 2500;
                continue;
            }
            // 实验缝（2026-10-25 传播延迟实验）：把「每几轮做一次全量枚举」的周期换成 N，
            // 让同一次真机实验里能对比 16 / 64 / 160 三档。生产（.wsb 的 LogonCommand）只带
            // --out-dir，不带它，行为与改前逐字一致。**只改计量对比用的周期，默认值不动。**
            if (flag == "--align-every")
            {
                if (i >= args.Length)
                {
                    Log("参数 --align-every 缺少值");
                    return false;
                }
                if (!TryParseAlignEvery(args[i], out AlignEveryPolls))
                {
                    Log("--align-every 需要 ≥ 1 的整数，实得：" + args[i]);
                    return false;
                }
                i++;
                continue;
            }
            if (i >= args.Length)
            {
                Log("参数 " + flag + " 缺少值");
                return false;
            }
            string value = args[i];
            i++;
            if (flag == "--out-dir")
            {
                _outDir = value;
            }
            else
            {
                Log("未知参数：" + flag);
                return false;
            }
        }
        if (string.IsNullOrEmpty(_outDir))
        {
            Log("缺少 --out-dir 参数");
            return false;
        }
        return true;
    }

    // ---- 就绪通告 ----

    /**
     * 就绪通告。0.8.0 起多三个 TCP 字段（port / token / ipv4）——**三个齐了宿主的 TCP 才可用**，
     * 缺一个它就当老桥、只走文件协议，所以监听没起来时一个都不写。
     *
     * 令牌明文写在这里是**有意的**：bridge.json 在宿主自己的目录里（沙箱经映射文件夹只读/读写它），
     * 宿主拿它当口令；日志里则绝不打（日志会进 PR、进截图）。
     */
    private static void WriteBridgeJson()
    {
        StringBuilder json = new StringBuilder();
        json.Append("{\"version\":").Append(JsonQuote(Version))
            .Append(",\"pid\":").Append(System.Diagnostics.Process.GetCurrentProcess().Id)
            // 防火墙放行结果：false 时宿主要能说清「连不上是因为沙箱防火墙没放行」，
            // 而不是继续盲猜网络。fwStateOff = 是否干脆把沙箱防火墙关掉了（兜底那条路）。
            // 回环模式（loopback:true）里一条 netsh 都没跑：fwAllowed=true 的意思是「TCP 可用、
            // 无需入站放行」（127.0.0.0/8 本来就不经过防火墙入站筛选），fwStateOff 恒 false。
            // 老宿主不认识这几个字段，忽略即可。
            .Append(TcpChannel.FirewallField(TcpChannel.FirewallAllowed))
            .Append(TcpChannel.FirewallStateField(TcpChannel.FirewallDisabled))
            .Append(TcpChannel.LoopbackField(TcpChannel.LoopbackOnly))
            // 后端（0.16.0）：宿主排查时第一眼能看出这只桥是 WSB 还是 L2b（no-sandbox 门控的依据）。
            // 旧启动脚本没传时写空串——安全默认就是「未声明 = 不允许 no-sandbox」。
            .Append(",\"backend\":").Append(JsonQuote(Backend));
        if (TcpChannel.Port > 0 && TcpChannel.Token.Length > 0)
        {
            json.Append(",\"port\":").Append(TcpChannel.Port)
                .Append(",\"token\":").Append(JsonQuote(TcpChannel.Token))
                .Append(",\"ipv4\":").Append(TcpChannel.IPv4Json(TcpChannel.AdvertisedIPv4()));
        }
        json.Append("}");
        AtomicWrite(Path.Combine(_outDir, "bridge.json"), Encoding.UTF8.GetBytes(json.ToString()));
        Log("已就绪（bridge.json 已通告"
            + (TcpChannel.Port > 0 ? "，TCP 端口 " + TcpChannel.Port : "，仅文件协议") + "）");
    }

    /**
     * 自测用：把 out / cmd 目录指到一个临时目录（只有 --selftest-tcp 走它）。
     * TCP 自测要跑**真的** Execute 与**真的**文件协议各一条，两者都需要这两个目录。
     */
    internal static void UseDirsForSelfTest(string outDir)
    {
        _outDir = outDir;
        _cmdDir = Path.Combine(outDir, CmdDirName);
        _nextSeq = 1;
        _polls = 0;
        _lastPollEndMs = -1;
        Directory.CreateDirectory(_cmdDir);
    }

    /** 自测用：跑一轮文件轮询（PollOnce 是私有实现，自测不复制一份） */
    internal static void PollOnceForSelfTest()
    {
        PollOnce();
    }

    // tmp + rename 原子写：对端可能在任何时刻读，不许读到半截文件
    internal static void AtomicWrite(string finalPath, byte[] bytes)
    {
        string tmpPath = finalPath + ".tmp";
        File.WriteAllBytes(tmpPath, bytes);
        if (File.Exists(finalPath)) File.Delete(finalPath);
        File.Move(tmpPath, finalPath);
    }

    // ---- 命令循环：直探下一个序号，周期性全量对齐 ----

    /** 下一个期望的命令序号。宿主的名字是 cmd-<6 位递增>.req.json，每局从 1 起 */
    private static int _nextSeq = 1;
    /** 快路径连续落空的次数（慢路径按它定期对齐） */
    private static int _polls = 0;
    /** 全量枚举对齐的默认周期：16 × 250ms ≈ 4s（实验可用 --align-every 覆盖，默认值不许动） */
    private const int AlignEveryPollsDefault = 16;
    /** 生效的全量枚举周期。生产路径永远等于 AlignEveryPollsDefault */
    internal static int AlignEveryPolls = AlignEveryPollsDefault;

    private static void CommandLoop()
    {
        while (true)
        {
            try
            {
                PollOnce();
                // 空闲浏览器实例的回收：每轮都看一眼（没有 worker 时立刻返回）。
                // 放在这里而不是命令里：一只空闲的 Edge 没有任何命令会经过它，
                // 不在循环里主动看就永远不会被收。0.7.0 起回收的是「worker + 它的 Edge + profile」。
                WorkerHost.ReapIdle();
            }
            catch (Exception ex)
            {
                // 单轮失败不许弄死循环（映射目录抖动等），记下继续
                Log("轮询异常：" + ex.Message);
            }
            finally
            {
                // 计量：下一轮看见命令时，用它算「看见前等了上一轮循环多久」（含 250ms 睡眠与 ReapIdle）
                _lastPollEndMs = _clock.ElapsedMilliseconds;
            }
            Thread.Sleep(PollIntervalMs);
        }
    }

    /**
     * 一轮轮询。
     *
     * **快路径是「直探下一个序号的文件名」，不是目录枚举**。这不是优化，是正确性：
     * 映射文件夹走 RDP 驱动器重定向，**目录枚举结果会被缓存卡住**。
     * 2026-10-14 真机实测（三轮）：win+r 弹出「运行」框之后，宿主刚写进的 req 在
     * Directory.GetFiles 里 20 秒内看不见——而桥活着（心跳每 4s 照落盘）、
     * guest→host 方向全程通畅，所以不是通道死了、也不是宿主没写。
     * 触发面只有 win+r 这类壳对话框：escape / click 之后立刻 type 只要 433ms。
     * File.Exists 走直接路径查询，同场景 8.4s 就看到（枚举 20.7s）——所以直探是主路。
     * 宿主侧的超时因此放到 45s（bridge-client.ts），给这个黑窗留余量。
     */
    private static void PollOnce()
    {
        string expected = Path.Combine(_cmdDir, "cmd-" + _nextSeq.ToString("000000") + ReqSuffix);
        // 直探本身的耗时也要记：慢映射目录上 File.Exists 自己就可能要几秒（2026-10-14 实测 8.4s），
        // 不单独量就分不清「卡在枚举」还是「卡在这条探测上」
        long probeStart = _clock.ElapsedMilliseconds;
        bool exists = File.Exists(expected);
        long probeMs = _clock.ElapsedMilliseconds - probeStart;
        DateTime seenUtc = DateTime.UtcNow; // 「本进程第一次看见」的墙钟时刻（传播就以它为终点）
        if (exists)
        {
            ProcessOne(expected, probeMs, "快路径", seenUtc, _clock.ElapsedMilliseconds);
            _nextSeq++;
            return;
        }
        // 慢路径：每 ~4s 全量枚举一次，把 _nextSeq 拉回真实位置。
        // 直探只认「下一个」，所以宿主跳号（写失败 / 双宿主并发 / 上一局残留）时得靠它兜底；
        // 快路径一旦落空就一直落空（_nextSeq 卡住），所以这个计数器必然在走，不会饿死。
        _polls++;
        if (_polls % AlignEveryPolls != 0) return;
        AlignFromEnumeration();
    }

    /** 全量枚举对齐：处理枚举到的每个请求，并按文件名把 _nextSeq 推到已见最大序号之后 */
    private static void AlignFromEnumeration()
    {
        _alignRounds++;
        long alignStart = _clock.ElapsedMilliseconds;
        string[] reqs = Directory.GetFiles(_cmdDir, "*" + ReqSuffix);
        long enumMs = _clock.ElapsedMilliseconds - alignStart; // 只有这一条是目录枚举本身
        DateTime seenUtc = DateTime.UtcNow;
        long seenMs = _clock.ElapsedMilliseconds;
        Array.Sort(reqs, StringComparer.Ordinal); // 名字即顺序（宿主命名带递增序号）
        foreach (string reqPath in reqs)
        {
            ProcessOne(reqPath, -1, "枚举兜底", seenUtc, seenMs);
            string name = Path.GetFileName(reqPath);
            int seen;
            // cmd-000042.req.json → 序号在 [4, 10)
            if (name.Length >= 14 && int.TryParse(name.Substring(4, 6), out seen) && seen >= _nextSeq)
                _nextSeq = seen + 1;
        }
        long alignMs = _clock.ElapsedMilliseconds - alignStart;
        // 这一行回答「全量枚举兜底是不是把单线程轮询整块占住了」：慢映射目录上它一次能跑 8–20s，
        // 而它跑的时候快路径根本没机会被看一眼。只在到阈值时打。
        if (alignMs >= HopLogThresholdMs)
            Log(FormatAlignLine(_alignRounds, _polls, alignMs, enumMs, reqs.Length));
    }

    // ---- 计量：一次文件往返的耗时分解（只打日志，不参与任何控制流） ----
    //
    // 为什么先计量（2026-10-25 真机）：Edge 在连不可路由地址（连接风暴）时，宿主↔guest 的
    // 一次 ping 往返从 200ms 涨到 15–19s，而对照实验只排除了 worker 的等待。三个候选原因
    // 都能从这一段日志里读出来，不需要改行为去试：
    //   ① 全量枚举兜底（AlignFromEnumeration）在慢映射目录上把单线程轮询整块占住——
    //      看「对齐枚举耗时」那行，以及命令行里「看见前等上一轮循环」有多大；
    //   ② 跨 VM 的传播延迟本身（host 写 req → guest 看见）——看「传播」；
    //   ③ 单条命令内部的几次文件操作（读 req / 写 resp / 删 req）在慢盘上各要几秒——看
    //      「读请求」「回执落盘」，以及直探 File.Exists 与 mtime 查询各自的耗时。
    // 纪律：这条链路里**没有新增任何让命令变慢的等待**，唯一的额外开销是一次
    // File.GetLastWriteTimeUtc（它自己的耗时也打进日志，真慢了藏不住）。
    // 默认只在任一段 ≥ 500ms 时打一行，避免把 bridge.log 刷爆。
    // 这些日志将来留不留：先留一版（传播延迟是 computer use 的结构性成本，排查下一次
    // 「沙箱怎么这么慢」时它就是第一手证据）；如果之后证明每次都在 200ms 以下、一行不落，
    // 再连同 --align-every 一起删。

    /** 单调时钟：所有时长都用它量（墙钟会被 NTP 调，传播那一段需要墙钟，见 PropagateFromMtime） */
    private static readonly Stopwatch _clock = Stopwatch.StartNew();
    /** 上一轮 CommandLoop 结束时刻（_clock 口径，毫秒）；-1 = 还没有上一轮 */
    private static long _lastPollEndMs = -1;
    /** AlignFromEnumeration 跑了多少轮（日志里的「第 N 轮」） */
    private static int _alignRounds = 0;
    /** 耗时日志的打印线：任一段到线就打一行（实验时自测会临时压到 0） */
    private static int HopLogThresholdMs = 500;
    /** 传播延迟的可信窗口：超过它只可能是时基问题，不是真的传播 */
    private const long PropagateTrustedMaxMs = 120000;

    /** 一条命令的耗时分解。字段全是毫秒；-1 = 未知 / 不适用。 */
    internal sealed class HopReport
    {
        public string Command = "";
        public string Source = "快路径";
        public long PropagateMs = -1;
        public string PropagateNote = "未知";
        public long PollWaitMs = -1;
        public long ProbeMs = 0;
        public long MtimeQueryMs = 0;
        public long ReadMs = 0;
        public long ExecuteMs = 0;
        public bool Forwarded = false;
        public long PersistMs = 0;
    }

    /**
     * mtime 法估「传播延迟」。宿主写 req 用 tmp+rename，映射目录里留下的 mtime 就是宿主的写出
     * 时刻；与 guest 侧第一次看见该文件时的 UtcNow 相减，即 req 写出 → 本进程看见。
     *
     * 三种情况这个数不可信，返回 -1 并让 note 说清为什么（日志里就是「传播未知：…」）：
     *  - mtime 缺失：映射层没带时间戳时 .NET 回 1601-01-01（FAT 是 1980），相减会得到几百万天；
     *  - mtime 晚于本地时钟：宿主与 guest 的时基不一致，差值没有意义；
     *  - 差值超过 120s：比宿主侧 45s 命令超时还大，只可能是时基问题。
     */
    internal static long PropagateFromMtime(DateTime mtimeUtc, DateTime nowUtc, out string note)
    {
        if (mtimeUtc.Year < 1981)
        {
            note = "mtime 缺失（" + mtimeUtc.ToString("yyyy-MM-dd") + "）";
            return -1;
        }
        double deltaMs = (nowUtc - mtimeUtc).TotalMilliseconds;
        if (deltaMs < 0)
        {
            note = "时基差 +" + ((long)(-deltaMs)) + "ms（mtime 晚于本地时钟）";
            return -1;
        }
        if (deltaMs > PropagateTrustedMaxMs)
        {
            note = "mtime 落后 " + ((long)deltaMs) + "ms，超出 " + (PropagateTrustedMaxMs / 1000) + "s 可信窗口";
            return -1;
        }
        note = "mtime 法";
        return (long)deltaMs;
    }

    /** 任一段到线就打（阈值就是打印线：≥ 阈值打，< 阈值不打） */
    internal static bool HopNeedsLog(long thresholdMs, long[] segments)
    {
        for (int i = 0; i < segments.Length; i++)
        {
            if (segments[i] >= thresholdMs) return true;
        }
        return false;
    }

    private static string Ms(long ms)
    {
        return ms + "ms";
    }

    /** 耗时日志的打印线（worker 侧的计量与桥的文件往返用同一个阈值） */
    internal static int HopLogLineMs
    {
        get { return HopLogThresholdMs; }
    }

    /**
     * 一条命令行。算术上只有两种，取决于传播是否可信：
     *  - 可信：总 = 传播 + 读请求 + 执行 + 回执落盘（总 = 宿主写出 → 回执落盘）；
     *    「看见前等上一轮循环」是**传播内部**的细分——两者都从各自的起点量到「看见」，
     *    相加就是把同一段时间算两遍，所以它只跟在后面、不计入总。
     *  - 不可信：总 = 轮询等待 + 读请求 + 执行 + 回执落盘，且只能算「本进程内」的下界。
     */
    internal static string FormatHopLine(HopReport r)
    {
        long inner = r.ReadMs + r.ExecuteMs + r.PersistMs;
        List<string> parts = new List<string>();
        if (r.PollWaitMs >= 0 && r.PropagateMs < 0) parts.Add("轮询等待 " + Ms(r.PollWaitMs));
        parts.Add("读请求 " + Ms(r.ReadMs));
        parts.Add("执行 " + Ms(r.ExecuteMs) + (r.Forwarded ? "（转发 worker，不是浏览器真干活的耗时）" : ""));
        parts.Add("回执落盘 " + Ms(r.PersistMs));

        StringBuilder sb = new StringBuilder("命令 " + r.Command + "：");
        if (r.PropagateMs >= 0)
        {
            sb.Append("总 ").Append(Ms(r.PropagateMs + inner)).Append("（宿主写出→回执落盘）＝ ")
              .Append("传播 ").Append(Ms(r.PropagateMs)).Append("（").Append(r.PropagateNote).Append("） + ");
        }
        else
        {
            long total = (r.PollWaitMs >= 0 ? r.PollWaitMs : 0) + inner;
            sb.Append("本进程内 ").Append(Ms(total)).Append("（传播未知：").Append(r.PropagateNote).Append("）＝ ");
        }
        sb.Append(string.Join(" + ", parts.ToArray()));
        if (r.PropagateMs >= 0 && r.PollWaitMs >= 0)
            sb.Append("；看见前等上一轮循环 ").Append(Ms(r.PollWaitMs)).Append("（细分，已含在传播里，不计入总）");
        sb.Append("；本轮直探 File.Exists ").Append(Ms(r.ProbeMs))
          .Append("、mtime 查询 ").Append(Ms(r.MtimeQueryMs))
          .Append("、来源 ").Append(r.Source);
        return sb.ToString();
    }

    /** 枚举兜底那一行（只在到阈值时打）：它是「单线程轮询被整块占住」的直接证据 */
    internal static string FormatAlignLine(int round, int polls, long alignMs, long enumMs, int visible)
    {
        return "对齐枚举耗时 " + Ms(alignMs) + "（第 " + round + " 轮，_polls=" + polls
            + "，目录可见 " + visible + " 项；其中 Directory.GetFiles " + Ms(enumMs) + "）";
    }

    /**
     * 处理一个请求文件：读 → 执行 → 写 resp → 删 req。
     * 读失败（宿主 rename 途中的瞬时点 / 文件被占）**静默下轮**：不写 resp、不删 req、
     * 不弄死循环——下一轮直探同一个名字会再试一次。
     *
     * probeMs / source / seenUtc / seenMs 全部只服务计量：probeMs = 本轮直探 File.Exists 的耗时，
     * source = 快路径还是枚举兜底，seenUtc = 本进程第一次看见它的墙钟时刻（传播的终点），
     * seenMs = 同一时刻的单调时钟值（算轮询等待）。它们一个都不进控制流。
     */
    private static void ProcessOne(string reqPath, long probeMs, string source, DateTime seenUtc, long seenMs)
    {
        string name = Path.GetFileName(reqPath);
        string baseName = name.Substring(0, name.Length - ReqSuffix.Length);

        HopReport hop = new HopReport();
        hop.Command = baseName;
        hop.Source = source;
        hop.ProbeMs = probeMs < 0 ? 0 : probeMs;
        hop.PollWaitMs = _lastPollEndMs < 0 ? -1 : seenMs - _lastPollEndMs;
        long mtimeStart = _clock.ElapsedMilliseconds;
        DateTime mtimeUtc = File.GetLastWriteTimeUtc(reqPath);
        hop.MtimeQueryMs = _clock.ElapsedMilliseconds - mtimeStart;
        string note;
        hop.PropagateMs = PropagateFromMtime(mtimeUtc, seenUtc, out note);
        hop.PropagateNote = note;

        long readStart = _clock.ElapsedMilliseconds;
        string raw;
        try
        {
            raw = File.ReadAllText(reqPath, Encoding.UTF8);
        }
        catch
        {
            // 只有在「读本身就很慢」时留一行：连接风暴里这条重试每 250ms 一次，不加条件会刷爆日志
            long failedMs = _clock.ElapsedMilliseconds - readStart;
            if (failedMs >= HopLogThresholdMs)
                Log("命令 " + baseName + "：读 req 失败 " + Ms(failedMs) + "（下轮重试）");
            return; // 宿主 rename 途中的瞬时点，下轮再来
        }
        hop.ReadMs = _clock.ElapsedMilliseconds - readStart;
        Log("收到命令 " + name);
        long execStart = _clock.ElapsedMilliseconds;
        string respJson;
        // TCP 通道的命令在别的线程上执行：两个通道共用一把锁（理由见 ExecuteGate）
        lock (ExecuteGate)
        {
            respJson = ExecuteWithIdempotency(raw, baseName);
        }
        hop.ExecuteMs = _clock.ElapsedMilliseconds - execStart;
        // null = 这条命令已经转给该会话的 worker，回执由后台线程写（慢命令不许占住轮询循环）
        hop.Forwarded = respJson == null;
        long persistStart = _clock.ElapsedMilliseconds;
        if (respJson != null)
            AtomicWrite(Path.Combine(_cmdDir, baseName + RespSuffix), Encoding.UTF8.GetBytes(respJson));
        // 主命令流里的这一条已受理：立刻删掉，免得下一轮又执行一遍（worker 侧另有自己的 req）
        try { File.Delete(reqPath); } catch { }
        hop.PersistMs = _clock.ElapsedMilliseconds - persistStart;

        if (HopNeedsLog(HopLogThresholdMs, new long[] {
            hop.PropagateMs, hop.PollWaitMs, hop.ProbeMs, hop.MtimeQueryMs,
            hop.ReadMs, hop.ExecuteMs, hop.PersistMs }))
        {
            Log(FormatHopLine(hop));
        }
    }

    // ---- 命令执行 ----

    /**
     * commandId 的形状闸门。宿主生成的是短 UUID / 时间戳串；只接受 [A-Za-z0-9._:-]，长度 ≤ 80。
     * 坏值 / 超长 / 缺省一律当作「没带 commandId」：幂等是增强，不能因为一个坏字段把命令拒掉。
     */
    internal static string NormalizeCommandId(string raw)
    {
        if (raw == null) return null;
        if (raw.Length == 0 || raw.Length > 80) return null;
        for (int i = 0; i < raw.Length; i++)
        {
            char c = raw[i];
            bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                || c == '-' || c == '_' || c == '.' || c == ':';
            if (!ok) return null;
        }
        return raw;
    }

    /** 给缓存回执加 `cached:true`（老宿主不读这个字段，多一个键不会坏） */
    private static string WithCachedFlag(string respJson)
    {
        if (respJson == null || respJson.Length == 0) return respJson;
        if (respJson.IndexOf("\"cached\":true", StringComparison.Ordinal) >= 0) return respJson;
        if (respJson[0] != '{') return respJson;
        return "{\"cached\":true," + respJson.Substring(1);
    }

    /** respJson 里引用的截图文件名（只认纯文件名；路径分隔符 / 盘符一律不当文件名） */
    private static string CachedJpegName(string respJson)
    {
        string name = ExtractString(respJson, "jpeg");
        if (name == null || name.Length == 0) return null;
        if (name.IndexOf('/') >= 0 || name.IndexOf('\\') >= 0 || name.IndexOf(':') >= 0) return null;
        if (name == "." || name == "..") return null;
        return name;
    }

    /** 执行完一条命令后把截图字节读进账本（宿主随时会删掉那个兄弟文件） */
    private static byte[] ReadCachedJpeg(string respJson)
    {
        string name = CachedJpegName(respJson);
        if (name == null) return null;
        try
        {
            string path = Path.Combine(_cmdDir, name);
            if (!File.Exists(path)) return null;
            return File.ReadAllBytes(path);
        }
        catch
        {
            return null;
        }
    }

    /** 缓存命中时把截图字节重新落回 cmd 目录（文件协议的宿主会去读同名 .jpg） */
    private static void MaterializeCachedJpeg(CommandLedger.CachedReply reply)
    {
        if (reply == null || reply.Jpeg == null) return;
        string name = CachedJpegName(reply.RespJson);
        if (name == null) return;
        try
        {
            Directory.CreateDirectory(_cmdDir);
            File.WriteAllBytes(Path.Combine(_cmdDir, name), reply.Jpeg);
        }
        catch (Exception ex)
        {
            Log("重写缓存截图失败（" + name + "）：" + ex.Message);
        }
    }

    /**
     * 把一条回执记成终态。取消过的 commandId 一律以取消回执为准——重试不能复活旧动作；
     * 回执里本来就是 cancelled 的（桥内取消路径）也把 id 标成取消。
     */
    private static string CompleteCommand(string commandId, string respJson)
    {
        if (commandId == null || respJson == null) return respJson;
        if (_commandLedger.IsCancelled(commandId))
        {
            respJson = CancelledReceipt();
        }
        else if (respJson.IndexOf("\"cancelled\":true", StringComparison.Ordinal) >= 0)
        {
            _commandLedger.MarkCancelled(commandId);
        }
        byte[] jpeg = ReadCachedJpeg(respJson);
        _commandLedger.Put(commandId, new CommandLedger.CachedReply(respJson, jpeg));
        _commandLedger.Finish(commandId);
        return respJson;
    }

    /**
     * 两条命令通道的统一入口：带 commandId 时做幂等（命中直接回原回执），不带时与改前逐字同行为。
     * 返回 null = 已转给 worker，回执由 WorkerHost 写（它写之前会调 CompleteForwarded）。
     */
    internal static string ExecuteWithIdempotency(string raw, string baseName)
    {
        string commandId = NormalizeCommandId(ExtractString(raw, "commandId"));
        if (commandId == null) return Execute(raw, baseName);

        // 会话键先取出来：命中日志与取消 / 在飞登记都要它（安全化后的键，不含命令载荷）。
        string key = PixelSessionKey(raw);
        CommandLedger.CachedReply cached;
        if (_commandLedger.TryGet(commandId, out cached))
        {
            // 只记 id 与会话键：**不回显命令载荷**（type 的文本可能是用户隐私）。
            Log("命令幂等命中（cached）：commandId=" + commandId + "，会话=" + key);
            MaterializeCachedJpeg(cached);
            return WithCachedFlag(cached.RespJson);
        }
        if (_commandLedger.IsCancelled(commandId))
        {
            Log("命令幂等命中（cancelled）：commandId=" + commandId + "，会话=" + key);
            string cancelled = CancelledReceipt();
            _commandLedger.Put(commandId, new CommandLedger.CachedReply(cancelled, null));
            return cancelled;
        }

        if (!_commandLedger.Begin(commandId, key))
        {
            // 同一个 id 已有一条在飞：等它的终态，绝不并发执行两次。
            if (_commandLedger.WaitFor(commandId, CommandDuplicateWaitMs, out cached))
            {
                Log("命令幂等命中（cached，等待在飞结束）：commandId=" + commandId + "，会话=" + key);
                MaterializeCachedJpeg(cached);
                return WithCachedFlag(cached.RespJson);
            }
            return "{\"ok\":false,\"error\":\"同一条命令（commandId）还在执行，请稍后用同一个 commandId 重试\"}";
        }

        try
        {
            string resp = Execute(raw, baseName);
            if (resp == null)
            {
                // 转发给 worker：回执由后台线程写，终态在 WriteHostResp 里记进账本。
                lock (ForwardCommandGate) { ForwardedCommandIds[baseName] = commandId; }
                return null;
            }
            return CompleteCommand(commandId, resp);
        }
        catch
        {
            _commandLedger.Finish(commandId);
            throw;
        }
    }

    /** worker 写完一条宿主命令的回执：按 baseName 找到 commandId 并记终态（没有则原样返回） */
    internal static string CompleteForwarded(string baseName, string respJson)
    {
        string commandId = null;
        lock (ForwardCommandGate)
        {
            if (ForwardedCommandIds.TryGetValue(baseName, out commandId))
                ForwardedCommandIds.Remove(baseName);
        }
        if (commandId == null) return respJson;
        return CompleteCommand(commandId, respJson);
    }

    /** 等不到 worker 回执（超时 / 放弃）：从在飞表里撤掉，不写入任何终态（没发生的事不缓存） */
    internal static void AbandonForwarded(string baseName)
    {
        string commandId = null;
        lock (ForwardCommandGate)
        {
            if (ForwardedCommandIds.TryGetValue(baseName, out commandId))
                ForwardedCommandIds.Remove(baseName);
        }
        if (commandId != null) _commandLedger.Finish(commandId);
    }

    /** 自测用：换一个指定容量的账本（--selftest-command-id 验淘汰） */
    internal static void ResetCommandLedger(int capacity)
    {
        _commandLedger = new CommandLedger(capacity, CommandCacheJpegBytes);
        lock (ForwardCommandGate) { ForwardedCommandIds.Clear(); }
    }

    internal static string Execute(string raw, string baseName)
    {
        string command = ExtractString(raw, "command");
        if (command == null) return "{\"ok\":false,\"error\":\"请求里缺 command 字段\"}";
        // ping = 宿主的就绪探针：映射文件夹 host→guest 方向开机后有 ~20 秒热身期（实测），
        // 桥通告了不代表命令通道已通——宿主必须等到 ping 应答才能宣布 running
        if (command == "ping") return "{\"ok\":true}";
        if (command == "screenshot") return ExecuteScreenshot(raw, baseName);
        // 按窗口截图（0.9.0）：win-list 列可截图的顶层窗口，win-shot 拍其中一个
        //（PrintWindow，被遮挡也拍得到；实现在 WinShot.cs）
        if (command == "win-list") return WinShot.ExecuteList();
        if (command == "win-shot") return WinShot.ExecuteShot(raw, baseName);
        // UI Automation 车道（0.10.0）：按控件列举 / 动作，不抢焦点（实现在 Uia.cs）。
        // 与像素命令分开分派：这两条不改任何全局输入状态，所以宿主侧也不给它们排桌面队。
        // 0.11.0 起 uia-act 只接受 invoke / setValue / selection（focus 已删，它动桌面级焦点）。
        if (command == "uia-list") return Uia.ExecuteList(raw);
        if (command == "uia-act") return Uia.ExecuteAct(raw);
        // 条件等待（0.18.0，P0-2）：按 exists / value / checked / expanded / selected / range
        // 轮询到命中或到点；超时回最后状态，不把「没等到」算成命令失败。
        if (command == "uia-wait") return Uia.ExecuteWait(raw);
        // 虚拟列表按属性找第 N 项（0.18.0，P0-3）：ItemContainerPattern + ScrollIntoView。
        if (command == "uia-find") return Uia.ExecuteFind(raw);
        // 会话内 PostMessage 车道（P2 / L2b）：UIA 有元素但没有模式时，把字符/鼠标消息直接投给那个 HWND。
        // 这一条**必须由桥发**：宿主跨会话 PostMessage = ERROR_ACCESS_DENIED，而会话里的
        // SendInput 返回成功却毫无效果（RDP 形态，光标冻在 0,0）。
        if (command == "wm-act") return Uia.ExecuteWm(raw);
        if (command == "click") return ExecuteClick(raw);
        if (command == "type") return ExecuteType(raw);
        if (command == "key") return ExecuteKey(raw);
        if (command == "scroll") return ExecuteScroll(raw);
        // 输入让路的只读诊断（0.11.0）：闸门现在看到了什么——不注入、不等待、不改状态。
        // 真机验收靠它回答「我在沙箱里敲的字被归成真实输入还是注入」（InputHook.StatusJson）。
        if (command == "input-status") return InputHook.StatusJson();
        // 打包产物冒烟（0.5.0）：起 / 停映射进来的 exe，以及只回数字的截图统计
        if (command == "launch") return ExecuteLaunch(raw);
        if (command == "kill") return ExecuteKill(raw);
        // 关沙箱的首选路径（0.13.0）：guest 自己关机 → VM 停 → 窗口消失。不碰 UI、不需要确认框
        if (command == "shutdown") return ExecuteShutdown();
        if (command == "screenshot-stats") return ExecuteScreenshotStats(raw);
        // 感知与动作补全（0.18.0，P0-5 / P0-6）：像素 diff 预检、窗口动作、文件对话框、剪贴板
        if (command == "win-act") return Perception.ExecuteWinAct(raw);
        if (command == "dialog") return Perception.ExecuteDialog(raw);
        if (command == "clipboard") return Perception.ExecuteClipboard(raw);
        // CDP 浏览器通道（PR3）：一条语义命令 = 一次文件往返，内部可以有多条 CDP 消息。
        // 实现在 Cdp.cs；0.6.0 起一个会话一个实例；**0.7.0 起交给该会话自己的 worker 子进程**
        //（WorkerHost.cs 按 session 字段路由，不传就是 default，与改动前同一份行为）。
        // 返回 null = 已经交给后台等待线程，回执由它写。
        if (command.Length > 4 && command.Substring(0, 4) == "cdp-") return WorkerHost.Execute(command, raw, baseName);
        // 测试缝：worker 层的命令（只有 --test-hooks 的桥认它们，生产永远到不了这一行）
        if (WorkerHost.TestHooks && WorkerHost.IsWorkerTestCommand(command))
            return WorkerHost.Execute(command, raw, baseName);
        // 测试缝（同 --test-hooks）：伪造「人在输入」，让验收脚本能验让路闸门。
        // 脚本无法产生不带 INJECTED 标记的输入事件，所以只能推时间戳；**这里不注入任何事件**。
        if (WorkerHost.TestHooks && command == "yield-probe") return ExecuteYieldProbe(raw);
        return "{\"ok\":false,\"error\":\"未知命令：" + JsonEscape(command) + "\"}";
    }

    /**
     * yield-probe {mode}：验收缝（**只有 --test-hooks 的桥认它**）。
     *   touch {ageMs=100}：伪造「真实输入发生在 ageMs 之前」
     *   typing {durationMs=6000, intervalMs=120}：伪造「有人在连续打字」
     *   clear：回到「谁都没动过」
     * 三个模式都只管两个时间戳，一个输入事件都不送。
     */
    private static string ExecuteYieldProbe(string raw)
    {
        string mode = ExtractString(raw, "mode");
        if (mode == "clear")
        {
            InputHook.ProbeClear();
            return "{\"ok\":true,\"mode\":\"clear\"," + InputHook.StatusFields() + "}";
        }
        if (mode == "touch")
        {
            int ageMs = 100;
            string ageRaw = ExtractNumber(raw, "ageMs");
            if (ageRaw != null && (!int.TryParse(ageRaw, out ageMs) || ageMs < 0))
                return "{\"ok\":false,\"error\":\"ageMs 必须是 ≥ 0 的整数\"}";
            InputHook.ProbeTouch(ageMs);
            return "{\"ok\":true,\"mode\":\"touch\"," + InputHook.StatusFields() + "}";
        }
        if (mode == "typing")
        {
            int durationMs = 6000;
            int intervalMs = 120;
            string durationRaw = ExtractNumber(raw, "durationMs");
            string intervalRaw = ExtractNumber(raw, "intervalMs");
            if (durationRaw != null && (!int.TryParse(durationRaw, out durationMs) || durationMs < 1))
                return "{\"ok\":false,\"error\":\"durationMs 必须是正整数\"}";
            if (intervalRaw != null && (!int.TryParse(intervalRaw, out intervalMs) || intervalMs < 1))
                return "{\"ok\":false,\"error\":\"intervalMs 必须是正整数\"}";
            InputHook.ProbeTyping(durationMs, intervalMs);
            return "{\"ok\":true,\"mode\":\"typing\",\"durationMs\":" + durationMs
                + ",\"intervalMs\":" + intervalMs + "," + InputHook.StatusFields() + "}";
        }
        return "{\"ok\":false,\"error\":\"yield-probe 需要 mode = touch / typing / clear\"}";
    }

    private static string ExecuteScreenshot(string raw, string baseName)
    {
        int maxWidth = 1280;
        string maxWidthRaw = ExtractNumber(raw, "maxWidth");
        if (maxWidthRaw != null && (!int.TryParse(maxWidthRaw, out maxWidth) || maxWidth <= 0))
            return "{\"ok\":false,\"error\":\"maxWidth 必须是正整数\"}";

        // 局部截图（PR7）：四个字段必须一起给。坐标是**物理屏像素**，越界当场拒并把屏尺寸说清楚
        int regionX = 0;
        int regionY = 0;
        int regionW = 0;
        int regionH = 0;
        bool hasRegion = false;
        string rxRaw = ExtractNumber(raw, "regionX");
        string ryRaw = ExtractNumber(raw, "regionY");
        string rwRaw = ExtractNumber(raw, "regionWidth");
        string rhRaw = ExtractNumber(raw, "regionHeight");
        if (rxRaw != null || ryRaw != null || rwRaw != null || rhRaw != null)
        {
            hasRegion = true;
            if (rxRaw == null || ryRaw == null || rwRaw == null || rhRaw == null
                || !int.TryParse(rxRaw, out regionX) || !int.TryParse(ryRaw, out regionY)
                || !int.TryParse(rwRaw, out regionW) || !int.TryParse(rhRaw, out regionH)
                || regionX < 0 || regionY < 0 || regionW <= 0 || regionH <= 0)
                return "{\"ok\":false,\"error\":\"region 必须是四个非负整数 {x,y,width,height} 且宽高至少 1\"}";
        }

        try
        {
            byte[] jpeg;
            int nativeW, nativeH, outW, outH;
            MaskPlan mask;
            int originX = 0;
            int originY = 0;
            CaptureJpeg(maxWidth, hasRegion, regionX, regionY, regionW, regionH,
                out jpeg, out nativeW, out nativeH, out outW, out outH, out mask, out originX, out originY);
            string jpgName = baseName + ".jpg";
            AtomicWrite(Path.Combine(_cmdDir, jpgName), jpeg);
            Log("截图完成：原始 " + nativeW + "x" + nativeH + "，输出 " + outW + "x" + outH + "，" + jpeg.Length + " 字节"
                + (hasRegion ? "，region " + originX + "," + originY + " " + nativeW + "x" + nativeH : "")
                + "；" + Mask.LogLine("screenshot", mask));
            // 遮罩/归属的五个字段（Mask.CaptureFields 一份拼法，与 win-shot 共用）
            return "{\"ok\":true,\"nativeWidth\":" + nativeW + ",\"nativeHeight\":" + nativeH
                + ",\"width\":" + outW + ",\"height\":" + outH + ",\"jpeg\":\"" + jpgName + "\""
                + (hasRegion ? ",\"regionX\":" + originX + ",\"regionY\":" + originY : "")
                + "," + Mask.CaptureFields(mask) + "}";
        }
        catch (Exception ex)
        {
            Log("截图失败：" + ex.Message);
            return "{\"ok\":false,\"error\":\"截图失败：" + JsonEscape(ex.Message) + "\"}";
        }
    }

    // ---- 打包产物冒烟：launch / kill / screenshot-stats（0.5.0）----
    //
    // 用途：在**干净、一次性**的沙箱里验证「打包出的 orbita.exe 能起来并渲染」——
    // 宿主把 dist/win-unpacked 只读映射成 C:\Users\WDAGUtilityAccount\Desktop\orbita-app，
    // 冒烟脚本 launch 它、等几秒、用 screenshot-stats 断言画面非空，再 kill 掉。
    // 与像素工具（click/type）同一条纪律：真正碰桌面的动作只在沙箱里跑。

    /**
     * launch {path, args?, dryRun?}
     *
     * path 必须是**沙箱桌面的映射目录之内**的绝对路径。为什么要这层白名单：
     * 桥能 Process.Start 任何 exe，被换掉的宿主（或一段伪造的 req）就能让它拉起
     * 沙箱里的任意程序；而这条命令的全部用途只有「跑映射进来的打包产物」，
     * 边界收紧到桌面根目录不会失去任何能力。
     *
     * args 是**一条命令行字符串**（不是数组）：打包产物的启动参数就是
     * `--user-data-dir=...` 这种键值，交给 ProcessStartInfo 按 Windows 规则切比
     * 在桥里再实现一遍引号解析靠谱。
     *
     * dryRun（测试缝）：只做路径校验与解析、**不启动任何进程**，回执带解析结果。
     * bridge.test.mjs 在宿主上跑它——宿主上真启动一份打包版属于红线。
     */
    private static string ExecuteLaunch(string raw)
    {
        string path = ExtractJsonString(raw, "path");
        if (path == null || path.Trim().Length == 0)
            return "{\"ok\":false,\"error\":\"launch 需要 path 字段（沙箱内的绝对路径，指向映射进来的可执行文件）\"}";
        path = path.Trim();

        string rejection = GuestPathRejection(path);
        if (rejection != null)
            return "{\"ok\":false,\"error\":" + JsonQuote(rejection) + "}";
        if (!File.Exists(path))
            return "{\"ok\":false,\"error\":" + JsonQuote("沙箱里没有这个文件：" + path
                + "——宿主是不是还没出包？先把 dist/win-unpacked 映射进来（bun run dist:win）") + "}";

        string args = ExtractJsonString(raw, "args");
        if (args != null) args = args.Trim();

        if (ExtractBool(raw, "dryRun"))
            return "{\"ok\":true,\"dryRun\":true,\"path\":" + JsonQuote(path)
                + ",\"args\":" + (args == null ? "null" : JsonQuote(args)) + "}";

        try
        {
            ProcessStartInfo info = new ProcessStartInfo(path);
            if (args != null && args.Length > 0) info.Arguments = args;
            info.UseShellExecute = false;
            info.WorkingDirectory = Path.GetDirectoryName(path);
            Process started = Process.Start(info);
            if (started == null) throw new InvalidOperationException("进程没有起来（Process.Start 返回 null）");
            // 我们自己拉的进程也算准入树根（沙箱里的打包产物冒烟会用它）
            Admission.RegisterRoot(started.Id);
            int pid = started.Id;
            // 句柄我们不需要：调完就放，进程本身继续跑（kill 按 pid 找它）
            started.Dispose();
            Log("launched " + path + (args == null ? "" : " " + args) + " → pid " + pid);
            return "{\"ok\":true,\"pid\":" + pid + ",\"path\":" + JsonQuote(path) + "}";
        }
        catch (Exception ex)
        {
            Log("启动失败：" + ex.Message);
            return "{\"ok\":false,\"error\":" + JsonQuote("启动 " + path + " 失败：" + ex.Message
                + "——若是缺 VC++ 运行库或 side-by-side 配置错，沙箱里跑不了这份产物，先看宿主能不能双击启动") + "}";
        }
    }

    /** 关机请求文件（out 下）：宿主写，桥登入时读一次。老宿主不会写它，缺省就当不存在。 */
    internal const string ShutdownRequestFile = "shutdown.request";

    /**
     * 兑现关机请求（只可能发生在启动阶段）：有文件就删掉再关机。
     * 返回值 = 是否真的要关机了。**必须先删文件**：out 目录跨沙箱复用，留着它会把
     * 下一次起来的沙箱也立刻关掉。
     */
    private static bool ConsumeShutdownRequest()
    {
        string path = Path.Combine(_outDir, ShutdownRequestFile);
        try
        {
            if (!File.Exists(path)) return false;
            // 只认 10 分钟内的请求：out 目录跨沙箱复用，一个很旧的请求不该把新沙箱关掉。
            // （宿主每次 start 也会先删它，这是第二道闸。）
            if (DateTime.UtcNow - File.GetLastWriteTimeUtc(path) > TimeSpan.FromMinutes(10)) return false;
        }
        catch { return false; }
        try { File.Delete(path); } catch { }
        Log("收到关机请求（" + ShutdownRequestFile + "）：guest 开机即关机");
        return ExecuteShutdownProcess();
    }

    /**
     * shutdown：**让 guest 自己关机**（0.13.0）。宿主关沙箱时不再走「点窗口 X + 按确认框」
     * 那条 30 秒起步、还会被 UIA 无限阻塞的路。VM 停掉之后沙箱窗口自己消失，
     * 也顺带把 VM 内存（vmmemWindowsSandbox ~3.5GB）一起释放——强杀 RemoteSession 不会。
     *
     * /t 0：不等。回执在这之前就落盘了（真机实测 host 收到回执 29ms，VM 全退 ~19s）。
     */
    private static string ExecuteShutdown()
    {
        try { File.Delete(Path.Combine(_outDir, ShutdownRequestFile)); } catch { }
        bool ok = ExecuteShutdownProcess();
        return ok
            ? "{\"ok\":true}"
            : "{\"ok\":false,\"error\":\"guest 里的 shutdown.exe 没起来\"}";
    }

    private static bool ExecuteShutdownProcess()
    {
        try
        {
            ProcessStartInfo info = new ProcessStartInfo("shutdown.exe", "/s /t 0 /f")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.System),
            };
            Process started = Process.Start(info);
            if (started == null) return false;
            started.Dispose();
            Log("guest 关机：shutdown /s /t 0 /f");
            return true;
        }
        catch (Exception ex)
        {
            Log("guest 关机失败：" + ex.Message);
            return false;
        }
    }

    /**
     * kill {pid}
     *
     * **只杀这一个 pid 的进程树**（Electron 是 主进程 + 一堆 renderer/GPU 子进程，
     * 只杀主进程会留一群孤儿）。**绝不按镜像名杀**——仓规的硬约束，而且沙箱里
     * 可能同时跑着别的 orbita.exe（用户手动开的），按名字杀会连它们一起带走。
     *
     * pid 不存在 / 已经退出都回 ok（幂等：冒烟脚本在 finally 里无脑调用）。
     */
    private static string ExecuteKill(string raw)
    {
        string pidRaw = ExtractNumber(raw, "pid");
        int pid;
        if (pidRaw == null || !int.TryParse(pidRaw, out pid) || pid <= 0)
            return "{\"ok\":false,\"error\":\"kill 需要整数 pid（launch 回执里的那个）\"}";

        bool dryRun = ExtractBool(raw, "dryRun"); // 测试缝：只校验参数，不杀任何进程
        bool existed;
        try
        {
            Process p = Process.GetProcessById(pid);
            existed = true;
            p.Dispose();
        }
        catch (ArgumentException)
        {
            existed = false; // 没有这个进程：幂等成功
        }
        if (!existed)
        {
            Log("kill " + pid + "：没有这个进程（已经退出）");
            return "{\"ok\":true,\"pid\":" + pid + ",\"alreadyGone\":true}";
        }
        if (dryRun)
            return "{\"ok\":true,\"dryRun\":true,\"pid\":" + pid + "}";

        try
        {
            // taskkill /T 是整棵树（Electron 的子进程不继承父进程的杀），/F 免确认
            ProcessStartInfo info = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            Process killer = Process.Start(info);
            if (killer == null) throw new InvalidOperationException("taskkill 没有起来");
            string output = killer.StandardOutput.ReadToEnd() + killer.StandardError.ReadToEnd();
            killer.WaitForExit(15000);
            int code = killer.ExitCode;
            killer.Dispose();
            // taskkill 的退出码 128 = 进程已经不存在（竞态下正常），其它非 0 才当失败
            if (code != 0 && code != 128)
                return "{\"ok\":false,\"error\":" + JsonQuote("taskkill 失败（退出码 " + code + "）：" + output.Trim()) + "}";
            Log("killed pid " + pid + "（树）");
            return "{\"ok\":true,\"pid\":" + pid + "}";
        }
        catch (Exception ex)
        {
            Log("kill 失败：" + ex.Message);
            return "{\"ok\":false,\"error\":" + JsonQuote("终止 pid " + pid + " 失败：" + ex.Message) + "}";
        }
    }

    /**
     * screenshot-stats {maxWidth?}
     *
     * 只回**数字**，不回图：冒烟脚本用它断言「窗口非空、不是全黑/全白」，
     * 不需要宿主解 JPEG、也不需要基线图（基线图会在每次 UI 改版后过期）。
     *
     * 统计在缩到 ~640 宽的那张图上做——全屏逐像素对 4K 屏幕是 8M 次运算，
     * 缩样后 0.3M 次，而「有没有内容」这种结论在 640 宽上完全够。
     * 亮度 = (0.299R + 0.587G + 0.114B)，与常见的灰度公式一致；
     * blackRatio = 亮度 < 16 的占比，whiteRatio = 亮度 > 240 的占比。
     * distinctColors = 缩样后出现过的 (R,G,B) 种类数（上限 4096，够判「是不是纯色」）。
     */
    private const int StatsSampleWidth = 640;
    private const int StatsDistinctCap = 4096;

    private static string ExecuteScreenshotStats(string raw)
    {
        int maxWidth = StatsSampleWidth;
        string maxWidthRaw = ExtractNumber(raw, "maxWidth");
        if (maxWidthRaw != null && (!int.TryParse(maxWidthRaw, out maxWidth) || maxWidth <= 0))
            return "{\"ok\":false,\"error\":\"maxWidth 必须是正整数\"}";
        if (maxWidth > 2560) maxWidth = 2560;

        try
        {
            int width, height;
            double mean, stdDev, blackRatio, whiteRatio;
            int distinctColors;
            CaptureStats(maxWidth, out width, out height, out mean, out stdDev,
                out blackRatio, out whiteRatio, out distinctColors);
            Log("像素统计 " + width + "x" + height + " mean=" + mean.ToString("F1") + " sd=" + stdDev.ToString("F1")
                + " black=" + blackRatio.ToString("F3") + " white=" + whiteRatio.ToString("F3") + " colors=" + distinctColors);
            return "{\"ok\":true,\"width\":" + width + ",\"height\":" + height
                + ",\"mean\":" + mean.ToString("F2", System.Globalization.CultureInfo.InvariantCulture)
                + ",\"stdDev\":" + stdDev.ToString("F2", System.Globalization.CultureInfo.InvariantCulture)
                + ",\"blackRatio\":" + blackRatio.ToString("F4", System.Globalization.CultureInfo.InvariantCulture)
                + ",\"whiteRatio\":" + whiteRatio.ToString("F4", System.Globalization.CultureInfo.InvariantCulture)
                + ",\"distinctColors\":" + distinctColors + "}";
        }
        catch (Exception ex)
        {
            Log("像素统计失败：" + ex.Message);
            return "{\"ok\":false,\"error\":" + JsonQuote("像素统计失败：" + ex.Message) + "}";
        }
    }

    /**
     * 沙箱内允许 launch 的路径闸门：只认桌面根目录之下的绝对路径。
     *
     * 为什么是桌面根而不是「映射目录的 basename」：.wsb 的映射目录一律落在
     * C:\Users\WDAGUtilityAccount\Desktop\<名字>\，映射名可由宿主任意起
     * （PR5 的打包产物映射叫 orbita-app），桥不该把那个名字编译进来。
     * 桌面根仍然把范围钉死在「宿主拷进来的东西」，而 C:\Windows\... 之类一概拒绝。
     *
     * 路径先归一化：拒绝 `..`（`Desktop\..\Windows\system32\cmd.exe` 会被规范化成
     * 桌面之外的路径）。回 null = 放行。
     */
    internal static string GuestPathRejection(string path)
    {
        // 先判绝对路径：GetFullPath 会把相对路径接到**桥的工作目录**上，
        // 那是宿主不该知道的一个值（而且它在沙箱桌面下吗？不一定）——直接拒绝才可控。
        if (!Path.IsPathRooted(path))
            return "launch 的 path 必须是绝对路径：" + path;
        string full;
        try
        {
            full = Path.GetFullPath(path);
        }
        catch (Exception ex)
        {
            return "路径不合法：" + path + "（" + ex.Message + "）";
        }
        string allowRoot = GuestDesktopRoot(); // 带结尾反斜杠
        if (!full.StartsWith(allowRoot, StringComparison.OrdinalIgnoreCase))
            return "launch 只允许沙箱桌面下的路径（" + allowRoot + "），收到：" + full
                + "——宿主把产物映射进桌面后，路径形如 " + allowRoot + "orbita-app\\orbita.exe";
        if (!full.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            return "launch 只启动 .exe，收到：" + full;
        return null;
    }

    /** 沙箱桌面根（固定用户 WDAGUtilityAccount，WSB 的映射落点），带结尾反斜杠 */
    internal static string GuestDesktopRoot()
    {
        return WSB_DESKTOP_ROOT;
    }

    private const string WSB_DESKTOP_ROOT = "C:\\Users\\WDAGUtilityAccount\\Desktop\\";

    /**
     * 主屏 → 缩样图 → 逐像素统计。
     * 只读桌面，不改任何状态；失败（拿不到桌面尺寸 / 没有交互会话）抛异常给调用方翻成人话。
     */
    private static void CaptureStats(int maxWidth, out int width, out int height, out double mean,
        out double stdDev, out double blackRatio, out double whiteRatio, out int distinctColors)
    {
        int nativeW = GetSystemMetrics(SM_CXSCREEN);
        int nativeH = GetSystemMetrics(SM_CYSCREEN);
        if (nativeW <= 0 || nativeH <= 0)
            throw new InvalidOperationException("无法获取主屏尺寸（可能不在交互式桌面会话中）");

        width = nativeW;
        height = nativeH;
        int longEdge = Math.Max(nativeW, nativeH);
        if (longEdge > maxWidth)
        {
            double scale = (double)maxWidth / longEdge;
            width = Math.Max(1, (int)Math.Round(nativeW * scale));
            height = Math.Max(1, (int)Math.Round(nativeH * scale));
        }

        Bitmap full = new Bitmap(nativeW, nativeH);
        Bitmap sample = null;
        try
        {
            Graphics g = Graphics.FromImage(full);
            try { g.CopyFromScreen(0, 0, 0, 0, new Size(nativeW, nativeH)); }
            finally { g.Dispose(); }

            if (width != nativeW || height != nativeH)
            {
                sample = new Bitmap(width, height);
                Graphics g2 = Graphics.FromImage(sample);
                try
                {
                    g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g2.DrawImage(full, new Rectangle(0, 0, width, height),
                        new Rectangle(0, 0, nativeW, nativeH), GraphicsUnit.Pixel);
                }
                finally { g2.Dispose(); }
            }
            Bitmap target = sample != null ? sample : full;

            // 逐行拷成数组再算：Bitmap.GetPixel 每像素一次 GDI 调用，30 万次会拖到秒级
            System.Drawing.Imaging.BitmapData data = target.LockBits(
                new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                int stride = data.Stride;
                int absStride = Math.Abs(stride);
                byte[] buffer = new byte[absStride * height];
                Marshal.Copy(data.Scan0, buffer, 0, buffer.Length);

                double sum = 0;
                double sumSq = 0;
                long black = 0;
                long white = 0;
                long count = (long)width * height;
                HashSet<int> colors = new HashSet<int>();
                bool colorsFull = false;
                for (int y = 0; y < height; y++)
                {
                    int row = y * absStride;
                    for (int x = 0; x < width; x++)
                    {
                        int at = row + x * 4;
                        byte b = buffer[at];
                        byte gr = buffer[at + 1];
                        byte r = buffer[at + 2];
                        double luma = 0.299 * r + 0.587 * gr + 0.114 * b;
                        sum += luma;
                        sumSq += luma * luma;
                        if (luma < 16) black++;
                        else if (luma > 240) white++;
                        if (!colorsFull)
                        {
                            colors.Add((r << 16) | (gr << 8) | b);
                            if (colors.Count >= StatsDistinctCap) colorsFull = true;
                        }
                    }
                }
                mean = sum / count;
                double variance = sumSq / count - mean * mean;
                stdDev = variance > 0 ? Math.Sqrt(variance) : 0;
                blackRatio = (double)black / count;
                whiteRatio = (double)white / count;
                distinctColors = colors.Count;
            }
            finally { target.UnlockBits(data); }
        }
        finally
        {
            if (sample != null) sample.Dispose();
            full.Dispose();
        }
    }

    // ---- 输入注入：click / type / key / scroll（SendInput）----
    //
    // **交付语义（三档 + 0.15.0 的 partial）**：SendInput 的返回值只说明事件**进了窗口队列**，
    // 不说明动作生效（窗口可能卡住、焦点可能被别人抢走、目标控件可能压根不接受输入）。
    // 所以回执这么写：
    //   ok:true  + delivery:"dispatched"  已派发、未验证（整批事件都已插入）
    //   ok:true  + delivery:"partial"     只插入了一部分：已补发松开那部分按下的键/按钮
    //   ok:false + delivery:"failed"      明确失败（参数非法 / 一个事件都没插入）
    //   delivery:"applied"                 有生效证据——像素车道不产出（读回只在 UIA setValue 那条路）
    // 宿主与模型的口径见 src/shared/computer-use.ts 的 ComputerUseDelivery；模型看到
    // dispatched 时**不许重放同一个动作**，先截一张图看结果。partial 同理，而且要先确认
    // 补发松开有没有成功。
    //
    // dryRun（测试缝）不带 delivery：它什么都没派发，说成 dispatched 就是假话。

    /**
     * click {x, y, button, double}：把指针移到 (x, y) 并按一下（或双击）。
     * 坐标是**沙箱主屏的原生物理像素**（宿主已按回图/物理屏比例换算过）。
     * 绝对坐标要归一化到 0..65535（SendInput 的约定），主屏 1:1 映射。
     */
    private static string ExecuteClick(string raw)
    {
        string key = PixelSessionKey(raw);
        // 本轮取消（cancelledAt >= sentAt）在参数校验 / dryRun 之前就拦下：ctx 已排队，勿下发。
        if (BeginPixelCommand(key, raw)) return CancelledReceipt();
        int x, y;
        string bad = ReadPoint(raw, "click", out x, out y);
        if (bad != null) return bad;

        string button = ExtractString(raw, "button");
        if (button == null || button.Length == 0) button = "left";
        uint down, up;
        if (!TryButtonFlags(button, out down, out up))
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"button 只能是 left / right / middle，收到：" + JsonEscape(button) + "\"}";
        bool dbl = ExtractBool(raw, "double");

        // 应用级准入（0.11.0）：这一点下面是哪个进程？观察模式，不拒，只标注。
        // dryRun 也判——它是只读的（WindowFromPoint + 进程表快照），而宿主上的测试正是靠
        // dryRun 看到这条回执的（绝不为了看准入信息而真注入一次点击）。
        Admission.Decision admit = Admission.JudgePoint(x, y, Admission.Snapshot(), Admission.Roots(),
            Admission.MergeAllowExe(ExtractString(raw, "allowExe")));
        Admission.Log("click", admit);

        if (ExtractBool(raw, "dryRun"))
            return "{\"ok\":true,\"dryRun\":true,\"x\":" + x + ",\"y\":" + y
                + ",\"button\":\"" + JsonEscape(button) + "\",\"double\":" + (dbl ? "true" : "false")
                + Admission.JsonFields(admit) + "}";

        try
        {
            // 取消（0.17.0）：宿主撤销 / 急停落在 dryRun 之后、真正注入之前——一次都不送。
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 让路闸门（0.11.0）：动作**开送之前**问一次「用户是不是正在用这个桌面」。
            // 放在 dryRun 之后：dryRun 不注入，没有任何理由让它等。
            InputHook.GateResult gate = InputHook.GateForPixelAction("click");
            if (!gate.Allowed) return gate.GiveUpJson;
            string blocked = PixelPrecheckRefusal(Admission.JsonFields(admit));
            if (blocked != null) return blocked;
            // 点击前的 ROI（P0-5）：只取点击点周围一小块，出图后与点击后的稳定帧比较。
            int roiW;
            int roiH;
            byte[] roiBefore = Perception.CaptureRoi(x, y, out roiW, out roiH);
            List<INPUT> inputs = new List<INPUT>();
            inputs.Add(MoveInput(x, y));
            int presses = dbl ? 2 : 1;
            for (int i = 0; i < presses; i++)
            {
                inputs.Add(MouseInput(0, 0, down, 0));
                inputs.Add(MouseInput(0, 0, up, 0));
            }
            INPUT[] batch = inputs.ToArray();
            // 测试缝（--test-hooks）：forceInsertCount 真截短这一批再送，让 partial 分支真的跑起来
            string forceError;
            int forceTake = TestForceInsertTake(raw, batch.Length, out forceError);
            if (forceError != null)
                return "{\"ok\":false,\"delivery\":\"failed\",\"error\":" + JsonQuote(forceError) + "}";
            // 取消检查放在注入前最后一刻：准入 / 让路闸门都要花时间，期间用户可能已经点了停。
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 只送前 forceTake 个（0 = 整批），而比较始终对着**整批长度**——否则截短之后
            // sent == batch.Length 就会把真实的 partial 吞成 dispatched
            uint sent = SendInputsFirst(batch, forceTake);
            if (sent < (uint)batch.Length)
            {
                // 插入数卡在中间：可能是一个只按下、没松开的鼠标键。先补发松开再回 partial。
                ReleasePlan plan = PlanStuckReleases(batch, sent);
                string releaseError;
                bool released = ReleaseStuckInputs(plan, out releaseError);
                Log("点击只插入 " + sent + "/" + batch.Length + " 个事件（补发松开 " + plan.Ups.Count + " 个）");
                return PartialReceipt((uint)batch.Length, sent, plan, released, releaseError, gate.ReplySuffix,
                    Admission.JsonFields(admit));
            }
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 稳定帧 + ROI diff（P0-5）：changed / unchanged / uncertain 三档，不冒充「已生效」。
            PixelDelta delta = Perception.SettleAndDiff(x, y, roiBefore, roiW, roiH);
            Log("点击 (" + x + ", " + y + ") " + button + (dbl ? " ×2" : "") + " → 画面 " + delta.Changed
                + "（ratio " + delta.Ratio.ToString("0.0000", CultureInfo.InvariantCulture)
                + "，stable=" + delta.Stable + "）");
            return "{\"ok\":true,\"delivery\":\"dispatched\"" + Admission.JsonFields(admit)
                + Perception.DeltaFields(delta) + gate.ReplySuffix + "}";
        }
        catch (Exception ex)
        {
            Log("点击失败：" + ex.Message);
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"点击失败：" + JsonEscape(ex.Message) + "\"}";
        }
    }

    /**
     * type {text}：逐字符 Unicode 注入（KEYEVENTF_UNICODE），中文/引号/换行都能原样送。
     * 落在当前焦点窗口——调用方要先点中目标输入框。控制字符（\n / \t）多数应用不认，
     * 回车与 Tab 用 key 命令。
     */
    private static string ExecuteType(string raw)
    {
        string text = ExtractJsonString(raw, "text");
        if (text == null)
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"type 需要 text 字段（字符串）\"}";

        string key = PixelSessionKey(raw);
        if (BeginPixelCommand(key, raw)) return CancelledReceipt();
        if (ExtractBool(raw, "dryRun"))
            return "{\"ok\":true,\"dryRun\":true,\"text\":" + JsonQuote(text) + ",\"length\":" + text.Length + "}";

        try
        {
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 密码框三车道统一拒绝（像素车道）：注入前用 UIA 读焦点控件。
            // yes → 不注入；unknown（UIA 不可用 / 读不到焦点）→ 记录 passwordStateUnknown 并按原行为继续。
            string passwordState = Uia.FocusedPasswordState(1500);
            if (passwordState == "yes")
            {
                Log("像素输入拒绝：焦点在密码框上（IsPassword=true，未注入任何字符）");
                return "{\"ok\":false,\"delivery\":\"refused\",\"errorCode\":\"password-field\",\"error\":"
                    + JsonQuote("焦点在一个密码框上：已拒绝输入，桌面内容没有任何改动。不要尝试读取或填写密码，让用户自己输入。")
                    + "}";
            }
            if (passwordState == "unknown")
                Log("像素输入：无法判定焦点是否为密码框（passwordStateUnknown），按原行为继续注入");
            InputHook.GateResult gate = InputHook.GateForPixelAction("type");
            if (!gate.Allowed) return gate.GiveUpJson;
            string blocked = PixelPrecheckRefusal(null);
            if (blocked != null) return blocked;
            int at = 0;
            // 请求的事件数按**整条命令**算（每个字符一对 down/up）：分批只是发送方式，
            // 不能因为只试了第一批就把「差几个事件」说小。
            uint requestedTotal = (uint)(text.Length * 2);
            uint insertedTotal = 0;
            // 测试缝（--test-hooks）：批大小按**第一批**算——截到前 N 个就是「一个字符只按下了
            // 没松开」或「几个字符进去了、后面全没进」，剩下的交给真实的 partial 分支。
            // 只截第一批：截短就是为了让 sent < 本批事件数，第一批就必然命中。
            string forceError;
            int forceTake = TestForceInsertTake(raw, Math.Min(TYPE_CHUNK_CHARS, text.Length) * 2, out forceError);
            if (forceError != null)
                return "{\"ok\":false,\"delivery\":\"failed\",\"error\":" + JsonQuote(forceError) + "}";
            while (at < text.Length)
            {
                // 取消（0.17.0）：只在 chunk 之间停。已送出的 chunk 不回滚，后面的一个字都不再送。
                if (IsPixelCancelled(key)) return CancelledReceipt();
                int chunk = Math.Min(TYPE_CHUNK_CHARS, text.Length - at);
                INPUT[] inputs = new INPUT[chunk * 2];
                for (int j = 0; j < chunk; j++)
                {
                    ushort scan = (ushort)text[at + j];
                    inputs[j * 2] = KeyInput(0, scan, KEYEVENTF_UNICODE);
                    inputs[j * 2 + 1] = KeyInput(0, scan, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
                }
                uint sent = SendInputsFirst(inputs, forceTake);
                insertedTotal += sent;
                if (sent < (uint)inputs.Length)
                {
                    // 只插入了一部分：把这一批里卡住的字符、以及本批内已插入的按下键松开。
                    // 后面的批次不再送——桌面已经处于「半截输入」，继续送只会更难收拾。
                    ReleasePlan plan = PlanStuckReleases(inputs, sent);
                    string releaseError;
                    bool released = ReleaseStuckInputs(plan, out releaseError);
                    Log("输入只插入 " + insertedTotal + "/" + requestedTotal + " 个事件（补发松开 "
                        + plan.Ups.Count + " 个）");
                    return PartialReceipt(requestedTotal, insertedTotal, plan, released, releaseError,
                        gate.ReplySuffix, null);
                }
                at += chunk;
            }
            if (IsPixelCancelled(key)) return CancelledReceipt();
            Log("已输入 " + text.Length + " 个字符");
            return DispatchedReceipt(gate.ReplySuffix);
        }
        catch (Exception ex)
        {
            Log("输入失败：" + ex.Message);
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"输入失败：" + JsonEscape(ex.Message) + "\"}";
        }
    }

    /**
     * key {key}：一个键或一组组合键（enter / tab / ctrl+a / alt+f4 / win+r …）。
     * 组合键 = 用 + 连起来，最后一段是主键、前面都是修饰键；先按修饰键、再主键、
     * 最后逆序松修饰键，整组一次性送出（不会被中间的其他输入插队）。
     * 键名→VK 的映射在 TryKeyVk；**认不出来就不送任何事件**（全有或全无，
     * 不能只按下一半修饰键把桌面卡在 Ctrl 按下的状态）。
     */
    private static string ExecuteKey(string raw)
    {
        string key = PixelSessionKey(raw);
        if (BeginPixelCommand(key, raw)) return CancelledReceipt();
        string spec = ExtractString(raw, "key");
        if (spec == null || spec.Trim().Length == 0)
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"key 需要 key 字段（如 enter / ctrl+a / alt+f4）\"}";

        List<ushort> vks = new List<ushort>();
        string[] parts = spec.Split('+');
        for (int i = 0; i < parts.Length; i++)
        {
            string name = parts[i].Trim();
            if (name.Length == 0) continue;
            ushort vk;
            if (!TryKeyVk(name, out vk))
                return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"不认识的按键名：" + JsonEscape(name) + "\"}";
            vks.Add(vk);
        }
        if (vks.Count == 0)
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"key 里没有可用的按键名\"}";

        if (ExtractBool(raw, "dryRun"))
        {
            StringBuilder list = new StringBuilder();
            for (int i = 0; i < vks.Count; i++)
            {
                if (i > 0) list.Append(",");
                list.Append(vks[i]);
            }
            return "{\"ok\":true,\"dryRun\":true,\"vks\":[" + list + "]}";
        }

        try
        {
            if (IsPixelCancelled(key)) return CancelledReceipt();
            InputHook.GateResult gate = InputHook.GateForPixelAction("key");
            if (!gate.Allowed) return gate.GiveUpJson;
            string blocked = PixelPrecheckRefusal(null);
            if (blocked != null) return blocked;
            ushort main = vks[vks.Count - 1];
            List<INPUT> inputs = new List<INPUT>();
            for (int i = 0; i < vks.Count - 1; i++) inputs.Add(KeyInput(vks[i], 0, 0));
            inputs.Add(KeyInput(main, 0, 0));
            inputs.Add(KeyInput(main, 0, KEYEVENTF_KEYUP));
            for (int i = vks.Count - 2; i >= 0; i--) inputs.Add(KeyInput(vks[i], 0, KEYEVENTF_KEYUP));
            INPUT[] batch = inputs.ToArray();
            // 测试缝（--test-hooks）：截到前 N 个——ctrl+a 只送 ctrl↓ 时，partial 分支会真的补发 ctrl↑
            // （验收靠它证明「卡住的修饰键真的被松开了」，生产路径不带这个字段）
            string forceError;
            int forceTake = TestForceInsertTake(raw, batch.Length, out forceError);
            if (forceError != null)
                return "{\"ok\":false,\"delivery\":\"failed\",\"error\":" + JsonQuote(forceError) + "}";
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 只送前 forceTake 个（0 = 整批），比较对着**整批长度**（截短的一超靠 SendInputsFirst）
            uint sent = SendInputsFirst(batch, forceTake);
            if (sent < (uint)batch.Length)
            {
                // 组合键最危险：插入数卡在中间就是一个按住的 Ctrl / Alt / Shift。
                // PlanStuckReleases 会把这些按下的修饰键按相反顺序松开。
                ReleasePlan plan = PlanStuckReleases(batch, sent);
                string releaseError;
                bool released = ReleaseStuckInputs(plan, out releaseError);
                Log("按键只插入 " + sent + "/" + batch.Length + " 个事件（补发松开 " + plan.Ups.Count + " 个）");
                return PartialReceipt((uint)batch.Length, sent, plan, released, releaseError, gate.ReplySuffix, null);
            }
            if (IsPixelCancelled(key)) return CancelledReceipt();
            Log("按键 " + spec);
            return DispatchedReceipt(gate.ReplySuffix);
        }
        catch (Exception ex)
        {
            Log("按键失败：" + ex.Message);
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"按键失败：" + JsonEscape(ex.Message) + "\"}";
        }
    }

    /** scroll {x, y, deltaY}：先把指针移到 (x, y) 再滚轮——滚轮作用于指针下的窗口，
     * 不先移过去就是在滚另一个面板。deltaY 的单位是**滚轮格数**（正数向下），
     * 这里乘 WHEEL_DELTA 得到 Windows 的 wheel 数据（wheel 正数向上，所以取负）。*/
    private static string ExecuteScroll(string raw)
    {
        string key = PixelSessionKey(raw);
        if (BeginPixelCommand(key, raw)) return CancelledReceipt();
        int x, y;
        string bad = ReadPoint(raw, "scroll", out x, out y);
        if (bad != null) return bad;

        string deltaRaw = ExtractNumber(raw, "deltaY");
        int deltaY;
        if (deltaRaw == null || !int.TryParse(deltaRaw, out deltaY))
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"scroll 需要整数 deltaY（正数向下）\"}";
        if (deltaY == 0)
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"deltaY 不能是 0\"}";

        // 滚动作用于**指针下面的窗口**（见下面的注释），所以它的目标判定与点击同一条路
        Admission.Decision admit = Admission.JudgePoint(x, y, Admission.Snapshot(), Admission.Roots(),
            Admission.MergeAllowExe(ExtractString(raw, "allowExe")));
        Admission.Log("scroll", admit);

        if (ExtractBool(raw, "dryRun"))
            return "{\"ok\":true,\"dryRun\":true,\"x\":" + x + ",\"y\":" + y + ",\"deltaY\":" + deltaY
                + Admission.JsonFields(admit) + "}";

        try
        {
            if (IsPixelCancelled(key)) return CancelledReceipt();
            InputHook.GateResult gate = InputHook.GateForPixelAction("scroll");
            if (!gate.Allowed) return gate.GiveUpJson;
            string blocked = PixelPrecheckRefusal(Admission.JsonFields(admit));
            if (blocked != null) return blocked;
            int wheelData = -deltaY * WHEEL_DELTA;
            INPUT[] inputs = new INPUT[2];
            inputs[0] = MoveInput(x, y);
            inputs[1] = MouseInput(0, 0, MOUSEEVENTF_WHEEL, wheelData);
            if (IsPixelCancelled(key)) return CancelledReceipt();
            // 测试缝（--test-hooks）：与其它像素命令同一条缝（滚轮只有前面那次指针移动可截）
            string forceError;
            int forceTake = TestForceInsertTake(raw, inputs.Length, out forceError);
            if (forceError != null)
                return "{\"ok\":false,\"delivery\":\"failed\",\"error\":" + JsonQuote(forceError) + "}";
            uint sent = SendInputsFirst(inputs, forceTake);
            if (sent < (uint)inputs.Length)
            {
                // 滚轮没有「按着」的状态，实际能卡住的只有前面那次指针移动（没有）。
                ReleasePlan plan = PlanStuckReleases(inputs, sent);
                string releaseError;
                bool released = ReleaseStuckInputs(plan, out releaseError);
                Log("滚动只插入 " + sent + "/" + inputs.Length + " 个事件");
                return PartialReceipt((uint)inputs.Length, sent, plan, released, releaseError, gate.ReplySuffix,
                    Admission.JsonFields(admit));
            }
            if (IsPixelCancelled(key)) return CancelledReceipt();
            Log("滚动 (" + x + ", " + y + ") deltaY=" + deltaY);
            return DispatchedReceipt(gate.ReplySuffix, admit);
        }
        catch (Exception ex)
        {
            Log("滚动失败：" + ex.Message);
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"滚动失败：" + JsonEscape(ex.Message) + "\"}";
        }
    }

    // ---- 输入注入的小工具 ----

    /**
     * 像素输入命令的成功回执：`ok` 保留（老宿主读它，向后兼容），`delivery` 说明
     * 「已派发、未验证」——SendInput 返回成功只代表事件入了窗口队列。
     */
    /**
     * 像素输入命令的成功回执：`ok` 保留（老宿主读它，向后兼容），`delivery` 说明
     * 「已派发、未验证」——SendInput 返回成功只代表事件入了窗口队列。
     *
     * `suffix` 是其它可选项的 JSON 片段（让路的 yielded / waitedMs，可能为空串）——
     * 四个调用点各拼各的，回执形状只有这一个出口。
     */
    /**
     * 像素注入前的安全预检（P0-5）：安全桌面 / 跨会话 / 完整性级别。
     * 回 null = 可以注入；否则回一条 refused 回执（**不回传屏幕内容**）。
     */
    private static string PixelPrecheckRefusal(string admitJson)
    {
        string blocked = Perception.InjectionPrecheck();
        if (blocked == null) return null;
        Log("像素注入预检拒绝：" + blocked);
        return "{\"ok\":false,\"delivery\":\"refused\",\"errorCode\":\"precheck\",\"error\":"
            + JsonQuote(blocked) + (admitJson == null ? "" : admitJson) + "}";
    }

    private static string DispatchedReceipt(string suffix)
    {
        return "{\"ok\":true,\"delivery\":\"dispatched\"" + suffix + "}";
    }

    /**
     * 同上，但带上应用级准入字段（click / scroll 才有目标坐标，type / key 打的是当前焦点）。
     * 两者是两件独立的事：delivery 说「这一下出去没有」，admission 说「落在谁身上」。
     */
    private static string DispatchedReceipt(string suffix, Admission.Decision admit)
    {
        return "{\"ok\":true,\"delivery\":\"dispatched\"" + Admission.JsonFields(admit) + suffix + "}";
    }

    /** 读整数 x / y（click 与 scroll 共用）；缺字段或不是整数回人话错误，否则 null */
    private static string ReadPoint(string raw, string command, out int x, out int y)
    {
        string xRaw = ExtractNumber(raw, "x");
        string yRaw = ExtractNumber(raw, "y");
        x = 0;
        y = 0;
        if (xRaw == null || yRaw == null || !int.TryParse(xRaw, out x) || !int.TryParse(yRaw, out y))
            return "{\"ok\":false,\"delivery\":\"failed\",\"error\":\"" + command + " 需要整数 x 与 y（沙箱物理像素）\"}";
        return null;
    }

    /** 绝对坐标事件：按主屏归一化到 0..65535（SendInput 的约定） */
    private static INPUT MoveInput(int x, int y)
    {
        int screenW = GetSystemMetrics(SM_CXSCREEN);
        int screenH = GetSystemMetrics(SM_CYSCREEN);
        int nx = (int)Math.Round((double)x * 65535 / Math.Max(1, screenW - 1));
        int ny = (int)Math.Round((double)y * 65535 / Math.Max(1, screenH - 1));
        return MouseInput(nx, ny, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0);
    }

    private static INPUT MouseInput(int dx, int dy, uint flags, int mouseData)
    {
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = unchecked((uint)mouseData);
        input.u.mi.dwFlags = flags;
        // 魔数（0.11.0）：让低级钩子认出这是我们的注入——有些注入路径不一定会被标 INJECTED
        input.u.mi.dwExtraInfo = new IntPtr(InputHook.InjectMagic);
        return input;
    }

    private static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        input.u.ki.dwExtraInfo = new IntPtr(InputHook.InjectMagic);
        return input;
    }

    /**
     * 送一批事件，返回**实际插入的事件数**（SendInput 的返回值就是这个含义）。
     *
     * 为什么不再把「少送几个」直接当失败抛掉（0.15.0）：以前 throw 之后调用点回 failed，
     * 而那时**前面那几个事件已经真的注入了**——可能是一个只按下、没松开的 Ctrl。
     * 宿主把 failed 读成「确定没做成」，模型于是重试，桌面就多了一个按着的修饰键。
     * 现在 0 < sent < 请求数 交给调用点回 partial 并补发 UP；只有 sent == 0（一个都没进去）
     * 才是确定没做成——那时 Win32 错误码才是真的有意义的那一个。
     *
     * 错误码要翻成人话：2026-10-14 真机在垂死 / 未就绪的沙箱里拿到「只送达 0/4（错误码 5）」，
     * 模型只能看见一个裸数字，白试了两轮——错误码 5 = 系统拒绝注入，含义是会话没就绪或已失效，
     * 正确动作是先截图确认状态，不是反复重试。
     */
    private static uint SendInputs(INPUT[] inputs)
    {
        if (inputs.Length == 0) return 0;
        // 先记注入时刻再送：SendInput 在同一次调用里同步经过钩子，两条路径都落得下这一笔
        InputHook.NoteInjected();
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent == 0)
            throw new InvalidOperationException("SendInput 只送达 " + sent + "/" + inputs.Length
                + " 个事件（" + DescribeSendInputError((int)Marshal.GetLastWin32Error()) + "）");
        return sent;
    }

    // ---- 测试缝：forceInsertCount（partial 的真机触发口）----------------------
    //
    // partial 的那条路（少插入 → 补发松开 → delivery:"partial"）在真桌面上几乎触发不了：
    // SendInput 一般一次把整批事件插完（2026-11-22 真机：1260 字符的 2400 个事件全插入），
    // 验收只能对着纯函数断言，「Ctrl 真的被松开了」永远证明不了。
    //
    // 这条缝让验收请求里多一个 "forceInsertCount": N（N < 本批事件数）：桥**真的只送前 N 个**
    // （截数组之后照常调 SendInput），后面的 partial / 补发 UP 全走生产代码本身，回执里的
    // inserted / released / releasedKeys 都是这一次真实注入的结果——不伪造任何字段。
    //
    // 三道约束：
    //   ① 只有 --test-hooks 的桥认这个字段（TestForceInsertTake 第一个判断就是它）；
    //      生产（.wsb 的 LogonCommand 只带 --out-dir）永远到不了这一段。
    //   ② N 必须落在 1..(事件数-1)：0 等于「一个都没送进去」（那是 failed，不是 partial），
    //      等于事件数则什么都没截到。参数不合法就报 failed，不让验收拿到一条假的 partial。
    //   ③ 不改变任何生产语义：缝关掉时行为与改前逐字一致（batch 原样）。

    /**
     * 本次请求要不要截短（只读：raw 里的 forceInsertCount + 测试钩子开关）。
     *
     * 返回 0 = 不截；>0 = 只送前这么多个事件；error 非 null = 参数不合法（回执报 failed）。
     * 纯解析在 ParseForceInsertCount 里（--selftest-input 直接验它，这里只多一层开关）。
     */
    private static int TestForceInsertTake(string raw, int totalEvents, out string error)
    {
        error = null;
        if (!WorkerHost.TestHooks) return 0;
        int take;
        error = ParseForceInsertCount(raw, totalEvents, out take);
        if (error != null) return 0;
        if (take > 0) Log("测试缝 forceInsertCount：只送前 " + take + "/" + totalEvents + " 个事件");
        return take;
    }

    /** forceInsertCount 的纯解析（不读开关、不改状态）：null = 合法或没这个字段，非 null = 不合法 */
    private static string ParseForceInsertCount(string raw, int totalEvents, out int take)
    {
        take = 0;
        string rawCount = ExtractNumber(raw, "forceInsertCount");
        if (rawCount == null) return null;
        int count;
        if (!int.TryParse(rawCount, out count) || count < 1 || count >= totalEvents)
            return "forceInsertCount 必须是 1.." + (totalEvents - 1) + "（只有 --test-hooks 的桥认这条缝），收到："
                + rawCount;
        take = count;
        return null;
    }

    /** 本批事件只取前 take 个（纯函数：take 超界按全长，负数取空） */
    private static INPUT[] SliceBatch(INPUT[] batch, int take)
    {
        if (take >= batch.Length) return batch;
        if (take < 0) take = 0;
        INPUT[] slice = new INPUT[take];
        Array.Copy(batch, slice, take);
        return slice;
    }

    /**
     * 只送前 count 个事件（count <= 0 或 >= 全长 = 整批）。**测试缝的唯一出口**：
     * 调用点传的是整批与要送的数量，比较 "sent < 整批长度" 就不会因为截短而失效
     * （真机上踩过：先把 batch 换成切片再比 sent < batch.Length，partial 永远不触发）。
     */
    private static uint SendInputsFirst(INPUT[] inputs, int count)
    {
        if (count <= 0 || count >= inputs.Length) return SendInputs(inputs);
        return SendInputs(SliceBatch(inputs, count));
    }

    // ---- 送不完整时补发松开（partial 的产出者）--------------------------------
    //
    // 为什么要补：SendInput 的数组是按下/松开交替的，插入数卡在中间就留下一个**真实按下**
    // 的状态（Ctrl / Alt / Shift / 鼠标左键），而前端进程永远收不到后面的 UP——之后每一次
    // 注入都被它污染，比一次没点中坏得多。
    //
    // 规划是纯函数（只读 INPUT 数组、不调 SendInput），--selftest-input 直接验；
    // 真正补发在 ReleaseStuckInputs 里，失败只写进回执、不抛异常（不能让一次已经部分
    // 生效的动作变成一条工具错误）。

    /** 一次没送全的 SendInput 里还按着的事件 → 要补发的 UP 事件（纯数据） */
    private sealed class ReleasePlan
    {
        /** 按**相反顺序**排好的 UP 事件（后按下的先松开） */
        public List<INPUT> Ups = new List<INPUT>();
        /** 人话名字（ctrl / enter / 左键 / 字符 U+4E2D），与 Ups 一一对应 */
        public List<string> Names = new List<string>();
    }

    /** 看前 inserted 个事件里哪些还处于按下状态，按相反顺序给出 UP（纯函数） */
    private static ReleasePlan PlanStuckReleases(INPUT[] inputs, uint inserted)
    {
        ReleasePlan plan = new ReleasePlan();
        List<INPUT> pressed = new List<INPUT>();
        int limit = (int)inserted;
        if (limit > inputs.Length) limit = inputs.Length;
        for (int i = 0; i < limit; i++)
        {
            INPUT e = inputs[i];
            if (IsReleaseEvent(e))
            {
                int at = IndexOfPressOf(pressed, e);
                if (at >= 0) pressed.RemoveAt(at);
            }
            else if (IsPressEvent(e))
            {
                pressed.Add(e);
            }
        }
        for (int i = pressed.Count - 1; i >= 0; i--)
        {
            plan.Ups.Add(ReleaseOf(pressed[i]));
            plan.Names.Add(LabelOf(pressed[i]));
        }
        return plan;
    }

    /** 这个事件是不是「按下」（键：没有 KEYUP；鼠标：LEFT / RIGHT / MIDDLEDOWN） */
    private static bool IsPressEvent(INPUT e)
    {
        if (e.type == INPUT_KEYBOARD) return (e.u.ki.dwFlags & KEYEVENTF_KEYUP) == 0;
        if (e.type == INPUT_MOUSE) return MouseButtonMask(e.u.mi.dwFlags) != 0;
        return false;
    }

    private static bool IsReleaseEvent(INPUT e)
    {
        if (e.type == INPUT_KEYBOARD) return (e.u.ki.dwFlags & KEYEVENTF_KEYUP) != 0;
        if (e.type == INPUT_MOUSE) return MouseReleaseMask(e.u.mi.dwFlags) != 0;
        return false;
    }

    /** 鼠标事件的按钮身份（统一用「按下」的掩码编号）：左 0x0002 / 右 0x0008 / 中 0x0020 */
    private static uint MouseButtonMask(uint flags)
    {
        if ((flags & MOUSEEVENTF_LEFTDOWN) != 0) return MOUSEEVENTF_LEFTDOWN;
        if ((flags & MOUSEEVENTF_RIGHTDOWN) != 0) return MOUSEEVENTF_RIGHTDOWN;
        if ((flags & MOUSEEVENTF_MIDDLEDOWN) != 0) return MOUSEEVENTF_MIDDLEDOWN;
        return 0;
    }

    /** 鼠标松开事件的按钮身份（换算成与 MouseButtonMask 同一套编号） */
    private static uint MouseReleaseMask(uint flags)
    {
        if ((flags & MOUSEEVENTF_LEFTUP) != 0) return MOUSEEVENTF_LEFTDOWN;
        if ((flags & MOUSEEVENTF_RIGHTUP) != 0) return MOUSEEVENTF_RIGHTDOWN;
        if ((flags & MOUSEEVENTF_MIDDLEUP) != 0) return MOUSEEVENTF_MIDDLEDOWN;
        return 0;
    }

    /** 在「已按下」清单里找与这个松开事件同一身份的项（从后往前：后按的优先配对）；找不到回 -1 */
    private static int IndexOfPressOf(List<INPUT> pressed, INPUT release)
    {
        for (int i = pressed.Count - 1; i >= 0; i--)
        {
            if (SamePressIdentity(pressed[i], release)) return i;
        }
        return -1;
    }

    /** 两个事件是不是同一个键 / 同一个按钮（键比 VK + 扫描码 + UNICODE 位，鼠标比按钮掩码） */
    private static bool SamePressIdentity(INPUT press, INPUT release)
    {
        if (press.type != release.type) return false;
        if (press.type == INPUT_MOUSE)
            return MouseButtonMask(press.u.mi.dwFlags) != 0
                && MouseButtonMask(press.u.mi.dwFlags) == MouseReleaseMask(release.u.mi.dwFlags);
        if (press.type == INPUT_KEYBOARD)
        {
            if (press.u.ki.wVk != release.u.ki.wVk) return false;
            if (press.u.ki.wScan != release.u.ki.wScan) return false;
            return (press.u.ki.dwFlags & KEYEVENTF_UNICODE) == (release.u.ki.dwFlags & KEYEVENTF_UNICODE);
        }
        return false;
    }

    /** 一个按下事件的 UP 兄弟 */
    private static INPUT ReleaseOf(INPUT press)
    {
        if (press.type == INPUT_MOUSE)
        {
            uint mask = MouseButtonMask(press.u.mi.dwFlags);
            uint up = mask == MOUSEEVENTF_RIGHTDOWN ? MOUSEEVENTF_RIGHTUP
                : mask == MOUSEEVENTF_MIDDLEDOWN ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
            return MouseInput(0, 0, up, 0);
        }
        return KeyInput(press.u.ki.wVk, press.u.ki.wScan, press.u.ki.dwFlags | KEYEVENTF_KEYUP);
    }

    /** 补发 UP 时的一句话名字（模型与日志要能认出它按住了什么） */
    private static string LabelOf(INPUT press)
    {
        if (press.type == INPUT_MOUSE)
        {
            uint mask = MouseButtonMask(press.u.mi.dwFlags);
            return mask == MOUSEEVENTF_RIGHTDOWN ? "右键" : mask == MOUSEEVENTF_MIDDLEDOWN ? "中键" : "左键";
        }
        if ((press.u.ki.dwFlags & KEYEVENTF_UNICODE) != 0)
            return "字符 U+" + press.u.ki.wScan.ToString("X4", System.Globalization.CultureInfo.InvariantCulture);
        return KeyNameForVk(press.u.ki.wVk);
    }

    /** VK → 常见键名（只用于回执人话；认不出就写 VK 0x..，不猜） */
    private static string KeyNameForVk(ushort vk)
    {
        if (vk >= 0x41 && vk <= 0x5A) return ((char)vk).ToString().ToLowerInvariant();
        if (vk >= 0x30 && vk <= 0x39) return ((char)vk).ToString();
        if (vk >= 0x70 && vk <= 0x87)
            return "f" + (vk - 0x70 + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);
        switch (vk)
        {
            case 0x0D: return "enter";
            case 0x09: return "tab";
            case 0x1B: return "escape";
            case 0x20: return "space";
            case 0x08: return "backspace";
            case 0x2E: return "delete";
            case 0x2D: return "insert";
            case 0x24: return "home";
            case 0x23: return "end";
            case 0x21: return "pageup";
            case 0x22: return "pagedown";
            case 0x26: return "up";
            case 0x28: return "down";
            case 0x25: return "left";
            case 0x27: return "right";
            case 0x11: return "ctrl";
            case 0x12: return "alt";
            case 0x10: return "shift";
            case 0x5B: return "win";
            case 0x14: return "capslock";
        }
        return "VK 0x" + vk.ToString("X2", System.Globalization.CultureInfo.InvariantCulture);
    }

    /**
     * 把 plan 里的 UP 真送出去。**失败不抛**：一次已经部分生效的动作不能变成一条工具错误
     * （那会让模型重试整条动作），但也不能假装成功——结果原样写进回执的 released。
     */
    private static bool ReleaseStuckInputs(ReleasePlan plan, out string error)
    {
        error = null;
        if (plan.Ups.Count == 0) return true;
        try
        {
            INPUT[] ups = plan.Ups.ToArray();
            uint sent = SendInput((uint)ups.Length, ups, Marshal.SizeOf(typeof(INPUT)));
            if (sent == (uint)ups.Length) return true;
            error = "补发松开只送出 " + sent + "/" + ups.Length + " 个事件（"
                + DescribeSendInputError((int)Marshal.GetLastWin32Error()) + "）";
            return false;
        }
        catch (Exception ex)
        {
            error = "补发松开失败：" + ex.Message;
            return false;
        }
    }

    /**
     * partial 回执的那句人话（纯函数，selftest 直接验）。
     *
     * 三件事必须都在：① 差几个事件；② 已经补松开了哪些（超过 5 个只报前 3 个 + 等 N 个，
     * 不塞 20 个键名）；③ 下一步该干什么（先看一眼，不要原样重放）。
     */
    private static string PartialNote(uint requested, uint inserted, List<string> releasedNames, bool releasedOk,
        string releaseError)
    {
        StringBuilder note = new StringBuilder();
        uint missing = requested > inserted ? requested - inserted : 0;
        note.Append("SendInput 只插入了 ").Append(inserted).Append("/").Append(requested)
            .Append(" 个事件（差 ").Append(missing).Append(" 个），剩下的没有送出去");
        if (releasedNames.Count == 0)
        {
            note.Append("（没有卡住的键需要松开）");
        }
        else if (!releasedOk)
        {
            note.Append("；补发松开失败（").Append(releaseError == null ? "原因未知" : releaseError)
                .Append("）——").Append(DescribeReleased(releasedNames)).Append("可能还处于按下状态");
        }
        else
        {
            note.Append("；已补发松开").Append(DescribeReleased(releasedNames));
        }
        note.Append("——先截图确认现在的状态，再决定要不要重做（不要原样重放同一个动作）。");
        return note.ToString();
    }

    /** 键名清单的人话：≤5 个全列，超过就只报前 3 个 + 「等 N 个」 */
    private static string DescribeReleased(List<string> names)
    {
        int shown = names.Count <= 5 ? names.Count : 3;
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < shown; i++)
        {
            if (i > 0) text.Append("、");
            text.Append(names[i]);
        }
        if (shown < names.Count) text.Append(" 等 ").Append(names.Count).Append(" 个");
        return text.ToString();
    }

    /**
     * 像素命令的 partial 回执：ok 仍是 true（命令走完了），delivery 说「只完成一部分」。
     * released = 现在有没有卡住的键（true 包括「本来就没有卡住的键」）——不假装成功。
     */
    private static string PartialReceipt(uint requested, uint inserted, ReleasePlan plan, bool releasedOk,
        string releaseError, string suffix, string admitJson)
    {
        StringBuilder json = new StringBuilder();
        json.Append("{\"ok\":true,\"delivery\":\"partial\"")
            .Append(",\"inserted\":").Append(inserted)
            .Append(",\"requested\":").Append(requested)
            .Append(",\"released\":").Append(releasedOk ? "true" : "false")
            .Append(",\"releasedKeys\":[");
        for (int i = 0; i < plan.Names.Count; i++)
        {
            if (i > 0) json.Append(",");
            json.Append(JsonQuote(plan.Names[i]));
        }
        json.Append("]")
            .Append(",\"note\":").Append(JsonQuote(PartialNote(requested, inserted, plan.Names, releasedOk, releaseError)))
            .Append(admitJson == null ? "" : admitJson)
            .Append(suffix)
            .Append("}");
        return json.ToString();
    }

    /** SendInput 失败的错误码 → 一句人话（模型看得到的就是它，别让它对着裸数字试） */
    private static string DescribeSendInputError(int code)
    {
        if (code == 5)
            return "错误码 5 = 拒绝访问：系统拒绝了这次注入——沙箱会话可能还没就绪或已经失效，"
                + "先截图确认沙箱状态，再决定重试还是重启沙箱";
        return "错误码 " + code;
    }

    /**
     * 像素注入的 partial 规划自测（--selftest-input）：纯函数，**不调 SendInput、不碰桌面**。
     *
     * 验六件事：① 哪些按下事件卡住了（组合键卡在中间就是按住的 Ctrl）；② 补发顺序是反的；
     * ③ mouse / unicode 事件的身份匹配也对；④ 回执的人话不塞超长键名清单；
     * ⑤ VK → 键名反向映射；⑥ 测试缝 forceInsertCount 的解析与截短（边界：0 / 等于事件数算错）。
     */
    internal static int RunInputSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // ① ctrl+a 的完整事件序列：ctrl↓ a↓ a↑ ctrl↑
        INPUT[] ctrlA = new INPUT[]
        {
            KeyInput(0x11, 0, 0),
            KeyInput(0x41, 0, 0),
            KeyInput(0x41, 0, KEYEVENTF_KEYUP),
            KeyInput(0x11, 0, KEYEVENTF_KEYUP),
        };
        CheckTrue(failures, ref cases, "全部插入 → 没有卡住的键",
            PlanStuckReleases(ctrlA, 4).Ups.Count == 0);
        ReleasePlan onlyCtrl = PlanStuckReleases(ctrlA, 1);
        CheckTrue(failures, ref cases, "只插入了 ctrl↓ → 补一个 UP",
            onlyCtrl.Ups.Count == 1 && onlyCtrl.Names.Count == 1 && onlyCtrl.Names[0] == "ctrl");
        CheckTrue(failures, ref cases, "补的 UP 是同一个键 + KEYUP",
            onlyCtrl.Ups[0].type == INPUT_KEYBOARD && onlyCtrl.Ups[0].u.ki.wVk == 0x11
            && (onlyCtrl.Ups[0].u.ki.dwFlags & KEYEVENTF_KEYUP) != 0);
        ReleasePlan ctrlAndA = PlanStuckReleases(ctrlA, 2);
        CheckTrue(failures, ref cases, "ctrl↓ a↓ 都插入了 → 两个 UP，且反序（先松 a 再松 ctrl）",
            ctrlAndA.Ups.Count == 2 && ctrlAndA.Names[0] == "a" && ctrlAndA.Names[1] == "ctrl");
        CheckTrue(failures, ref cases, "a 的两半都插入了 → 只剩 ctrl 要松",
            PlanStuckReleases(ctrlA, 3).Names.Count == 1 && PlanStuckReleases(ctrlA, 3).Names[0] == "ctrl");
        CheckTrue(failures, ref cases, "插入数比请求数大也不越界（防御脏返回值）",
            PlanStuckReleases(ctrlA, 99).Ups.Count == 0);

        // ② 鼠标：move left↓ left↑ —— 卡在 left↓ 就得补 LEFTUP
        INPUT[] click = new INPUT[]
        {
            MouseInput(0, 0, MOUSEEVENTF_MOVE, 0),
            MouseInput(0, 0, MOUSEEVENTF_LEFTDOWN, 0),
            MouseInput(0, 0, MOUSEEVENTF_LEFTUP, 0),
        };
        CheckTrue(failures, ref cases, "只插入了移动 → 没有卡住的按钮",
            PlanStuckReleases(click, 1).Ups.Count == 0);
        ReleasePlan stuckLeft = PlanStuckReleases(click, 2);
        CheckTrue(failures, ref cases, "卡在左键按下 → 补一个 LEFTUP",
            stuckLeft.Ups.Count == 1 && stuckLeft.Names[0] == "左键"
            && (stuckLeft.Ups[0].u.mi.dwFlags & MOUSEEVENTF_LEFTUP) != 0);
        CheckTrue(failures, ref cases, "左键的 UP 不是右键的 UP（身份不能串）",
            (stuckLeft.Ups[0].u.mi.dwFlags & MOUSEEVENTF_RIGHTUP) == 0);
        CheckTrue(failures, ref cases, "全部插入的点击 → 无补发",
            PlanStuckReleases(click, 3).Ups.Count == 0);

        // ③ type 的 unicode 事件：身份看 wScan + UNICODE 位
        INPUT[] typed = new INPUT[]
        {
            KeyInput(0, (ushort)'中', KEYEVENTF_UNICODE),
            KeyInput(0, (ushort)'中', KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
        };
        ReleasePlan halfChar = PlanStuckReleases(typed, 1);
        CheckTrue(failures, ref cases, "半个 unicode 字符 → 补一个 UP（同一个扫描码）",
            halfChar.Ups.Count == 1 && halfChar.Ups[0].u.ki.wScan == (ushort)'中'
            && (halfChar.Ups[0].u.ki.dwFlags & KEYEVENTF_KEYUP) != 0
            && (halfChar.Ups[0].u.ki.dwFlags & KEYEVENTF_UNICODE) != 0);
        CheckTrue(failures, ref cases, "unicode 字符的名字带码位",
            halfChar.Names[0] == "字符 U+" + ((ushort)'中').ToString("X4", System.Globalization.CultureInfo.InvariantCulture));
        CheckTrue(failures, ref cases, "字符的 down 与 up 配成对 → 无补发",
            PlanStuckReleases(typed, 2).Ups.Count == 0);

        // ④ 人话：差几个 + 松开了哪些 + 不要列太长
        List<string> two = new List<string>();
        two.Add("a");
        two.Add("ctrl");
        string shortNote = PartialNote(9, 3, two, true, null);
        CheckTrue(failures, ref cases, "partial 文案点名插入数/请求数",
            shortNote.IndexOf("3/9", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "partial 文案说清差几个事件",
            shortNote.IndexOf("差 6 个", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "partial 文案说清补松开了哪些",
            shortNote.IndexOf("已补发松开a、ctrl", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "partial 文案给出下一步（先截图、不要重放）",
            shortNote.IndexOf("截图", StringComparison.Ordinal) >= 0
            && shortNote.IndexOf("不要原样重放", StringComparison.Ordinal) >= 0);
        List<string> many = new List<string>();
        for (int i = 0; i < 9; i++) many.Add("k" + i);
        string longNote = PartialNote(40, 7, many, true, null);
        CheckTrue(failures, ref cases, "超过 5 个键名只报前 3 个 + 「等 N 个」",
            longNote.IndexOf("等 9 个", StringComparison.Ordinal) >= 0
            && longNote.IndexOf("k4", StringComparison.Ordinal) < 0);
        string noKeys = PartialNote(2, 1, new List<string>(), true, null);
        CheckTrue(failures, ref cases, "没有卡住的键也要说清楚（不编造补发）",
            noKeys.IndexOf("没有卡住的键需要松开", StringComparison.Ordinal) >= 0);
        string failedRelease = PartialNote(9, 3, two, false, "错误码 5");
        CheckTrue(failures, ref cases, "补发失败要写进回执（不假装成功）",
            failedRelease.IndexOf("补发松开失败", StringComparison.Ordinal) >= 0
            && failedRelease.IndexOf("错误码 5", StringComparison.Ordinal) >= 0
            && failedRelease.IndexOf("可能还处于按下状态", StringComparison.Ordinal) >= 0);

        // ⑤ 键名反向映射：只用于人话，认不出来就写 VK 码
        CheckString(failures, ref cases, "0x11 → ctrl", "ctrl", KeyNameForVk(0x11));
        CheckString(failures, ref cases, "0x41 → a", "a", KeyNameForVk(0x41));
        CheckString(failures, ref cases, "0x70 → f1", "f1", KeyNameForVk(0x70));
        CheckString(failures, ref cases, "认不出的 VK 写码，不猜名字", "VK 0xE8", KeyNameForVk(0xE8));

        // ⑥ 测试缝 forceInsertCount：解析与截短（纯函数；真注入只能在沙箱里做）
        //    边界就是验收能不能拿到一条**真的** partial：0 等于一个都没送（那是 failed），
        //    等于事件数则什么也没截到——两者都必须报错，不能默默放行。
        int take;
        CheckTrue(failures, ref cases, "没有 forceInsertCount → 不截（take 保持 0）",
            ParseForceInsertCount("{}", 8, out take) == null && take == 0);
        CheckTrue(failures, ref cases, "forceInsertCount=3 / 8 个事件 → 截到前 3 个",
            ParseForceInsertCount("{\"forceInsertCount\":3}", 8, out take) == null && take == 3);
        CheckTrue(failures, ref cases, "forceInsertCount=0 → 报错（一个都没送是 failed，不是 partial）",
            ParseForceInsertCount("{\"forceInsertCount\":0}", 8, out take) != null);
        CheckTrue(failures, ref cases, "forceInsertCount=事件数 → 报错（什么都没截到，验收会白跑）",
            ParseForceInsertCount("{\"forceInsertCount\":8}", 8, out take) != null);
        CheckTrue(failures, ref cases, "forceInsertCount 不是整数 → 报错（不静默忽略）",
            ParseForceInsertCount("{\"forceInsertCount\":3.5}", 8, out take) != null);
        INPUT[] sliced = SliceBatch(ctrlA, 1);
        CheckTrue(failures, ref cases, "截出来的批真的是前 N 个事件（ctrl↓）",
            sliced.Length == 1 && sliced[0].u.ki.wVk == 0x11
            && (sliced[0].u.ki.dwFlags & KEYEVENTF_KEYUP) == 0);
        ReleasePlan forcedPlan = PlanStuckReleases(SliceBatch(ctrlA, 1), 1);
        CheckTrue(failures, ref cases, "截短后的批走真实规划：只剩 ctrl 要松（partial 的 releasedKeys）",
            forcedPlan.Names.Count == 1 && forcedPlan.Names[0] == "ctrl");
        CheckTrue(failures, ref cases, "take 超界按全长（防御脏入参）", SliceBatch(ctrlA, 99).Length == 4);

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    private static bool TryButtonFlags(string button, out uint down, out uint up)
    {
        down = 0;
        up = 0;
        string b = button.ToLowerInvariant();
        if (b == "left") { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; return true; }
        if (b == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; return true; }
        if (b == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; return true; }
        return false;
    }

    /**
     * 键名 → 虚拟键码（VK）。大小写不敏感，同一个键的常见别名都认
     * （enter / return、escape / esc、pageup / pgup、win / meta / super / cmd …）。
     * 名字里带 f + 数字的一律当功能键（f1..f24）。
     */
    private static bool TryKeyVk(string name, out ushort vk)
    {
        vk = 0;
        string n = name.ToLowerInvariant();
        if (n.Length == 1)
        {
            char c = n[0];
            if (c >= 'a' && c <= 'z') { vk = (ushort)(0x41 + (c - 'a')); return true; }
            if (c >= '0' && c <= '9') { vk = (ushort)(0x30 + (c - '0')); return true; }
        }
        if (n.Length >= 2 && n[0] == 'f')
        {
            int num;
            if (int.TryParse(n.Substring(1), out num) && num >= 1 && num <= 24)
            {
                vk = (ushort)(0x70 + num - 1);
                return true;
            }
        }
        if (n.Length >= 7 && n.Substring(0, 6) == "numpad")
        {
            int num;
            if (int.TryParse(n.Substring(6), out num) && num >= 0 && num <= 9)
            {
                vk = (ushort)(0x60 + num);
                return true;
            }
        }
        switch (n)
        {
            case "enter": case "return": vk = 0x0D; return true;
            case "tab": vk = 0x09; return true;
            case "escape": case "esc": vk = 0x1B; return true;
            case "space": case "spacebar": vk = 0x20; return true;
            case "backspace": case "back": vk = 0x08; return true;
            case "delete": case "del": vk = 0x2E; return true;
            case "insert": case "ins": vk = 0x2D; return true;
            case "home": vk = 0x24; return true;
            case "end": vk = 0x23; return true;
            case "pageup": case "pgup": vk = 0x21; return true;
            case "pagedown": case "pgdn": vk = 0x22; return true;
            case "up": case "arrowup": vk = 0x26; return true;
            case "down": case "arrowdown": vk = 0x28; return true;
            case "left": case "arrowleft": vk = 0x25; return true;
            case "right": case "arrowright": vk = 0x27; return true;
            case "ctrl": case "control": vk = 0x11; return true;
            case "alt": vk = 0x12; return true;
            case "shift": vk = 0x10; return true;
            case "win": case "windows": case "meta": case "super": case "cmd": vk = 0x5B; return true;
            case "capslock": vk = 0x14; return true;
            case "numlock": vk = 0x90; return true;
            case "scrolllock": vk = 0x91; return true;
            case "printscreen": case "prtsc": vk = 0x2C; return true;
            case "pause": vk = 0x13; return true;
            case "apps": case "menu": vk = 0x5D; return true;
            case "minus": case "hyphen": vk = 0xBD; return true;
            case "equal": case "equals": case "plus": vk = 0xBB; return true;
            case "comma": vk = 0xBC; return true;
            case "period": case "dot": vk = 0xBE; return true;
            case "slash": case "forwardslash": vk = 0xBF; return true;
            case "backslash": vk = 0xDC; return true;
            case "semicolon": vk = 0xBA; return true;
            case "quote": case "apostrophe": vk = 0xDE; return true;
            case "backtick": case "grave": vk = 0xC0; return true;
            case "bracketleft": case "leftbracket": vk = 0xDB; return true;
            case "bracketright": case "rightbracket": vk = 0xDD; return true;
            case "numadd": vk = 0x6B; return true;
            case "numsubtract": vk = 0x6D; return true;
            case "nummultiply": vk = 0x6A; return true;
            case "numdivide": vk = 0x6F; return true;
            case "numdecimal": vk = 0x6E; return true;
        }
        return false;
    }

    // ---- 极简 JSON 字段抽取（命令是宿主生成的扁平小对象，不值得引 JSON 库） ----
    //
    // 两个写法都要吃：CDP 的 WebSocket 回复是紧凑的（`"id":1`），而 Chromium 的
    // /json/* HTTP 端点是**冒号后有空格**的（`"Browser": "Edg/..."`）。
    // 2026-10-24 真机验收就栽在这上面：cdp-start 读 /json/version 的
    // webSocketDebuggerUrl 取到 null，报出来却是「端口可能被别的进程占了」。
    // 另外 CDP 回复里的 title / text / value 会带转义（\" \\ \n \uXXXX），
    // 旧的「找到下一个引号就切」会把 `他说"你好"` 切成 `他说` 后面全丢。

    private static bool IsJsonSpace(char c)
    {
        return c == ' ' || c == '\t' || c == '\r' || c == '\n';
    }

    /**
     * 找字段值在 json 里的起点（冒号 + 空白之后的那个字符）。找不到回 -1。
     *
     * 跳过**被转义的假字段名**：字符串值里的 `\"command\":\"x\"` 前面是反斜杠，
     * 那不是字段名。这条不判的话，一段恰好写了字段名的网页文本就能把取值器带偏。
     */
    private static int FieldValueStart(string json, string field)
    {
        if (json == null) return -1;
        string needle = "\"" + field + "\"";
        int at = json.IndexOf(needle, StringComparison.Ordinal);
        while (at >= 0)
        {
            bool escapedKey = at > 0 && json[at - 1] == '\\';
            int i = at + needle.Length;
            while (i < json.Length && IsJsonSpace(json[i])) i++;
            if (!escapedKey && i < json.Length && json[i] == ':')
            {
                i++;
                while (i < json.Length && IsJsonSpace(json[i])) i++;
                return i;
            }
            at = json.IndexOf(needle, at + needle.Length, StringComparison.Ordinal);
        }
        return -1;
    }

    /** 取字符串字段并解转义（ExtractString 与 ExtractJsonString 是同一件事，旧名字留给调用点） */
    internal static string ExtractString(string json, string field)
    {
        return ExtractJsonString(json, field);
    }

    /**
     * 取字符串字段**并解转义**：\" \\ \/ \b \f \n \r \t \uXXXX 全部还原。
     * 回 null = 没有这个字段 / 值不是字符串（null、数字、布尔）/ 字符串没收尾（半截请求）。
     */
    internal static string ExtractJsonString(string json, string field)
    {
        int start = FieldValueStart(json, field);
        if (start < 0 || start >= json.Length || json[start] != '"') return null;
        StringBuilder sb = new StringBuilder();
        int i = start + 1;
        while (i < json.Length)
        {
            char c = json[i];
            if (c == '"') return sb.ToString();
            if (c != '\\')
            {
                sb.Append(c);
                i++;
                continue;
            }
            i++;
            if (i >= json.Length) return null;
            char esc = json[i];
            if (esc == 'n') { sb.Append('\n'); i++; }
            else if (esc == 't') { sb.Append('\t'); i++; }
            else if (esc == 'r') { sb.Append('\r'); i++; }
            else if (esc == 'b') { sb.Append('\b'); i++; }
            else if (esc == 'f') { sb.Append('\f'); i++; }
            else if (esc == 'u')
            {
                if (i + 4 >= json.Length) return null;
                int code;
                if (!int.TryParse(json.Substring(i + 1, 4), System.Globalization.NumberStyles.HexNumber, null, out code))
                    return null;
                sb.Append((char)code);
                i += 5;
            }
            else { sb.Append(esc); i++; } // \"  \\  \/ 等
        }
        return null; // 半截字符串：不猜，交给调用方报「字段不全」
    }

    /**
     * 数字字段（整数或小数）。回 null = 没有这个字段 / 值不是数字（null、true、字符串）。
     * 跳过空白再读：`"port": 49720`（冒号后有空格）也要吃。
     */
    internal static string ExtractNumber(string json, string field)
    {
        int start = FieldValueStart(json, field);
        if (start < 0) return null;
        int end = start;
        while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '-' || json[end] == '+'
            || json[end] == '.' || json[end] == 'e' || json[end] == 'E')) end++;
        if (end == start) return null;
        return json.Substring(start, end - start);
    }

    /**
     * 布尔字段。**兼容多种写法**（2026-12-12 真机 P1）：
     *   - 裸字面量：true / false（大小写不敏感）、1 / 0；
     *   - 字符串：\"true\" / \"false\" / \"1\" / \"0\" / \"yes\" / \"no\" / \"on\" / \"off\"（大小写不敏感）。
     * 缺失 / 别的类型一律 false（调用方都是「缺省 false」的开关）；需要「缺失 = true」的
     * 调用方先用 HasField 判存在。
     *
     * 为什么不再只认字面量 true：模型与服务端都可能把布尔写成字符串或 1/0，
     * 只认 true 会让 `auto:false` 静默变成默认值（PR5 dialog 手动模式就是这么坏的）。
     */
    internal static bool ExtractBool(string json, string field)
    {
        int start = FieldValueStart(json, field);
        if (start < 0 || start >= json.Length) return false;
        if (json[start] == '"')
        {
            int end = json.IndexOf('"', start + 1);
            if (end < 0) return false;
            return TruthyToken(json.Substring(start + 1, end - start - 1).Trim().ToLowerInvariant());
        }
        int wordEnd = start;
        while (wordEnd < json.Length && !IsJsonSpace(json[wordEnd]) && json[wordEnd] != ','
            && json[wordEnd] != '}' && json[wordEnd] != ']') wordEnd++;
        string token = json.Substring(start, wordEnd - start).Trim().ToLowerInvariant();
        return TruthyToken(token);
    }

    /** 布尔词的唯一判定表（自测直接验它） */
    internal static bool TruthyToken(string token)
    {
        if (token == "true" || token == "1" || token == "yes" || token == "on") return true;
        return false; // false / 0 / no / off / 不认识
    }

    /** 这个字段在不在（值本身不读）。用于「缺省 true」的开关。 */
    internal static bool HasField(string json, string field)
    {
        return FieldValueStart(json, field) >= 0;
    }


    // ---- JSON 取值器自测（测试专用入口：--selftest-json） --------------------------
    //
    // 为什么要有它：2026-10-24 真机验收的第一个 bug 就是取值器只认紧凑写法——
    // Chromium 的 /json/version 是 `"key": "value"`（冒号后有空格），于是
    // webSocketDebuggerUrl 取不到、cdp-start 报出一句完全指向别处的话。
    // 这类缺陷只能靠用例盯住：真机验收太贵，而解析器是纯函数，测它不需要沙箱、不碰桌面。
    //
    // 只在 flag 分支里跑，生产路径一行都不碰。

    private static int RunJsonSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // 真机 /json/version 的形状（spaced：冒号后带空格）
        string version = "{\"Browser\": \"Edg/154.0.4258.62\", \"Protocol-Version\": \"1.3\", "
            + "\"User-Agent\": \"Mozilla/5.0 (Windows NT 10.0) Edg/154.0.4258.62\", "
            + "\"webSocketDebuggerUrl\": \"ws://127.0.0.1:49720/devtools/browser/8f0c-4a1e\"}";
        CheckString(failures, ref cases, "spaced webSocketDebuggerUrl",
            "ws://127.0.0.1:49720/devtools/browser/8f0c-4a1e", ExtractString(version, "webSocketDebuggerUrl"));
        CheckString(failures, ref cases, "spaced Browser", "Edg/154.0.4258.62", ExtractString(version, "Browser"));
        CheckString(failures, ref cases, "spaced User-Agent（中间有括号与斜杠）", "Mozilla/5.0 (Windows NT 10.0) Edg/154.0.4258.62",
            ExtractString(version, "User-Agent"));

        // 桥自己的请求（紧凑）
        CheckString(failures, ref cases, "compact command", "ping", ExtractString("{\"seq\":1,\"command\":\"ping\"}", "command"));
        CheckString(failures, ref cases, "换行/制表符在冒号后", "x", ExtractString("{\"a\":\n\t \"x\"}", "a"));
        CheckString(failures, ref cases, "键两侧有空格", "v", ExtractString("{ \"a\" : \"v\" }", "a"));

        // 转义：这是 cdp-observe / cdp-extract 的正文会不会缺尾巴的那条
        CheckString(failures, ref cases, "转义引号", "他说\"你好\"", ExtractString("{\"text\":\"他说\\\"你好\\\"\"}", "text"));
        CheckString(failures, ref cases, "转义反斜杠", "C:\\orbita-out\\upload\\a.pdf",
            ExtractString("{\"path\":\"C:\\\\orbita-out\\\\upload\\\\a.pdf\"}", "path"));
        CheckString(failures, ref cases, "控制字符转义", "a\nb\tc\r\bd\fe",
            ExtractString("{\"text\":\"a\\nb\\tc\\r\\bd\\fe\"}", "text"));
        CheckString(failures, ref cases, "\\uXXXX 转义", "你好", ExtractString("{\"text\":\"\\u4F60\\u597D\"}", "text"));
        CheckString(failures, ref cases, "\\/ 转义", "a/b", ExtractString("{\"text\":\"a\\/b\"}", "text"));

        // 边界
        CheckString(failures, ref cases, "空字符串", "", ExtractString("{\"a\":\"\"}", "a"));
        CheckString(failures, ref cases, "缺失字段", null, ExtractString("{\"a\":\"b\"}", "nope"));
        CheckString(failures, ref cases, "半截字符串", null, ExtractString("{\"a\":\"half", "a"));
        CheckString(failures, ref cases, "值是 null", null, ExtractString("{\"url\":null,\"a\":\"b\"}", "url"));
        CheckString(failures, ref cases, "值里的假字段名不被当字段名", "ping",
            ExtractString("{\"text\":\"say \\\"command\\\":\\\"x\\\"\",\"command\":\"ping\"}", "command"));

        // 数字：maxWidth / port / index 都走它
        CheckNumber(failures, ref cases, "紧凑数字", "1", ExtractNumber("{\"id\":1}", "id"));
        CheckNumber(failures, ref cases, "带空格数字", "49720", ExtractNumber("{\"port\": 49720}", "port"));
        CheckNumber(failures, ref cases, "负数", "-3", ExtractNumber("{\"deltaY\": -3}", "deltaY"));
        CheckNumber(failures, ref cases, "缺失数字", null, ExtractNumber("{\"a\":\"b\"}", "nope"));
        CheckNumber(failures, ref cases, "非数字值", null, ExtractNumber("{\"v\":true}", "v"));

        // 布尔：submit / clear / dryRun 都走它
        CheckBool(failures, ref cases, "紧凑 true", true, ExtractBool("{\"dryRun\":true}", "dryRun"));
        CheckBool(failures, ref cases, "带空格 true", true, ExtractBool("{\"dryRun\": true}", "dryRun"));
        CheckBool(failures, ref cases, "false", false, ExtractBool("{\"submit\": false}", "submit"));
        CheckBool(failures, ref cases, "缺失布尔", false, ExtractBool("{\"a\":\"b\"}", "nope"));
        CheckBool(failures, ref cases, "字符串里的 true 不算", false, ExtractBool("{\"text\":\"dryRun: true\"}", "dryRun"));
        // PR5 P1：auto 这类布尔可能被写成 1/0 或字符串；false 必须读成 false，不能静默回落默认值
        CheckBool(failures, ref cases, "裸 false（dialog auto）", false, ExtractBool("{\"perform\":\"policy\",\"auto\":false}", "auto"));
        CheckBool(failures, ref cases, "裸 1 为真", true, ExtractBool("{\"auto\":1}", "auto"));
        CheckBool(failures, ref cases, "裸 0 为假", false, ExtractBool("{\"auto\":0}", "auto"));
        CheckBool(failures, ref cases, "字符串 \"false\" 为假", false, ExtractBool("{\"auto\":\"false\"}", "auto"));
        CheckBool(failures, ref cases, "字符串 \"no\" 为假", false, ExtractBool("{\"auto\":\"no\"}", "auto"));
        CheckBool(failures, ref cases, "字符串 \"ON\" 为真", true, ExtractBool("{\"auto\":\"ON\"}", "auto"));
        CheckBool(failures, ref cases, "带空格裸 false", false, ExtractBool("{\"auto\": false}", "auto"));
        CheckBool(failures, ref cases, "HasField: 存在 false", true, HasField("{\"auto\":false}", "auto"));
        CheckBool(failures, ref cases, "HasField: 缺失", false, HasField("{\"a\":1}", "auto"));
        CheckBool(failures, ref cases, "TruthyToken: yes/off", true, TruthyToken("yes") && !TruthyToken("off"));

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- launch 路径闸门自测（--selftest-launch）--------------------------------
    //
    // launch 的这条闸门是「桥能 Process.Start 任意 exe」的唯一边界，而它恰好是纯函数——
    // 在宿主上就能测，不必起沙箱、也不必真启动一份打包版（那在宿主上是红线）。

    private static int RunLaunchSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        string ok = "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app\\orbita.exe";
        CheckReject(failures, ref cases, "映射目录里的 exe 放行", null, GuestPathRejection(ok));
        CheckReject(failures, ref cases, "大小写不敏感", null,
            GuestPathRejection("c:\\users\\wdagutilityaccount\\desktop\\orbita-app\\orbita.EXE"));
        CheckReject(failures, ref cases, "桌面根下的深层路径放行", null,
            GuestPathRejection("C:\\Users\\WDAGUtilityAccount\\Desktop\\a\\b\\c\\x.exe"));
        CheckReject(failures, ref cases, "桌面外的系统目录拒绝", "拒绝",
            GuestPathRejection("C:\\Windows\\System32\\cmd.exe"));
        CheckReject(failures, ref cases, ".. 穿越回桌面之外拒绝", "拒绝",
            GuestPathRejection("C:\\Users\\WDAGUtilityAccount\\Desktop\\..\\..\\Windows\\System32\\cmd.exe"));
        CheckReject(failures, ref cases, "桌面根本身（\"Desktop\" 前缀但不是子路径）拒绝", "拒绝",
            GuestPathRejection("C:\\Users\\WDAGUtilityAccount\\DesktopX\\a.exe"));
        CheckReject(failures, ref cases, "非 .exe 拒绝", "拒绝",
            GuestPathRejection("C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app\\resources\\app.asar"));
        CheckReject(failures, ref cases, "相对路径拒绝", "拒绝", GuestPathRejection("orbita-app\\orbita.exe"));

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- 会话 id 安全化自测（--selftest-session）----------------------------------
    //
    // 会话 id 会被拼成 `C:\orbita-browser\sessions\<键>`——它是**外部输入**（宿主给的 session
    // 字段），而 profile 目录里全是可执行配置。带 `..` 或 `\` 的 id 就能把目录指到 guest 的
    // 任意位置。这一关是纯函数，在宿主上就能测，不必起沙箱、更不必起 Edge。
    //
    // 充分一条：实例上限的文案（模型只有这句话能照着做）。它跟宿主的
    // computerUseBrowserErrors.tooMany 同义，两边都在模型看得见的路径上。

    private static int RunSessionSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        CheckString(failures, ref cases, "缺省（null）回落 default", "default", CdpSessions.SafeSessionId(null));
        CheckString(failures, ref cases, "空串回落 default", "default", CdpSessions.SafeSessionId(""));
        CheckString(failures, ref cases, "会话 UUID 原样保留", "5408f95e-cc30-4689-a8bb-3abfdc4ff044",
            CdpSessions.SafeSessionId("5408f95e-cc30-4689-a8bb-3abfdc4ff044"));
        CheckString(failures, ref cases, "下划线 / 减号 / 大小写都是合法字符", "A-b_1", CdpSessions.SafeSessionId("A-b_1"));
        CheckString(failures, ref cases, "空格换下划线", "a_b", CdpSessions.SafeSessionId("a b"));
        CheckString(failures, ref cases, "路径分隔符与 .. 全部换掉", "______x", CdpSessions.SafeSessionId("..\\..\\x"));
        CheckString(failures, ref cases, "正斜杠也换掉", "a_b", CdpSessions.SafeSessionId("a/b"));
        CheckString(failures, ref cases, "中文（多字节）换下划线", "__", CdpSessions.SafeSessionId("中文"));
        CheckString(failures, ref cases, "冒号（盘符）换掉", "C__x", CdpSessions.SafeSessionId("C:\\x"));
        CheckString(failures, ref cases, "超长截到 48 字符", new string('a', 48), CdpSessions.SafeSessionId(new string('a', 60)));
        CheckString(failures, ref cases, "全非法字符不回 default（不能和默认会话撞）", "___", CdpSessions.SafeSessionId("///"));
        CheckString(failures, ref cases, "首尾空格也不放过", "_x_", CdpSessions.SafeSessionId(" x "));

        // ── worker 命令目录的位置（真机 2026-10-25：这一跳留在映射目录里白等 2.3s）──────
        // 只有真机的 out 目录（C:\orbita-out）才把命令目录挪到 guest 本地盘；别的挂载点
        //（宿主上跑自测的临时目录）保持 0.7.x 的布局，测试才能互不干扰。
        CheckTrue(failures, ref cases, "out 目录识别：C:\\orbita-out 命中",
            CdpSessions.IsGuestOutDir("C:\\orbita-out"));
        CheckTrue(failures, ref cases, "out 目录识别：大小写与尾斜杠不影响",
            CdpSessions.IsGuestOutDir("c:\\ORBITA-OUT\\") && CdpSessions.IsGuestOutDir("C:\\orbita-out\\"));
        CheckTrue(failures, ref cases, "out 目录识别：临时目录 / 空值不命中",
            !CdpSessions.IsGuestOutDir(Path.Combine(Path.GetTempPath(), "orbita-x"))
            && !CdpSessions.IsGuestOutDir(null) && !CdpSessions.IsGuestOutDir(""));
        CheckString(failures, ref cases, "worker 命令目录（本地盘）：C:\\orbita-browser\\worker\\<键>",
            "C:\\orbita-browser\\worker\\t1", CdpSessions.WorkerCmdDirPath("C:\\orbita-out", "t1", true));
        CheckString(failures, ref cases, "worker 命令目录（回落）：<out>\\worker\\<键>\\cmd",
            "C:\\orbita-out\\worker\\t1\\cmd", CdpSessions.WorkerCmdDirPath("C:\\orbita-out", "t1", false));
        CheckString(failures, ref cases, "worker 命令目录（宿主自测）：临时 out 目录下仍是映射布局",
            Path.Combine(Path.GetTempPath(), "orbita-probe", "worker", "t1", "cmd"),
            CdpSessions.WorkerCmdDir(Path.Combine(Path.GetTempPath(), "orbita-probe"), "t1"));

        string tooMany = CdpSessions.TooManyMessage();
        CheckTrue(failures, ref cases, "上限文案点明 4 个", tooMany.IndexOf("最多 4 个", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "上限文案给出下一步（cdp-stop）", tooMany.IndexOf("cdp-stop", StringComparison.Ordinal) >= 0);

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- 命令幂等的自测（--selftest-command-id）-----------------------------------
    //
    // 验四件事：同一个 commandId 第二次到达回原回执（cached:true）且**不重新执行**、
    // 账本有界（超过容量按 LRU 淘汰，淘汰后允许重新执行）、取消过的 commandId 重试只回
    // 取消终态（不复活）、坏 id 当没带。全部用 type + dryRun（不注入、不碰桌面）。
    private static int RunCommandIdSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;
        // stdout 只留最后的 JSON（命中 / 取消各会打诊断日志）
        _quietLog = true;
        string tmp = Path.Combine(Path.GetTempPath(), "orbita-commandid-selftest-" + Guid.NewGuid().ToString("N"));
        _outDir = tmp;
        _cmdDir = Path.Combine(tmp, CmdDirName);
        try
        {
            Directory.CreateDirectory(_cmdDir);
            Directory.CreateDirectory(Path.Combine(tmp, CancelDirName));

            CheckTrue(failures, ref cases, "坏 commandId（空格/超长）当没带",
                NormalizeCommandId("bad id") == null && NormalizeCommandId(new string('a', 81)) == null);
            CheckTrue(failures, ref cases, "正常 commandId 原样保留",
                NormalizeCommandId("cid-1a2B_x.y:z") == "cid-1a2B_x.y:z");

            ResetCommandLedger(4);
            string first = ExecuteWithIdempotency(
                "{\"command\":\"type\",\"session\":\"s1\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-a\"}",
                "cmd-000001");
            string second = ExecuteWithIdempotency(
                "{\"command\":\"type\",\"session\":\"s1\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-a\"}",
                "cmd-000002");
            CheckTrue(failures, ref cases, "第一次正常执行（dryRun 回执、无 cached）",
                first.IndexOf("\"dryRun\":true", StringComparison.Ordinal) >= 0
                && first.IndexOf("\"cached\":true", StringComparison.Ordinal) < 0);
            CheckTrue(failures, ref cases, "同 commandId 重试回原回执并标 cached",
                second.IndexOf("\"cached\":true", StringComparison.Ordinal) >= 0
                && second.IndexOf("\"dryRun\":true", StringComparison.Ordinal) >= 0);
            CheckTrue(failures, ref cases, "同 commandId 重试没有重新执行（cached 回执等于原回执）",
                RemoveCachedFlag(second) == RemoveCachedFlag(first));

            // ── 有界 LRU：容量 2 时写 a / b / c，a 被淘汰；淘汰后同一 id 允许重新执行 ──
            ResetCommandLedger(2);
            ExecuteWithIdempotency("{\"command\":\"type\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-1\"}", "cmd-000003");
            ExecuteWithIdempotency("{\"command\":\"type\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-2\"}", "cmd-000004");
            ExecuteWithIdempotency("{\"command\":\"type\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-3\"}", "cmd-000005");
            string evicted = ExecuteWithIdempotency("{\"command\":\"type\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-1\"}", "cmd-000006");
            string kept = ExecuteWithIdempotency("{\"command\":\"type\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-3\"}", "cmd-000007");
            CheckTrue(failures, ref cases, "容量满后最旧的 id 被淘汰（重新执行，不是 cached）",
                evicted.IndexOf("\"cached\":true", StringComparison.Ordinal) < 0);
            CheckTrue(failures, ref cases, "最近用过的 id 仍在账本（cached）",
                kept.IndexOf("\"cached\":true", StringComparison.Ordinal) >= 0);

            // ── 取消终态：在飞的 id 被标取消后，重试只回 cancelled，不执行 ──
            ResetCommandLedger(4);
            _commandLedger.Begin("cid-cancel", PixelSessionKey("{\"session\":\"s2\"}"));
            _commandLedger.CancelSession(PixelSessionKey("{\"session\":\"s2\"}"));
            string cancelled = ExecuteWithIdempotency(
                "{\"command\":\"type\",\"session\":\"s2\",\"text\":\"x\",\"dryRun\":true,\"commandId\":\"cid-cancel\"}",
                "cmd-000008");
            CheckTrue(failures, ref cases, "取消过的 commandId 重试回 cancelled（不复活旧动作）",
                cancelled.IndexOf("\"cancelled\":true", StringComparison.Ordinal) >= 0
                && cancelled.IndexOf("\"dryRun\":true", StringComparison.Ordinal) < 0);
            string cancelledAgain = ExecuteWithIdempotency(
                "{\"command\":\"type\":\"x\",\"dryRun\":true,\"commandId\":\"cid-cancel\"}",
                "cmd-000009");
            CheckTrue(failures, ref cases, "取消终态也进了缓存（第二次重试仍 cancelled）",
                cancelledAgain.IndexOf("\"cancelled\":true", StringComparison.Ordinal) >= 0
                && cancelledAgain.IndexOf("\"cached\":true", StringComparison.Ordinal) >= 0);

            // ── 等待者：在飞重复请求会拿到第一条的回执，而不是并发执行 ──
            ResetCommandLedger(4);
            _commandLedger.Begin("cid-wait", "s3");
            string waited = null;
            Thread waiter = new Thread(delegate()
            {
                CommandLedger.CachedReply reply;
                if (_commandLedger.WaitFor("cid-wait", 3000, out reply)) waited = reply.RespJson;
            });
            waiter.IsBackground = true;
            waiter.Start();
            Thread.Sleep(50);
            _commandLedger.Put("cid-wait", new CommandLedger.CachedReply("{\"ok\":true}", null));
            _commandLedger.Finish("cid-wait");
            waiter.Join(3000);
            CheckTrue(failures, ref cases, "在飞重复请求等到第一条回执（不并发执行第二次）",
                waited != null && waited.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0);
        }
        finally
        {
            ResetCommandLedger(CommandCacheCapacity);
            _quietLog = false;
            try { Directory.Delete(tmp, true); } catch { }
        }
        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    /** 自测用：去掉 `cached:true` 再比两份回执是否同源 */
    private static string RemoveCachedFlag(string json)
    {
        if (json == null) return null;
        return json.Replace("{\"cached\":true,", "{");
    }

    // ---- 取消标记的自测（--selftest-cancel）----------------------------------------
    //
    // 验的是四件容易写错的事：标记按**安全化会话键**落盘（不能路径穿越）、按会话隔离
    //（A 的取消不许停 B 的下一轮）、新命令开始必须把**旧**标记吃掉（上一轮的急停不追杀新轮），
    // 以及**req 先落盘、cancel 后落盘、桥稍后才处理**时，本轮取消不能被当旧标记吃掉。
    // 后两条直接走真正的像素入口（type + dryRun，不注入）：回执必须是 cancelled，不是 ok。
    // 不调 SendInput、不起任何进程：真注入在宿主上是红线。
    private static int RunCancelSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;
        string tmp = Path.Combine(Path.GetTempPath(), "orbita-cancel-selftest-" + Guid.NewGuid().ToString("N"));
        _outDir = tmp;
        _cmdDir = Path.Combine(tmp, CmdDirName);
        try
        {
            Directory.CreateDirectory(Path.Combine(tmp, CancelDirName));

            // ── 启动清理：上一个沙箱生命周期遗留的标记不能活到本次启动（否则 watcher 会杀新 worker）──
            string staleA = Path.Combine(tmp, CancelDirName, "stale-a.json");
            string staleB = Path.Combine(tmp, CancelDirName, "stale-b.json");
            AtomicWrite(staleA, Encoding.UTF8.GetBytes("{\"session\":\"a\",\"cancelledAt\":1}"));
            AtomicWrite(staleB, Encoding.UTF8.GetBytes("{\"session\":\"b\",\"cancelledAt\":2}"));
            Directory.CreateDirectory(_cmdDir);
            string keepPath = Path.Combine(_cmdDir, "keep.req.json");
            AtomicWrite(keepPath, Encoding.UTF8.GetBytes("{}"));
            ClearStaleCancelMarkers();
            CheckTrue(failures, ref cases, "启动清理：out\\cancel 下的旧标记全被删掉",
                !File.Exists(staleA) && !File.Exists(staleB));
            CheckTrue(failures, ref cases, "启动清理只动 out\\cancel（命令目录不动）", File.Exists(keepPath));
            File.Delete(keepPath);

            string keyA = PixelSessionKey("{\"session\":\"../../会话 A\"}");
            string keyB = PixelSessionKey("{\"session\":\"B\"}");
            CheckTrue(failures, ref cases, "会话键安全化后不含路径分隔符",
                keyA.IndexOf('/') < 0 && keyA.IndexOf('\\') < 0 && keyA.IndexOf("..", StringComparison.Ordinal) < 0);
            CheckTrue(failures, ref cases, "两个会话得到不同键",
                !String.Equals(keyA, keyB, StringComparison.Ordinal));

            string markerA = CancelMarkerPath(keyA);
            AtomicWrite(markerA, Encoding.UTF8.GetBytes("{\"session\":\"A\"}"));
            CheckTrue(failures, ref cases, "取消标记落在 out\\cancel\\<键>.json", File.Exists(markerA));
            BeginPixelCommand(keyA, "{}");
            CheckTrue(failures, ref cases, "新命令开始：旧取消标记被一次性消费（文件删除）", !File.Exists(markerA));

            MarkPixelCancelled(keyA, long.MaxValue);
            CheckTrue(failures, ref cases, "取消位按会话隔离：A 被标、B 不受影响",
                IsPixelCancelled(keyA) && !IsPixelCancelled(keyB));
            BeginPixelCommand(keyA, "{}");
            CheckTrue(failures, ref cases, "新命令开始：A 的取消位被清掉", !IsPixelCancelled(keyA));
            MarkPixelCancelled(keyA, long.MaxValue);
            BeginPixelCommand(keyB, "{}");
            CheckTrue(failures, ref cases, "清 B 不会动到 A（A 的取消位仍在）", IsPixelCancelled(keyA));
            BeginPixelCommand(keyA, "{}");
            CheckTrue(failures, ref cases, "A 自己的下一条命令才清掉 A", !IsPixelCancelled(keyA));

            // ── 竞态回归：req 先写（sentAt 小）、cancel 后写（cancelledAt 大）、桥随后才处理 ──
            string keyRace = CdpSessions.SafeSessionId("race");
            AtomicWrite(CancelMarkerPath(keyRace),
                Encoding.UTF8.GetBytes("{\"session\":\"race\",\"cancelledAt\":2000}"));
            string raceResp = ExecuteType(
                "{\"command\":\"type\",\"session\":\"race\",\"text\":\"x\",\"dryRun\":true,\"sentAt\":1000}");
            CheckTrue(failures, ref cases, "本轮取消（cancelledAt >= sentAt）：dryRun 命令回 cancelled，不是 ok",
                raceResp.IndexOf("\"cancelled\":true", StringComparison.Ordinal) >= 0
                && raceResp.IndexOf("\"ok\":true", StringComparison.Ordinal) < 0
                && raceResp.IndexOf("\"dryRun\":true", StringComparison.Ordinal) < 0);
            CheckTrue(failures, ref cases, "本轮取消的标记也被消费掉（下一条不受影响）",
                !File.Exists(CancelMarkerPath(keyRace)));
            string raceNext = ExecuteType(
                "{\"command\":\"type\",\"session\":\"race\",\"text\":\"x\",\"dryRun\":true,\"sentAt\":3000}");
            CheckTrue(failures, ref cases, "取消之后的下一轮（sentAt 更大）正常 dryRun",
                raceNext.IndexOf("\"cancelled\":true", StringComparison.Ordinal) < 0
                && raceNext.IndexOf("\"dryRun\":true", StringComparison.Ordinal) >= 0);

            // ── 旧标记：cancelledAt < sentAt → 消费后放行 ──
            string keyOld = CdpSessions.SafeSessionId("old");
            AtomicWrite(CancelMarkerPath(keyOld),
                Encoding.UTF8.GetBytes("{\"session\":\"old\",\"cancelledAt\":1000}"));
            string oldResp = ExecuteType(
                "{\"command\":\"type\",\"session\":\"old\",\"text\":\"x\",\"dryRun\":true,\"sentAt\":2000}");
            CheckTrue(failures, ref cases, "旧标记（cancelledAt < sentAt）：消费并放行，dryRun 正常",
                oldResp.IndexOf("\"dryRun\":true", StringComparison.Ordinal) >= 0
                && oldResp.IndexOf("\"cancelled\":true", StringComparison.Ordinal) < 0);
            CheckTrue(failures, ref cases, "旧标记也被一次性消费", !File.Exists(CancelMarkerPath(keyOld)));

            // ── watcher 抢先消费：内存取消位同样带时间戳，仍能拦下已排队的命令 ──
            string keyWatcher = CdpSessions.SafeSessionId("watcher");
            MarkPixelCancelled(keyWatcher, 5000);
            string watcherResp = ExecuteType(
                "{\"command\":\"type\",\"session\":\"watcher\",\"text\":\"x\",\"dryRun\":true,\"sentAt\":4000}");
            CheckTrue(failures, ref cases, "watcher 先消费标记：cancelledAt >= sentAt 仍回 cancelled",
                watcherResp.IndexOf("\"cancelled\":true", StringComparison.Ordinal) >= 0
                && watcherResp.IndexOf("\"ok\":true", StringComparison.Ordinal) < 0);
            string watcherNext = ExecuteType(
                "{\"command\":\"type\",\"session\":\"watcher\",\"text\":\"x\",\"dryRun\":true,\"sentAt\":6000}");
            CheckTrue(failures, ref cases, "watcher 消费后的下一轮（sentAt 更大）正常 dryRun",
                watcherNext.IndexOf("\"dryRun\":true", StringComparison.Ordinal) >= 0
                && watcherNext.IndexOf("\"cancelled\":true", StringComparison.Ordinal) < 0);
        }
        finally
        {
            try { Directory.Delete(tmp, true); } catch { }
        }
        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- 前台还原判定的自测（--selftest-foreground）--------------------------------
    //
    // 判据是「回执那一刻 GetForegroundWindow() == 起 Edge 之前那个窗口」，不是「我们调过
    // SetForegroundWindow」。所以把 read / raise 两个委托换成脚本化的假实现就能在宿主上测完整逻辑，
    // 真机只验「它真的把前台还回去了」。
    //
    // 真机事实（2026-10-27 Windows Sandbox / Edge 154，探针在会话工作台）：
    //   起第二只 Edge 会在 +326ms 与 +740ms **各抢一次**前台；SetForegroundWindow(prev) 两次都成功；
    //   STARTUPINFO 的 SW_SHOWNOACTIVATE 仍会抢；只对 Edge 窗口 ShowWindow(SW_SHOWNOACTIVATE) 不改前台。
    // 那个「第二波」就是为什么判定要连续几轮稳定，而不是一次成功就收工。

    private static int RunForegroundSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // ① 没被抢过：一次都不置前
        ForegroundStats idle = new ForegroundStats();
        idle.Prev = 100;
        idle.Final = 100;
        long[] alreadyThere = new long[] { 100, 100, 100, 100, 100, 100 };
        int readsA = 0;
        int raisesA = 0;
        bool okA = Foreground.Settle(100, delegate { return alreadyThere[Math.Min(readsA++, alreadyThere.Length - 1)]; },
            delegate(long h) { raisesA++; return true; }, 2, 8, null, idle);
        CheckTrue(failures, ref cases, "没被抢：判成功", okA);
        CheckTrue(failures, ref cases, "没被抢：一次置前都不试", raisesA == 0);
        CheckTrue(failures, ref cases, "没被抢：不动 Steals / Raises / RaiseFailures",
            idle.Steals == 0 && idle.Raises == 0 && idle.RaiseFailures == 0);
        CheckTrue(failures, ref cases, "没被抢：Final 保持 prev", idle.Final == 100);

        // ② 一次抢占 + 抢回来（真机第一波）：判成功，且记下「有过窗口期」
        ForegroundStats once = new ForegroundStats();
        once.Prev = 100;
        long[] onceSeq = new long[] { 100, 999, 100, 100, 100 };
        int ra = 0;
        int rb = 0;
        bool okB = Foreground.Settle(100, delegate { return onceSeq[Math.Min(ra++, onceSeq.Length - 1)]; },
            delegate(long h) { rb++; return true; }, 2, 8, null, once);
        CheckTrue(failures, ref cases, "一次抢占：判成功", okB);
        CheckTrue(failures, ref cases, "一次抢占：Steals / Raises 各 1（供回执里的 foregroundStolen）",
            once.Steals == 1 && once.Raises == 1);
        CheckTrue(failures, ref cases, "一次抢占：End 在 prev 上", once.Final == 100);

        // ③ 第二波（真机 +740ms）：第一波由等待端口文件时的 Poll 接住，第二波由回执前的 Settle 接住
        ForegroundStats second = new ForegroundStats();
        second.Prev = 100;
        long[] wave1 = new long[] { 999, 100 };
        int w1 = 0;
        Foreground.Poll(100, delegate { return wave1[Math.Min(w1++, wave1.Length - 1)]; },
            delegate(long h) { return true; }, second);
        CheckTrue(failures, ref cases, "第一波：Poll 抢回并复读一次", second.Steals == 1 && second.Final == 100);
        long[] wave2 = new long[] { 999, 100, 100 };
        int w2 = 0;
        bool okC = Foreground.Settle(100, delegate { return wave2[Math.Min(w2++, wave2.Length - 1)]; },
            delegate(long h) { return true; }, 2, 12, null, second);
        CheckTrue(failures, ref cases, "第二波：回执前的 Settle 再接住一次并判成功", okC && second.Steals == 2);
        // 只验一轮就收工的写法（stableRounds=1）会当场判定成功——这正是要避开的假成功
        ForegroundStats naive = new ForegroundStats();
        naive.Prev = 100;
        Foreground.Settle(100, delegate { return 100; }, delegate(long h) { return true; }, 1, 1, null, naive);
        CheckTrue(failures, ref cases, "stableRounds=1 时一轮就收工：抓不到第二波，所以 Launch 全程都要 Poll",
            naive.Final == 100 && naive.Steals == 0);

        // ④ 永远抢不回来：判失败，而且预算用尽（不无限循环）
        ForegroundStats stuck = new ForegroundStats();
        stuck.Prev = 100;
        int raisesD = 0;
        bool okD = Foreground.Settle(100, delegate { return 999; },
            delegate(long h) { raisesD++; return true; }, 2, 5, null, stuck);
        CheckTrue(failures, ref cases, "抢不回来：判失败（不假装成功）", !okD);
        CheckTrue(failures, ref cases, "抢不回来：置前次数 = 轮数上限（有预算，不无限转）", raisesD == 5);
        CheckTrue(failures, ref cases, "抢不回来：Steals 与 Raises 都记下来", stuck.Steals == 5 && stuck.Raises == 5);

        // ⑤ 置前 API 返回 false 但窗口其实回来了：判据是 GetForegroundWindow，不是 API 返回值
        ForegroundStats apiLies = new ForegroundStats();
        apiLies.Prev = 100;
        bool inFront = false;
        bool okE = Foreground.Settle(100,
            delegate { return inFront ? 100 : 999; },
            delegate(long h) { inFront = true; return false; }, 2, 6, null, apiLies);
        CheckTrue(failures, ref cases, "API 返回 false 但前台真的回来了：仍判成功", okE);
        CheckTrue(failures, ref cases, "API 返回 false：RaiseFailures 记下来（日志要能看出置前不顺手）",
            apiLies.RaiseFailures == 1);

        // ⑤b 窗口期时长（日志里那句「前台离开它约 Xms」的数字）：TickCount 粒度 15.6ms 会把
        //     十几毫秒的窗口期读成 0，所以用 DateTime.Ticks（100ns）
        ForegroundStats windowed = new ForegroundStats();
        windowed.Prev = 100;
        windowed.FirstStealTick = new DateTime(2026, 10, 27, 12, 0, 0, 0).Ticks;
        windowed.RestoredTick = windowed.FirstStealTick + 37 * TimeSpan.TicksPerMillisecond;
        CheckTrue(failures, ref cases, "窗口期：37ms 被算成 37（不被 TickCount 粒度抹成 0）", windowed.WindowMs() == 37);
        ForegroundStats noWindow = new ForegroundStats();
        CheckTrue(failures, ref cases, "窗口期：没被抢过时为 0", noWindow.WindowMs() == 0);

        // ⑥ 起 Edge 之前就没有前台窗口（真机：沙箱刚登录时 GetForegroundWindow()=0）
        ForegroundStats none = new ForegroundStats();
        none.Prev = 0;
        int raisesF = 0;
        bool okF = Foreground.Settle(0, delegate { return 777; },
            delegate(long h) { raisesF++; return true; }, 2, 6, null, none);
        CheckTrue(failures, ref cases, "先前台为 0：判成功（没有可还原的对象），且不去抢", okF && raisesF == 0);
        CheckTrue(failures, ref cases, "先前台为 0：不把「有新窗口」记成被抢", none.Steals == 0);

        // ⑦ Poll 的语义（等待端口文件时每 15ms 调的就是它）
        ForegroundStats pollStats = new ForegroundStats();
        pollStats.Prev = 100;
        int pollReads = 0;
        long[] pollSeq = new long[] { 555, 100 };
        long after = Foreground.Poll(100, delegate { return pollSeq[Math.Min(pollReads++, pollSeq.Length - 1)]; },
            delegate(long h) { return true; }, pollStats);
        CheckTrue(failures, ref cases, "Poll：被抢时置前后复读一次，返回复读值", after == 100 && pollReads == 2);
        CheckTrue(failures, ref cases, "Poll：Samples 记 2 次采样", pollStats.Samples == 2);

        // ⑧ 常量：采样够密、稳定轮数不只是一轮、预算远小于主桥 40s 命令线
        CheckTrue(failures, ref cases, "采样间隔 10–40ms（压得住窗口期，也不烧 CPU）",
            Foreground.PollMs >= 10 && Foreground.PollMs <= 40);
        CheckTrue(failures, ref cases, "稳定轮数 ≥ 2（真机第二波抢前台要能被接住）", Foreground.StableRounds >= 2);
        CheckTrue(failures, ref cases, "收尾预算 ≤ 5s（叠在启动 2.5s 上仍在主桥 40s 线内）",
            Foreground.SettleBudgetMs <= 5000);

        // ⑨ 起 Edge 的参数（BuildArgs）：cdp-start 现在故意不占前台，就得关掉 Chromium 的后台降频
        CdpSession probe = new CdpSession("selftest-fg");
        string normal = probe.BuildArgsForTest(0, false, false);
        CheckTrue(failures, ref cases, "参数：关掉后台定时器降频（非前台窗口的 1Hz 节流）",
            normal.IndexOf("--disable-background-timer-throttling", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "参数：关掉 renderer 后台化",
            normal.IndexOf("--disable-renderer-backgrounding", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "参数：关掉「窗口被遮住 → 降频」",
            normal.IndexOf("--disable-backgrounding-occluded-windows", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "参数：不带 --headless（像素车道要看得见的窗口）",
            normal.IndexOf("--headless", StringComparison.Ordinal) < 0);
        CheckTrue(failures, ref cases, "参数：不带 --no-sandbox（只给重试那条路）",
            normal.IndexOf("--no-sandbox", StringComparison.Ordinal) < 0);
        CheckTrue(failures, ref cases, "参数：仍然落在 about:blank（后续命令自己导航）",
            normal.EndsWith("about:blank", StringComparison.Ordinal));
        CheckTrue(failures, ref cases, "参数：端口与 profile 目录都在",
            normal.IndexOf("--remote-debugging-port=0", StringComparison.Ordinal) >= 0
            && normal.IndexOf("--user-data-dir=\"", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "参数：headless 只由参数控制",
            probe.BuildArgsForTest(0, true, false).IndexOf("--headless=new", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "参数：重试路径才带 --no-sandbox",
            probe.BuildArgsForTest(0, false, true).IndexOf("--no-sandbox", StringComparison.Ordinal) >= 0);

        // ⑩ 后端门控（0.16.0）：只有 WSB 允许 no-sandbox 重试；L2b / 未声明一律禁止
        CheckTrue(failures, ref cases, "后端门控：wsb 允许 no-sandbox 重试",
            CdpSession.ShouldRetryWithNoSandbox("wsb"));
        CheckTrue(failures, ref cases, "后端门控：isolation 不允许 no-sandbox 重试",
            !CdpSession.ShouldRetryWithNoSandbox("isolation"));
        CheckTrue(failures, ref cases, "后端门控：未声明后端（旧启动脚本）= 安全默认禁止",
            !CdpSession.ShouldRetryWithNoSandbox(""));
        CheckTrue(failures, ref cases, "后端门控：大小写宽容（WSB）",
            CdpSession.ShouldRetryWithNoSandbox("WSB"));
        CheckTrue(failures, ref cases, "后端门控：自测进程（未传 --backend）实际不允许",
            !CdpSession.AllowNoSandboxRetry);

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- 浏览器选择的自测（--selftest-browser）----------------------------------
    //
    // 「这次起哪个浏览器」= 配置 + 沙箱里有没有这个文件，两件都是纯函数能测的。真机那一半
    // （Chrome 真的能起来、CDP 真的连上）只能由沙箱验收覆盖（workbench 的 p1-browser-probe.mjs）。
    // 这里**绝不碰真实文件系统**：存在性用一个假委托注入——宿主上装着 Chrome，真查会
    // 把「回退」分支测成「命中」。

    /** 假的「文件存在」：只认点名的那几条（大小写不敏感，路径本身不分辨大小写） */
    private static Func<string, bool> OnlyExisting(params string[] paths)
    {
        string[] snapshot = paths;
        return delegate(string path)
        {
            for (int i = 0; i < snapshot.Length; i++)
            {
                if (string.Equals(snapshot[i], path, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        };
    }

    private static int RunBrowserSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        string[] edge = CdpSession.Candidates("edge");
        string[] chrome = CdpSession.Candidates("chrome");
        string[] brave = CdpSession.Candidates("brave");
        string[] chromium = CdpSession.Candidates("chromium");

        // ① 缺省 / 空 / 不认识 → Edge（与设置解析层的宽进严出同一条语义）
        BrowserChoice fallbackDefault = CdpSession.ResolveBrowser(null, OnlyExisting(edge[0]));
        CheckString(failures, ref cases, "没给 browser 字段 → Edge", "edge", fallbackDefault.Name);
        CheckTrue(failures, ref cases, "缺省时路径就是 Edge 的落点", fallbackDefault.Path == edge[0]);
        CheckTrue(failures, ref cases, "缺省不算回退", fallbackDefault.FallbackFrom == null);
        CheckString(failures, ref cases, "空串 → Edge", "edge", CdpSession.ResolveBrowser("", OnlyExisting(edge[0])).Name);
        CheckString(failures, ref cases, "不认识的名字落回 edge", "edge",
            CdpSession.ResolveBrowser("firefox", OnlyExisting(edge[0])).Name);
        CheckTrue(failures, ref cases, "不认识的名字不算回退（它不是「请求了却没找到」）",
            CdpSession.ResolveBrowser("firefox", OnlyExisting(edge[0])).FallbackFrom == null);
        CheckString(failures, ref cases, "NormalizeBrowserRequest 大小写宽容", "chrome",
            CdpSession.NormalizeBrowserRequest(" Chrome "));
        CheckString(failures, ref cases, "NormalizeBrowserRequest(\"AUTO\") 也认", "auto",
            CdpSession.NormalizeBrowserRequest("AUTO"));

        // ② 五种请求各自的落点（假的存在性检查）
        BrowserChoice c = CdpSession.ResolveBrowser("chrome", OnlyExisting(chrome[1]));
        CheckString(failures, ref cases, "chrome → Chrome", "chrome", c.Name);
        CheckTrue(failures, ref cases, "chrome 的第二条落点（Program Files (x86)）也认", c.Path == chrome[1]);
        CheckTrue(failures, ref cases, "chrome 命中时不算回退", c.FallbackFrom == null);
        BrowserChoice b = CdpSession.ResolveBrowser("brave", OnlyExisting(brave[0]));
        CheckString(failures, ref cases, "brave → Brave", "brave", b.Name);
        CheckTrue(failures, ref cases, "brave 落在 BraveSoftware 目录下",
            b.Path.IndexOf("BraveSoftware", StringComparison.Ordinal) >= 0);
        CheckString(failures, ref cases, "chromium：Application\\chrome.exe 落点", "chromium",
            CdpSession.ResolveBrowser("chromium", OnlyExisting(chromium[0])).Name);
        CheckString(failures, ref cases, "chromium：Application\\chromium.exe 落点", "chromium",
            CdpSession.ResolveBrowser("chromium", OnlyExisting(chromium[2])).Name);
        CheckString(failures, ref cases, "edge → Edge", "edge", CdpSession.ResolveBrowser("edge", OnlyExisting(edge[1])).Name);

        // ③ auto：预装的 Edge 优先（零准备成本），没有 Edge 才退到别的
        CheckString(failures, ref cases, "auto：Edge 与 Chrome 都在时选 Edge", "edge",
            CdpSession.ResolveBrowser("auto", OnlyExisting(edge[1], chrome[0])).Name);
        CheckString(failures, ref cases, "auto：只有 Chrome 时选 Chrome", "chrome",
            CdpSession.ResolveBrowser("auto", OnlyExisting(chrome[0])).Name);
        CheckTrue(failures, ref cases, "auto 不算回退（它本来没指定是谁）",
            CdpSession.ResolveBrowser("auto", OnlyExisting(chrome[0])).FallbackFrom == null);

        // ④ 请求 Chrome 但沙箱只有 Edge：回退 + 标记，绝不静默当成 Chrome 成功
        BrowserChoice fb = CdpSession.ResolveBrowser("chrome", OnlyExisting(edge[0]));
        CheckString(failures, ref cases, "请求 Chrome、沙箱只有 Edge → 实际用 Edge", "edge", fb.Name);
        CheckString(failures, ref cases, "…回执标记 browserFallbackFrom=chrome", "chrome", fb.FallbackFrom);
        CheckString(failures, ref cases, "…请求值仍是 chrome（宿主 / 模型能对照）", "chrome", fb.Requested);
        CheckTrue(failures, ref cases, "…回退也带上了 Edge 的路径", fb.Path == edge[0]);
        CheckTrue(failures, ref cases, "…回退的文案说清「默认只带 Edge」",
            fb.MissingNote != null && fb.MissingNote.IndexOf("沙箱默认只带 Edge", StringComparison.Ordinal) >= 0);

        // ⑤ 绝对路径后门（自定义路径：不做 UI，但手改 settings.json 能用）
        string custom = @"D:\tools\thorium\thorium.exe";
        BrowserChoice abs = CdpSession.ResolveBrowser(custom, OnlyExisting(custom));
        CheckTrue(failures, ref cases, "绝对路径存在 → 就用它", abs.Path == custom);
        CheckString(failures, ref cases, "…不认识的 exe 名字算 custom", "custom", abs.Name);
        CheckString(failures, ref cases, "…回显名用文件名", "thorium.exe", abs.Label);
        CheckString(failures, ref cases, "…路径指向 chrome.exe 时名字仍是 chrome", "chrome",
            CdpSession.ResolveBrowser(@"D:\browsers\chrome.exe", OnlyExisting(@"D:\browsers\chrome.exe")).Name);
        BrowserChoice absGone = CdpSession.ResolveBrowser(@"D:\nope\chrome.exe", OnlyExisting(edge[0]));
        CheckString(failures, ref cases, "绝对路径不存在 → 回退 Edge", "edge", absGone.Name);
        CheckString(failures, ref cases, "…browserFallbackFrom 就是那条路径", @"D:\nope\chrome.exe",
            absGone.FallbackFrom);

        // ⑥ 一个都没有：Path 为 null（调用方报错），文案点名试过哪些路径
        BrowserChoice gone = CdpSession.ResolveBrowser("chrome", OnlyExisting());
        CheckTrue(failures, ref cases, "全部找不到 → Path 为 null", gone.Path == null);
        CheckTrue(failures, ref cases, "…文案点名「沙箱默认只带 Edge」",
            gone.MissingNote.IndexOf("沙箱默认只带 Edge", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "…文案点名要先映射进来",
            gone.MissingNote.IndexOf("映射", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "…文案列出 Chrome 的落点",
            gone.MissingNote.IndexOf("Google\\Chrome", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "…文案也列出回退试过的 Edge 落点",
            gone.MissingNote.IndexOf("Microsoft\\Edge", StringComparison.Ordinal) >= 0);
        BrowserChoice noEdge = CdpSession.ResolveBrowser("edge", OnlyExisting());
        CheckTrue(failures, ref cases, "Edge 也没有：文案说「没有可用的浏览器」",
            noEdge.MissingNote.IndexOf("没有可用的浏览器", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "Edge 也没有：没有可回退的对象", noEdge.FallbackFrom == null);

        // ⑦ 回执字段（键名是宿主 / 模型的契约）
        JObj plain = new JObj();
        CdpSession.AppendBrowserFields(plain, fallbackDefault);
        string plainJson = plain.ToString();
        CheckTrue(failures, ref cases, "回执带 browser",
            plainJson.IndexOf("\"browser\":\"edge\"", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "回执带 browserPath",
            plainJson.IndexOf("\"browserPath\":", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "没有回退时不写 browserFallbackFrom",
            plainJson.IndexOf("browserFallbackFrom", StringComparison.Ordinal) < 0);
        JObj fell = new JObj();
        CdpSession.AppendBrowserFields(fell, fb);
        CheckTrue(failures, ref cases, "回退时回执带 browserFallbackFrom",
            fell.ToString().IndexOf("\"browserFallbackFrom\":\"chrome\"", StringComparison.Ordinal) >= 0);
        JObj never = new JObj();
        CdpSession.AppendBrowserFields(never, null);
        CheckTrue(failures, ref cases, "还没起过浏览器：不写这三个字段（老回执形状不变）",
            never.ToString() == "{}");

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        if (failures.Count > 0)
        {
            for (int i = 0; i < failures.Count; i++) Console.Error.WriteLine("FAIL " + failures[i]);
            return 1;
        }
        return 0;
    }

    // ---- 浏览器错误页判定的自测（--selftest-cdp）----------------------------------
    //
    // 2026-10-25 真机：沙箱离线时每条 sandbox_navigate 都回 ok:true + 「可能还在渲染」，
    // 而正文是「你似乎未连接到 Internet」。对模型是假成功——它会接着去 operate 一个错误页，
    // 而且每次白等满 20 秒。错误页的判定与原因码都是纯函数，在宿主上就能测；
    // 真机才能验的部分（导航真落在 chrome-error:// 上）交给验收。

    private static int RunCdpSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // 真机回执里的最终 URL（Edge 154）
        CheckTrue(failures, ref cases, "chrome-error://chromewebdata/ 命中",
            CdpSession.IsNavErrorPage("chrome-error://chromewebdata/", null));
        CheckTrue(failures, ref cases, "新标签时的 chrome-error:// 也命中",
            CdpSession.IsNavErrorPage("chrome-error://", ""));
        CheckTrue(failures, ref cases, "大小写 / 首尾空白不影响",
            CdpSession.IsNavErrorPage("  CHROME-ERROR://chromewebdata/\r\n", null));
        CheckTrue(failures, ref cases, "正常页面不命中（URL）",
            !CdpSession.IsNavErrorPage("https://example.com/", null));
        CheckTrue(failures, ref cases, "正常页面不命中（正文里只有普通 error 字样）",
            !CdpSession.IsNavErrorPage("https://example.com/", "Server error: try again later (500)"));
        CheckTrue(failures, ref cases, "about:blank / data: / file: 不命中",
            !CdpSession.IsNavErrorPage("about:blank", "")
            && !CdpSession.IsNavErrorPage("data:text/html,<h1>hi</h1>", "hi")
            && !CdpSession.IsNavErrorPage("file:///C:/orbita-out/upload/a.html", "hello"));

        // 正文里的原因码（离线错误页的正文形状，三站点实测）
        string offline = "你似乎未连接到 Internet\r\n\r\nERR_INTERNET_DISCONNECTED\r\n\r\n请检查你的网络连接";
        CheckTrue(failures, ref cases, "正文里的 ERR_ 命中", CdpSession.IsNavErrorPage(null, offline));
        CheckString(failures, ref cases, "抓到 ERR_INTERNET_DISCONNECTED", "ERR_INTERNET_DISCONNECTED",
            CdpSession.NavErrorCode(offline));
        CheckString(failures, ref cases, "net::ERR_NAME_NOT_RESOLVED 只献出码", "ERR_NAME_NOT_RESOLVED",
            CdpSession.NavErrorCode("net::ERR_NAME_NOT_RESOLVED"));
        CheckString(failures, ref cases, "正文里有多个码时取第一个", "ERR_HTTP_RESPONSE_CODE_FAILURE",
            CdpSession.NavErrorCode("ERR_HTTP_RESPONSE_CODE_FAILURE\nERR_SSL_VERSION_OR_CIPHER_MISMATCH"));
        CheckString(failures, ref cases, "大写字母开头的 ERR_ 不是码（NETERR_FOO）", null,
            CdpSession.NavErrorCode("NETERR_FOO"));
        CheckString(failures, ref cases, "孤零零的 ERR_ 不是码", null, CdpSession.NavErrorCode("错误光 ERR_ 没有码"));
        CheckString(failures, ref cases, "没有原因码时回 null", null,
            CdpSession.NavErrorCode("你似乎未连接到 Internet"));
        CheckString(failures, ref cases, "null 正文不会崩", null, CdpSession.NavErrorCode(null));

        // 人话：带原因、带下一步、不带内部串
        string withCode = CdpSession.NavErrorMessage("ERR_INTERNET_DISCONNECTED");
        CheckTrue(failures, ref cases, "有码：报出原因", withCode.IndexOf("ERR_INTERNET_DISCONNECTED", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "有码：不是「没有拿到内容」",
            withCode.IndexOf("没有拿到内容", StringComparison.Ordinal) < 0);
        string noCode = CdpSession.NavErrorMessage(null);
        CheckTrue(failures, ref cases, "无码：说清没拿到内容", noCode.IndexOf("页面加载失败（没有拿到内容）", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "文案带下一步（换一个地址）",
            withCode.IndexOf("换一个", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "文案带降级工具（computer_screenshot / computer_click）",
            withCode.IndexOf("computer_screenshot", StringComparison.Ordinal) >= 0
            && withCode.IndexOf("computer_click", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "文案不把 chromewebdata 这种内部串甩给模型",
            withCode.IndexOf("chromewebdata", StringComparison.Ordinal) < 0
            && noCode.IndexOf("chromewebdata", StringComparison.Ordinal) < 0);

        // 连接超时也是同一句人话的前半句（不回「CDP 命令超时（Page.navigate，…）」）
        string timeoutText = CdpSession.NavErrorMessage("连接超时（20000ms 内没有回执）");
        CheckTrue(failures, ref cases, "超时：说成「页面没有加载：连接超时」",
            timeoutText.StartsWith("页面没有加载：连接超时", StringComparison.Ordinal));
        CheckTrue(failures, ref cases, "超时文案里没有 CDP 内部措辞",
            timeoutText.IndexOf("Page.navigate", StringComparison.Ordinal) < 0
            && timeoutText.IndexOf("CDP 命令超时", StringComparison.Ordinal) < 0);
        CheckTrue(failures, ref cases, "人话不会撑成一屏（< 400 字符）",
            withCode.Length < 400 && timeoutText.Length < 400);

        // 超时异常的识别（Nav 靠它把内部措辞换成上面那句人话）
        CheckTrue(failures, ref cases, "CDP 命令超时命中",
            CdpSession.IsCdpTimeoutMessage("CDP 命令超时（Page.navigate，20000ms 内没有回执）"));
        CheckTrue(failures, ref cases, "CDP 发送超时也命中", CdpSession.IsCdpTimeoutMessage("CDP 发送超时（Page.navigate）"));
        CheckTrue(failures, ref cases, "页面脚本报错不算超时",
            !CdpSession.IsCdpTimeoutMessage("页面里的脚本报错：Cannot read properties of null"));
        CheckTrue(failures, ref cases, "「Edge 没有在运行」不算超时",
            !CdpSession.IsCdpTimeoutMessage("沙箱里的 Edge 没有在运行（或已经退出）"));
        CheckTrue(failures, ref cases, "null 不算超时", !CdpSession.IsCdpTimeoutMessage(null));

        // 失效 session 的识别（真机 2026-10-25：上一条导航超时后，紧接着的下一条必撞它）
        string staleReply = "{\"id\":7,\"error\":{\"code\":-32001,\"message\":\"Session with given id not found.\"}}";
        CheckTrue(failures, ref cases, "Session with given id not found 命中", CdpSession.IsStaleSessionError(staleReply));
        CheckTrue(failures, ref cases, "No target with given id 命中",
            CdpSession.IsStaleSessionError("{\"error\":{\"message\":\"No target with given id found\"}}"));
        CheckTrue(failures, ref cases, "正常回执不算失效",
            !CdpSession.IsStaleSessionError("{\"id\":7,\"result\":{\"frameId\":\"A1\"}}"));
        CheckTrue(failures, ref cases, "navigation 失败的普通错误不算失效",
            !CdpSession.IsStaleSessionError("{\"error\":{\"message\":\"net::ERR_NAME_NOT_RESOLVED\"}}"));
        CheckTrue(failures, ref cases, "null 不算失效", !CdpSession.IsStaleSessionError(null));

        // 错误文案里的 URL 截断（data: URL 真机把一句错误撑成一屏）
        string longData = "data:text/html;charset=utf-8;base64," + new string('A', 500);
        string shorted = CdpSession.ShortUrl(longData, 80);
        CheckTrue(failures, ref cases, "长 URL 截到 80 + …", shorted.Length == 81 && shorted.EndsWith("…", StringComparison.Ordinal));
        CheckString(failures, ref cases, "短 URL 原样保留", "https://example.com/", CdpSession.ShortUrl("https://example.com/", 80));
        CheckString(failures, ref cases, "刚好 80 不截", new string('a', 80), CdpSession.ShortUrl(new string('a', 80), 80));
        CheckString(failures, ref cases, "null URL 回空串", "", CdpSession.ShortUrl(null, 80));

        // 取正文的脚本不能退化成只读 body.innerText：真机就是这样漏掉 ERR_NAME_NOT_RESOLVED 的
        string dumpJs = CdpSession.ErrorPageDumpScriptForTest;
        CheckTrue(failures, ref cases, "取正文覆盖 body.innerText / textContent", 
            dumpJs.IndexOf("innerText", StringComparison.Ordinal) >= 0
            && dumpJs.IndexOf("textContent", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "取正文覆盖 #main-message / shadow root / outerHTML",
            dumpJs.IndexOf("main-message", StringComparison.Ordinal) >= 0
            && dumpJs.IndexOf("shadowRoot", StringComparison.Ordinal) >= 0
            && dumpJs.IndexOf("outerHTML", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "每路来源都记了字符数（日志要靠它区分「空」与「没码」）",
            dumpJs.IndexOf("s.length", StringComparison.Ordinal) >= 0);

        // 原因码的第二张牌：Page.navigate 的 errorText（真机错误页 DOM 取不到任何文本时靠它）
        CheckString(failures, ref cases, "正文空时用 Page.navigate 的 errorText", "ERR_NAME_NOT_RESOLVED",
            CdpSession.NavErrorReason("", "net::ERR_NAME_NOT_RESOLVED"));
        CheckString(failures, ref cases, "正文里的码优先（比 errorText 更具体）", "ERR_HTTP_RESPONSE_CODE_FAILURE",
            CdpSession.NavErrorReason("ERR_HTTP_RESPONSE_CODE_FAILURE", "net::ERR_FAILED"));
        CheckString(failures, ref cases, "两张牌都没有时回 null", null,
            CdpSession.NavErrorReason("[body.innerText=0]", null));
        CheckString(failures, ref cases, "errorText 是空串时不编造码", null, CdpSession.NavErrorReason("", ""));

        // ── 密码框拒绝（P0-1）：JS 判定必须在 clear 之前、两条属性都看 ─────────
        string passwordGate = CdpSession.PasswordGateJs();
        CheckTrue(failures, ref cases, "密码闸门包含 type=password",
            passwordGate.IndexOf("t==='password'", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "密码闸门包含 autocomplete 含 password",
            passwordGate.IndexOf("ac.indexOf('password')", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "密码闸门先于清空执行（返回 PASSWORD 时不碰 value）",
            passwordGate.IndexOf("return 'PASSWORD'", StringComparison.Ordinal) >= 0);

        // ── cdp-value（P0-4）：value 读取的控件判定（纯函数，不启 Edge）──────────────
        // 密码门必须在读 value 之前：type=password 或 autocomplete 含 password 都拒绝。
        CheckTrue(failures, ref cases, "cdp-value：input/text 可读",
            CdpSession.ValueGateFor("input", "text", "") == CdpSession.ValueGateKind.Ok);
        CheckTrue(failures, ref cases, "cdp-value：textarea / select 可读",
            CdpSession.ValueGateFor("textarea", "", "") == CdpSession.ValueGateKind.Ok
            && CdpSession.ValueGateFor("select", "", "") == CdpSession.ValueGateKind.Ok);
        CheckTrue(failures, ref cases, "cdp-value：input[type=password] 拒绝",
            CdpSession.ValueGateFor("input", "password", "") == CdpSession.ValueGateKind.Password);
        CheckTrue(failures, ref cases, "cdp-value：autocomplete 含 password 也拒绝",
            CdpSession.ValueGateFor("input", "text", "current-password") == CdpSession.ValueGateKind.Password);
        CheckTrue(failures, ref cases, "cdp-value：div / contenteditable 不是可读值控件",
            CdpSession.ValueGateFor("div", "", "") == CdpSession.ValueGateKind.NotValue);
        CheckTrue(failures, ref cases, "cdp-value：file 的假路径不算值",
            CdpSession.ValueGateFor("input", "file", "") == CdpSession.ValueGateKind.NotValue);

        // ── 连接层自愈：挑 target 的规则（2026-10-25 真机三次故障形态的根因之一）──────────
        // `'Page.navigate' wasn't found` = 会话被挂到了没有 Page 域的 target 上；
        // 而挂回一个卡死的标签页，会把 Page.enable 拖到 8s 超时（下一条命令又白失败一次）。
        List<TargetInfo> pages = new List<TargetInfo>();
        pages.Add(MakeTarget("A", "page", "https://example.com/"));
        pages.Add(MakeTarget("B", "page", "https://other.example/"));
        CheckString(failures, ref cases, "挑 target：已知 target 还是 page 就回它（不换模型的标签页）", "B",
            CdpSession.ChooseTargetId(pages, "B", ""));
        CheckString(failures, ref cases, "挑 target：已知 target 不在了，取第一个 page", "A",
            CdpSession.ChooseTargetId(pages, "GONE", ""));
        CheckString(failures, ref cases, "挑 target：已知 target 可疑就跳过它", "A",
            CdpSession.ChooseTargetId(pages, "B", "B"));
        CheckString(failures, ref cases, "挑 target：没有已知 target 时取第一个", "A",
            CdpSession.ChooseTargetId(pages, "", ""));
        CheckString(failures, ref cases, "挑 target：已知 target 可疑时改用另一个", "B",
            CdpSession.ChooseTargetId(pages, "A", "A"));
        List<TargetInfo> allSuspect = new List<TargetInfo>();
        allSuspect.Add(MakeTarget("A", "page", "https://example.com/"));
        CheckString(failures, ref cases, "挑 target：全部可疑时回 null（调用方去新建标签页）", null,
            CdpSession.ChooseTargetId(allSuspect, "A", "A"));

        List<TargetInfo> mixed = new List<TargetInfo>();
        mixed.Add(MakeTarget("SW", "service_worker", "https://example.com/sw.js"));
        mixed.Add(MakeTarget("TAB", "tab", "https://example.com/"));
        mixed.Add(MakeTarget("ERR", "page", "chrome-error://chromewebdata/"));
        mixed.Add(MakeTarget("P", "page", "https://example.com/"));
        CheckString(failures, ref cases, "挑 target：非 page target 一律不挑（'Page.navigate' wasn't found 的来源）", "P",
            CdpSession.ChooseTargetId(mixed, "", ""));
        CheckString(failures, ref cases, "挑 target：已知 target 是错误页也不挑（第二轮真机：错误页上继续没意义）", "P",
            CdpSession.ChooseTargetId(mixed, "ERR", ""));
        CheckString(failures, ref cases, "挑 target：刚超时的 target 即使还是已知 target 也剔掉（坏连两条的根因）", "B",
            CdpSession.ChooseTargetId(pages, "A", "A"));
        CheckString(failures, ref cases, "挑 target：已知 target 不可用时，错误页不当备选", "P",
            CdpSession.ChooseTargetId(mixed, "GONE", ""));
        List<TargetInfo> onlyError = new List<TargetInfo>();
        onlyError.Add(MakeTarget("ERR", "page", "chrome-error://chromewebdata/"));
        CheckString(failures, ref cases, "挑 target：只有错误页时回 null", null,
            CdpSession.ChooseTargetId(onlyError, "", ""));
        CheckString(failures, ref cases, "挑 target：一个 target 都没有时回 null", null,
            CdpSession.ChooseTargetId(new List<TargetInfo>(), "", ""));
        CheckTrue(failures, ref cases, "错误页地址：chrome-error 命中",
            CdpSession.IsBrowserErrorPageUrl("chrome-error://chromewebdata/"));
        CheckTrue(failures, ref cases, "错误页地址：大小写不敏感",
            CdpSession.IsBrowserErrorPageUrl("  CHROME-ERROR://chromewebdata/"));
        CheckTrue(failures, ref cases, "错误页地址：edge-error 也算",
            CdpSession.IsBrowserErrorPageUrl("edge-error://chromewebdata/"));
        CheckTrue(failures, ref cases, "错误页地址：普通页面不算",
            !CdpSession.IsBrowserErrorPageUrl("https://example.com/")
            && !CdpSession.IsBrowserErrorPageUrl("about:blank")
            && !CdpSession.IsBrowserErrorPageUrl(null));

        // ── 连接层自愈：哪些失败可以重发（安全边界比「重试三次」重要得多）──────────────
        string methodNotFound = "{\"id\":9,\"error\":{\"code\":-32601,\"message\":\"'Page.navigate' wasn't found\"}}";
        CheckTrue(failures, ref cases, "可重发：'Page.navigate' wasn't found（会话挂错了 target）",
            CdpSession.IsRetryableChannelReply(methodNotFound));
        CheckTrue(failures, ref cases, "可重发：Runtime.evaluate 的 wasn't found 也一样（没执行过）",
            CdpSession.IsRetryableChannelReply("{\"error\":{\"message\":\"'Runtime.evaluate' wasn't found\"}}"));
        CheckTrue(failures, ref cases, "可重发：Session not found",
            CdpSession.IsRetryableChannelReply(staleReply));
        CheckTrue(failures, ref cases, "可重发：Target closed",
            CdpSession.IsRetryableChannelReply("{\"error\":{\"message\":\"Target closed.\"}}"));
        CheckTrue(failures, ref cases, "可重发：Not attached to an active page",
            CdpSession.IsRetryableChannelReply("{\"error\":{\"message\":\"Not attached to an active page\"}}"));
        CheckTrue(failures, ref cases, "不重发：真实导航结果 net::ERR_NAME_NOT_RESOLVED",
            !CdpSession.IsRetryableChannelReply("{\"error\":{\"code\":-32000,\"message\":\"net::ERR_NAME_NOT_RESOLVED\"}}"));
        CheckTrue(failures, ref cases, "不重发：真实导航结果 net::ERR_FAILED",
            !CdpSession.IsRetryableChannelReply("{\"error\":{\"message\":\"net::ERR_FAILED\"}}"));
        CheckTrue(failures, ref cases, "不重发：Invalid URL（真的没打开这一页）",
            !CdpSession.IsRetryableChannelReply("{\"error\":{\"message\":\"Cannot navigate to invalid URL\"}}"));
        CheckTrue(failures, ref cases, "不重发：正常回执",
            !CdpSession.IsRetryableChannelReply("{\"id\":7,\"result\":{\"frameId\":\"A1\"}}"));
        CheckTrue(failures, ref cases, "不重发：null 回执", !CdpSession.IsRetryableChannelReply(null));

        CheckTrue(failures, ref cases, "连接层异常：CDP 命令超时",
            CdpSession.IsChannelFailure("CDP 命令超时（Page.enable，8000ms 内没有回执）"));
        CheckTrue(failures, ref cases, "连接层异常：CDP 发送失败",
            CdpSession.IsChannelFailure("CDP 发送失败（Page.navigate）：底层连接已关闭"));
        CheckTrue(failures, ref cases, "连接层异常：CDP 连接已断开",
            CdpSession.IsChannelFailure("CDP 连接已断开"));
        CheckTrue(failures, ref cases, "非连接层：调试端口连不上（OpenSocket 自己已重试 8s）",
            !CdpSession.IsChannelFailure("沙箱里的 Edge 调试端口 49719 连不上（Unable to connect to the remote server）"));
        CheckTrue(failures, ref cases, "非连接层：Edge 没有在运行（那是宿主的缓存自愈信号）",
            !CdpSession.IsChannelFailure("沙箱里的 Edge 没有在运行（或已经退出）"));
        CheckTrue(failures, ref cases, "非连接层：页面脚本报错",
            !CdpSession.IsChannelFailure("页面里的脚本报错：Cannot read properties of null"));
        CheckTrue(failures, ref cases, "非连接层：null", !CdpSession.IsChannelFailure(null));

        CheckTrue(failures, ref cases, "可重发方法：Page.enable", CdpSession.IsRetryableMethod("Page.enable"));
        CheckTrue(failures, ref cases, "不重发：Page.navigate（导航超时 = 判死重启，不是重发）",
            !CdpSession.IsRetryableMethod("Page.navigate"));
        CheckTrue(failures, ref cases, "可重发方法：Target.attachToTarget", CdpSession.IsRetryableMethod("Target.attachToTarget"));
        CheckTrue(failures, ref cases, "不可重发：Input.insertText（会打两遍）",
            !CdpSession.IsRetryableMethod("Input.insertText"));
        CheckTrue(failures, ref cases, "不可重发：Input.dispatchMouseEvent（会点两下）",
            !CdpSession.IsRetryableMethod("Input.dispatchMouseEvent"));
        CheckTrue(failures, ref cases, "不可重发：Runtime.evaluate（脚本可能有副作用）",
            !CdpSession.IsRetryableMethod("Runtime.evaluate"));
        CheckTrue(failures, ref cases, "不可重发：DOM.setFileInputFiles",
            !CdpSession.IsRetryableMethod("DOM.setFileInputFiles"));
        CheckTrue(failures, ref cases, "不可重发：null", !CdpSession.IsRetryableMethod(null));

        CheckTrue(failures, ref cases, "结构性错误：wasn't found",
            CdpSession.IsStructuralChannelError("'Page.navigate' wasn't found"));
        CheckTrue(failures, ref cases, "结构性错误：Session not found",
            CdpSession.IsStructuralChannelError("Session with given id not found."));
        CheckTrue(failures, ref cases, "不是结构性错误：普通超时",
            !CdpSession.IsStructuralChannelError("CDP 命令超时（Page.enable，8000ms 内没有回执）"));

        // ── D11：pending dialog 只挡当前 session 的页面命令，绝不吞 Target.attachedToTarget ──
        CheckTrue(failures, ref cases, "pending dialog：手动模式挡住当前 session 的页面命令",
            CdpSession.DialogBlocksSession(true, false, true, "S1", "S1"));
        CheckTrue(failures, ref cases, "pending dialog：自动模式不算 pending（已被处理）",
            !CdpSession.DialogBlocksSession(true, true, true, "S1", "S1"));
        CheckTrue(failures, ref cases, "pending dialog：browser 级命令（session 空）永不挡",
            !CdpSession.DialogBlocksSession(true, false, true, "S1", "")
            && !CdpSession.DialogBlocksSession(true, false, true, "S1", null));
        CheckTrue(failures, ref cases, "pending dialog：挡别的 session 不影响各自页面",
            !CdpSession.DialogBlocksSession(true, false, true, "S1", "S2"));
        CheckTrue(failures, ref cases, "pending dialog：没有对话框时不挡",
            !CdpSession.DialogBlocksSession(false, false, true, "", "S1"));
        CheckTrue(failures, ref cases, "dialog 阻塞方法：Runtime.evaluate / Input / Page.navigate 挡",
            CdpSession.IsDialogBlockedMethod("Runtime.evaluate")
            && CdpSession.IsDialogBlockedMethod("Input.dispatchMouseEvent")
            && CdpSession.IsDialogBlockedMethod("Page.navigate"));
        CheckTrue(failures, ref cases, "dialog 阻塞方法：Page.enable / bringToFront / handleJavaScriptDialog 放行",
            !CdpSession.IsDialogBlockedMethod("Page.enable")
            && !CdpSession.IsDialogBlockedMethod("Page.bringToFront")
            && !CdpSession.IsDialogBlockedMethod("Page.handleJavaScriptDialog"));
        CheckTrue(failures, ref cases, "dialog 阻塞方法：Target.* / Browser.* 放行（attachToTarget 不能再被短路）",
            !CdpSession.IsDialogBlockedMethod("Target.attachToTarget")
            && !CdpSession.IsDialogBlockedMethod("Target.getTargets")
            && !CdpSession.IsDialogBlockedMethod("Browser.getVersion"));

        // 预算与 worker 的杀线：34s 预算 + 6s 收尾 < 40s 杀线（一个在 Cdp.cs，一个在 WorkerHost.cs）
        CheckTrue(failures, ref cases, "连接层预算 + 收尾余量不越过 worker 的 40s 杀线",
            CdpSession.ChannelBudgetMsForTest + 6000 <= 40000);
        // 导航超时那一轮的预算：12s（navigate 等回执）+ 18s（重启 + attach + 验过）< 40s
        CheckTrue(failures, ref cases, "导航超时 + 判死重启装得进 worker 的 40s 杀线",
            CdpSession.PageNavigateTimeoutMsForTest + CdpSession.RestartRoomMsForTest <= 40000);

        // ── PR5：键名映射 / PDF 文件名闸门（纯函数，不启 Edge）──────────────────
        string k, c;
        int vk;
        CdpSession.MapKey("enter", out k, out c, out vk);
        CheckTrue(failures, ref cases, "MapKey: Enter → key/code/vk 都对",
            k == "Enter" && c == "Enter" && vk == 13);
        CdpSession.MapKey("arrowdown", out k, out c, out vk);
        CheckTrue(failures, ref cases, "MapKey: ArrowDown", k == "ArrowDown" && vk == 40);
        CdpSession.MapKey("f5", out k, out c, out vk);
        CheckTrue(failures, ref cases, "MapKey: F5", k == "F5" && vk == 116);
        CdpSession.MapKey("a", out k, out c, out vk);
        CheckTrue(failures, ref cases, "MapKey: 字母 a → KeyA", k == "a" && c == "KeyA" && vk == 'A');
        CdpSession.MapKey("1", out k, out c, out vk);
        CheckTrue(failures, ref cases, "MapKey: 数字 1 → Digit1", k == "1" && c == "Digit1" && vk == '1');
        CheckTrue(failures, ref cases, "CheckPdfName: 缺省补 .pdf", CdpSession.CheckPdfName(null) != null
            && CdpSession.CheckPdfName(null).EndsWith(".pdf", StringComparison.Ordinal));
        CheckTrue(failures, ref cases, "CheckPdfName: 不带扩展名自动补", CdpSession.CheckPdfName("report") == "report.pdf");
        CheckTrue(failures, ref cases, "CheckPdfName: 路径分隔符拒", CdpSession.CheckPdfName(@"a\b.pdf") == null
            && CdpSession.CheckPdfName("a/b.pdf") == null);
        CheckTrue(failures, ref cases, "CheckPdfName: .. 拒", CdpSession.CheckPdfName("..evil.pdf") == null);
        CheckTrue(failures, ref cases, "CheckPdfName: 保留字符拒", CdpSession.CheckPdfName("a:b.pdf") == null);

        // ── 导航分段计量（2026-10-25 真机：warm 导航总 2649ms，worker 回执自报 ms=343）────────
        // 分段日志的规矩：任一段 ≥ 200ms 或整条 ≥ 500ms 才打一行。快导航不能刷日志，
        // 慢导航必须把「哪一段慢」写进 worker.log——这几条钉的是阈值与文本。
        CdpSession.NavTiming fast = new CdpSession.NavTiming();
        fast.NavigateMs = 8;
        fast.ReadyMs = 110;
        fast.FirstSleepMs = 100;
        fast.RecordReadyRound(2, 4);
        fast.ReadySleepMs = 60;
        fast.ResultMs = 3;
        CheckTrue(failures, ref cases, "分段日志：快导航（每段 < 200ms、整条 < 500ms）一行都不打",
            !CdpSession.NavTraceNeeded(fast, 121));
        CdpSession.NavTiming slowReady = new CdpSession.NavTiming();
        slowReady.NavigateMs = 8;
        slowReady.ReadyMs = 2410;
        slowReady.FirstSleepMs = 300;
        slowReady.RecordReadyRound(5, 12);
        slowReady.ReadySleepMs = 1500;
        slowReady.ResultMs = 3;
        CheckTrue(failures, ref cases, "分段日志：某一段 ≥ 200ms 就打（等就绪 2410ms）",
            CdpSession.NavTraceNeeded(slowReady, 2445));
        CdpSession.NavTiming spread = new CdpSession.NavTiming();
        spread.NavigateMs = 150;
        spread.ReadyMs = 150;
        spread.ResultMs = 150;
        CheckTrue(failures, ref cases, "分段日志：每段都 < 200ms 但整条 ≥ 500ms 也打",
            CdpSession.NavTraceNeeded(spread, 600));
        CheckTrue(failures, ref cases, "分段日志：timing 为 null 时不打（不崩）",
            !CdpSession.NavTraceNeeded(null, 9999));
        string slowLine = CdpSession.FormatNavSegmentLine("cdp-nav", slowReady, 2445);
        CheckTrue(failures, ref cases, "分段日志：三个分段都写出来（navigate / 等就绪 / 取回执）",
            slowLine.StartsWith("cdp-nav 分段：", StringComparison.Ordinal)
            && slowLine.IndexOf("Page.navigate 回执 8ms", StringComparison.Ordinal) >= 0
            && slowLine.IndexOf("等就绪 2410ms", StringComparison.Ordinal) >= 0
            && slowLine.IndexOf("取 url/title 3ms", StringComparison.Ordinal) >= 0
            && slowLine.EndsWith("= 2445ms", StringComparison.Ordinal));
        CheckTrue(failures, ref cases, "分段日志：等就绪带首睡 / 轮数 / eval / sleep（能分清是固定睡眠还是轮询）",
            slowLine.IndexOf("首睡 300ms", StringComparison.Ordinal) >= 0
            && slowLine.IndexOf("5 轮", StringComparison.Ordinal) >= 0
            && slowLine.IndexOf("eval 12ms", StringComparison.Ordinal) >= 0
            && slowLine.IndexOf("sleep 1500ms", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "分段日志：没走过的分段（错误页窗口）不写出来",
            slowLine.IndexOf("错误页正文窗口", StringComparison.Ordinal) < 0);
        CdpSession.NavTiming failedNav = new CdpSession.NavTiming();
        failedNav.NavigateMs = 10;
        failedNav.ReadyMs = 320;
        failedNav.RecordErrorDump(7, 2010);
        failedNav.ResultMs = 4;
        string failedLine = CdpSession.FormatNavSegmentLine("cdp-nav", failedNav, 2350);
        CheckTrue(failures, ref cases, "分段日志：错误页那段单独出来（2s 正文窗口是排查重点）",
            failedLine.IndexOf("错误页正文窗口 2010ms（7 轮）", StringComparison.Ordinal) >= 0);

        // ── 等就绪的节奏（2026-10-25：warm 导航 343ms 几乎全是固定 sleep）───────────────
        // 前几轮密、之后 400ms 封顶；总预算仍是 timeoutMs，慢站点一秒不少。
        int[] expectedPolls = new int[] { 40, 60, 100, 150, 250, 400, 400, 400 };
        bool sequenceOk = true;
        for (int i = 0; i < expectedPolls.Length; i++)
        {
            if (CdpSession.ReadyPollIntervalMs(i) != expectedPolls[i]) sequenceOk = false;
        }
        CheckTrue(failures, ref cases, "等就绪间隔：40 / 60 / 100 / 150 / 250 之后 400ms 封顶", sequenceOk);
        bool monotone = true;
        for (int i = 1; i < 200; i++)
        {
            if (CdpSession.ReadyPollIntervalMs(i) < CdpSession.ReadyPollIntervalMs(i - 1)) monotone = false;
            if (CdpSession.ReadyPollIntervalMs(i) > 400) monotone = false;
        }
        CheckTrue(failures, ref cases, "等就绪间隔：单调不减且永不超过 400ms（不会越等越稀导致漏掉已就绪）", monotone);
        // 已经好了的页面（真机 warm 情形：一直就绪）必须在 ~200ms 内被看见：首睡 100 + 前两轮间隔
        CheckTrue(failures, ref cases, "等就绪：首探 100ms 内就到位（页面已经好了就不该再等一轮 300ms）",
            CdpSession.FirstReadySleepMsFor("https://example.com/", "about:blank") <= 100);
        CheckTrue(failures, ref cases, "等就绪：慢站点仍有 20s 预算（20s 内能排到很多轮，不是只探 8 次）",
            SumPollBudget(20000) >= 40);

        // 首睡分档：同 URL 重新加载 / 历史前进后退没有 URL 兜底，必须留 300ms
        CheckTrue(failures, ref cases, "首睡：back/forward（expected=null）仍是 300ms",
            CdpSession.FirstReadySleepMsFor(null, "https://example.com/") == 300);
        CheckTrue(failures, ref cases, "首睡：目标是另一个 URL 时 100ms",
            CdpSession.FirstReadySleepMsFor("https://b.example/", "https://a.example/") == 100);
        CheckTrue(failures, ref cases, "首睡：重新加载同一个 URL 时仍要 300ms（旧页面也是 complete + 同一个 URL）",
            CdpSession.FirstReadySleepMsFor("https://a.example/page", "https://a.example/page") == 300
            && CdpSession.FirstReadySleepMsFor("https://a.example/page/", "https://a.example/page") == 300);
        CheckTrue(failures, ref cases, "首睡：读不到当前 URL 时走快档（不崩）",
            CdpSession.FirstReadySleepMsFor("https://a.example/", null) == 100
            && CdpSession.FirstReadySleepMsFor("https://a.example/", "") == 100);

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    /** 自测用：一段预算里能排进多少轮轮询（间隔序列对得上 CdpSession.ReadyPollIntervalMs） */
    private static int SumPollBudget(int budgetMs)
    {
        int rounds = 0;
        int spent = 0;
        while (spent < budgetMs)
        {
            spent += CdpSession.ReadyPollIntervalMs(rounds);
            rounds++;
            if (rounds > 1000) break;
        }
        return rounds;
    }

    /** --align-every 的值：整数且 ≥ 1。生产 .wsb 不带它，默认仍是 AlignEveryPollsDefault */
    internal static bool TryParseAlignEvery(string raw, out int every)
    {
        every = 0;
        if (raw == null || !int.TryParse(raw, out every)) return false;
        if (every < 1)
        {
            every = 0;
            return false;
        }
        return true;
    }

    // ---- 耗时计量的自测（--selftest-metrics）-----------------------------------------
    //
    // 计量这一刀的产出就是「能读的数字」，所以它自己的口径必须先被钉住：阈值判断、传播的
    // 可信性判定（mtime 缺失 / 时基差 / 超窗口）、一行日志的算术，以及最要紧的一条——
    // PollOnce 真跑一次时那行日志真的落出来、传播真的按 mtime 算。前几条是纯函数；最后一条在
    // 临时目录里跑真实链路（一条 ping：不碰桌面、不起 Edge、不起子进程）。
    // 可信度只在宿主文件系统上验过（NTFS 临时目录）；映射目录的时间戳行为只能真机看日志——
    // 所以「传播未知：…」也是一条合法输出，而不是失败。

    private static int RunMetricsSelfTest()
    {
        List<string> failures = new List<string>();
        int cases = 0;

        // 阈值：500ms 就是打印线
        CheckBool(failures, ref cases, "499ms 不打", false, HopNeedsLog(500, new long[] { 499 }));
        CheckBool(failures, ref cases, "到线 500ms 就打", true, HopNeedsLog(500, new long[] { 500 }));
        CheckBool(failures, ref cases, "任一段到线就打", true, HopNeedsLog(500, new long[] { 0, 0, 501, 0 }));
        CheckBool(failures, ref cases, "全段都小就不打", false, HopNeedsLog(500, new long[] { 0, 499, 12, 3 }));
        CheckBool(failures, ref cases, "未知段（-1）不算超阈值", false, HopNeedsLog(500, new long[] { -1, 0 }));

        // 传播（mtime 法）的四种可信性
        DateTime now = new DateTime(2026, 10, 25, 5, 0, 0, DateTimeKind.Utc);
        string note;
        CheckNumber(failures, ref cases, "mtime 落后 2500ms → 传播 2500ms", "2500",
            PropagateFromMtime(now.AddMilliseconds(-2500), now, out note).ToString());
        CheckString(failures, ref cases, "可信时注明用的是 mtime 法", "mtime 法", note);
        CheckNumber(failures, ref cases, "mtime 缺失（1601）→ 未知", "-1",
            PropagateFromMtime(new DateTime(1601, 1, 1, 0, 0, 0, DateTimeKind.Utc), now, out note).ToString());
        CheckTrue(failures, ref cases, "mtime 缺失的 note 说清是 mtime 缺失",
            note.IndexOf("mtime 缺失", StringComparison.Ordinal) >= 0);
        CheckNumber(failures, ref cases, "mtime 晚于本地时钟（时基不一致）→ 未知", "-1",
            PropagateFromMtime(now.AddMilliseconds(3000), now, out note).ToString());
        CheckTrue(failures, ref cases, "时基差的 note 点明时基差",
            note.IndexOf("时基差", StringComparison.Ordinal) >= 0);
        CheckNumber(failures, ref cases, "差 200s（超可信窗口）→ 未知", "-1",
            PropagateFromMtime(now.AddMilliseconds(-200000), now, out note).ToString());
        CheckTrue(failures, ref cases, "超窗口的 note 点明可信窗口",
            note.IndexOf("可信窗口", StringComparison.Ordinal) >= 0);
        CheckNumber(failures, ref cases, "差 119s（窗口内最大的可信值）→ 119000", "119000",
            PropagateFromMtime(now.AddMilliseconds(-119000), now, out note).ToString());

        // 一行日志的算术：传播可信时 总 = 传播 + 读 + 执行 + 落盘（轮询等待不在总和里）
        HopReport r = new HopReport();
        r.Command = "cmd-000007";
        r.PropagateMs = 8100;
        r.PropagateNote = "mtime 法";
        r.PollWaitMs = 6400;
        r.ProbeMs = 310;
        r.MtimeQueryMs = 12;
        r.ReadMs = 12;
        r.ExecuteMs = 120;
        r.PersistMs = 700;
        string line = FormatHopLine(r);
        CheckTrue(failures, ref cases, "可信传播：总 = 传播 + 读 + 执行 + 落盘（8100+12+120+700 = 8932）",
            line.IndexOf("总 8932ms", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "可信传播：四段都在同一行里",
            line.IndexOf("传播 8100ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("读请求 12ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("执行 120ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("回执落盘 700ms", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "轮询等待作为细分出现，并注明已含在传播里",
            line.IndexOf("看见前等上一轮循环 6400ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("不计入总", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "直探 / mtime 查询 / 来源都带上（才分得清卡在哪一步）",
            line.IndexOf("File.Exists 310ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("mtime 查询 12ms", StringComparison.Ordinal) >= 0
            && line.IndexOf("来源 快路径", StringComparison.Ordinal) >= 0);

        // cdp-* 转给 worker 时，执行段不是浏览器真干活的时间，行里必须自己说
        r.Forwarded = true;
        CheckTrue(failures, ref cases, "转发 worker 时注明执行是转发耗时",
            FormatHopLine(r).IndexOf("转发 worker", StringComparison.Ordinal) >= 0);
        r.Forwarded = false;

        // 传播不可信：总 = 轮询等待 + 读 + 执行 + 落盘（6400+12+120+700 = 7232）
        r.PropagateMs = -1;
        r.PropagateNote = "时基差 +3000ms（mtime 晚于本地时钟）";
        string unknownLine = FormatHopLine(r);
        CheckTrue(failures, ref cases, "传播未知：明写原因，且总量按轮询等待起算",
            unknownLine.IndexOf("传播未知：时基差", StringComparison.Ordinal) >= 0
            && unknownLine.IndexOf("本进程内 7232ms", StringComparison.Ordinal) >= 0
            && unknownLine.IndexOf("轮询等待 6400ms", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "传播未知：不再出现「已含在传播里」的细分",
            unknownLine.IndexOf("看见前等上一轮循环", StringComparison.Ordinal) < 0);
        r.PollWaitMs = -1;
        CheckTrue(failures, ref cases, "第一轮没有上一轮就不列轮询等待",
            FormatHopLine(r).IndexOf("轮询等待", StringComparison.Ordinal) < 0);

        // 枚举那行的形状（猜测 1 的证据格式，钉死）
        CheckString(failures, ref cases, "枚举兜底那一行的形状",
            "对齐枚举耗时 18400ms（第 3 轮，_polls=48，目录可见 5 项；其中 Directory.GetFiles 18300ms）",
            FormatAlignLine(3, 48, 18400, 18300, 5));

        // --align-every：实验用，默认值不许被动
        int every;
        CheckTrue(failures, ref cases, "--align-every 16 可用", TryParseAlignEvery("16", out every) && every == 16);
        CheckTrue(failures, ref cases, "--align-every 160 可用", TryParseAlignEvery("160", out every) && every == 160);
        CheckTrue(failures, ref cases, "--align-every 0 拒", !TryParseAlignEvery("0", out every));
        CheckTrue(failures, ref cases, "--align-every -4 拒", !TryParseAlignEvery("-4", out every));
        CheckTrue(failures, ref cases, "--align-every abc 拒", !TryParseAlignEvery("abc", out every));
        CheckTrue(failures, ref cases, "--align-every 空串拒", !TryParseAlignEvery("", out every));
        CheckString(failures, ref cases, "默认枚举周期仍然是每 16 轮", "16",
            AlignEveryPolls.ToString() + (AlignEveryPolls == AlignEveryPollsDefault ? "" : "（已被覆盖）"));

        // ---- 真链路：临时目录里发一条 ping，确认那行日志真的落出来、传播真的按 mtime 算 ----
        string dir = Path.Combine(Path.GetTempPath(), "orbita-metrics-selftest-" + Guid.NewGuid().ToString("N"));
        TextWriter realOut = Console.Out;
        StringWriter captured = new StringWriter();
        try
        {
            Directory.CreateDirectory(dir);
            _outDir = dir;
            _cmdDir = dir;
            _nextSeq = 1;
            _polls = 0;
            _lastPollEndMs = -1;
            int savedThreshold = HopLogThresholdMs;
            HopLogThresholdMs = 0; // 只在自测里把打印线压到 0，保证一定有这一行
            string req1 = Path.Combine(dir, "cmd-000001" + ReqSuffix);
            File.WriteAllText(req1, "{\"command\":\"ping\"}", new UTF8Encoding(false));
            // 把 mtime 往回拨 2s：模拟「宿主 2 秒前写好、guest 现在才看见」
            File.SetLastWriteTimeUtc(req1, DateTime.UtcNow.AddMilliseconds(-2000));
            Console.SetOut(captured);
            PollOnce();
            Console.SetOut(realOut);
            CheckTrue(failures, ref cases, "真链路：回执落盘",
                File.Exists(Path.Combine(dir, "cmd-000001" + RespSuffix)));
            CheckTrue(failures, ref cases, "真链路：req 受理即删", !File.Exists(req1));
            // 第二条：mtime 在未来（时基不一致），必须报传播未知
            string req2 = Path.Combine(dir, "cmd-000002" + ReqSuffix);
            File.WriteAllText(req2, "{\"command\":\"ping\"}", new UTF8Encoding(false));
            File.SetLastWriteTimeUtc(req2, DateTime.UtcNow.AddMinutes(5));
            Console.SetOut(captured);
            PollOnce();
            Console.SetOut(realOut);
            HopLogThresholdMs = savedThreshold;
        }
        catch (Exception ex)
        {
            failures.Add("真链路跑不起来：" + ex.Message);
        }
        finally
        {
            Console.SetOut(realOut);
            HopLogThresholdMs = 500;
            try { Directory.Delete(dir, true); } catch { }
        }
        string log = captured.ToString();
        CheckTrue(failures, ref cases, "真链路：ping 的命令行真的打出来了",
            log.IndexOf("命令 cmd-000001：", StringComparison.Ordinal) >= 0);
        CheckTrue(failures, ref cases, "真链路：传播按 mtime 算（不是未知）",
            log.IndexOf("mtime 法", StringComparison.Ordinal) >= 0);
        // 拨回 2000ms：容 300ms 抖动，读不出来就是时基/时间戳这一环有问题
        long measured = -1;
        int at = log.IndexOf("传播 ", StringComparison.Ordinal);
        if (at >= 0)
        {
            int p = at + "传播 ".Length;
            int start = p;
            while (p < log.Length && log[p] >= '0' && log[p] <= '9') p++;
            long parsed;
            if (p > start && long.TryParse(log.Substring(start, p - start), out parsed)) measured = parsed;
        }
        CheckTrue(failures, ref cases, "真链路：传播量级对得上（拨回 2000ms，实测 " + measured + "ms）",
            measured >= 1900 && measured <= 2400);
        CheckTrue(failures, ref cases, "真链路：mtime 在未来时报传播未知（时基差）",
            log.IndexOf("传播未知：时基差", StringComparison.Ordinal) >= 0);

        Console.WriteLine(BuildSelfTestJson(failures, cases));
        return failures.Count == 0 ? 0 : 1;
    }

    /** 自测用的 target 构造器（TargetInfo 的字段是 public 的，但造四条写起来太啰嗦） */
    private static TargetInfo MakeTarget(string id, string type, string url)
    {
        TargetInfo info = new TargetInfo();
        info.Id = id;
        info.Type = type;
        info.Url = url;
        info.Title = "";
        return info;
    }

    /** 统一的自测回执照 JSON（五个 selftest 共用一份形状，跑测试的人不用记五种） */
    internal static string BuildSelfTestJson(List<string> failures, int cases)
    {
        StringBuilder json = new StringBuilder();
        json.Append("{\"ok\":").Append(failures.Count == 0 ? "true" : "false").Append(",\"cases\":").Append(cases);
        if (failures.Count > 0)
        {
            json.Append(",\"failures\":[");
            for (int i = 0; i < failures.Count; i++)
            {
                if (i > 0) json.Append(",");
                json.Append(JsonQuote(failures[i]));
            }
            json.Append("]");
        }
        json.Append("}");
        return json.ToString();
    }

    internal static void CheckTrue(List<string> failures, ref int cases, string name, bool condition)
    {
        cases++;
        if (!condition) failures.Add(name + "：不成立");
    }

    /** expectKind：null = 应放行；"拒绝" = 应被拦（只断言倾向，不断言整句文案） */
    private static void CheckReject(List<string> failures, ref int cases, string name, string expectKind, string rejection)
    {
        cases++;
        bool allowed = rejection == null;
        bool expectedAllowed = expectKind == null;
        if (allowed != expectedAllowed)
            failures.Add(name + "：实际" + (allowed ? "放行" : "拦下（" + rejection + "）"));
    }

    internal static void CheckString(List<string> failures, ref int cases, string name, string expected, string actual)
    {
        cases++;
        bool same = expected == null ? actual == null : string.Equals(expected, actual, StringComparison.Ordinal);
        if (!same) failures.Add(name + "：期待 " + ShowValue(expected) + "，实得 " + ShowValue(actual));
    }

    internal static void CheckNumber(List<string> failures, ref int cases, string name, string expected, string actual)
    {
        cases++;
        bool same = expected == null ? actual == null : string.Equals(expected, actual, StringComparison.Ordinal);
        if (!same) failures.Add(name + "：期待 " + ShowValue(expected) + "，实得 " + ShowValue(actual));
    }

    private static void CheckBool(List<string> failures, ref int cases, string name, bool expected, bool actual)
    {
        cases++;
        if (expected != actual) failures.Add(name + "：期待 " + (expected ? "true" : "false") + "，实得 " + (actual ? "true" : "false"));
    }

    private static string ShowValue(string value)
    {
        return value == null ? "<null>" : "\"" + value + "\"";
    }

    /** 字符串 → JSON 字面量（dryRun 回显用；非 ASCII 直接原样输出，UTF-8 编码已定） */
    internal static string JsonQuote(string value)
    {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append("\"").ToString();
    }

    internal static string JsonEscape(string value)
    {
        return value.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    // ---- 截图（BitBlt 主屏 → 等比缩放 → JPEG q80） ----

    private static void CaptureJpeg(int maxWidth, bool hasRegion, int regionX, int regionY, int regionW, int regionH,
        out byte[] jpeg, out int nativeW, out int nativeH, out int outW, out int outH,
        out MaskPlan mask, out int originX, out int originY)
    {
        int screenW = GetSystemMetrics(SM_CXSCREEN);
        int screenH = GetSystemMetrics(SM_CYSCREEN);
        mask = new MaskPlan();
        originX = 0;
        originY = 0;
        if (screenW <= 0 || screenH <= 0)
            throw new InvalidOperationException("无法获取主屏尺寸（可能不在交互式桌面会话中）");
        if (hasRegion)
        {
            if (regionX + regionW > screenW || regionY + regionH > screenH)
                throw new InvalidOperationException("region 超出屏幕：" + regionW + "x" + regionH + " + " +
                    regionX + "," + regionY + " 超出台面 " + screenW + "x" + screenH);
            originX = regionX;
            originY = regionY;
            nativeW = regionW;
            nativeH = regionH;
        }
        else
        {
            nativeW = screenW;
            nativeH = screenH;
        }

        Bitmap full = new Bitmap(screenW, screenH);
        try
        {
            Graphics g = Graphics.FromImage(full);
            try
            {
                g.CopyFromScreen(0, 0, 0, 0, new Size(screenW, screenH));
            }
            finally { g.Dispose(); }

            // 密码框遮罩（0.12.0；0.18.0 起出图前统一 EnsureFresh）。
            // 矩形优先来自缓存（uia-list 记下的），缓存缺失 / 过期时先跑一次**轻量枚举**
            // （PropertyCondition 只找密码框，400ms 预算）；枚举超时 / 失败就 fail-closed
            // 降级：前台窗口客户区整块涂黑。普通无密码桌面枚举成功、0 个密码框，不会降级。
            long foreground = Mask.ForegroundHwnd();
            Uia.MaskRefreshResult refresh = Uia.EnsureMaskFresh(foreground, 400);
            // 两道闸（都在 Mask.VisiblePart 里，纯函数 + 注入的可见性判定）：
            //   ① 页面已换（窗口标题与记清单时不同）→ 旧矩形不能用了；
            //   ② 矩形中心那一点现在不属于那个窗口（被别的窗口盖住 / 窗口最小化了）→ 不涂。
            // 否则被遮窗口不在前台时，黑块会画到前台窗口的内容上（真机复现两次）。
            List<MaskCacheEntry> entries = new List<MaskCacheEntry>();
            List<MaskCacheEntry> all = PasswordRects.Snapshot(InputHook.NowTick());
            int hidden = 0;
            for (int i = 0; i < all.Count; i++)
            {
                int dropped;
                entries.Add(Mask.VisiblePart(all[i], MaskWindowTitle(all[i].Hwnd), MaskPointStillOnWindow, out dropped));
                hidden += dropped;
            }
            if (refresh.Attempted && !refresh.Succeeded)
            {
                // fail-closed：证明不了「屏幕上没有明文密码」→ 整块前台客户区涂黑。
                mask = Mask.FallbackPlan(screenW, screenH, 0, 0, Mask.ForegroundClientRect());
                mask.DurationMs = refresh.DurationMs;
                Log("截图：遮罩枚举超时 / 失败（" + refresh.DurationMs + "ms），降级涂黑前台客户区");
            }
            else
            {
                mask = Mask.Plan(screenW, screenH, 0, 0, entries, Mask.CacheMaxAgeMs);
                mask.Hidden = hidden;
                mask.Enumerated = refresh.Attempted;
                mask.DurationMs = refresh.DurationMs;
            }
            Mask.Paint(full, mask.Rects);

            // 裁剪（PR7）：先在整屏上遮罩，再裁——遮罩矩形是屏幕坐标，反过来做会错位
            Bitmap cropped = full;
            if (hasRegion)
            {
                cropped = new Bitmap(nativeW, nativeH);
                Graphics gc = Graphics.FromImage(cropped);
                try
                {
                    gc.DrawImage(full, new Rectangle(0, 0, nativeW, nativeH),
                        new Rectangle(originX, originY, nativeW, nativeH), GraphicsUnit.Pixel);
                }
                finally { gc.Dispose(); }
            }

            // 缩放规则与窗口截图（win-shot）共用一份纯函数：两处算出不同的图宽，
            // 模型给的坐标就会莫名其妙地偏
            WinShot.FitLongEdge(nativeW, nativeH, maxWidth, out outW, out outH);

            Bitmap target = cropped;
            if (outW != nativeW || outH != nativeH)
            {
                target = new Bitmap(outW, outH);
                Graphics g2 = Graphics.FromImage(target);
                try
                {
                    g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g2.DrawImage(cropped, new Rectangle(0, 0, outW, outH),
                        new Rectangle(0, 0, nativeW, nativeH), GraphicsUnit.Pixel);
                }
                finally { g2.Dispose(); }
            }
            try { jpeg = EncodeJpeg(target, 80); }
            finally
            {
                if (!ReferenceEquals(target, cropped)) target.Dispose();
                if (!ReferenceEquals(cropped, full)) cropped.Dispose();
            }
        }
        finally { full.Dispose(); }
    }

    internal static byte[] EncodeJpeg(Bitmap bmp, long quality)
    {
        ImageCodecInfo codec = null;
        ImageCodecInfo[] encoders = ImageCodecInfo.GetImageEncoders();
        foreach (ImageCodecInfo c in encoders)
        {
            if (c.FormatID == ImageFormat.Jpeg.Guid) { codec = c; break; }
        }
        if (codec == null) throw new InvalidOperationException("系统缺少 JPEG 编码器");

        EncoderParameters encoderParams = new EncoderParameters(1);
        encoderParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
        using (MemoryStream ms = new MemoryStream())
        {
            bmp.Save(ms, codec, encoderParams);
            return ms.ToArray();
        }
    }

    /** --selftest-command-id 期间静音：自测的 stdout 必须是**纯 JSON**（命中日志会污染解析） */
    private static bool _quietLog;

    internal static void Log(string msg)
    {
        if (_quietLog) return;
        Console.WriteLine("[" + DateTime.Now.ToString("HH:mm:ss") + "] [bridge] " + msg);
    }

    /** 进程退出时把输入钩子收干净（沙箱销毁时桥被 taskkill，这条不一定跑到——钩子随进程一起消失） */
    private static void OnProcessExit(object sender, EventArgs e)
    {
        try { InputHook.Stop(); }
        catch (Exception ex) { Log("收输入钩子失败：" + ex.Message); }
    }
}
