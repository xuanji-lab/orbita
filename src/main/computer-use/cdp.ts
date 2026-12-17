/**
 * 沙箱内浏览器的 CDP 通道 —— 宿主侧那一层（PR3）。
 *
 * PR3 起浏览器不再假定是 Edge，也不再假定沙箱只有一只：后端可换（设置里的沙箱浏览器），
 * microsandbox 后端则是**每会话一台微 VM**——所以每一次 guest 调用都按原始会话 id 路由
 * （`CdpGuest.forSession`），而不是落到默认那台。
 *
 * 分工：**CDP 的 WebSocket 只在 guest 里**（桥 ↔ 同机的浏览器），宿主看不见 socket。
 * 宿主这一层的活只有三件：
 *   ① 把 `sandbox_*` 动作翻成一条 `cdp-*` 语义命令（`guestCommandReply`，一次文件往返）；
 *   ② 管「这一局沙箱里浏览器起没起」的会话级缓存（`started`）——桥是真相，这里只是
 *      省掉每条命令前的一次 cdp-status 往返；缓存错了会自愈（命令报「没有在运行」时清掉重试一次）；
 *   ③ 上传 / 下载的文件搬运：宿主把用户文件拷进映射目录、把下载落点（映射目录的宿主侧）
 *      翻成模型能直接读的路径。二进制从不进 resp JSON。
 *
 * 失败一律回 `{ok:false, error}` 且是**给模型读的人话**：它看不见 UI，只有这句话能让它
 * 换道——CDP 不可用时必须显式说「可以改用 computer_screenshot / computer_click 像素工具」。
 * 降级永远是模型的决定，不做静默切换：静默切换会让它以为自己在点 DOM，实际在点像素。
 *
 * 为什么不做裸 CDP 转发、为什么截图走兄弟文件、为什么不给模型 cdp-eval：写在
 * shared/computer-use.ts 与 guest-bridge/Cdp.cs 的头部注释里（跟着代码走，别在仓外找）。
 */
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import {
  COMPUTER_USE_BROWSER_MAX,
  COMPUTER_USE_BROWSER_PROFILE_ROOT,
  COMPUTER_USE_DEFAULT_BROWSER,
  COMPUTER_USE_GUEST_DOWNLOAD_DIR,
  COMPUTER_USE_GUEST_UPLOAD_DIR,
  COMPUTER_USE_SHOT_MAX_WIDTH,
  computerUseBrowserErrors,
  computerUseGuestCommands,
  computerUseMaskLabel,
  computerUseShotMask,
  computerUseShotMaskNote,
  isComputerUseBrowser,
  safeBrowserSessionId,
  type ComputerUseBrowser,
  type ComputerUseCdpStartFields,
  type ComputerUseGuestCommand,
  type ComputerUseToolOutcome,
  type ComputerUseToolRequest,
  type SandboxElement,
} from "../../shared/computer-use.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import { cuTexts } from "./ui-language.ts";

/**
 * 这一层真正要的那两个能力。**收窄成接口而不是直接吃 SandboxController**：
 * 回执组装是纯翻译，测试注入一个假桥就够，不必起状态机、不必碰文件协议
 * （SandboxController 结构上满足它，生产直接传实例）。
 */
