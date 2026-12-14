/**
 * 沙箱内 Edge 的 CDP 通道 —— 宿主侧那一层（PR3）。
 *
 * 分工：**CDP 的 WebSocket 只在 guest 里**（桥 ↔ 同机的 Edge），宿主看不见 socket。
 * 宿主这一层的活只有三件：
 *   ① 把 `sandbox_*` 动作翻成一条 `cdp-*` 语义命令（`guestCommandReply`，一次文件往返）；
 *   ② 管「这一局沙箱里 Edge 起没起」的会话级缓存（`started`）——桥是真相，这里只是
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
import { isAbsolute, join, win32 } from "node:path";
import {
  COMPUTER_USE_BROWSER_MAX,
  COMPUTER_USE_BROWSER_PROFILE_ROOT,
  COMPUTER_USE_DEFAULT_BROWSER,
  COMPUTER_USE_GUEST_DOWNLOAD_DIR,
  COMPUTER_USE_GUEST_UPLOAD_DIR,
  COMPUTER_USE_SHOT_MAX_WIDTH,
  COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
  COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE,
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
import { GuestCommandRejected } from "./bridge-client.ts";
import {
  applyDownloadQuarantine,
  type DownloadQuarantineReason,
} from "./download-quarantine.ts";
import { isInside, realpathInside } from "../path-boundary.ts";
import { cuTexts } from "./ui-language.ts";

/**
 * 这一层真正要的那两个能力。**收窄成接口而不是直接吃 SandboxController**：
 * 回执组装是纯翻译，测试注入一个假桥就够，不必起状态机、不必碰文件协议
 * （SandboxController 结构上满足它，生产直接传实例）。
 */
