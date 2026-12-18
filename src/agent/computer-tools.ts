/**
 * agent 的 computer use 工具组 —— Windows 沙箱桌面上的像素操作（截图 / 点击 / 打字 /
 * 按键 / 滚动）。PR2 的 agent 侧那一半。
 *
 * 这一层**只是翻译**：参数 → computerUseRequest → 等 computerUseResult → pi 工具结果。
 * 沙箱、文件协议、SendInput 全在主进程与 guest 桥里（main/computer-use/），agent 进程
 * 碰不到——换内核时只重写这个文件（browser-tools.ts 同款边界）。
 *
 * **坐标换算在这里**：模型看到的是截图那张图（guest 按长边缩到 maxWidth 以内），它给的
 * 坐标是图里的像素，而 SendInput 要的是沙箱物理屏的像素。两张图的比例只有这一层知道
 * （它刚把图交给模型），所以换算必须在这儿做，并把物理像素下发下去。换算的几何来自
 * **本工具组最近一次截图**——没有截图就点击一律当场拒绝，不去猜、不去用上一次的旧图
 * （屏幕可能已经翻页 / 换窗，拿旧比例点等于替模型点了个它没看见的地方）。
 *
 * 工具组随会话每一轮新建（runtime 的开轮装配），所以「最近一次截图」的生命周期就是
 * 这一轮：模型在这一轮里先截图再动手，跨轮要重新截。这正是我们要的纪律——
 * 每轮动手前先看一眼屏幕。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ComputerUseUiaAction } from "../shared/computer-use.ts";
import { COMPUTER_USE_HANDOFF_TIMEOUT_MS } from "../shared/computer-use-ops.ts";
import { RequestBroker } from "./request-broker.ts";
import type { ComputerUseTurnContext } from "../shared/agent-ipc.ts";
import { computerUseToolsActive } from "../shared/computer-use-platform.ts";
import { computerUseUiTexts } from "../shared/computer-use-texts.ts";
import {
  computerUseFailureMessage,
  computerUseReceiptText,
  computerUseStatusText,
} from "./computer-use-receipt.ts";
import {
  COMPUTER_USE_DELIVERIES,
  COMPUTER_USE_DELIVERY_HINTS,
  COMPUTER_USE_SHOT_MAX_WIDTH,
  COMPUTER_USE_CONSENT_TIMEOUT_MS,
  COMPUTER_USE_MAIN_SESSION_ONLY_SCOPE,
  computerUseAudit,
  GUEST_COMMAND_TIMEOUT_MS,
  computerUseUiaErrors,
  parseComputerUseExpectation,
  screenshotPointToNative,
  type ComputerUseAudit,
  type ComputerUseButton,
  type ComputerUseCaptureInfo,
  type ComputerUsePlanFields,
  type ComputerUseShotGeometry,
  type ComputerUseToolOutcome,
  type ComputerUseToolRequest,
} from "../shared/computer-use.ts";

/** call 成功时的回执形状：失败在 call 里就抛成 Error 了，工具拿到的一定是这一支 */
type ComputerUseSuccess = Extract<ComputerUseToolOutcome, { ok: true }>;

/** 工具名（权限档描述与测试认这一份；runtime 在开轮时把它讲给模型听） */
export const COMPUTER_USE_TOOL_NAMES = [
  "computer_screenshot",
  "computer_click",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_uia",
  "computer_window",
  "computer_verify",
  "computer_status",
  "computer_request_user_action",
] as const;

/**
 * 这一轮电脑使用要装配什么——**开轮装配的唯一判定点**（纯函数，runtime 只负责接上）。
 *
 * 为什么单独成函数：runtime 里有四处（调用预算、提示词工具名单、两组工具注册）原来各写一遍
 * `command.computerUse?.enabled === true`，而真正关键的条件是「开关 **且** Windows」。任何一处
 * 改回只认开关，非 Windows 上就会重新给出一组点了必失败的工具，且没有测试会红
 * （2026-11-27 独立验收：把注册点改回旧写法，全部测试仍绿）。所以判定收成一个返回值，
 * 四处都读它，四种组合由 computer-tools.test.ts 钉住。
 *
 * `tools` 同时管**两件事**：注册 computer_* + sandbox_* 两组工具（它们操作同一个沙箱，只给半套
 * 只会让模型以为自己少了一半能力），以及讲「沙箱出网」「每轮动作预算」那两段系统提示词
 * ——工具没注册却讲它怎么用、能不能上网，同样是假话。
 */
export interface ComputerUseTurnPlan {
  /** 这一轮注册这两组工具，并讲那两段提示词（同一个判定：工具不在，就不讲它们） */
  tools: boolean;
  /** 沙箱这次是否允许出网：只在 tools 为 true 时有意义；缺省允许，与主进程 effectiveAllowNetwork 同缺省 */
  allowNetwork: boolean;
  /**
   * 这个后端能不能真的把出网关掉（shared/computer-use.ts 的 backendNetworkControl）。
   * 与 allowNetwork 一起交给 sandbox_* 工具组：少这一格，L2b 上的描述与失败文案会把
   * 「断不了网」说成「你没网」。**缺席时按 false**（做不到）：两个消费者（提示词与工具描述）
   * 必须在同一轮说同一句话，而「不宣称」是两者都能接受的那一侧——按 true 会让描述说
   * 「This sandbox has no outbound network」而提示词说「断不了网」，同一轮自相矛盾。
   */
  networkControlled: boolean;
}

export function computerUseTurnPlan(computerUse: ComputerUseTurnContext | undefined): ComputerUseTurnPlan {
  return {
    tools: computerUseToolsActive(computerUse),
    allowNetwork: computerUse?.allowNetwork ?? true,
    networkControlled: computerUse?.networkControlled ?? false,
  };
}

/** 交互类工具共同的底线：沙箱里也是用户的环境，别替用户做不可逆的事 */
const CONSEQUENCES =
  "Do not buy, pay, send, publish, delete or change account settings unless the user asked for exactly that.";

/** 交接指引：沙箱里碰到登录 / 验证码，只能请用户来 */
const HANDOFF_HINT =
  "The sandbox is isolated: it has no sign-in state of the user's and you cannot solve a CAPTCHA in it. " +
  "If a page needs either, stop and tell the user what to do — do not guess credentials.";

/**
 * 交付五档的口径：**只从 shared 的 COMPUTER_USE_DELIVERY_HINTS 取**，工具层不写第二套。
 * 模型只读工具描述与回执正文，两处同源才不会从两处读到两种说法。
 */