export interface CdpGuest {
  guestCommandReply(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply>;
  guestShot(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestShotReply>;
  /**
   * PR3：按会话路由的 guest。microsandbox 后端每会话一台微 VM，CDP 命令必须落到
   * 这个会话自己那台，而不是默认键那一台。
   *
   * 传给它的必须是**原始**会话 id（未经 `safeBrowserSessionId` 归一化）：路由键是实例表
   * 里的会话 id，不是桥侧那个截断过的键。不实现这个方法 = 一份隔离（旧行为）。
   */
  forSession?(sessionId: string): CdpGuest;
}

/**
 * 沙箱里的 Edge 没有在运行（桥 / 状态机都可能这么说）。
 *
 * 用文案判定而不是错误码：其中一半来自 **guest 桥**（C#，回的是中文），宿主这边的闸门文案
 * 从 2026-11-28 起跟界面语言走——所以两种语言的说法都要认，少一种就会在英文界面下
 * 丢掉「清缓存 + 重试一次」这条自愈路径（用户看到一条本可自愈的失败，模型还去换窗口名）。
 */
const NOT_RUNNING_MARKERS = ["没有在运行", "没有启动", "is not running", "is not started"] as const;

function isNotRunning(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return NOT_RUNNING_MARKERS.some((marker) => message.includes(marker));
}

/**
 * 把底层失败翻成带下一步的人话（已经带了指引就不再叠一遍）。
 *
 * 降级指引从表里取（两种语言各一份）——以前是硬编码英文，拼到中文「没有在运行」那句后面
 * 就成了中英混排（2026-11-28 真机验收 P2）。
 */
function browserFailure(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.includes("computer_screenshot") || message.includes("computer_click")) return message;
  // 已经是完整句子（桥的错误 / 表里的句子）时不要再补一个句号。
  // **中英两种句末标点都认**：中文句以「。」收尾，只判 "." 会在中文界面下拼出「。。. 」这种怪东西
  return /[.。！？!?]$/.test(message)
    ? `${message} ${cuTexts().cdpFallbackHint}`
    : `${message}. ${cuTexts().cdpFallbackHint}`;
}

/**
 * 沙箱里每个会话各自一份浏览器（v1.5-1：一个会话一个实例，不再共用一个）。
 *
 * 宿主这一层仍然是**按会话路由的那一层**：会话键由 safeBrowserSessionId 归一化（与 guest 桥
 * 逐字一致），每条 `cdp-*` 命令都带上 `session` 字段。桥不知道「宿主会话」是什么，它只认这个键。
 *
 * `outDir` 是**宿主侧**的映射输出目录（`<userData>/computer-use/out`）：上传落
 * `out/upload`、下载落 `out/downloads`，与 guest 的 `C:\orbita-out` 是同一份目录。
 *
 * `browser` 是「沙箱里用哪个浏览器」的读取口（设置 › 电脑使用 › 沙箱浏览器），与
 * `SandboxController` 的 allowedApps 同一条路：**每次 cdp-start 现读一次**。它必须在
 * cdp-start 的 fields 里下发——命令真正在 worker 子进程里执行，不进字段就等于没改。
 */
export class CdpSession {
  private readonly guest: CdpGuest;
  private readonly outDir: string;
  /**
   * 浏览器选择的读取口。缺省 = edge（与 `COMPUTER_USE_DEFAULT_BROWSER` 同一个源）。
   * 读失败 / 返回不合法值时也按 edge：设置读不动不该让“打开个网页”都打不开。
   */
  private readonly browser: (() => string | Promise<string>) | undefined;
  /**
   * 这一局里「哪些会话的 Edge 起过」。**只是缓存**：桥自己知道真相（cdp-status）。
   * 键是归一化之后的会话键（与桥一致），值只是存在与否。
   *
   * 缓存过期（桥侧空闲回收了 / 用户关掉了 Edge 窗口）时命令会报「没有在运行」，
   * call() 清掉它重试一次——所以这里不需要任何生命周期钩子。
   */
  private readonly started = new Set<string>();

  /**
   * 桥这次实际用的浏览器（来自 cdp-start 的回执）。**只为“说清楚”用**：配了 Chrome 却回退
   * Edge 时，回执 / 日志是唯一能看出这件事的地方（模型看不见设置页）。
   */
  private readonly browsers = new Map<string, { browser: string; fallbackFrom?: string; announced?: boolean }>();

  /**
   * 归一化会话键 → 原始会话 id（PR3）：`guest.forSession` 要的是原始 id，而下面的
   * 内部方法手上只有归一化后的 `session`。只是缓存——归一是确定性的，丢了也能重建。
   */
  private readonly rawSessions = new Map<string, string>();

  /**
   * 界面语言的读取口（缺省 = en）。它只影响 overlay 上那行字（`maskLabel`）：
   * 那行字画在用户网页里，英文界面下露出中文就是夹生字。每次截图现读一次，改语言立刻跟上。
   */
  private readonly language: (() => string | Promise<string>) | undefined;

  constructor(
    guest: CdpGuest,
    outDir: string,
    browser?: () => string | Promise<string>,
    language?: () => string | Promise<string>,
  ) {
    this.guest = guest;
    this.outDir = outDir;
    this.browser = browser;
    this.language = language;
  }

  /** 现在的界面语言（读不到 / 没注入都按 en：与 effectiveLanguage 的兜底一致） */
  private async languageNow(): Promise<string> {
    if (this.language === undefined) return "en";
    try {
      const raw = await this.language();
      return typeof raw === "string" && raw !== "" ? raw : "en";
    } catch (cause: unknown) {
      console.warn(
        `[computer-use] 读不到界面语言设置，遮罩标签按英文处理：` +
          (cause instanceof Error ? cause.message : String(cause)),
      );
      return "en";
    }
  }