export interface CdpGuest {
  guestCommandReply(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply>;
  guestShot(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestShotReply>;
}

/**
 * `sandbox_upload` 的宿主侧读盘边界。**上传是唯一让宿主任意文件进入沙箱的入口**，所以它必须
 * 和 read / doc / image 工具守同一条纪律：只读本会话能看到的根（工作台、cwd、附加目录、下载），
 * 并且两侧都 realpath 解析过 symlink / junction 之后再判一次。
 *
 * 另有一份**保守的文件名 / 扩展名名单**（不宣称任何目录整棵不可读）：`secrets.json`、
 * `providers.json`、`settings.json`、`auth.json`、`credentials.json`、`cookies.json`、
 * `mcp.json`、`.env` / `.env.*`、`id_rsa`、`id_ed25519`、`*.pem` / `*.key` / `*.pfx` / `*.p12`
 * （大小写不敏感），任何 `.ssh` 目录，外加调用方给的禁读路径（index.ts 传 userData 下的
 * secrets.json）。这些可能恰好落在某个根里（用户把工作区设在 home 下、或 cwd 就是 home），
 * 光靠“在根内”放行是不够的。
 *
 * **不整棵禁 userData / 应用配置目录**：会话工作台就在 `<userData>/workbenches` 下，它是
 * sandbox_upload 的正常来源；把整棵目录拒掉会让「上传工作台里的文件」永远失败。所以禁读
 * 只按文件名与扩展名判断，同目录下其它普通文件照常放行。
 *
 * 不注入 guard 时不上边界（单测里的窄面用法）：生产在 index.ts 一律注入。
 */
export interface CdpUploadGuard {
  /** 本会话可读的根（与浏览器车道、read 工具同一来源：resolveTurnDirectories）。 */
  roots(sessionId: string): Promise<string[]>;
  /** 明确禁读的路径（文件或目录，如 userData 下的 secrets.json）；落在里面直接拒。 */
  denied?: readonly string[];
}

/**
 * 沙箱里的 Edge 没有在运行（桥 / 状态机都可能这么说）。
 *
 * 用文案判定而不是错误码：其中一半来自 **guest 桥**（C#，回的是中文），宿主这边的闸门文案
 * 从 2026-11-28 起跟界面语言走——所以两种语言的说法都要认，少一种就会在英文界面下
 * 丢掉「清缓存 + 重试一次」这条自愈路径（用户看到一条本可自愈的失败，模型还去换窗口名）。
 */
const NOT_RUNNING_MARKERS = [
  "没有在运行",
  "没有启动",
  "通道意外退出",
  "页面已重置",
  "is not running",
  "is not started",
  "channel exited",
  "page has been reset",
  "page was reset",
] as const;

/**
 * `sandbox_upload` 的保守敏感名单：凭据 / 会话 / 私钥 / 应用配置文件名一律不许从宿主送进沙箱。
 * 只按**文件名与扩展名**判（大小写不敏感），目录树由 `.ssh` 段与调用方 denied 管。
 * `.env` 系列单独判前缀：`.env`、`.env.local`、`.env.production` 都是。
 * 这不是完整清单——宁可比真实需要严一点，模型要传时换一份工作台里的普通文件即可。
 */
const FORBIDDEN_UPLOAD_NAMES = new Set([
  "secrets.json",
  "providers.json",
  "settings.json",
  "auth.json",
  "credentials.json",
  "cookies.json",
  "mcp.json",
  "id_rsa",
  "id_ed25519",
]);
const FORBIDDEN_UPLOAD_EXTENSIONS = new Set([".pem", ".key", ".pfx", ".p12"]);
/** `.env` / `.env.local` / `.env.*`：环境变量文件里是 API key 那一类东西 */
const isEnvFile = (name: string): boolean => name === ".env" || name.startsWith(".env.");

function isNotRunning(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return NOT_RUNNING_MARKERS.some((marker) => message.includes(marker));
}

/** 取消回执（桥端用户撤销那一轮）：不是页面错误，不该被当成「重新 navigate 就能恢复」。 */
function isCancelledError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.includes("撤销了这一轮") || message.includes("cancelled");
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
 * 回执里带 `dialog` 时补一句（PR5）：页面弹过 alert / confirm / prompt，桥已按策略处理。
 * 模型需要知道刚才那一���被框拦过——否则它看到的页面变化会莫名其妙。
 */
function dialogNote(resp: Record<string, unknown>): string {
  const raw = resp["dialog"];
  if (typeof raw !== "object" || raw === null) return "";
  const record = raw as Record<string, unknown>;
  const type = text(record["type"]);
  if (type === "") return "";
  if (record["handled"] === false) return cuTexts().rcptDialogPendingNote(type, text(record["message"]));
  return cuTexts().rcptDialogAutoNote(type, text(record["message"]), text(record["action"]));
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
   * 页面已被（或可能已被）重置：取消杀 worker / 缓存自愈发现浏览器没在运行后再拉起的是一条空浏览器。
   * 在重新 navigate 之前，非导航命令一律回「页面已重置、需要重新 navigate」——绝不对空页面重试选择器，
   * 也不让模型以为旧页面还在。成功的 navigate、stopAll、forget 会清掉它。
   */
  private readonly pageReset = new Set<string>();

  /**
   * 桥这次实际用的浏览器（来自 cdp-start 的回执）。**只为“说清楚”用**：配了 Chrome 却回退
   * Edge 时，回执 / 日志是唯一能看出这件事的地方（模型看不见设置页）。
   */
  private readonly browsers = new Map<string, { browser: string; fallbackFrom?: string; announced?: boolean }>();

  /**
   * 界面语言的读取口（缺省 = en）。它只影响 overlay 上那行字（`maskLabel`）：
   * 那行字画在用户网页里，英文界面下露出中文就是夹生字。每次截图现读一次，改语言立刻跟上。
   */
  private readonly language: (() => string | Promise<string>) | undefined;
  /** 上传读盘边界（缺省不注入 = 不判；生产一律注入，见 CdpUploadGuard） */
  private readonly uploadGuard: CdpUploadGuard | undefined;

  constructor(
    guest: CdpGuest,
    outDir: string,
    browser?: () => string | Promise<string>,
    language?: () => string | Promise<string>,
    uploadGuard?: CdpUploadGuard,
  ) {
    this.guest = guest;
    this.outDir = outDir;
    this.browser = browser;
    this.language = language;
    this.uploadGuard = uploadGuard;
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

  /**
   * 起一个会话的 Edge（幂等，桥那边已起就直接回现状）。只有 navigate 会走它。
   *
   * **上限在宿主这一侧提前判**只是为了给模型一句能照着做的话：桥才是执行者（它才知道
   * 真实活着的实例数，而且会按空闲回收）。所以只在「缓存说已经到上限」时去问一次真值——
   * 不问就拦会误杀（桥刚回收了 4 个里面的一两个，宿主的缓存还不知道）。
   */
  private async ensureStarted(session: string): Promise<void> {
    if (this.started.has(session)) return;
    if (this.started.size >= COMPUTER_USE_BROWSER_MAX) await this.pruneAgainstBridge();
    const status = await this.guest.guestCommandReply(computerUseGuestCommands.cdpStatus, { session });
    if (!status.ok) throw new Error(status.error);
    if (status.resp.running === true) {
      this.started.add(session);
      return;
    }
    console.log(`[computer-use] 会话 ${session} 拉起沙箱浏览器（profile 在 guest 的 ${COMPUTER_USE_BROWSER_PROFILE_ROOT}\\${session}）`);
    // browser 字段必须进 cdp-start：这条命令在 worker 子进程里执行，参数不过去就等于没改设置
    const fields: ComputerUseCdpStartFields = { session, browser: await this.browserForGuest() };
    const start = await this.guest.guestCommandReply(computerUseGuestCommands.cdpStart, fields);
    if (!start.ok) throw new Error(start.error);
    this.rememberBrowser(session, start.resp);
    this.started.add(session);
  }

  /**
   * 按**桥的真值**修剪宿主缓存（cdp-status 不带 session = 汇总所有会话）。
   * 真到上限就回一句模型能照着做的话（先 cdp-stop 一个）；否则把已经不在的会话从缓存里剔掉，
   * 让这一次启动能真的走下去。
   */
  private async pruneAgainstBridge(): Promise<void> {
    const status = await this.guest.guestCommandReply(computerUseGuestCommands.cdpStatus, {});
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
    if (this.pageReset.has(session)) throw new Error(cuTexts().browserNoPage);
    if (this.started.has(session)) return;
    const status = await this.guest.guestCommandReply(computerUseGuestCommands.cdpStatus, { session });
    if (!status.ok) throw new Error(status.error);
    if (status.resp.running === true) {
      this.started.add(session);
      return;
    }
    // 桥层不重拉：没有在跑的会话浏览器（例如取消 / 空闲回收之后），返回与其他路径完全一致的下一步。
    this.started.delete(session);
    this.pageReset.add(session);
    throw new Error(cuTexts().browserNoPage);
  }

  private async send(
    session: string,
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // **每条 cdp-* 都带 session**：桥按它选实例，缺省 `default`（向后兼容单浏览器行为）
    const resp = await this.guest.guestCommandReply(command, { ...fields, session });
    // 失败也带上桥的档位 / 错误码：密码框拒绝是 refused，模型不该原样重试。
    if (!resp.ok) {
      throw new GuestCommandRejected(
        resp.error,
        resp.delivery,
        resp.errorCode,
        resp.recoverable,
        resp.dialog,
      );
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
    if (mode === "nav") return await this.callNav(session, command, fields, true);
    try {
      await this.ensureOpen(session);
      return await this.send(session, command, fields);
    } catch (cause: unknown) {
      if (!isNotRunning(cause)) throw cause;
      // 非导航命令绝不自动重试到空页面（那会返回空正文/失败，模型可能继续发选择器）
      this.started.delete(session);
      this.pageReset.add(session);
      throw new Error(cuTexts().browserNoPage);
    }
  }

  /**
   * 导航的一次尝试。取消后紧跟下一条 navigate 时，桥端 watcher 可能还在杀旧 worker：
   * `cdp-status` / `cdp-nav` 都会报「通道意外退出」或「没有在运行」。允许重试一次（等杀线走完，
   * 下次 status 看到 running=false 就会 cdp-start 拉起新浏览器）；再失败就给统一的页面重置文案。
   */
  private async callNav(
    session: string,
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
    allowRetry: boolean,
  ): Promise<Record<string, unknown>> {
    try {
      await this.ensureStarted(session);
      try {
        const resp = await this.send(session, command, fields);
        this.pageReset.delete(session);
        return resp;
      } catch (cause: unknown) {
        if (!isNotRunning(cause)) {
          // 浏览器响应了（例如导航落在错误页）：当前浏览器已有页面状态，不再算「重置待 navigate」
          if (!isCancelledError(cause)) this.pageReset.delete(session);
          throw cause;
        }
        throw cause;
      }
    } catch (cause: unknown) {
      if (!isNotRunning(cause)) throw cause;
      this.started.delete(session);
      this.pageReset.add(session);
      if (!allowRetry) throw new Error(cuTexts().browserNoPage);
      // 取消 watcher 的杀线有 200ms 轮询节奏；等它把旧 worker 摘掉，避免重试又打到同一具尸体
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      return await this.callNav(session, command, fields, false);
    }
  }

  /**
   * 取消（撤销 / 急停）会通知桥杀掉该会话的 CDP worker（连带 Edge）——页面随之丢失。
   * 宿主同步记下「页面已重置」：下一条非导航命令直接回统一的「当前页面已重置，需要重新
   * sandbox_navigate」，不把空浏览器上的选择器命令发出去；下一条 navigate 会重新拉起并恢复。
   */
  noteCancelled(sessionId: string): void {
    const session = safeBrowserSessionId(sessionId);
    this.started.delete(session);
    this.pageReset.add(session);
  }

  /** 会话删除 / 重开：忘掉页面重置标记（与 dispatch.forget 同一条清理纪律） */
  forget(sessionId: string): void {
    const session = safeBrowserSessionId(sessionId);
    this.started.delete(session);
    this.pageReset.delete(session);
    this.browsers.delete(session);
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
    this.pageReset.clear();
    this.browsers.clear();
    for (const session of sessions) {
      try {
        await this.guest.guestCommandReply(computerUseGuestCommands.cdpStop, { session });
      } catch (cause: unknown) {
        // 停沙箱的过程中桥不响应是常态：只留一条日志（文案里已写明沙箱销毁会兜底）
        console.warn(
          `[computer-use] ${computerUseBrowserErrors.stopFailed(session, cause instanceof Error ? cause.message : String(cause))}`,
        );
      }
    }
  }

  /** 页面截图（走兄弟 .jpg，回执里只有文件名；字节经 IPC 送出去是 base64） */
  async shot(
    sessionId: string,
    maxWidth: number,
    fullPage = false,
  ): Promise<{ jpeg: Uint8Array; resp: Record<string, unknown> }> {
    const session = safeBrowserSessionId(sessionId);
    await this.ensureOpen(session);
    // 标签由宿主给（桥不猜语言）：中文界面「已遮罩」，英文界面 "Masked"
    const result = await this.guest.guestShot(computerUseGuestCommands.cdpShot, {
      maxWidth,
      session,
      maskLabel: computerUseMaskLabel(await this.languageNow()),
      ...(fullPage ? { fullPage: true } : {}),
    });
    if (!result.ok) {
      if (isNotRunning(result.error)) {
        this.started.delete(session);
        this.pageReset.add(session);
        throw new Error(cuTexts().browserNoPage);
      }
      throw new Error(result.error);
    }
    return { jpeg: result.jpeg, resp: result.resp };
  }

  /**
   * 上传前的搬运：先按本会话的读盘边界校验宿主路径，再把文件拷进映射目录的 upload/ 子目录，
   * 回 guest 侧绝对路径。
   *
   * 为什么由宿主搬而不是直接用 guest 路径：`DOM.setFileInputFiles` 能读 guest 里任意文件，
   * 桥的白名单只认 `C:\orbita-out\upload\`；宿主的映射目录就是那个目录，所以「拷进去」
   * 同时完成了白名单与「模型给的宿主任意路径」这两件事。文件名带时间戳，避免同名覆盖。
   *
   * **边界在拷贝之前**：越界 / 禁读的路径不落盘、不 stat、不发命令——只回一句模型能读的话。
   * 用 realpath 之后的路径去 stat / copy，避免 symlink 检查与实际读盘看的不是同一个文件。
   */
  async prepareUpload(sessionId: string, hostPath: string): Promise<{ guestPath: string; fileName: string }> {
    const source = await this.checkUploadPath(sessionId, hostPath);
    let info;
    try {
      info = await stat(source);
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
    await copyFile(source, join(dir, name));
    return { guestPath: `${COMPUTER_USE_GUEST_UPLOAD_DIR}\\${name}`, fileName: base };
  }

  /**
   * 上传路径的宿主边界。没注入 guard 时原样返回（只有单测的窄面构造会这样）；
   * 生产注入后：必须绝对路径 → realpath 后落在本会话某个根里 → 不在禁读名单里。
   */
  private async checkUploadPath(sessionId: string, hostPath: string): Promise<string> {
    const guard = this.uploadGuard;
    if (guard === undefined) return hostPath;
    if (!isAbsolute(hostPath)) throw new Error(cuTexts().browserUploadOutside(hostPath));
    const roots = await guard.roots(sessionId).catch(() => [] as string[]);
    const real = await realpathInside(hostPath, roots);
    if (real === null) throw new Error(cuTexts().browserUploadOutside(hostPath));
    if (await this.isForbiddenUpload(real, guard.denied ?? [])) {
      throw new Error(cuTexts().browserUploadForbidden(hostPath));
    }
    return real;
  }

  /** 保守的敏感文件名 / 扩展名 + 任意 `.ssh` 目录段——都算禁读（大小写不敏感） */
  private async isForbiddenUpload(real: string, denied: readonly string[]): Promise<boolean> {
    const base = win32.basename(real).toLowerCase();
    if (FORBIDDEN_UPLOAD_NAMES.has(base) || isEnvFile(base)) return true;
    if (FORBIDDEN_UPLOAD_EXTENSIONS.has(win32.extname(base))) return true;
    if (real.split(/[\\/]/).some((part) => part.toLowerCase() === ".ssh")) return true;
    for (const root of denied) {
      const realRoot = await realpathInside(root, [root]);
      if (realRoot !== null && isInside(realRoot, real)) return true;
    }
    return false;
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
   * 实例（v1.5-1），会话 id 经 safeBrowserSessionId 归一化后就是桥侧的路由键。
   * 缺省 / 空串回落到 `default`——单会话场景与改动前的行为一致。
   */
  sessionId: string,
  request: ComputerUseToolRequest,
): Promise<ComputerUseToolOutcome> {
  const session = safeBrowserSessionId(sessionId);
  try {
    switch (request.action) {
      case "sandbox-navigate": {
        const resp = await cdp.call(
          session,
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
          text:
            cuTexts().rcptNavOpened(
              url === "" ? request.url : url,
              title,
              ms === undefined ? "" : `${ms} ms`,
              warning,
            ) + dialogNote(resp),
        };
      }
      case "sandbox-observe": {
        const resp = await cdp.call(
          session,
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
        const fields: Record<string, unknown> = { selector: request.selector };
        if (request.button !== undefined && request.button !== "left") fields["button"] = request.button;
        if (request.double === true) fields["double"] = true;
        if (request.hover === true) fields["hover"] = true;
        const resp = await cdp.call(session, computerUseGuestCommands.cdpClick, fields, "open");
        const tag = text(resp["tag"]);
        const label = text(resp["text"]);
        const texts = cuTexts();
        const action = text(resp["action"]);
        const x = String(number(resp["x"]) ?? "?");
        const y = String(number(resp["y"]) ?? "?");
        const url = text(resp["url"]);
        return {
          ok: true,
          text:
            (action === "" || action === "left"
              ? texts.rcptClickDone(tag, label, request.selector, x, y, url)
              : texts.rcptClickVariant(action, tag, label, request.selector, x, y, url)) + dialogNote(resp),
        };
      }
      case "sandbox-type": {
        const resp = await cdp.call(
          session,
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
        const texts = cuTexts();
        // PR5（P0-5）：clear=true 时期望值就是请求的长度；读回一致才算证据。
        // 只比长度不比内容——原文（登录页上就是密码）绝不进回执。
        const expected = request.clear === false ? undefined : request.text.length;
        const matches = expected !== undefined && fieldChars !== undefined && fieldChars === expected;
        const mismatch = expected !== undefined && fieldChars !== undefined && fieldChars !== expected;
        const delivery = matches ? "confirmed" : mismatch ? (submitted ? "unverifiable" : "suspected_noop") : undefined;
        const evidence = matches ? { kind: "value" as const, detail: `fieldChars=${fieldChars}` } : undefined;
        return {
          ok: true,
          text:
            texts.rcptTypeDone(chars, request.selector, request.clear === false, fieldChars, submitted) +
            (matches
              ? texts.rcptTypeConfirmed(fieldChars)
              : mismatch
                ? texts.rcptTypeMismatch(fieldChars, expected)
                : "") +
            dialogNote(resp),
          ...(delivery === undefined ? {} : { delivery }),
          ...(evidence === undefined ? {} : { evidence }),
        };
      }
      case "sandbox-extract": {
        const resp = await cdp.call(
          session,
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
        const resp = await cdp.call(session, computerUseGuestCommands.cdpWait, fields, "open");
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
        const shot = await cdp.shot(session, maxWidth, request.fullPage === true);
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
        const prepared = await cdp.prepareUpload(sessionId, request.path);
        const resp = await cdp.call(
          session,
          computerUseGuestCommands.cdpUpload,
          { selector: request.selector, path: prepared.guestPath },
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
          session,
          computerUseGuestCommands.cdpDownload,
          { selector: request.selector, dir: target.guestDir },
          "open",
        );
        const names = stringArray(resp["files"]);
        const paths = await cdp.resolveDownloads(target.hostDir, names);
        const texts = cuTexts();
        if (paths.length === 0) {
          return { ok: true, text: texts.rcptDownloadNone(request.selector, target.hostDir) };
        }
        // 宿主侧收尾（P0-4）：每个文件先写 MOTW；高风险 / 超限 / MOTW 失败 → 隔离。
        // 隔离是**交付语义**的一部分：不能把不可信文件写进「直接用文件工具读它们」那句话里。
        const allowed: string[] = [];
        const quarantined: { path: string; reason: DownloadQuarantineReason }[] = [];
        for (const path of paths) {
          const outcome = await applyDownloadQuarantine(path);
          if (outcome.action === "allowed") allowed.push(outcome.path);
          else quarantined.push({ path: outcome.path, reason: outcome.reason ?? "high-risk-type" });
        }
        const reasonLine = (): string =>
          [...new Set(quarantined.map((item) => texts.rcptDownloadQuarantineReason(item.reason)))].join("; ");
        const quarantinedLines = quarantined.map((item) => `- ${item.path}`).join("\n");
        if (allowed.length === 0) {
          return {
            ok: true,
            text: texts.rcptDownloadQuarantined(request.selector, quarantinedLines, reasonLine()),
          };
        }
        const done = texts.rcptDownloadDone(
          allowed.length,
          request.selector,
          allowed.map((path) => `- ${path}`).join("\n"),
        );
        return {
          ok: true,
          text:
            quarantined.length === 0
              ? done
              : `${done}\n\n${texts.rcptDownloadQuarantineNote(quarantined.length, quarantinedLines, reasonLine())}`,
        };
      }
      case "sandbox-tabs": {
        // 切换标签页会改「当前页面」，所以没起过浏览器时也要求先 navigate（不开空白页）
        const op = request.op ?? "list";
        const resp = await cdp.call(
          session,
          computerUseGuestCommands.cdpTabs,
          { op, ...(request.index === undefined ? {} : { index: request.index }) },
          "open",
        );
        const tabs = parseTabs(resp["tabs"]);
        const active = number(resp["active"]);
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
      case "sandbox-key": {
        const fields: Record<string, unknown> = { key: request.key };
        if (request.repeat !== undefined && request.repeat > 1) fields["repeat"] = request.repeat;
        const resp = await cdp.call(session, computerUseGuestCommands.cdpKey, fields, "open");
        return {
          ok: true,
          text: cuTexts().rcptPageKeySent(text(resp["key"]) || request.key, number(resp["repeat"]) ?? 1) + dialogNote(resp),
        };
      }
      case "sandbox-reload": {
        const resp = await cdp.call(
          session,
          computerUseGuestCommands.cdpReload,
          request.ignoreCache === true ? { ignoreCache: true } : {},
          "open",
        );
        const ms = number(resp["ms"]);
        const warning = text(resp["warning"]);
        return {
          ok: true,
          text:
            cuTexts().rcptReloaded(ms === undefined ? "" : `${ms} ms`) +
            (warning === "" ? "" : ` ${warning}`) +
            dialogNote(resp),
        };
      }
      case "sandbox-scroll": {
        const fields: Record<string, unknown> = { deltaY: request.deltaY };
        if (request.selector !== undefined) fields["selector"] = request.selector;
        if (request.deltaX !== undefined) fields["deltaX"] = request.deltaX;
        const resp = await cdp.call(session, computerUseGuestCommands.cdpScroll, fields, "open");
        const where = text(resp["where"]);
        return {
          ok: true,
          text:
            cuTexts().rcptPageScrolled(
              number(resp["deltaY"]) ?? request.deltaY,
              where === "viewport" || where === "" ? cuTexts().rcptScrollViewport : where,
            ) + dialogNote(resp),
        };
      }
      case "sandbox-select": {
        const resp = await cdp.call(
          session,
          computerUseGuestCommands.cdpSelect,
          {
            selector: request.selector,
            ...(request.value === undefined ? {} : { value: request.value }),
            ...(request.label === undefined ? {} : { label: request.label }),
            ...(request.index === undefined ? {} : { index: request.index }),
          },
          "open",
        );
        return {
          ok: true,
          text: cuTexts().rcptSelectDone(
            request.selector,
            text(resp["value"]),
            text(resp["label"]),
          ) + dialogNote(resp),
        };
      }
      case "sandbox-dialog": {
        const fields: Record<string, unknown> = { perform: request.perform };
        if (request.text !== undefined) fields["text"] = request.text;
        if (request.auto !== undefined) fields["auto"] = request.auto;
        const resp = await cdp.call(session, computerUseGuestCommands.cdpDialog, fields, "open");
        const perform = request.perform;
        const texts = cuTexts();
        if (perform === "policy") {
          return { ok: true, text: texts.rcptDialogPolicy(resp["auto"] !== false) };
        }
        const open = resp["open"] === true;
        const handled = resp["handled"] === true;
        if (!open && !handled) {
          const last = text(resp["lastType"]);
          return {
            ok: true,
            text:
              last === ""
                ? texts.rcptDialogNone
                : texts.rcptDialogHandled(last, text(resp["lastMessage"]), text(resp["lastAction"])),
          };
        }
        return {
          ok: true,
          text: texts.rcptDialogHandled(
            text(resp["type"]),
            text(resp["message"]),
            text(resp["action"]) === "" ? (perform === "dismiss" ? "dismiss" : "accept") : text(resp["action"]),
          ),
          ...(handled ? { delivery: "confirmed" as const } : {}),
        };
      }
      case "sandbox-pdf": {
        const target = await cdp.prepareDownload(request.dir);
        const resp = await cdp.call(
          session,
          computerUseGuestCommands.cdpPdf,
          {
            dir: target.guestDir,
            ...(request.fileName === undefined ? {} : { fileName: request.fileName }),
            ...(request.landscape === true ? { landscape: true } : {}),
            ...(request.printBackground === false ? { printBackground: false } : {}),
          },
          "open",
        );
        const name = text(resp["file"]);
        const paths = await cdp.resolveDownloads(target.hostDir, name === "" ? [] : [name]);
        const path = paths[0];
        if (path === undefined) {
          return {
            ok: false,
            error: cuTexts().rcptPdfMissing(target.hostDir),
          };
        }
        // 文件可能还没同步到宿主（映射目录有延迟）：看不到就如实说，而不是把它判成“隔离”
        let visible = false;
        try { visible = (await stat(path)).isFile(); } catch { visible = false; }
        if (!visible) {
          return { ok: false, error: cuTexts().rcptPdfMissing(target.hostDir) };
        }
        // 与下载同一条宿主收尾：PDF 也是网页内容，照样打 MOTW（高风险 / 超限时离开不可用路径）
        const quarantine = await applyDownloadQuarantine(path);
        if (quarantine.action !== "allowed") {
          return {
            ok: false,
            error: cuTexts().rcptDownloadQuarantined(
              "sandbox_pdf",
              `- ${quarantine.path}`,
              cuTexts().rcptDownloadQuarantineReason(quarantine.reason ?? "high-risk-type"),
            ),
          };
        }
        return {
          ok: true,
          text: cuTexts().rcptPdfDone(quarantine.path, `${number(resp["bytes"]) ?? 0} bytes`),
        };
      }
      default:
        return {
          ok: false,
          error: cuTexts().internalWrongLane(request.action, "CDP"),
        };
    }
  } catch (cause: unknown) {
    // 桥**明确拒绝**时把档位一起带出去（密码框拒绝 = refused，模型不应该重试）：
    // 这是 cdp-type 车道唯一会产出 refused 的失败形态。没有档位（超时 / 通道断了）保持缺省。
    if (
      cause instanceof GuestCommandRejected &&
      cause.errorCode === COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE
    ) {
      // 密码拒绝已经是完整句，**不能**再拼「退回像素工具」——像素车道也拒绝密码框。
      return {
        ok: false,
        error: cause.message,
        delivery: "refused",
        errorCode: COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE,
      };
    }
    if (
      cause instanceof GuestCommandRejected &&
      cause.errorCode === COMPUTER_USE_DIALOG_PENDING_ERROR_CODE
    ) {
      // pending dialog 是可恢复错误：文案已经在 bridge-client 本地化成「先 sandbox_dialog」，
      // 不再叠像素工具兜底；会话与当前标签页都还活着，结构化字段原样透传。
      return {
        ok: false,
        error: cause.message,
        errorCode: cause.errorCode,
        ...(cause.recoverable ? { recoverable: true } : {}),
        ...(cause.dialog === undefined ? {} : { dialog: cause.dialog }),
      };
    }
    const delivery = cause instanceof GuestCommandRejected ? cause.delivery : undefined;
    const errorCode = cause instanceof GuestCommandRejected ? cause.errorCode : undefined;
    return {
      ok: false,
      error: browserFailure(cause),
      ...(delivery === undefined ? {} : { delivery }),
      ...(errorCode === undefined ? {} : { errorCode }),
    };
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
      text: text(record["text"]),
      x: number(record["x"]) ?? 0,
      y: number(record["y"]) ?? 0,
      role: text(record["role"]),
      editable: record["editable"] === true,
    });
  }
  return elements;
}

function formatElement(element: SandboxElement): string {
  const role = element.role === "" ? "" : ` role=${element.role}`;
  const label = element.text === "" ? "" : ` "${element.text}"`;
  return cuTexts().rcptElementLine(element.tag, role, element.editable, element.selector, label, element.x, element.y);
}