const DELIVERY_TIERS =
  "Every pixel action reports one delivery tier: " +
  COMPUTER_USE_DELIVERIES.map((tier) => `${tier} = ${COMPUTER_USE_DELIVERY_HINTS[tier]}`).join(" ") +
  " A changed screenshot, an API returning ok, or an event being received is not evidence; " +
  "only an exact read-back (a control value, a document URL, a window state) is.";

/** 截图是「没拿到证据」之后的核验入口，口径同源（它就是 unverifiable 那句里的「先截一张图」） */
const DELIVERY_VERIFY_HINT = `This tool is how you check: ${COMPUTER_USE_DELIVERY_HINTS.unverifiable}`;

/**
 * 写动作的两个**可选计划字段**（P0-1 / P0-4）。`expect` 是结构化断言：动作之后主进程会去
 * 读沙箱现状并回 `expectMatched` + 证据；没给就一个字都不变（旧请求的文案与行为不变）。
 * 各 kind 要带的字段见 `parseComputerUseExpectation`（shared）——工具层提前拦下明显的错值。
 */
/**
 * intent 的硬约束（工具描述与参数描述共用一份）：它是**非秘密的动作描述**。
 * 原文会留在审计里便于回放，所以绝不能把密码 / 令牌 / 验证码 / 输入值写进去；
 * 需要核对值一律用 expect（那条路径只落长度与 SHA-256）。
 */
const INTENT_RULE =
  "intent describes only the goal of this action. Never include passwords, tokens, one-time codes, typed " +
  "values, or any other secret in it — use expect to check a value instead.";

const PLAN_PARAMETERS = {
  intent: {
    type: "string",
    description:
      "One sentence on what this action is meant to achieve — for the audit trail and replay, not shown back to you. " +
      INTENT_RULE,
  },
  expect: {
    type: "object",
    description:
      "Optional structured expectation checked right after the action. kind = url-contains (contains) / " +
      "text-contains (contains, optional selector) / element-exists (selector, optional exists=false) / " +
      "value-equals (equals + selector or window+ref/name) / window-title-contains (contains). " +
      "The result is reported as expectMatched with evidence; the expected value itself is never echoed.",
    properties: {
      kind: {
        type: "string",
        enum: ["url-contains", "text-contains", "element-exists", "value-equals", "window-title-contains"],
      },
      selector: { type: "string" },
      contains: { type: "string" },
      equals: { type: "string" },
      exists: { type: "boolean" },
      window: { type: "string" },
      name: { type: "string" },
      ref: { type: "string" },
    },
    required: ["kind"],
  },
} as const;

/** 有 intent 参数的工具：顶层描述也带上同一句约束（参数描述与工具描述两处都能被模型看到） */
function withIntentRule(tool: ToolDefinition): ToolDefinition {
  const properties = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (properties === undefined || properties["intent"] === undefined) return tool;
  return { ...tool, description: `${tool.description} ${INTENT_RULE}` };
}

/** 模型给的计划字段 → 请求上的 intent / expect（无效期望当作没给，不抛错） */
function planOf(args: Record<string, unknown>): ComputerUsePlanFields {
  const intentRaw = args["intent"];
  const intent = typeof intentRaw === "string" && intentRaw.trim() !== "" ? intentRaw.trim() : undefined;
  const expectation = parseComputerUseExpectation(args["expect"]);
  return {
    ...(intent === undefined ? {} : { intent }),
    ...(expectation === null ? {} : { expect: expectation }),
  };
}

/**
 * 分工与抢占：这两句进**每个** computer_* 的描述，因为模型看不到 UI、也想不到「另一个会话
 * 正占着这个桌面」。不写的话它会用像素工具做网页任务（慢且脆），或者在被占用时立刻重试
 * （正是 lease.ts 最不该发生的事）。
 */
const SCOPE =
  "Use this for **desktop GUI tasks** on the sandbox desktop. For web pages prefer the sandbox_* tools (DOM " +
  "level, they drive the sandbox's browser) or the host browser_* tools — they are faster and steadier than " +
  "pixels. " +
  COMPUTER_USE_MAIN_SESSION_ONLY_SCOPE + " ";

const BUSY =
  "The sandbox desktop belongs to **one session at a time** (pixel tools share the single screen and the " +
  "foreground focus): if the result says another session holds it, do not retry — wait for that session's " +
  "turn to end, or ask the user which session should drive the sandbox. **The sandbox_* web tools do not " +
  "queue**: each session drives its own browser instance, so for web tasks use sandbox_* instead of waiting on " +
  "the desktop. ";

/** 「先截图」的拒绝语：模型只有这一条路看见沙箱，说清楚它该先干什么 */
const NEEDS_SCREENSHOT =
  "No screenshot yet in this turn: call computer_screenshot first. Coordinates are pixels of that image, " +
  "and the image is what tells you where anything is.";

/**
 * broker 的兜底超时：必须比主进程等 guest 命令的 GUEST_COMMAND_TIMEOUT_MS（45s）更长。
 * broker 默认 30s 会抢在主进程之前超时：主进程还在等桥（win+r 黑窗实测 req 要 8–20s
 * 才对 guest 可见），agent 先拿到「主进程没有在 30 秒内回执」，把一次真的成功了
 * 的动作判成失败——模型看到失败会重做同一个动作（browser-tools.ts 导航同款考量）。
 * 取主进程线 + 15s 余量：主进程自己的超时会回带人话的错误，broker 这条只兑「主进程
 * 失联」。常量在 shared/computer-use.ts（agent 进程不能 import 主进程模块）。
 *
 * **再加一段授权等待**（2026-11-27）：第一次电脑操作可能先停在「允许本会话 / 拒绝」
 * 那行确认上——主进程栅门在那条请求里等用户回答（上限 COMPUTER_USE_CONSENT_TIMEOUT_MS，
 * 120s）。broker 不等这一段的话，用户看着确认行点了允许，agent 那边已经先判「主进程没回执」
 * 了。与 guest 命令自己的超时无关：那一条从真正下发那一刻才开始算。
 */
const BROKER_TIMEOUT_MS = COMPUTER_USE_CONSENT_TIMEOUT_MS + GUEST_COMMAND_TIMEOUT_MS + 15_000;