  /** 当前设置下的浏览器（不在五个选项里的一律按 edge；读失败也按 edge 并留一行日志） */
  private async browserForGuest(): Promise<ComputerUseBrowser> {
    if (this.browser === undefined) return COMPUTER_USE_DEFAULT_BROWSER;
    try {
      const raw = await this.browser();
      return isComputerUseBrowser(raw) ? raw : COMPUTER_USE_DEFAULT_BROWSER;
    } catch (cause: unknown) {
      console.warn(
        `[computer-use] 读不到沙箱浏览器设置，按 ${COMPUTER_USE_DEFAULT_BROWSER} 处理：` +
          (cause instanceof Error ? cause.message : String(cause)),
      );
      return COMPUTER_USE_DEFAULT_BROWSER;
    }
  }

  /**
   * 记下桥回执里的实际浏览器（browser / browserFallbackFrom）。没写就不记：老桥没有这个字段，
   * 那就不去猜。
   */
  private rememberBrowser(session: string, resp: Record<string, unknown>): void {
    const actual = resp["browser"];
    if (typeof actual !== "string" || actual === "") return;
    const fallback = resp["browserFallbackFrom"];
    const entry = {
      browser: actual,
      ...(typeof fallback === "string" && fallback !== "" ? { fallbackFrom: fallback } : {}),
    };
    this.browsers.set(session, entry);
    if (entry.fallbackFrom !== undefined) {
      // 静默回退是最坏的一种“成功”：用户以为自己在 Chrome 里复现问题，实际跑的是 Edge
      console.warn(
        `[computer-use] 会话 ${session} 请求的浏览器是 ${entry.fallbackFrom}，但沙箱里没有它，这次实际用的是 ${actual}`,
      );
    }
  }

  /** 回退时要告诉模型的那句话（没回退 = 空串）：它会转述给用户「配的 Chrome 没生效」。
   *  公开给下面的动作翻译层（applySandboxBrowserRequest 是普通函数，没有 this）。 */
  browserNote(session: string): string {
    const entry = this.browsers.get(session);
    if (entry === undefined || entry.fallbackFrom === undefined) return "";
    return (
      `Note: the configured browser (${entry.fallbackFrom}) is not inside this sandbox, so this session runs ` +
      `${entry.browser} instead. To use ${entry.fallbackFrom}, map or copy it into the sandbox (Settings › ` +
      `Computer use › Sandbox browser) — or set that setting back to Edge. `
    );
  }

  /**
   * 回退这件事**只说一次**：谁先碰到浏览器（navigate / observe / screenshot …）谁带回执，
   * 之后不再重复。早先只有 navigate 的正文里带它——模型若第一下就是 observe / screenshot，
   * 用户永远看不到「你配的 Chrome 没生效」。
   */
  takeBrowserFallbackNote(session: string): string {
    const entry = this.browsers.get(session);
    if (entry === undefined || entry.fallbackFrom === undefined || entry.announced) return "";
    const note = this.browserNote(session);
    entry.announced = true;
    return note;
  }

  /** 这个归一化会话键要用的 guest（PR3）：有路由就用路由，没有就是同一只。 */
  private guestFor(session: string): CdpGuest {
    const raw = this.rawSessions.get(session) ?? session;
    return this.guest.forSession?.(raw) ?? this.guest;
  }

  /**
   * 起一个会话的 Edge（幂等，桥那边已起就直接回现状）。只有 navigate 会走它。
   *
   * **上限在宿主这一侧提前判**只是为了给模型一句能照着做的话：桥才是执行者（它才知道
   * 真实活着的实例数，而且会按空闲回收）。所以只在「缓存说已经到上限」时去问一次真值——
   * 不问就拦会误杀（桥刚回收了 4 个里面的一两个，宿主的缓存还不知道）。
   */
  private async ensureStarted(session: string): Promise<void> {
    if (this.started.has(session)) return;
    if (this.started.size >= COMPUTER_USE_BROWSER_MAX) await this.pruneAgainstBridge(session);
    const status = await this.guestFor(session).guestCommandReply(computerUseGuestCommands.cdpStatus, { session });
    if (!status.ok) throw new Error(status.error);
    if (status.resp.running === true) {
      this.started.add(session);
      return;
    }
    console.log(`[computer-use] 会话 ${session} 拉起沙箱浏览器（profile 在 guest 的 ${COMPUTER_USE_BROWSER_PROFILE_ROOT}\\${session}）`);
    // browser 字段必须进 cdp-start：这条命令在 worker 子进程里执行，参数不过去就等于没改设置
    const fields: ComputerUseCdpStartFields = { session, browser: await this.browserForGuest() };
    const start = await this.guestFor(session).guestCommandReply(computerUseGuestCommands.cdpStart, fields);
    if (!start.ok) throw new Error(start.error);
    this.rememberBrowser(session, start.resp);
    this.started.add(session);
  }

  /**
   * 按**桥的真值**修剪宿主缓存（cdp-status 不带 session = 汇总这台 guest 上的所有会话）。
   * 真到上限就回一句模型能照着做的话（先 cdp-stop 一个）；否则把已经不在的会话从缓存里剔掉，
   * 让这一次启动能真的走下去。
   *
   * **必须问这个会话自己的 guest**（PR3）：microsandbox 每会话一台微 VM，每台 VM 里的浏览器
   * 上限是各自的。去问默认 guest 会拿到另一台 VM（甚至根本没在跑）的汇总——那会误清宿主缓存，
   * 或者在 5 个会话之后误报 tooManyBrowsers（default 的 VM 里真有 4 个时）。
   */
  private async pruneAgainstBridge(session: string): Promise<void> {
    const status = await this.guestFor(session).guestCommandReply(computerUseGuestCommands.cdpStatus, {});
    if (!status.ok) throw new Error(status.error);
    const live = new Set<string>();
    const sessions = status.resp["sessions"];
    if (Array.isArray(sessions)) {
      for (const item of sessions) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        if (record["running"] !== true) continue;
        if (typeof record["session"] === "string") live.add(record["session"]);
      }
    }
    for (const key of [...this.started]) if (!live.has(key)) this.started.delete(key);
    if (live.size >= COMPUTER_USE_BROWSER_MAX) {
      throw new Error(cuTexts().tooManyBrowsers(COMPUTER_USE_BROWSER_MAX));
    }
  }

  /** 要求这个会话已经打开过页面：任何非导航命令都先过这一关（不去替模型起一个 about:blank） */
  private async ensureOpen(session: string): Promise<void> {
    if (this.started.has(session)) return;
    const status = await this.guestFor(session).guestCommandReply(computerUseGuestCommands.cdpStatus, { session });
    if (!status.ok) throw new Error(status.error);
    if (status.resp.running === true) {
      this.started.add(session);
      return;
    }
    throw new Error(cuTexts().browserNoPage);
  }

  private async send(
    session: string,
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // **每条 cdp-* 都带 session**：桥按它选实例，缺省 `default`（向后兼容单浏览器行为）
    const resp = await this.guestFor(session).guestCommandReply(command, { ...fields, session });
    if (!resp.ok) {
      if (resp.code !== undefined) {
        const detail = Object.entries(resp.facts ?? {})
          .map(([key, value]) => `${key}=${value}`)
          .join(", ");
        throw new Error(cuTexts().windowsVmOperationFailure(resp.code, detail));
      }
      throw new Error(resp.error);
    }
    return resp.resp;
  }

  /**
   * 发一条 CDP 命令（按会话）。
   *   mode "nav"  → 没起就先 cdp-start（模型不需要知道有这一步）
   *   mode "open" → 没起就报「先 sandbox_navigate」（不替模型起空白页）
   * 命令报「没有在运行」时清缓存重试**一次**：场景是沙箱重启 / 用户关掉了 Edge 窗口 /
   * 桥把空闲实例回收了，缓存还是旧的；不重试的话模型会收到一条本可以自愈的失败。
   */
  async call(
    sessionId: string,
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
    mode: "nav" | "open",
  ): Promise<Record<string, unknown>> {
    const session = safeBrowserSessionId(sessionId);
    // 原始 id 记下来：guest 的按会话路由（microsandbox）要的是实例表里的会话键，
    // 不是归一化后的桥侧键。
    this.rawSessions.set(session, sessionId);
    if (mode === "nav") await this.ensureStarted(session);
    else await this.ensureOpen(session);
    try {
      return await this.send(session, command, fields);
    } catch (cause: unknown) {
      if (!isNotRunning(cause)) throw cause;
      this.started.delete(session);
      if (mode === "nav") await this.ensureStarted(session);
      else await this.ensureOpen(session);
      return await this.send(session, command, fields);
    }
  }