export function createComputerUseTools(
  broker: RequestBroker,
  sessionId: string,
  /**
   * 界面语言（`ComputerUseTurnContext.uiLanguage`）。**只影响回执里的句子**（参数校验的话、
   * 截图/点击的正文），工具描述与给模型的英文协议面不随它变。缺省 en（与界面缺省一致，
   * 也与这些句子改动前一样）。
   */
  uiLanguage: "zh" | "en" = "en",
): ToolDefinition[] {
  const ui = computerUseUiTexts(uiLanguage);
  /**
   * 本工具组最近一次截图的几何（回图尺寸 + 物理屏尺寸）。null = 这一轮还没截过图，
   * 此时一切带坐标的操作都拒绝（NEEDS_SCREENSHOT）。
   */
  let lastShot: ComputerUseShotGeometry | null = null;

  /**
   * 发请求并等回执；**这一轮被停掉（signal abort）就立刻放手**——pi 等工具返回才结束
   * 一轮，不放手的话「停止」按钮会失灵（browser-tools.ts 同款）。
   */
  /**
   * 审计载荷（details.computerUse）：动作 + 模型给的原始入参 + 时刻 + **谁干的**（inputOrigin）。
   * **只给 UI 与日志**，不入模型上下文。入参记的是模型给的那份（图像坐标 / 原文本），
   * 不是换算后下发到 guest 的那份——回看的人要的是「它以为自己点了哪里、打了什么」。
   * 字段与顺序由 shared 的 computerUseAudit 一处定（sandbox_* 写件用的也是它）。
   */
  const audit = (args: Record<string, unknown>, action: ComputerUseAudit["action"]): ComputerUseAudit =>
    computerUseAudit(action, args);

  /**
   * 截图的审计：在 audit 之上多两档归属信号（桥 0.12.0）——
   *   · `maskedRegions`：这张图里被涂黑了几个密码框；
   *   · `userTypingAtCapture`：拍的那一刻用户是不是正在沙箱里输入。
   * 老桥不带 capture：两个键都不写（不知道就是不知道，不编 false）。
   */
  const shotAudit = (
    args: Record<string, unknown>,
    capture: ComputerUseCaptureInfo | undefined,
  ): ComputerUseAudit => {
    const base = audit(args, "screenshot");
    if (capture === undefined) return base;
    return { ...base, maskedRegions: capture.maskedRegions, userTypingAtCapture: capture.userTyping };
  };

  const call = async (
    request: ComputerUseToolRequest,
    signal: AbortSignal | undefined,
  ): Promise<ComputerUseSuccess> => {
    if (signal?.aborted === true) throw new Error("Stopped");
    const pending = broker.request<ComputerUseToolOutcome>(
      { type: "computerUseRequest", sessionId, request },
      BROKER_TIMEOUT_MS,
    );
    const result =
      signal === undefined
        ? await pending
        : await Promise.race([
            pending,
            new Promise<never>((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true }),
            ),
          ]);
    if (!result.ok) throw new Error(computerUseFailureMessage(result, uiLanguage));
    return result;
  };

  /**
   * 模型给的图像坐标 → 沙箱物理像素。越界 / 没截图都当场报错：**这两种情况都说明模型
   * 对屏幕的心智模型是错的**，悄悄钳到边缘只会让它以为点对了。
   */
  const nativePoint = (x: number, y: number): { x: number; y: number } => {
    const shot = lastShot;
    if (shot === null) throw new Error(ui.rcptNeedsScreenshot);
    const point = screenshotPointToNative(shot, x, y);
    if (point === null) {
      throw new Error(ui.rcptPointOutside(x, y, shot.width, shot.height));
    }
    return point;
  };

  /**
   * 滚动的落点：x、y 都给了就换算；都没给就用屏幕正中（正中也要先有截图才知道屏幕
   * 多大）；只给一个算错——半个坐标没有意义，静默补另一半等于替模型猜。
   */
  const scrollTarget = (args: Record<string, unknown>): { x: number; y: number } => {
    const x = numberOf(args["x"]);
    const y = numberOf(args["y"]);
    if (x !== undefined && y !== undefined) return nativePoint(x, y);
    if (x !== undefined || y !== undefined) {
      throw new Error(ui.vldBothOrNeither);
    }
    const shot = lastShot;
    if (shot === null) throw new Error(ui.rcptNeedsScreenshot);
    const center = screenshotPointToNative(shot, shot.width / 2, shot.height / 2);
    if (center === null) throw new Error(NEEDS_SCREENSHOT); // 图正中永远在图内，这里只是让类型收口
    return center;
  };

  const screenshot: ToolDefinition = {
    name: "computer_screenshot",
    label: "computer_screenshot",
    description:
      SCOPE +
      BUSY +
      "Take a screenshot of the Windows sandbox desktop (an isolated copy of Windows that the user started " +
      "for you). **Start here and come back here after every action**: this image is the only way you can see " +
      "the sandbox, and the coordinates you pass to computer_click / computer_scroll are pixels of this image. " +
      "The image is scaled down (its size is in the result); do not assume it is the physical screen size. " +
      "**Pass window (part of a window title) or hwnd to capture only that window**: that works even when other " +
      "windows cover it and it does not take focus, so it is the cheap way to check on a window you are not " +
      "driving. A window image's pixels are window pixels, not desktop pixels: take a normal screenshot (no " +
      "window) before clicking. Native (Win32) password fields are blacked out in the image, but only after " +
      "listing that window once with computer_uia (list records where they are). **Browser page content is NOT " +
      "exposed to UI Automation**: this lane knows a web password field only if it still was one at the last " +
      "computer_uia list. A field the page already switched to plain text with its own \"show password\" control " +
      "before that list is invisible here and its value shows up in the image (the browser's dots are gone). " +
      "For anything on a web page use sandbox_screenshot — it masks by DOM, including after the type was " +
      "flipped. If the result warns that the image is NOT masked, that is normal unless you listed the window " +
      "first. " +
      "The sandbox starts empty: no user data, no sign-in state, and its image is a bare Windows — notepad is " +
      "not installed (cmd.exe and msedge are). If the result says the sandbox is not running, tell the user to " +
      "start it in Settings › Computer use; do not retry. " +
      DELIVERY_VERIFY_HINT,
    parameters: {
      type: "object",
      properties: {
        maxWidth: {
          type: "number",
          description:
            "Long-edge pixel budget of the returned image (default 1280, clamped 320–4096). The image size is " +
            "reported back; coordinates you pass later are pixels of that image.",
        },
        region: {
          type: "object",
          description:
            "Capture only part of the screen, in pixels of your latest computer_screenshot. Use it to zoom into " +
            "a small area: the returned image is that crop, and later click coordinates are pixels of the crop.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        window: {
          type: "string",
          description:
            "Part of the target window's title (case-insensitive). Captures only that window, even if covered.",
        },
        hwnd: {
          type: "number",
          description: "Target window handle (wins over window). Comes from a previous window screenshot result.",
        },
      },
      required: [],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const hwnd = numberOf(args["hwnd"]);
      const title = typeof args["window"] === "string" ? args["window"].trim() : "";
      const target = hwnd !== undefined ? hwnd : title === "" ? undefined : title;
      const maxWidth = numberOf(args["maxWidth"]) ?? COMPUTER_USE_SHOT_MAX_WIDTH;
      const regionArg = regionOf(args["region"]);
      if (target !== undefined && regionArg !== null) {
        throw new Error("region and window cannot be combined: take a window screenshot, or a desktop region.");
      }
      if (regionArg !== null && lastShot === null) throw new Error(ui.rcptNeedsScreenshot);
      const physicalRegion =
        regionArg === null || lastShot === null ? null : regionFromImage(regionArg, lastShot, ui);
      const request: ComputerUseToolRequest =
        target !== undefined
          ? { action: "screenshot", maxWidth, window: target }
          : physicalRegion !== null
            ? { action: "screenshot", maxWidth, region: physicalRegion }
            : { action: "screenshot", maxWidth };
      const result = await call(request, signal);
      const shot = result.shot;
      if (shot === undefined) throw new Error(ui.rcptShotMissingImage);
      // 只拍窗口时**不更新** lastShot：那张图的原点是窗口左上角，而 click 要的是整屏物理像素。
      // 更新了它，下一次 computer_click 会看起来「成功」却点到另一个地方——静默错位比报错更坏。
      if (target === undefined) lastShot = shot;
      return {
        content: [
          { type: "text" as const, text: computerUseReceiptText(result, uiLanguage) },
          { type: "image" as const, data: shot.data, mimeType: (shot.mime ?? "image/jpeg") as "image/jpeg" },
        ],
        // 拍的哪个窗口也记下来（只记 maxWidth 的话，事后回看分不清是全屏还是某个窗口）
        details: {
          computerUse: shotAudit(
            target !== undefined
              ? { maxWidth, window: target }
              : physicalRegion !== null
                ? { maxWidth, region: physicalRegion }
                : { maxWidth },
            result.capture,
          ),
        },
      };
    },
  };

  const click: ToolDefinition = {
    name: "computer_click",
    label: "computer_click",
    description:
      SCOPE +
      BUSY +
      "Click a point on the sandbox desktop, by x, y pixels of your latest computer_screenshot. It moves the " +
      "pointer there and presses — whatever is under that point receives it, so take a screenshot first and " +
      "click on what you actually see. " +
      DELIVERY_TIERS +
      " " +
      CONSEQUENCES +
      " " +
      HANDOFF_HINT,
    parameters: {
      type: "object",
      properties: {
        ...PLAN_PARAMETERS,
        x: { type: "number", description: "Horizontal pixel in your latest computer_screenshot." },
        y: { type: "number", description: "Vertical pixel in your latest computer_screenshot." },
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          description: "Mouse button. Defaults to left.",
        },
        double: { type: "boolean", description: "Double-click instead of a single click. Defaults to false." },
      },
      required: ["x", "y"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const x = numberOf(args["x"]);
      const y = numberOf(args["y"]);
      if (x === undefined || y === undefined) {
        throw new Error(ui.vldXY);
      }
      const point = nativePoint(x, y);
      const button = buttonOf(args["button"]);
      const result = await call(
        {
          action: "click",
          x: point.x,
          y: point.y,
          ...(button === undefined ? {} : { button }),
          ...(args["double"] === true ? { double: true } : {}),
          ...planOf(args),
        },
        signal,
      );
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        details: { computerUse: audit({ x, y, ...(button === undefined ? {} : { button }), ...(args["double"] === true ? { double: true } : {}) }, "click") },
      };
    },
  };

  const type: ToolDefinition = {
    name: "computer_type",
    label: "computer_type",
    description:
      SCOPE +
      BUSY +
      "Type text into whatever has focus on the sandbox desktop. **Click the target first** with " +
      "computer_click — a window or dialog that just opened does not always have focus, and text typed into " +
      "an unfocused desktop is silently dropped. " +
      "Goes in as Unicode, so Chinese and symbols work. If typed characters do not appear at all, do not keep " +
      "retrying the same box: the win+r Run box in this sandbox swallows them (its Cancel button does not " +
      "respond either) — press escape and use the taskbar search box instead (click it, type the name, enter). " +
      "Keys that are not text (Enter, Tab, arrows, shortcuts) go through computer_key instead. " +
      DELIVERY_TIERS +
      " Never type passwords, one-time " +
      "codes or other credentials — ask the user instead. " +
      CONSEQUENCES,
    parameters: {
      type: "object",
      properties: { ...PLAN_PARAMETERS, text: { type: "string", description: "The text to type." } },
      required: ["text"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const text = args["text"];
      if (typeof text !== "string") throw new Error(ui.vldTextRequired);
      const result = await call({ action: "type", text, ...planOf(args) }, signal);
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        // 正文**不进 details**（computerUseAudit 只留字符数）：details 会写进会话 JSONL，
        // 登录页上这段就是密码。模型自己那次调用的参数在转录里，那是另一回事、去不掉。
        details: { computerUse: audit({ text }, "type") },
      };
    },
  };

  const key: ToolDefinition = {
    name: "computer_key",
    label: "computer_key",
    description:
      SCOPE +
      BUSY +
      "Press a key or a key combination on the sandbox desktop: enter, tab, escape, backspace, delete, home, " +
      "end, pageup, pagedown, up / down / left / right, f1–f12, ctrl+a, alt+f4, ctrl+shift+s… " +
      "It goes to the focused window — click the window first. " +
      DELIVERY_TIERS +
      " This is how you open things from the desktop itself. **Prefer the taskbar search box**: click it, type " +
      "the program name (cmd, msedge — the image is a bare Windows and notepad is not installed), press " +
      "enter. **Do not use the win+r Run box**: in this sandbox click reaches it but typed characters do not " +
      "land in it (and its Cancel button does not respond). If you already opened it and typing did nothing, " +
      "do not retry that box — press escape and use the taskbar search box instead. " +
      CONSEQUENCES,
    parameters: {
      type: "object",
      properties: {
        ...PLAN_PARAMETERS,
        key: { type: "string", description: 'Key name, with modifiers joined by "+": "enter", "ctrl+a", "alt+f4".' },
      },
      required: ["key"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const keyName = args["key"];
      if (typeof keyName !== "string" || keyName.trim() === "") throw new Error(ui.vldKeyRequired);
      const result = await call({ action: "key", key: keyName.trim(), ...planOf(args) }, signal);
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        details: { computerUse: audit({ key: keyName.trim() }, "key") },
      };
    },
  };

  const scroll: ToolDefinition = {
    name: "computer_scroll",
    label: "computer_scroll",
    description:
      SCOPE +
      BUSY +
      "Scroll at a point on the sandbox desktop, by x, y pixels of your latest computer_screenshot. The point " +
      "decides which pane scrolls — pass the x, y of the list or page you mean (omitted = the middle of the " +
      "screen). deltaY is a number of wheel notches: positive scrolls down, negative up (3 is about nine " +
      "lines). " +
      DELIVERY_TIERS,
    parameters: {
      type: "object",
      properties: {
        ...PLAN_PARAMETERS,
        deltaY: { type: "number", description: "Wheel notches; positive scrolls down (3 ≈ nine lines)." },
        x: { type: "number", description: "Horizontal pixel in your latest computer_screenshot. Defaults to the middle." },
        y: { type: "number", description: "Vertical pixel in your latest computer_screenshot. Defaults to the middle." },
      },
      required: ["deltaY"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const deltaY = numberOf(args["deltaY"]);
      if (deltaY === undefined) throw new Error(ui.vldDeltaRequired);
      const notches = Math.round(deltaY);
      const target = scrollTarget(args);
      const result = await call({ action: "scroll", ...target, deltaY: notches, ...planOf(args) }, signal);
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        // 入参里没有 x/y = 滚屏幕正中（工具层的缺省），审计照实记缺省
        details: {
          computerUse: audit(
            { ...(numberOf(args["x"]) === undefined ? {} : { x: numberOf(args["x"]) }), ...(numberOf(args["y"]) === undefined ? {} : { y: numberOf(args["y"]) }), deltaY: notches },
            "scroll",
          ),
        },
      };
    },
  };

  const uia: ToolDefinition = {
    name: "computer_uia",
    label: "computer_uia",
    description:
      SCOPE +
      "Drive a window's controls through UI Automation instead of pixels: list them, then invoke a button, set an " +
      "input's text, or select a list/tab item. **This does not need the window in the foreground and does not " +
      "take the sandbox desktop away from another session** (the bridge turns AutoSetFocus off), so it is " +
      "the right way to drive a background window. Start with action \"list\" (read-only) to get refs and names, then " +
      "act on one by ref (or name). " +
      "**List once, then watch for changes instead of re-reading everything**: every list answers with a " +
      "`generation` (this window's 1st, 2nd, 3rd list…), and each ref is an opaque token like \"g12:r3\" (that " +
      "generation + the position in it). Pass since=<generation> on a later list of the same window to get ONLY " +
      "what changed — new controls, gone controls, and controls whose name / patterns / enabled / offscreen / " +
      "position changed, plus how many stayed the same, and how many **only moved** (a control whose name / " +
      "state did not change is reported as a count, not as a line — its ref is still valid, and if you need its " +
      "exact pixels take a screenshot).  A diff is usually much smaller, so in a long task keep " +
      "listing with since instead of pulling the full list each round — but when more than half the controls " +
      "changed (a page navigation moves every control), the bridge falls back to a full list and says why: a diff " +
      "bigger than the full list would only cost you more. A control that did not change is not in a " +
      "diff listing: act on it by name, or list without since to get its current ref. " +
      "**Refs expire when the control tree changes**, not on every query: listing twice in a row keeps your refs " +
      "valid (the generation only goes up when something actually changed). After a real change the old token is " +
      "rejected with the reason and the current generation, so just list again and copy the new token. " +
      "**A login page that just opened is the one case where the masking is not ready**: the control tree " +
      "keeps growing for the first couple of seconds, so the first list may report input fields but no password " +
      "field (the answer says so explicitly) — list again a moment later before you screenshot, or the password " +
      "box will not be blacked out yet. " +
      "Listing also records " +
      "where that window's **native** password fields are, " +
      "so later screenshots can black them out. Browser page content is not exposed to UI Automation, so this covers " +
      "Win32 controls only — web pages draw their own password dots, and those never reach the image. " +
      "Actions: invoke (buttons, links, menu items, tabs), setValue (text boxes and " +
      "documents — sets the value directly, no IME needed), selection (list items, tab items). " +
      "There is no \"focus\" action — it used to exist and was removed, because moving the keyboard focus takes " +
      "the desktop away from other sessions: to move focus, click the target with computer_click, or just use " +
      "invoke (it usually focuses too) / setValue (it needs no focus). " +
      "If a control does not support " +
      "the action you asked for, the result says which ones " +
      "it supports: fall back to computer_click / computer_type on pixels for those. Window and hwnd come from " +
      "computer_screenshot or a previous result. " +
      CONSEQUENCES +
      " " +
      HANDOFF_HINT,
    parameters: {
      type: "object",
      properties: {
        ...PLAN_PARAMETERS,
        action: {
          type: "string",
          enum: [
            "list",
            "invoke",
            "setValue",
            "selection",
            "toggle",
            "expand",
            "collapse",
            "rangeValue",
            "select",
            "deselect",
            "addToSelection",
            "scroll",
            "scrollIntoView",
            "realize",
            "windowMinimize",
            "windowMaximize",
            "windowRestore",
            "windowClose",
            "wait",
            "wmType",
            "wmClick",
            "find",
          ],
          description:
            "list = read the window's controls (read-only); invoke / setValue / selection act on the control given " +
            "by ref or name. Second batch: toggle, expand / collapse, rangeValue (needs value), select / deselect / " +
            "addToSelection, scroll (value down|up|left|right), scrollIntoView, realize (virtualized list item), " +
            "windowMinimize / windowMaximize / windowRestore / windowClose. wait polls a condition (condition + " +
            "optional value + timeoutMs) until it holds or the time is up. wmType / wmClick use PostMessage when " +
            "the control has no UIA pattern (text for wmType). There is no focus action: use computer_click.",
        },
        window: {
          type: "string",
          description: "Part of the target window's title (case-insensitive). Needed with hwnd absent.",
        },
        hwnd: {
          type: "number",
          description: "Target window handle (wins over window). Comes from a previous screenshot/result.",
        },
        ref: {
          type: "string",
          description:
            "Control ref token from the latest list of that window, e.g. \"g12:r3\" — copy it whole. Wins over " +
            "name. A token from an older list is rejected: list again and copy the new one.",
        },
        name: {
          type: "string",
          description: "Part of the control's accessible name (case-insensitive). Exact match preferred.",
        },
        value: {
          type: "string",
          description:
            "setValue: the new text (empty string clears). wait: the expected value — exact text for condition " +
            "value, true/false for checked, and a number (at least this much) for range.",
        },
        maxItems: {
          type: "number",
          description: "How many controls list returns (default 60).",
        },
        since: {
          type: "number",
          description:
            "Only with action \"list\": the generation of your last list of this window. Returns just the " +
            "changes since then (added / gone / edited controls + an unchanged count). Omit for a full list.",
        },
        condition: {
          type: "string",
          enum: ["exists", "value", "checked", "expanded", "selected", "range"],
          description: "Only with action wait: which condition to poll.",
        },
        timeoutMs: {
          type: "number",
          description: "Only with action wait: how long to poll (default 5000, max 20000).",
        },
        text: {
          type: "string",
          description: "Only with action wmType: the text to post into the control.",
        },
        property: {
          type: "string",
          enum: ["name", "automationId", "controlType", "className"],
          description: "Only with action find: which property of the virtualized item to match.",
        },
      },
      required: ["action"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const spelled = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
      // 规范写法是小驼峰：比较前先还原（否则它会被当成未知动作拒掉）
      const canonical: Record<string, string> = {
        setvalue: "setValue",
        rangevalue: "rangeValue",
        scrollintoview: "scrollIntoView",
        addtoselection: "addToSelection",
        windowminimize: "windowMinimize",
        windowmaximize: "windowMaximize",
        windowrestore: "windowRestore",
        windowclose: "windowClose",
      };
      const rawAction = canonical[spelled] ?? spelled;
      const hwnd = numberOf(args["hwnd"]);
      const title = typeof args["window"] === "string" ? args["window"].trim() : "";
      const target = hwnd !== undefined ? hwnd : title === "" ? undefined : title;
      if (target === undefined) {
        throw new Error(ui.rcptWindowOrHwnd);
      }
      if (rawAction === "list") {
        // 描述里写的是 default 60，所以这里**总是**显式下发：不写的话桥的缺省是 200，
        // 模型看到一句「default 60」却收到 200 行，工具描述就成了假话。
        const maxItems = numberOf(args["maxItems"]) ?? 60;
        // since：只有模型给了才下发（不给 = 全量，与改之前逐字同行为）
        const sinceRaw = numberOf(args["since"]);
        if (sinceRaw !== undefined && (!Number.isInteger(sinceRaw) || sinceRaw <= 0)) {
          throw new Error(ui.vldSincePositive);
        }
        const result = await call(
          {
            action: "uia-list",
            window: target,
            maxItems: Math.round(maxItems),
            ...(sinceRaw === undefined ? {} : { since: Math.round(sinceRaw) }),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      if (rawAction === "find") {
        const property = typeof args["property"] === "string" ? args["property"].trim() : "";
        if (
          property !== "name" &&
          property !== "automationId" &&
          property !== "controlType" &&
          property !== "className"
        ) {
          throw new Error("action find needs property = name | automationId | controlType | className.");
        }
        if (typeof args["value"] !== "string" || args["value"] === "") {
          throw new Error("action find needs value (the property value to match).");
        }
        const result = await call(
          {
            action: "uia-find",
            window: target,
            property,
            value: args["value"],
            ...(refArg(args) === undefined ? {} : { ref: refArg(args) }),
            ...(nameArg(args) === "" ? {} : { name: nameArg(args) }),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      if (rawAction === "wait") {
        const condition = typeof args["condition"] === "string" ? args["condition"].trim() : "";
        if (
          condition !== "exists" &&
          condition !== "value" &&
          condition !== "checked" &&
          condition !== "expanded" &&
          condition !== "selected" &&
          condition !== "range"
        ) {
          throw new Error("action wait needs condition = exists | value | checked | expanded | selected | range.");
        }
        const timeout = numberOf(args["timeoutMs"]);
        const result = await call(
          {
            action: "uia-wait",
            window: target,
            condition,
            ...(refArg(args) === undefined ? {} : { ref: refArg(args) }),
            ...(nameArg(args) === "" ? {} : { name: nameArg(args) }),
            ...(typeof args["value"] === "string" ? { value: args["value"] } : {}),
            ...(timeout === undefined ? {} : { timeoutMs: Math.round(timeout) }),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      if (rawAction === "wmtype" || rawAction === "wmclick") {
        const ref = refArg(args);
        const name = nameArg(args);
        if (ref === undefined && name === "") throw new Error(ui.vldRefOrName);
        const perform = rawAction === "wmtype" ? "type" : "click";
        const text = args["text"];
        if (perform === "type" && typeof text !== "string") {
          throw new Error("action wmType needs text (the string to post into the control).");
        }
        const result = await call(
          {
            action: "uia-wm",
            window: target,
            ...(ref === undefined ? {} : { ref }),
            ...(name === "" ? {} : { name }),
            perform,
            ...(typeof text === "string" ? { text } : {}),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      // focus 已从动作集里删掉（桥 0.11.0，见 shared/computer-use.ts 里 UIA 动作的说明）：
      // 它动的是桌面级键盘焦点。模型偶尔会凭旧记忆发它，所以这里单独给一句换路提示，
      // 不把它当成「打错字」跟其他未知动作混在一起。
      if (rawAction === "focus") throw new Error(computerUseUiaErrors.focusRemoved);
      const extended = new Set([
        "invoke",
        "setValue",
        "selection",
        "toggle",
        "expand",
        "collapse",
        "rangeValue",
        "select",
        "deselect",
        "addToSelection",
        "scroll",
        "scrollIntoView",
        "realize",
        "windowMinimize",
        "windowMaximize",
        "windowRestore",
        "windowClose",
      ]);
      if (!extended.has(rawAction)) {
        throw new Error(ui.vldActionEnum);
      }
      const refRaw = args["ref"];
      // ref 是**不透明 token**（"g12:r3"）：工具层只检查形状，代次校验在桥里（它才知道最近一次 list 是哪一代）。
      // 外面套一层格式检查是为了给模型一句立刻能改的话，而不是让它带着一个明显的错值跑一趟沙箱。
      const ref =
        typeof refRaw === "string" && refRaw.trim() !== ""
          ? refRaw.trim()
          : typeof refRaw === "number"
            ? String(refRaw)
            : undefined;
      const name = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (ref === undefined && name === "") {
        throw new Error(ui.vldRefOrName);
      }
      // 与 bridge-client 的 UIA_REF_TOKEN 同一个形状（两半都是正整数；0 不是合法的代次 / 序号）
      if (ref !== undefined && !/^g[1-9][0-9]*:r[1-9][0-9]*$/.test(ref)) {
        throw new Error(ui.vldRefShape);
      }
      const value = args["value"];
      if (rawAction === "setValue" && typeof value !== "string") {
        throw new Error(ui.vldSetValueNeedsValue);
      }
      const result = await call(
        {
          action: "uia-act",
          window: target,
          ...(ref === undefined ? {} : { ref }),
          ...(name === "" ? {} : { name }),
          perform: rawAction as ComputerUseUiaAction,
          ...(typeof value === "string" ? { value } : {}),
          ...planOf(args),
        },
        signal,
      );
      // UIA 写动作也要留归属（inputOrigin）：它不经过 SendInput，但同样是「agent 对这个窗口做了什么」
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        details: {
          computerUse: audit(
            {
              action: rawAction,
              ...(ref === undefined ? {} : { ref }),
              ...(name === "" ? {} : { name }),
              ...(typeof value === "string" ? { value } : {}),
              window: target,
            },
            "uia-act",
          ),
        },
      };
    },
  };

  /**
   * 窗口 / 文件对话框 / 剪贴板（桥 0.18.0，P0-6）。三类都不是「点一个控件」，所以单独一个工具：
   * 参数只有窗口 + 动作，不会和 computer_uia 的 ref/name 语义混在一起。
   */
  const windowTool: ToolDefinition = {
    name: "computer_window",
    label: "computer_window",
    description:
      SCOPE +
      "Window and dialog plumbing on the sandbox desktop: activate / minimize / maximize / restore / close a window " +
      "(and see which new windows appeared), fill and confirm or cancel a native file dialog, and read or write the " +
      "sandbox clipboard when clipboard sharing is enabled in settings. " +
      "clipboard read returns exactly what is on the sandbox clipboard; when sharing is off it refuses and returns " +
      "nothing. New windows are reported because activating / opening a dialog often spawns one — list windows or take " +
      "a screenshot before acting on it. " +
      CONSEQUENCES +
      " " +
      HANDOFF_HINT,
    parameters: {
      type: "object",
      properties: {
        ...PLAN_PARAMETERS,
        action: {
          type: "string",
          enum: [
            "activate",
            "minimize",
            "maximize",
            "restore",
            "close",
            "fill-dialog",
            "accept-dialog",
            "cancel-dialog",
            "clipboard-read",
            "clipboard-write",
          ],
          description:
            "Window actions move the foreground, so they take the shared desktop; dialog and clipboard actions do not.",
        },
        window: {
          type: "string",
          description: "Part of the target window's title (case-insensitive). Needed for window actions.",
        },
        hwnd: { type: "number", description: "Target window handle (wins over window)." },
        path: { type: "string", description: "Only with action fill-dialog: the full path to type into the file name box." },
        text: { type: "string", description: "Only with action clipboard-write: the text to put on the sandbox clipboard." },
      },
      required: ["action"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
      const hwnd = numberOf(args["hwnd"]);
      const title = typeof args["window"] === "string" ? args["window"].trim() : "";
      if (
        action === "activate" ||
        action === "minimize" ||
        action === "maximize" ||
        action === "restore" ||
        action === "close"
      ) {
        if (hwnd === undefined && title === "") throw new Error(ui.rcptWindowOrHwnd);
        const result = await call(
          {
            action: "win-act",
            ...(hwnd === undefined ? { window: title } : { window: hwnd }),
            perform: action,
            ...planOf(args),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      if (action === "fill-dialog" || action === "accept-dialog" || action === "cancel-dialog") {
        const perform = action === "fill-dialog" ? "fill" : action === "accept-dialog" ? "accept" : "cancel";
        if (perform === "fill" && typeof args["path"] !== "string") {
          throw new Error("action fill-dialog needs path (the full path to type into the file name box).");
        }
        const result = await call(
          {
            action: "dialog",
            perform,
            ...(typeof args["path"] === "string" ? { path: args["path"] } : {}),
            ...planOf(args),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      if (action === "clipboard-read" || action === "clipboard-write") {
        const perform = action === "clipboard-read" ? "read" : "write";
        if (perform === "write" && typeof args["text"] !== "string") {
          throw new Error("action clipboard-write needs text.");
        }
        const result = await call(
          {
            action: "clipboard",
            perform,
            ...(typeof args["text"] === "string" ? { text: args["text"] } : {}),
            ...planOf(args),
          },
          signal,
        );
        return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
      }
      throw new Error("Unknown action — use a window, dialog or clipboard action from the list.");
    },
  };


  /**
   * computer_verify（PR6）：五类结构化核对。只读、不占桌面租约、不受 safe stop 拦截。
   * 与写动作的 expect 走**同一份主进程实现**（verify.ts）——两处不可能给出不同答案。
   */
  const verify: ToolDefinition = {
    name: "computer_verify",
    label: "computer_verify",
    description:
      SCOPE +
      "Check a fact about the sandbox instead of guessing from a screenshot: is the sandbox browser on a URL that " +
      "contains X (url-contains), does the page (or one selector) contain text X (text-contains), does a selector " +
      "exist (element-exists), does a control hold a value (value-equals), is a window title containing X open " +
      "(window-title-contains). Read-only: it changes nothing and takes no desktop. The result is matched / " +
      "mismatch / unsupported with evidence and a suggested next route. Values you compare are never echoed back. " +
      "Use it after an action whose effect you cannot see, instead of repeating the action.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["url-contains", "text-contains", "element-exists", "value-equals", "window-title-contains"],
        },
        selector: { type: "string", description: "CSS selector (text-contains / element-exists / value-equals)." },
        contains: { type: "string", description: "The text / URL fragment / title fragment to look for." },
        equals: { type: "string", description: "value-equals: the exact expected value (never echoed back)." },
        exists: { type: "boolean", description: "element-exists: expected presence (default true)." },
        window: { type: "string", description: "value-equals (UIA): window title fragment; or the hwnd as a string." },
        name: { type: "string", description: "value-equals (UIA): control name fragment." },
        ref: { type: "string", description: "value-equals (UIA): ref token from uia-list." },
      },
      required: ["kind"],
    } as never,
    async execute(_toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const expectation = parseComputerUseExpectation(args);
      if (expectation === null) {
        throw new Error(
          "computer_verify needs a valid expectation: kind plus contains (url / text / window title), " +
            "selector (element-exists), or equals and a selector / window+ref or name (value-equals).",
        );
      }
      const result = await call({ action: "verify", expect: expectation }, signal);
      return { content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }], details: undefined };
    },
  };

  /**
   * 后端事实（P0-2）：只读。主进程回 facts，这里按界面语言拼成一句。
   * 它**不占桌面租约、不取截图**，所以随时可问「现在什么状态、能做什么」。
   */
  const status: ToolDefinition = {
    name: "computer_status",
    label: "computer_status",
    description:
      SCOPE +
      "Read the sandbox backend's current facts — backend, state, bridge version, capabilities (screenshot / " +
      "windows / UIA / CDP / file mapping, real pointer), who holds the desktop, and when idle auto-stop will " +
      "fire. Read-only: it does not take the desktop, does not capture anything, and does not change state. " +
      "Call it before choosing a lane (pixels vs UIA vs sandbox_*) when you are unsure what this backend can do.",
    parameters: { type: "object", properties: {}, required: [] } as never,
    async execute(_toolCallId, _params, signal) {
      const result = await call({ action: "status" }, signal);
      const facts = result.facts;
      return {
        content: [{ type: "text" as const, text: facts === undefined ? computerUseReceiptText(result, uiLanguage) : computerUseStatusText(facts, uiLanguage) }],
        details: { computerUse: audit({}, "status") },
      };
    },
  };

  /**
   * 交接卡（P0-2）：请用户在沙箱里亲手做一步（登录 / 验证码 / 授权）。
   * 主进程挂起等用户点「已完成 / 取消」，最长 15 分钟；工具层等 15 分钟 + 30 秒。
   * **reason 会显示给用户**，绝不能写密码 / 验证码 / 令牌。
   */
  const requestUserAction: ToolDefinition = {
    name: "computer_request_user_action",
    label: "computer_request_user_action",
    description:
      SCOPE +
      "Hand the sandbox desktop to the user for one step only they can do — signing in, a CAPTCHA, an " +
      "authorization prompt — then wait until they click Done or Cancel. The user sees a handoff card with your " +
      "reason. Never put passwords, one-time codes or tokens in the reason: it is shown in the chat and could be " +
      "saved. After Done, take a fresh computer_screenshot before continuing; after Cancel or a timeout, take a " +
      "screenshot and do not repeat the same action.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "What the user should do, in their language, without any secret.",
        },
      },
      required: ["reason"],
    } as never,
    async execute(toolCallId, params, signal) {
      const args = (params ?? {}) as Record<string, unknown>;
      const reasonRaw = args["reason"];
      const reason = typeof reasonRaw === "string" ? reasonRaw.trim() : "";
      if (reason === "") throw new Error("reason is required: say exactly what the user should do.");
      const pending = broker.request<ComputerUseToolOutcome>(
        {
          type: "computerUseRequest",
          sessionId,
          request: { action: "request-user-action", handoffId: toolCallId, reason },
        },
        COMPUTER_USE_HANDOFF_TIMEOUT_MS + 30_000,
      );
      const result =
        signal === undefined
          ? await pending
          : await Promise.race([
              pending,
              new Promise<never>((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true }),
              ),
            ]);
      if (!result.ok) throw new Error(computerUseFailureMessage(result, uiLanguage));
      return {
        content: [{ type: "text" as const, text: computerUseReceiptText(result, uiLanguage) }],
        // 只记字符数：reason 由模型写，不能保证没有敏感字（redactAuditArgs 只认 text，这里显式收窄）
        details: {
          computerUse: audit({ reasonChars: reason.length }, "request-user-action"),
          ...(result.handoff === undefined ? {} : { computerHandoff: result.handoff }),
        },
      };
    },
  };

  return [screenshot, click, type, key, scroll, uia, windowTool, verify, status, requestUserAction].map(withIntentRule);
}

/** 截图 region 的形状检查（图像坐标；负 / 0 宽高当场拒） */
function regionOf(value: unknown): { x: number; y: number; width: number; height: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const pick = (key: string): number | null => (typeof record[key] === "number" ? (record[key] as number) : null);
  const x = pick("x");
  const y = pick("y");
  const width = pick("width");
  const height = pick("height");
  if (x === null || y === null || width === null || height === null) return null;
  if (![x, y, width, height].every((part) => Number.isInteger(part))) return null;
  if (x < 0 || y < 0 || width < 1 || height < 1) return null;
  return { x, y, width, height };
}

/**
 * 图像坐标的 region → 沙箱物理像素。四角各换算一次（两个轴比例可能不同），
 * 越界由 screenshotPointToNative 回 null（不钳到边缘）。
 */
function regionFromImage(
  region: { x: number; y: number; width: number; height: number },
  shot: ComputerUseShotGeometry,
  ui: ReturnType<typeof computerUseUiTexts>,
): { x: number; y: number; width: number; height: number } {
  const topLeft = screenshotPointToNative(shot, region.x, region.y);
  const bottomRight = screenshotPointToNative(shot, region.x + region.width, region.y + region.height);
  if (topLeft === null || bottomRight === null) {
    throw new Error(ui.screenshotRegionOutside(shot.width, shot.height));
  }
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(1, bottomRight.x - topLeft.x),
    height: Math.max(1, bottomRight.y - topLeft.y),
  };
}

/** 模型偶尔把数字写成字符串（"120"）：认；其余一律当没给 */
/** UIA 工具里的 ref 提取（与下方 uia-act 分支同一套形状检查） */
function refArg(args: Record<string, unknown>): string | undefined {
  const raw = args["ref"];
  const text =
    typeof raw === "string" && raw.trim() !== ""
      ? raw.trim()
      : typeof raw === "number"
        ? String(raw)
        : undefined;
  return text !== undefined && /^g[1-9][0-9]*:r[1-9][0-9]*$/.test(text) ? text : undefined;
}

/** UIA 工具里的 name 提取 */
function nameArg(args: Record<string, unknown>): string {
  return typeof args["name"] === "string" ? args["name"].trim() : "";
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function buttonOf(value: unknown): ComputerUseButton | undefined {
  return value === "left" || value === "right" || value === "middle" ? value : undefined;
}