  /**
   * 停掉**所有我们起过的**沙箱浏览器（只杀桥自己记录的那些进程树）。**尽力而为**：用户停沙箱时
   * fire-and-forget 调一次，让 Edge 在 VM 拆掉之前自己收尾；桥已经死了就算了，VM 销毁会带走
   * 整个进程树。调用后缓存清空，下次 navigate 会重新拉起。
   *
   * 按会话逐个停（而不是发一条全局 stop）：桥那边「停哪个」就是 session 字段决定的，
   * 宿主缓存里记着哪几个会话真的起过，不需要猜。
   */
  async stopAll(): Promise<void> {
    const sessions = [...this.started];
    this.started.clear();
    this.browsers.clear();
    // rawSessions **停完再清**：下面每条 cdp-stop 都要按原始会话 id 找到该会话那台实例
    // （microsandbox 每会话一台）；先清掉就会落到默认那台上，等于没停。
    for (const session of sessions) {
      try {
        await this.guestFor(session).guestCommandReply(computerUseGuestCommands.cdpStop, { session });
      } catch (cause: unknown) {
        // 停沙箱的过程中桥不响应是常态：只留一条日志（文案里已写明沙箱销毁会兜底）
        console.warn(
          `[computer-use] ${computerUseBrowserErrors.stopFailed(session, cause instanceof Error ? cause.message : String(cause))}`,
        );
      }
    }
    this.rawSessions.clear();
  }

  /** 页面截图（走兄弟 .jpg，回执里只有文件名；字节经 IPC 送出去是 base64） */
  async shot(sessionId: string, maxWidth: number): Promise<{ jpeg: Uint8Array; resp: Record<string, unknown> }> {
    const session = safeBrowserSessionId(sessionId);
    this.rawSessions.set(session, sessionId);
    await this.ensureOpen(session);
    // 标签由宿主给（桥不猜语言）：中文界面「已遮罩」，英文界面 "Masked"
    const result = await this.guestFor(session).guestShot(computerUseGuestCommands.cdpShot, {
      maxWidth,
      session,
      maskLabel: computerUseMaskLabel(await this.languageNow()),
    });
    if (!result.ok) throw new Error(result.error);
    return { jpeg: result.jpeg, resp: result.resp };
  }

  /**
   * 上传前的搬运：把宿主文件拷进映射目录的 upload/ 子目录，回 guest 侧绝对路径。
   *
   * 为什么由宿主搬而不是直接用 guest 路径：`DOM.setFileInputFiles` 能读 guest 里任意文件，
   * 桥的白名单只认 `C:\orbita-out\upload\`；宿主的映射目录就是那个目录，所以「拷进去」
   * 同时完成了白名单与「模型给的宿主任意路径」这两件事。文件名带时间戳，避免同名覆盖。
   *
   * `hostPath` 一并回给下发的命令：没有宿主映射目录的后端（microsandbox）要自己去读
   * 这份暂存文件，再把字节搬进 guest——它不认 `C:\orbita-out` 那个路径。
   */
  async prepareUpload(hostPath: string): Promise<{ guestPath: string; hostPath: string; fileName: string }> {
    let info;
    try {
      info = await stat(hostPath);
    } catch {
      throw new Error(cuTexts().browserUploadNotFound(hostPath));
    }
    if (!info.isFile()) throw new Error(cuTexts().browserUploadNotFile(hostPath));
    if (info.size === 0) throw new Error(cuTexts().browserUploadEmpty(hostPath));

    // 模型可能给正斜杠路径（"C:/Users/me/a.pdf"）：win32.basename 只认反斜杠，先归一化
    const base = win32.basename(hostPath.replaceAll("/", "\\"));
    const safe = base.replace(/[\\/:*?"<>|]/g, "_");
    if (safe === "") throw new Error(cuTexts().browserUploadBadName(hostPath));
    const name = `${Date.now()}-${safe}`;
    const dir = join(this.outDir, "upload");
    await mkdir(dir, { recursive: true });
    const staged = join(dir, name);
    await copyFile(hostPath, staged);
    return { guestPath: `${COMPUTER_USE_GUEST_UPLOAD_DIR}\\${name}`, hostPath: staged, fileName: base };
  }

  /**
   * 下载前的落点：映射目录的 downloads/<标签>/。`sub` 只当**子目录名**用（模型不该
   * 决定 guest 绝对路径），非法字符一律回落到时间戳。
   */
  async prepareDownload(sub: string | undefined): Promise<{ guestDir: string; hostDir: string }> {
    // `.` / `..` 也合语法，但它们会逃出 downloads/：与文件名同一道闸门，直接回落时间戳
    const usable =
      sub !== undefined && /^[A-Za-z0-9._-]{1,40}$/.test(sub) && sub !== "." && sub !== ".." && !sub.includes("..");
    const label = usable && sub !== undefined ? sub : String(Date.now());
    const hostDir = join(this.outDir, "downloads", label);
    await mkdir(hostDir, { recursive: true });
    return { guestDir: `${COMPUTER_USE_GUEST_DOWNLOAD_DIR}\\${label}`, hostDir };
  }

  /**
   * 把 guest 回执里的文件名翻成宿主绝对路径。文件名是**不可信输入**（网页决定它叫什么）：
   * 只取末段、拒掉 `..`，拼不出来的就跳过——与截图文件名同一类闸门。
   *
   * 映射目录同步有一点点延迟，所以这里轮询到文件出现（最多 5 秒）；等不到也把
   * 理论路径回给模型（guest 已经确认写进去了，只是宿主这侧还没看见）。
   */
  async resolveDownloads(hostDir: string, names: string[]): Promise<string[]> {
    const paths: string[] = [];
    const deadline = Date.now() + 5_000;
    for (const raw of names) {
      const name = win32.basename(raw.replaceAll("/", "\\"));
      if (name === "" || name === "." || name === ".." || name.includes("..")) continue;
      const full = join(hostDir, name);
      for (;;) {
        try {
          const info = await stat(full);
          if (info.isFile()) break;
        } catch {
          if (Date.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
      paths.push(full);
    }
    // 回执里的文件名一个都不合法时，退回目录清单（至少让模型知道下载目录在哪）
    if (paths.length === 0) {
      const listed = await readdir(hostDir).catch(() => [] as string[]);
      for (const name of listed) paths.push(join(hostDir, name));
    }
    return paths;
  }
}

// ── 动作翻译：sandbox_* → cdp-* → 给模型读的正文 ─────────────────────────────

/**
 * `sandbox_*` 动作的宿主侧实现。只读动作（observe / extract / wait / screenshot）
 * 与写动作（click / type / upload / download）都走这里；权限分档在工具层
 * （shared/permission.ts），到这一层已经决定过了。
 *
 * PR4 的确认卡接在工具层与 broker 之间（写动作的 request 里已经带 element 人话），
 * 这一层不需要知道「有没有人按过确认」。
 */
export async function applySandboxBrowserRequest(
  cdp: CdpSession,
  sessionId: string,
  request: ComputerUseToolRequest,
): Promise<ComputerUseToolOutcome> {
  const session = safeBrowserSessionId(sessionId);
  const outcome = await dispatchSandboxBrowserRequest(cdp, sessionId, request);
  if (!outcome.ok) return outcome;
  const note = cdp.takeBrowserFallbackNote(session);
  return note === "" ? outcome : { ...outcome, text: `${note}${outcome.text}` };
}

async function dispatchSandboxBrowserRequest(
  cdp: CdpSession,
  /**
   * 发起这次请求的 agent 会话。**这一层不再只是日志素材**：sandbox_* 按会话各用一个浏览器
   * 实例（v1.5-1），会话 id 归一化后是桥侧的路由键；而 PR3 起 guest 还要按**原始** id
   * 选实例（microsandbox 每会话一台微 VM），所以交给 `cdp.call` / `cdp.shot` 的是原始值，
   * 归一化在 CdpSession 内部做一次。
   * 缺省 / 空串回落到 `default`——单会话场景与改动前的行为一致。
   */
  sessionId: string,
  request: ComputerUseToolRequest,
): Promise<ComputerUseToolOutcome> {
  try {
    switch (request.action) {
      case "sandbox-navigate": {
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpNav,
          {
            url: request.url,
            ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
          },
          "nav",
        );
        const url = text(resp["url"]);
        const title = text(resp["title"]);
        const warning = text(resp["warning"]);
        const ms = number(resp["ms"]);
        return {
          ok: true,
          text: cuTexts().rcptNavOpened(
            url === "" ? request.url : url,
            title,
            ms === undefined ? "" : `${ms} ms`,
            warning,
          ),
        };
      }
      case "sandbox-observe": {
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpObserve,
          request.maxElements === undefined ? {} : { maxElements: request.maxElements },
          "open",
        );
        const elements = parseElements(resp["elements"]);
        const body = text(resp["text"]).trim();
        const total = number(resp["totalTextLength"]);
        const truncated = resp["truncated"] === true;
        const texts = cuTexts();
        const list = elements.length === 0 ? texts.rcptObserveNoElements : elements.map(formatElement).join("\n");
        return {
          ok: true,
          text:
            `${texts.rcptObserveTitleLine(text(resp["url"]), text(resp["title"]))}\n\n` +
            `${body === "" ? texts.rcptObserveNoText : body}\n\n` +
            `${texts.rcptElementsHeader(elements.length)}\n${list}` +
            (truncated && total !== undefined ? `\n\n${texts.rcptObserveTruncated(body.length, total)}` : "") +
            `\n\n${texts.rcptObserveFooter}`,
        };
      }
      case "sandbox-click": {
        const resp = await cdp.call(sessionId, computerUseGuestCommands.cdpClick, { selector: request.selector }, "open");
        const tag = text(resp["tag"]);
        // 密码框 / 一次性验证码：桥不读 value；老桥回了也不让它进回执（旧实现把密码写进会话转录）。
        const label = isSensitiveElement(resp) ? "" : text(resp["text"]);
        return {
          ok: true,
          text: cuTexts().rcptClickDone(
            tag,
            label,
            request.selector,
            String(number(resp["x"]) ?? "?"),
            String(number(resp["y"]) ?? "?"),
            text(resp["url"]),
          ),
        };
      }
      case "sandbox-type": {
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpType,
          {
            selector: request.selector,
            text: request.text,
            submit: request.submit === true,
            clear: request.clear !== false,
          },
          "open",
        );
        // **只报长度，不回显原文**：登录页上这段就是密码，而工具结果会写进会话 JSONL。
        // 旧回执把 `resp.value`（字段的完整值）原样写进正文，等于把密码永久落到会话盘上。
        const chars = number(resp["chars"]) ?? request.text.length;
        const fieldChars = number(resp["fieldChars"]);
        const submitted = resp["submitted"] === true;
        return {
          ok: true,
          text: cuTexts().rcptTypeDone(chars, request.selector, request.clear === false, fieldChars, submitted),
        };
      }
      case "sandbox-extract": {
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpExtract,
          request.selector === undefined ? {} : { selector: request.selector },
          "open",
        );
        const body = text(resp["text"]);
        const total = number(resp["totalLength"]);
        const truncated = resp["truncated"] === true;
        const warning = text(resp["warning"]);
        const texts = cuTexts();
        if (body === "" && warning === "" && request.selector === undefined) {
          return { ok: true, text: texts.rcptExtractNoText };
        }
        return {
          ok: true,
          text:
            (body === "" ? texts.rcptExtractNothingMatched : body) +
            (warning === "" ? "" : `\n\n[${warning}]`) +
            (total === undefined
              ? ""
              : `\n\n${truncated ? texts.rcptExtractTruncated(total, body.length) : texts.rcptExtractTotal(total)}`),
        };
      }
      case "sandbox-wait": {
        const fields: Record<string, unknown> = {};
        if (request.selector !== undefined) fields["selector"] = request.selector;
        if (request.ms !== undefined) fields["ms"] = request.ms;
        if (request.timeoutMs !== undefined) fields["timeoutMs"] = request.timeoutMs;
        const resp = await cdp.call(sessionId, computerUseGuestCommands.cdpWait, fields, "open");
        const appeared = resp["appeared"] === true;
        const waitedMs = number(resp["waitedMs"]);
        const waited = waitedMs === undefined ? "a while" : `${waitedMs} ms`;
        const texts = cuTexts();
        if (request.selector === undefined) {
          return { ok: true, text: texts.rcptWaitSettled(waited) };
        }
        if (appeared) {
          return { ok: true, text: texts.rcptWaitAppeared(request.selector, waited) };
        }
        return { ok: true, text: texts.rcptWaitMissing(request.selector, waited) };
      }
      case "sandbox-screenshot": {
        const maxWidth = request.maxWidth ?? COMPUTER_USE_SHOT_MAX_WIDTH;
        const shot = await cdp.shot(sessionId, maxWidth);
        const width = number(shot.resp["width"]);
        const height = number(shot.resp["height"]);
        const nativeWidth = number(shot.resp["nativeWidth"]);
        const nativeHeight = number(shot.resp["nativeHeight"]);
        if (width === undefined || height === undefined || nativeWidth === undefined || nativeHeight === undefined) {
          throw new Error(cuTexts().browserShotShape);
        }
        const texts = cuTexts();
        return {
          ok: true,
          text:
            texts.rcptShotPage(
              text(shot.resp["url"]),
              text(shot.resp["title"]),
              width,
              height,
              nativeWidth,
              nativeHeight,
            ) +
            // 遮罩的实话：盖了几块、盖到哪一层；降级时明说跨源 iframe 没遮（老桥没有这几个字段就不添话）
            computerUseShotMaskNote(computerUseShotMask(shot.resp), texts) +
            ` ${texts.rcptShotPageFooter}`,
          shot: {
            data: Buffer.from(shot.jpeg).toString("base64"),
            width,
            height,
            nativeWidth,
            nativeHeight,
          },
        };
      }
      case "sandbox-upload": {
        const prepared = await cdp.prepareUpload(request.path);
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpUpload,
          { selector: request.selector, path: prepared.guestPath, hostPath: prepared.hostPath },
          "open",
        );
        return {
          ok: true,
          text: cuTexts().rcptUploadAttached(prepared.fileName, request.selector, text(resp["fileName"])),
        };
      }
      case "sandbox-download": {
        const target = await cdp.prepareDownload(request.dir);
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpDownload,
          { selector: request.selector, dir: target.guestDir, hostDir: target.hostDir },
          "open",
        );
        const names = stringArray(resp["files"]);
        const paths = await cdp.resolveDownloads(target.hostDir, names);
        const texts = cuTexts();
        if (paths.length === 0) {
          return { ok: true, text: texts.rcptDownloadNone(request.selector, target.hostDir) };
        }
        return {
          ok: true,
          text: texts.rcptDownloadDone(
            paths.length,
            request.selector,
            paths.map((path) => `- ${path}`).join("\n"),
          ),
        };
      }
      case "sandbox-tabs": {
        // 切换标签页会改「当前页面」，所以没起过浏览器时也要求先 navigate（不开空白页）
        const op = request.op ?? "list";
        const resp = await cdp.call(
          sessionId,
          computerUseGuestCommands.cdpTabs,
          { op, ...(request.index === undefined ? {} : { index: request.index }) },
          "open",
        );
        const tabs = parseTabs(resp["tabs"]);
        // 桥回的是 active **索引**（`activeId` 是同一件事的 id）；老桥只给 id 时按清单自己找。
        const activeId = text(resp["activeId"]);
        const fromId = activeId === "" ? -1 : tabs.findIndex((tab) => tab.id === activeId);
        const active = number(resp["active"]) ?? (fromId >= 0 ? fromId : undefined);
        const texts = cuTexts();
        const lines = tabs.map((tab) =>
          `${tab.active ? "* " : "  "}[${tab.index}] ${tab.title === "" ? texts.rcptTabsUntitled : tab.title} — ${tab.url}`,
        );
        return {
          ok: true,
          text:
            `${texts.rcptTabsHeader(tabs.length)}\n` +
            `${lines.length === 0 ? texts.rcptTabsNone : lines.join("\n")}\n` +
            (op === "switch" ? texts.rcptTabsSwitched(String(active ?? "?")) : "") +
            texts.rcptTabsFooter,
        };
      }
      default:
        return {
          ok: false,
          error: cuTexts().internalWrongLane(request.action, "CDP"),
        };
    }
  } catch (cause: unknown) {
    return { ok: false, error: browserFailure(cause) };
  }
}

// ── resp 字段的宽容读取（guest 是扁平小对象，字段缺了不该让整条命令崩）──────────

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** cdp-tabs 的 tabs 数组：字段对不上就跳过 */
interface TabEntry {
  index: number;
  id: string;
  url: string;
  title: string;
  active: boolean;
}

function parseTabs(value: unknown): TabEntry[] {
  if (!Array.isArray(value)) return [];
  const tabs: TabEntry[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    tabs.push({
      index: number(record["index"]) ?? tabs.length,
      id: text(record["id"]),
      url: text(record["url"]),
      title: text(record["title"]),
      active: record["active"] === true,
    });
  }
  return tabs;
}

/** cdp-observe 的 elements：字段对不上就跳过（不同桥版本不应该让整个 observe 失效） */
function parseElements(value: unknown): SandboxElement[] {
  if (!Array.isArray(value)) return [];
  const elements: SandboxElement[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const selector = text(record["selector"]);
    if (selector === "") continue;
    elements.push({
      selector,
      tag: text(record["tag"]),
      // 密码框的值连回执都不该有：桥已不读，这里再兜一道（旧桥 / 假桥回了也一样置空）
      text: isSensitiveElement(record) ? "" : text(record["text"]),
      x: number(record["x"]) ?? 0,
      y: number(record["y"]) ?? 0,
      role: text(record["role"]),
      editable: record["editable"] === true,
    });
  }
  return elements;
}

/**
 * 这一条元素记录是不是密码 / 一次性验证码。两个信号都看：
 * 新桥给 `sensitive: true`；`tag` 里带了 `[password]`（桥对 input 会拼 type）也算。
 */
function isSensitiveElement(record: Record<string, unknown>): boolean {
  if (record["sensitive"] === true) return true;
  return text(record["tag"]).includes("[password]");
}

function formatElement(element: SandboxElement): string {
  const role = element.role === "" ? "" : ` role=${element.role}`;
  const label = element.text === "" ? "" : ` "${element.text}"`;
  return cuTexts().rcptElementLine(element.tag, role, element.editable, element.selector, label, element.x, element.y);
}
