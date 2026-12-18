/**
 * guest 桥的命令客户端 —— 两条通道，一条语义。
 *
 * 0.8.0 起 **TCP 优先**（桥在 bridge.json 里通告 port / token / ipv4）：宿主主动连进 guest，
 * 一条连接复用到底，一次往返毫秒级。为什么换：文件协议每一跳的传播实测 2.9–7.5 秒
 * （2026-10-25 真机计量，guest 内部处理只有毫秒级），于是每个 sandbox_* 工具都天然背 8–10 秒
 * 的下限；而同一天的隔离沙箱实验里宿主→guest 的 TCP 是握手 30ms、小包中位 1ms、64KB 往返 2–6ms，
 * 两侧都不用动防火墙。
 *
 * 文件协议是**回退通道**，一条行为都没删（老桥只有它）：
 *   宿主写 out/cmd/<名字>.req.json（tmp+rename 原子写）→ 桥轮询执行 →
 *   写 <名字>.resp.json（截图的 JPEG 是同名 .jpg 兄弟文件，先于 resp 落盘）→ 删 req。
 *   宿主读到响应后负责清理 resp / jpg。名字里带递增序号，桥按名字排序处理。
 *
 * 两条通道的回执形状完全一样（都过同一个 parseResp / 同一套错误文案），调用方一个字都不用改。
 *
 * 注意 host→guest 方向开机有 ~20 秒热身期（实测）：桥通告了不代表命令通道已通，
 * TCP 也可能连不上（那就会回退文件协议），就绪握手（pingGuest）必须在截图之前完成
 * （sandbox.ts 的启动链保证这个顺序）。
 */
import { readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join, win32 } from "node:path";
import {
  BRIDGE_INFO_FILE,
  BRIDGE_TCP_CONNECT_TIMEOUT_MS,
  BRIDGE_TCP_COOLDOWN_MS,
  bridgeTcpHello,
  COMPUTER_USE_CMD_DIR,
  COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
  COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE,
  computerUseGuestCommands,
  computerUseGuestTimeoutMs,
  GUEST_COMMAND_TIMEOUT_MS,
  parseComputerUseAdmission,
  parseComputerUseDelivery,
  parseComputerUseEvidence,
  parseComputerUsePendingDialog,
  type ComputerUseCaptureInfo,
  type ComputerUseDelivery,
  type ComputerUsePendingDialog,
  type ComputerUseClipboardReply,
  type ComputerUseDialogReply,
  type ComputerUseUiaActReply,
  type ComputerUseUiaAction,
  type ComputerUseUiaFindReply,
  type ComputerUseUiaItem,
  type ComputerUseUiaListReply,
  type ComputerUseUiaRemovedItem,
  type ComputerUseUiaWaitReply,
  type ComputerUseUiaWmReply,
  type ComputerUseWinActReply,
  type ComputerUseWindowInfo,
  type GuestTcpChannel,
} from "../../shared/computer-use.ts";
import { parseBridgeInfo } from "./bridge-ready.ts";
import type { ComputerUseFailure } from "../../shared/computer-use.ts";

export interface GuestScreenshot {
  jpeg: Uint8Array;
  /** 回图尺寸（按 maxWidth 缩过的那张图） */
  width: number;
  height: number;
  /** 沙箱物理屏尺寸 */
  nativeWidth: number;
  nativeHeight: number;
  /** region 截图裁剪框左上角的整屏物理像素（缺省 = 整屏） */
  originX?: number;
  originY?: number;
  /** 密码框遮罩与用户在场（桥 0.12.0；缺省 = 老桥不报） */
  capture?: ComputerUseCaptureInfo;
}

/**
 * 一条「带 JPEG 兄弟文件」的命令的回执（像素截图与页面截图共用同一条通道）。
 * resp 是桥给的**其余扁平字段**（url / title / 尺寸…），调用方按自己的命令验字段。
 */
export interface GuestShot {
  jpeg: Uint8Array;
  resp: Record<string, unknown>;
}

/** win-shot 的回执（字段已验过类型与正负；hwnd 是窗口句柄，title 是那个窗口的标题） */
export interface GuestWindowShot {
  jpeg: Uint8Array;
  width: number;
  height: number;
  /** 窗口自己的物理像素尺寸（不是屏幕尺寸——坐标不能混用） */
  nativeWidth: number;
  nativeHeight: number;
  hwnd: number;
  title: string;
  restoredFromMinimized: boolean;
  /** 同 GuestScreenshot.capture */
  capture?: ComputerUseCaptureInfo;
}

/**
 * 回执里的「遮罩 + 谁在场」（桥 0.12.0）。**老桥（< 0.12.0）没有这几个字段，回 undefined**：
 * 那时我们不能断言「遮了」也不能断言「没遮」，两条都是谎话；审计里就不写这两个键。
 * maskedRegions 是唯一的门槛字段：它在，其余四个才可信（它们是同一次回执同一条拼法拼出来的）。
 */
function captureFrom(resp: Record<string, unknown>): ComputerUseCaptureInfo | undefined {
  const maskedRegions = resp.maskedRegions;
  if (typeof maskedRegions !== "number" || !Number.isFinite(maskedRegions) || maskedRegions < 0) return undefined;
  const capture: ComputerUseCaptureInfo = {
    maskedRegions: Math.round(maskedRegions),
    maskListed: resp.maskListed === true,
    maskStale: resp.maskStale === true,
    maskCacheAgeMs: numberOr(resp.maskCacheAgeMs, -1),
    userTyping: resp.userTyping === true,
  };
  // 0.18.0 的三个字段：老桥没有就保持 undefined（不是 false——「不知道」与「没降级」是两件事）。
  if (typeof resp.maskEnumerated === "boolean") capture.maskEnumerated = resp.maskEnumerated;
  if (typeof resp.maskDurationMs === "number" && Number.isFinite(resp.maskDurationMs) && resp.maskDurationMs >= 0) {
    capture.maskDurationMs = Math.round(resp.maskDurationMs);
  }
  if (typeof resp.maskFallback === "boolean") capture.maskFallback = resp.maskFallback;
  return capture;
}

/**
 * 向 guest 桥要一张**窗口**截图（win-shot）。与 fetchGuestScreenshot 同一条通道、同一道
 * 文件名闸门，但几何是**窗口自己的**物理像素。
 *
 * 失败时错误原话抛出——尤其是桥那句「这个窗口拍不到（…）——改用整桌面截图或
 * computer_screenshot」：那是模型唯一的换路指示，宿主**不得**改写成别的意思。
 */
export async function fetchGuestWindowShot(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<GuestWindowShot> {
  const shot = await fetchGuestShot(outDir, computerUseGuestCommands.winShot, fields, timeoutMs);
  const resp = shot.resp;
  const nativeWidth = resp.nativeWidth;
  const nativeHeight = resp.nativeHeight;
  const width = resp.width;
  const height = resp.height;
  const hwnd = resp.hwnd;
  const title = resp.title;
  if (
    typeof nativeWidth !== "number" ||
    typeof nativeHeight !== "number" ||
    nativeWidth <= 0 ||
    nativeHeight <= 0 ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    width <= 0 ||
    height <= 0 ||
    typeof hwnd !== "number" ||
    hwnd <= 0 ||
    typeof title !== "string"
  ) {
    throw new BridgeProtocolError("window-shot-shape");
  }
  const capture = captureFrom(resp);
  return {
    jpeg: shot.jpeg,
    width,
    height,
    nativeWidth,
    nativeHeight,
    hwnd,
    title,
    restoredFromMinimized: resp.restoredFromMinimized === true,
    ...(capture === undefined ? {} : { capture }),
  };
}

/**
 * win-list：只读枚举可截图的顶层窗口。每一项都按契约验一遍（字段缺了就跳过那一条，
 * 不把半成品窗口交给调用方——模型靠 hwnd 指窗口，半个窗口比没有更危险）。
 */
export async function fetchGuestWindowList(
  outDir: string,
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<ComputerUseWindowInfo[]> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.winList, {}, timeoutMs);
  const list = resp.windows;
  if (!Array.isArray(list)) {
    throw new BridgeProtocolError("window-list-shape");
  }
  const windows: ComputerUseWindowInfo[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    const hwnd = row.hwnd;
    const title = row.title;
    if (typeof hwnd !== "number" || hwnd <= 0 || typeof title !== "string") continue;
    windows.push({
      hwnd,
      title,
      process: typeof row.process === "string" ? row.process : "",
      className: typeof row.className === "string" ? row.className : "",
      x: numberOr(row.x, 0),
      y: numberOr(row.y, 0),
      w: numberOr(row.w, 0),
      h: numberOr(row.h, 0),
      minimized: row.minimized === true,
      visible: row.visible !== false,
    });
  }
  return windows;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * uia-list：列出一个窗口里可动作的控件（桥 0.10.0；0.14.0 起 ref 带代次、可回 diff）。
 *
 * 每一项都按契约验一遍（缺字段的那一条跳过）：模型靠 ref / name 指控件，
 * 半条记录比没有更危险——它会拿着一个不存在的 ref 去 uia-act。
 * 失败时桥的人话原话抛出（「这个控件不支持…」「目标窗口没有响应（UIA 调用超时…）」），
 * 宿主不改写：那是模型唯一的下一步指示。
 *
 * **ref 的形状是硬契约**（0.14.0 起是 `g12:r3`）：读不出代次就没法校验「这个 ref 属于哪一代」，
 * 而校验失败正是「静默点到别的控件上」唯一的闸门。所以这里不猜、不兜底一个假 ref——
 * 直接报一句能定位的话（桥版本对不上 / 响应被截断）。
 */
export async function fetchGuestUiaList(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(computerUseGuestCommands.uiaList),
): Promise<ComputerUseUiaListReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.uiaList, fields, timeoutMs);
  const hwnd = resp.hwnd;
  if (typeof hwnd !== "number" || hwnd <= 0) {
    throw new BridgeProtocolError("uia-list-hwnd");
  }
  const windowRaw = resp.window;
  const window =
    typeof windowRaw === "object" && windowRaw !== null
      ? {
          title: stringOr((windowRaw as Record<string, unknown>).title, ""),
          className: stringOr((windowRaw as Record<string, unknown>).className, ""),
        }
      : { title: "", className: "" };
  const list = resp.items;
  if (!Array.isArray(list)) {
    throw new BridgeProtocolError("uia-list-items");
  }
  // generation 在这里而不是在最前面判：缺 items / hwnd 是「响应形状不对」，先说更具体的那一条
  const generation = resp.generation;
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation <= 0) {
    throw new BridgeProtocolError("uia-list-generation");
  }
  const items: ComputerUseUiaItem[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const ref = row.ref;
    // 半条记录跳过（与 ref 越界同一条纪律）：模型拿着一个读不出代次的 ref 去 act 只会更糟。
    // 整张表都是旧格式的情形由上面的 generation 闸门拦（那是版本不对，不是个别脏数据）。
    if (typeof ref !== "string" || !UIA_REF_TOKEN.test(ref)) continue;
    const patterns: string[] = [];
    if (Array.isArray(row.patterns)) {
      for (const pattern of row.patterns) {
        if (typeof pattern === "string" && pattern !== "") patterns.push(pattern);
      }
    }
    const item: ComputerUseUiaItem = {
      ref,
      stableId: stringOr(row.stableId, ""),
      name: stringOr(row.name, ""),
      controlType: stringOr(row.controlType, ""),
      automationId: stringOr(row.automationId, ""),
      className: stringOr(row.className, ""),
      x: numberOr(row.x, 0),
      y: numberOr(row.y, 0),
      w: numberOr(row.w, 0),
      h: numberOr(row.h, 0),
      patterns,
      enabled: row.enabled !== false,
      offscreen: row.offscreen === true,
      // 老桥（< 0.12.0）不报这个字段：当 false——遮罩在那种桥上根本不会发生，
      // 把它当 true 只会让模型对一个其实没遮的窗口说「密码框已遮」。
      isPassword: row.isPassword === true,
    };
    // 第二批状态（桥 0.18.0，P0-2）：老桥没有就不写这几个可选字段。
    if (typeof row.value === "string") item.value = row.value;
    if (row.valueMasked === true) {
      item.valueMasked = true;
      if (typeof row.valueLength === "number" && row.valueLength >= 0) item.valueLength = row.valueLength;
    }
    if (typeof row.readOnly === "boolean") item.readOnly = row.readOnly;
    if (row.toggleState === "off" || row.toggleState === "on" || row.toggleState === "indeterminate") {
      item.toggleState = row.toggleState;
    }
    if (
      row.expandState === "collapsed" ||
      row.expandState === "expanded" ||
      row.expandState === "partial" ||
      row.expandState === "leaf"
    ) {
      item.expandState = row.expandState;
    }
    if (typeof row.selected === "boolean") item.selected = row.selected;
    const rangeRaw = row.range;
    if (typeof rangeRaw === "object" && rangeRaw !== null) {
      const range = rangeRaw as Record<string, unknown>;
      if (
        typeof range.value === "number" &&
        typeof range.min === "number" &&
        typeof range.max === "number"
      ) {
        item.range = { value: range.value, min: range.min, max: range.max };
      }
    }
    if (
      row.windowVisualState === "normal" ||
      row.windowVisualState === "maximized" ||
      row.windowVisualState === "minimized"
    ) {
      item.windowVisualState = row.windowVisualState;
    }
    if (row.change === "added" || row.change === "changed") {
      item.change = row.change;
      const changedRaw = row.changed;
      if (Array.isArray(changedRaw)) {
        const changed: string[] = [];
        for (const field of changedRaw) {
          if (typeof field === "string" && field !== "") changed.push(field);
        }
        if (changed.length > 0) item.changed = changed;
      }
    }
    items.push(item);
  }
  const removed: ComputerUseUiaRemovedItem[] = [];
  if (Array.isArray(resp.removed)) {
    for (const entry of resp.removed) {
      if (typeof entry !== "object" || entry === null) continue;
      const row = entry as Record<string, unknown>;
      const stableId = typeof row.stableId === "string" ? row.stableId : "";
      if (stableId === "") continue;
      removed.push({
        stableId,
        name: stringOr(row.name, ""),
        controlType: stringOr(row.controlType, ""),
      });
    }
  }
  const reply: ComputerUseUiaListReply = {
    hwnd,
    window,
    generation,
    mode: resp.mode === "diff" ? "diff" : "full",
    items,
    removed,
    unchanged: Math.max(0, Math.round(numberOr(resp.unchanged, 0))),
    // 只挪了位置的条数（老桥没有这个字段 → 0）：不逐个列，但要让模型知道「有 N 个动了」
    rectMoved: Math.max(0, Math.round(numberOr(resp.rectMoved, 0))),
    truncated: resp.truncated === true,
    passwordFields: Math.max(0, Math.round(numberOr(resp.passwordFields, 0))),
    editFields: Math.max(0, Math.round(numberOr(resp.editFields, 0))),
  };
  if (reply.mode === "diff") {
    const since = resp.since;
    if (typeof since === "number" && Number.isInteger(since) && since > 0) reply.since = since;
  }
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

/** ref token 的形状（桥 0.14.0）：`g<代次>:r<序号>`，两半都是正整数 */
const UIA_REF_TOKEN = /^g[1-9][0-9]*:r[1-9][0-9]*$/;

/** uia-act 的三个动作（与契约 ComputerUseUiaAction 同一份；桥里有一份必须逐字一致的名字）。
 *  focus 已删除（桥 0.11.0）：它动的是桌面级键盘焦点，不再是一个合法动作。 */
const UIA_ACTIONS: readonly string[] = [
  "invoke",
  "setValue",
  "selection",
  "select",
  "deselect",
  "addToSelection",
  "toggle",
  "expand",
  "collapse",
  "rangeValue",
  "scroll",
  "scrollIntoView",
  "realize",
  "windowMinimize",
  "windowMaximize",
  "windowRestore",
  "windowClose",
];

/**
 * uia-act：对一个控件执行 UIA 模式（桥 0.10.0）。
 *
 * 回执里 `autoSetFocus` 是**真值**（桥把 IUIAutomation2 的开关置 false 后读回确认）：
 * false 意味着这一次动作可能把窗口带到前台，上层要把这句警告交给模型。
 */
export async function fetchGuestUiaAct(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(computerUseGuestCommands.uiaAct),
): Promise<ComputerUseUiaActReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.uiaAct, fields, timeoutMs);
  const hwnd = resp.hwnd;
  const action = resp.action;
  const usedPattern = resp.usedPattern;
  if (typeof hwnd !== "number" || hwnd <= 0) throw new BridgeProtocolError("uia-act-hwnd");
  if (typeof action !== "string" || !UIA_ACTIONS.includes(action)) {
    throw new BridgeProtocolError("uia-act-action");
  }
  if (typeof usedPattern !== "string" || usedPattern === "") {
    throw new BridgeProtocolError("uia-act-pattern");
  }
  const reply: ComputerUseUiaActReply = {
    hwnd,
    action: action as ComputerUseUiaAction,
    usedPattern,
    name: stringOr(resp.name, ""),
    controlType: stringOr(resp.controlType, ""),
    autoSetFocus: resp.autoSetFocus !== false,
    elapsedMs: numberOr(resp.elapsedMs, 0),
  };
  if (typeof resp.autoSetFocusWarning === "string" && resp.autoSetFocusWarning !== "") {
    reply.autoSetFocusWarning = resp.autoSetFocusWarning;
  }
  // 应用级准入（桥 0.11.0 的观察模式）：老桥没这几个字段，parse 回 null，回执照常
  const admission = parseComputerUseAdmission(resp);
  if (admission !== null) reply.admission = admission;
  // setValue 的读回（桥 0.15.0）：delivery + evidence 一起透传。缺 / 形状不对就当作
  // 「桥没说」——老桥与其它动作本来就没有这两个字段，上层按没证据处理（会被降档）。
  const delivery = parseComputerUseDelivery(resp.delivery);
  if (delivery !== undefined) reply.delivery = delivery;
  const readback = parseComputerUseEvidence(resp.evidence);
  if (readback !== undefined) reply.evidence = readback;
  return reply;
}

/**
 * uia-wait（桥 0.18.0，P0-2）：条件轮询。到点没命中是正常回执（matched:false），不是错误。
 * state 的形状由桥决定，原样透传（模型读得懂 exists / toggleState / range）。
 */
export async function fetchGuestUiaWait(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(computerUseGuestCommands.uiaWait),
): Promise<ComputerUseUiaWaitReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.uiaWait, fields, timeoutMs);
  const hwnd = resp.hwnd;
  if (typeof hwnd !== "number" || hwnd <= 0) throw new BridgeProtocolError("uia-list-hwnd");
  const condition = stringOr(resp.condition, "");
  if (condition === "") throw new BridgeProtocolError("uia-act-action");
  const stateRaw = resp.state;
  const state =
    typeof stateRaw === "object" && stateRaw !== null ? (stateRaw as Record<string, unknown>) : {};
  return {
    hwnd,
    condition,
    matched: resp.matched === true,
    timedOut: resp.timedOut === true,
    polls: Math.max(0, Math.round(numberOr(resp.polls, 0))),
    elapsedMs: Math.max(0, Math.round(numberOr(resp.elapsedMs, 0))),
    state,
  };
}

/**
 * uia-wm（桥 0.18.0，P0-4）：会话内 PostMessage。回执字段按动作带（type 有 posted/expected，
 * click 有 x/y/clientX/clientY）；这里只验共同字段，其余可选。
 */
export async function fetchGuestUiaWm(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(computerUseGuestCommands.wmAct),
): Promise<ComputerUseUiaWmReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.wmAct, fields, timeoutMs);
  const hwnd = resp.hwnd;
  const action = resp.action;
  if (typeof hwnd !== "number" || hwnd <= 0) throw new BridgeProtocolError("uia-list-hwnd");
  if (action !== "type" && action !== "click") throw new BridgeProtocolError("uia-act-action");
  const reply: ComputerUseUiaWmReply = {
    hwnd,
    action,
    targetHwnd: numberOr(resp.targetHwnd, 0),
    name: stringOr(resp.name, ""),
    controlType: stringOr(resp.controlType, ""),
    elapsedMs: numberOr(resp.elapsedMs, 0),
  };
  if (typeof resp.posted === "number") reply.posted = resp.posted;
  if (typeof resp.expected === "number") reply.expected = resp.expected;
  if (typeof resp.x === "number") reply.x = resp.x;
  if (typeof resp.y === "number") reply.y = resp.y;
  if (typeof resp.clientX === "number") reply.clientX = resp.clientX;
  if (typeof resp.clientY === "number") reply.clientY = resp.clientY;
  if (typeof resp.strategy === "string" && resp.strategy !== "") reply.strategy = resp.strategy;
  if (typeof resp.invoked === "boolean") reply.invoked = resp.invoked;
  if (typeof resp.delivered === "boolean") reply.delivered = resp.delivered;
  if (typeof resp.verified === "boolean") reply.verified = resp.verified;
  if (typeof resp.readbackSource === "string" && resp.readbackSource !== "") reply.readbackSource = resp.readbackSource;
  const delivery = parseComputerUseDelivery(resp.delivery);
  if (delivery !== undefined) reply.delivery = delivery;
  const evidence = parseComputerUseEvidence(resp.evidence);
  if (evidence !== undefined) reply.evidence = evidence;
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

/** win-act（桥 0.18.0，P0-6）：窗口动作 + 新窗口检测 */
export async function fetchGuestWinAct(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<ComputerUseWinActReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.winAct, fields, timeoutMs);
  const hwnd = resp.hwnd;
  if (typeof hwnd !== "number" || hwnd <= 0) throw new BridgeProtocolError("uia-list-hwnd");
  const newWindows: string[] = [];
  if (Array.isArray(resp.newWindows)) {
    for (const title of resp.newWindows) {
      if (typeof title === "string" && title !== "") newWindows.push(title);
    }
  }
  const reply: ComputerUseWinActReply = {
    action: stringOr(resp.action, ""),
    hwnd,
    title: stringOr(resp.title, ""),
    newWindows,
    newWindowCount: Math.max(0, Math.round(numberOr(resp.newWindowCount, newWindows.length))),
  };
  if (typeof resp.activated === "boolean") reply.activated = resp.activated;
  if (typeof resp.frontHwnd === "number") reply.frontHwnd = resp.frontHwnd;
  if (typeof resp.closed === "boolean") reply.closed = resp.closed;
  if (typeof resp.applied === "boolean") reply.applied = resp.applied;
  if (typeof resp.minimized === "boolean") reply.minimized = resp.minimized;
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

/** dialog（桥 0.18.0，P0-6）：文件对话框填路径 / 确认 / 取消 */
export async function fetchGuestDialog(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<ComputerUseDialogReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.dialog, fields, timeoutMs);
  const kind = resp.dialogKind;
  const reply: ComputerUseDialogReply = {
    action: stringOr(resp.action, "fill") as ComputerUseDialogReply["action"],
    dialogKind: kind === "open" || kind === "save" || kind === "folder" ? kind : "unknown",
    title: stringOr(resp.title, ""),
  };
  if (typeof resp.pathSet === "boolean") reply.pathSet = resp.pathSet;
  if (typeof resp.closed === "boolean") reply.closed = resp.closed;
  if (typeof resp.readback === "string") reply.readback = resp.readback;
  if (typeof resp.strategy === "string" && resp.strategy !== "") reply.strategy = resp.strategy;
  if (typeof resp.cleaned === "boolean") reply.cleaned = resp.cleaned;
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

/** clipboard（桥 0.18.0，P0-6）：只有设置里开了共享才下发 */
export async function fetchGuestClipboard(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<ComputerUseClipboardReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.clipboard, fields, timeoutMs);
  const action = resp.action === "write" ? "write" : "read";
  const reply: ComputerUseClipboardReply = { action };
  if (typeof resp.hasText === "boolean") reply.hasText = resp.hasText;
  if (typeof resp.truncated === "boolean") reply.truncated = resp.truncated;
  if (typeof resp.length === "number") reply.length = resp.length;
  if (typeof resp.text === "string") reply.text = resp.text;
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

/** uia-find（桥 0.18.0，P0-3）：虚拟列表按属性定位 + ScrollIntoView，回执不带 ref。 */
export async function fetchGuestUiaFind(
  outDir: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(computerUseGuestCommands.uiaFind),
): Promise<ComputerUseUiaFindReply> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.uiaFind, fields, timeoutMs);
  const hwnd = resp.hwnd;
  if (typeof hwnd !== "number" || hwnd <= 0) throw new BridgeProtocolError("uia-list-hwnd");
  const reply: ComputerUseUiaFindReply = {
    hwnd,
    found: resp.found === true,
    property: stringOr(resp.property, ""),
    value: stringOr(resp.value, ""),
    elapsedMs: numberOr(resp.elapsedMs, 0),
  };
  if (typeof resp.name === "string") reply.name = resp.name;
  if (typeof resp.controlType === "string") reply.controlType = resp.controlType;
  if (typeof resp.stableId === "string") reply.stableId = resp.stableId;
  if (typeof resp.x === "number") reply.x = resp.x;
  if (typeof resp.y === "number") reply.y = resp.y;
  if (typeof resp.w === "number") reply.w = resp.w;
  if (typeof resp.h === "number") reply.h = resp.h;
  if (typeof resp.scrolledIntoView === "boolean") reply.scrolledIntoView = resp.scrolledIntoView;
  if (typeof resp.note === "string" && resp.note !== "") reply.note = resp.note;
  return reply;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/**
/**
 * resp 里的 jpeg 字段必须是**纯文件名**（`cmd-000001.jpg` 这种），不许带目录、不许有 `..`。
 *
 * 为什么必须有这一关：resp 是 guest 进程写的内容，是整条协议里**唯一的不可信输入**。
 * 直接 `join(cmdDir, jpegName)` 的话，被攻陷 / 被换掉的 guest 回一个
 * `..\..\Users\<me>\.ssh\id_ed25519`，宿主就会替它把任意文件读出来、base64 之后
 * 经 IPC 送进 renderer（2026-10-14 审查意见 A）。
 *
 * 用 `win32.basename` 而不是 posix 的：宿主的路径规则是 Windows，`..\..\x` 在 posix
 * 眼里只是一个普通文件名（不含 `/`），只有 win32 才认反斜杠。
 */
export function isPlainScreenshotFileName(name: string): boolean {
  return name !== "" && name === win32.basename(name) && !name.includes("..");
}

/**
 * 桥不应答时的放弃线已上提到 shared/computer-use.ts，**按命令类分两条**：
 * 像素 / 桌面命令 GUEST_COMMAND_TIMEOUT_MS（45s），浏览器命令 COMPUTER_USE_CDP_TIMEOUT_MS（70s）。
 * 取哪条由 computerUseGuestTimeoutMs 决定（agent 侧的 broker 兜底也按它排，注释与理由在那边）。
 */

/** 等响应文件的轮询节奏（映射文件夹同步即时，这只是读盘节奏） */
const RESP_POLL_INTERVAL_MS = 200;

/** 进程内单调递增序号（每次沙箱会话 out/cmd 会被清空，不会撞上一局的文件） */
let commandSeq = 0;

/**
 * 新一局沙箱开始：命令序号归零。
 *
 * 为什么必须有它：guest 桥的轮询是**直探下一个序号的文件名**（`cmd-<6 位>.req.json`，
 * 见 guest-bridge/Program.cs 的 PollOnce），它从 1 起数。宿主计数器要是接着上一局的
 * 数字往下走（模块级变量不随沙箱重启归零），桥的快路径就永远落空，得等 4 秒一次的
 * 全量枚举对齐——那正是「开机第一条命令平白慢 4 秒」。沙箱每次 start() 都把 out/cmd
 * 整个删掉（sandbox.ts），所以序号回到 1 不会撞上任何旧文件。
 */
export function resetGuestCommandSeq(): void {
  commandSeq = 0;
  closeTcpState();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Resp = Record<string, unknown>;

/**
 * 桥**明确拒绝**了一条命令（回执 `ok:false`）。除了那句人话，把回执里的 `delivery` 带出来：
 * 「确定没做成」（参数非法 / SendInput 返回值不对）与「不知道成没成」（超时 / 桥没响应）对模型
 * 是两件事——前者可以放心重试，后者必须先看一眼屏幕（见 shared/computer-use.ts 的五档语义）。
 *
 * 为什么用错误子类而不是把回执挂在 Error 上：调用方已经按「失败 = 一句人话」处理，
 * 多出来的这一档必须是**有类型**的，不能靠改对象形状。
 */
export class GuestCommandRejected extends Error {
  /** 桥回的 raw detail（原文 / 机器事实）；最终中英文组句在 agent formatter */
  readonly detail: string | undefined;
  readonly delivery: ComputerUseDelivery | undefined;
  /**
   * 桥回执里的机器可读错误码（`password-field` / `dialog-pending`）。缺省 = 老桥 / 普通参数错误。
   * 有了它，宿主不需要靠中文正则认密码拒绝或 pending dialog，中英文案也不会漂。
   */
  readonly errorCode: string | undefined;
  /** 桥声明这个失败之后会话仍可用（dialog-pending：先 sandbox_dialog 再重试） */
  readonly recoverable: boolean;
  /** dialog-pending 时桥附带的对话框事实（type / message / handled） */
  readonly dialog: ComputerUsePendingDialog | undefined;

  constructor(
    detail: string | undefined,
    delivery: ComputerUseDelivery | undefined,
    errorCode?: string,
    recoverable?: boolean,
    dialog?: ComputerUsePendingDialog,
  ) {
    super(detail !== undefined && detail !== "" ? detail : (errorCode ?? "guest-command-rejected"));
    this.name = "GuestCommandRejected";
    this.detail = detail;
    this.delivery = delivery;
    this.errorCode = errorCode;
    this.recoverable = recoverable === true;
    this.dialog = dialog;
  }
}

/** 桥命令超时：带 command / timeoutMs，由 formatter 按界面语言组句 */
export class GuestCommandTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  constructor(command: string, timeoutMs: number) {
    super(`guest command timed out: ${command} (${timeoutMs}ms)`);
    this.name = "GuestCommandTimeoutError";
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

/** TCP 在飞失败（已发出但回执丢失 / 通道断了）：带 command 与原因事实 */
export class BridgeTransportError extends Error {
  readonly command: string;
  readonly detail: string;
  constructor(command: string, detail: string) {
    super(`bridge transport error: ${command}: ${detail}`);
    this.name = "BridgeTransportError";
    this.command = command;
    this.detail = detail;
  }
}

/** 桥回执 / 请求形状不对：带机器变体名，最终文案在 formatter */
export class BridgeProtocolError extends Error {
  readonly variant: string;
  readonly detail: string | undefined;
  readonly command: string | undefined;
  constructor(variant: string, detail?: string, command?: string) {
    super(detail === undefined ? `bridge protocol error: ${variant}` : `bridge protocol error: ${variant}: ${detail}`);
    this.name = "BridgeProtocolError";
    this.variant = variant;
    this.detail = detail;
    this.command = command;
  }
}

/** 任意桥调用异常 → 结构化失败（主进程只分类 / 透传事实，不组句） */
export function failureFromBridgeError(cause: unknown): ComputerUseFailure {
  if (cause instanceof GuestCommandTimeoutError) {
    return { code: "guest-timeout", params: { action: cause.command, timeoutMs: cause.timeoutMs } };
  }
  if (cause instanceof BridgeTransportError) {
    return { code: "guest-transport-error", params: { action: cause.command }, detail: cause.detail };
  }
  if (cause instanceof BridgeProtocolError) {
    return {
      code: "guest-protocol-error",
      params: {
        variant: cause.variant,
        ...(cause.command === undefined ? {} : { action: cause.command }),
      },
      ...(cause.detail === undefined ? {} : { detail: cause.detail }),
    };
  }
  if (cause instanceof GuestCommandRejected) {
    return { code: "guest-error", ...(cause.detail === undefined ? {} : { detail: cause.detail }) };
  }
  return { code: "guest-error", detail: cause instanceof Error ? cause.message : String(cause) };
}

/** 桥明确拒绝时记一行日志（原文只进日志 / 分类，不出现在回执句子里） */
function logGuestRejection(resp: Resp, raw: string | undefined): void {
  if (raw === undefined || raw === "") return;
  const code = resp["errorCode"];
  if (code === COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE || code === COMPUTER_USE_DIALOG_PENDING_ERROR_CODE) {
    console.warn(`[computer-use] guest 桥错误（原文）：${raw}`);
  }
}

function parseResp(raw: string): Resp | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null; // 半截文件（桥是原子写，极小概率撞上同步抖动）——下轮再读
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  if (typeof (parsed as Resp).ok !== "boolean") return null;
  return parsed as Resp;
}

// ── TCP 命令通道（桥 0.8.0）：优先走它，没就绪就走文件协议 ──────────────────
//
// 协议与常量在 shared/computer-use.ts（bridgeTcpFields / bridgeTcpHello）。这里的职责只有：
//   1. 从 out/bridge.json 读出通道（老桥没有 port → null → 纯文件协议，行为与改动前一致）；
//   2. 把建连从命令路径里拿出去：**后台探活**（见 PROBE_DELAYS_MS 那一节），命令永不为
//      「通道还没好」等时间——真机开局那次 10 秒就是被同步建连 + 冷却吃掉的；
//   2b. 每条命令发送前在同一条连接上打一发 ping（见 probeLink）：真沙箱里宿主→guest 的 TCP
//      是**间歇可达**的（2026-10-25 真机：ICMP 与 TCP 都忽通忽不通，同一段 60 秒里连 8 次
//      全没到 guest）。所以 TCP 只能当机会型加速器：探活不过就这一条命令改走文件，不报错。
//   3. 探活失败用短退避再试一轮，全失败才进 10s 冷却；冷却结束后自动再起一轮；
//   4. 把「已发出去但没等到回执」与「根本没发出去」分开：前者**不许重放**（一次点击不能
//      变成两下），后者可以安全、透明地回退。

/** 一条在飞请求的等待者 */
interface PendingTcpRequest {
  resolve: (message: Record<string, unknown>) => void;
  reject: (cause: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * 内部桥请求的命令 id（命令幂等，桥 0.18.0）。
 *
 * **不是模型工具契约的一部分**：它在 bridge-client 这一层生成，随 fields 一起下发；模型看不到
 * 它，也不需要看到。同一次逻辑下发在两条通道（TCP → 文件回退）之间复用同一个 id——这是
 * 幂等真正保护的那条重试路径（写失败在回退前就已经确定，但网络分区下的“发出去了却不知道”
 * 只有桥端的账本能兜住）。
 *
 * 调用方仍可自己传 `fields.commandId`（透传）：需要跨多次调用重试同一个逻辑命令时用。
 */
let guestCommandIdCounter = 0;

/** 生成一个新的 commandId：进程内单调 + 随机前缀，桥端只当不透明字符串 */
export function newGuestCommandId(): string {
  guestCommandIdCounter += 1;
  return `cid-${process.pid.toString(36)}-${Date.now().toString(36)}-${guestCommandIdCounter.toString(36)}`;
}

/**
 * TCP 失败的三种形态，区别只在一个问题：**这条命令发出去了吗**。
 *   undispatched —— 没发出去（连不上 / 握手被拒 / 写失败）：可以安全地回退文件协议；
 *   timeout      —— 发出去了但没等到回执：不许重放，报一句能照着做的话并进入冷却；
 *   closed       —— 发出去了、连接断了：同上。
 */
type TcpFailureKind = "undispatched" | "timeout" | "closed";

class TcpFailure extends Error {
  readonly kind: TcpFailureKind;

  constructor(kind: TcpFailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

type TcpAttempt =
  | { kind: "reply"; resp: Resp; jpegInline?: Uint8Array }
  | { kind: "fallback"; reason: string }
  | { kind: "failed"; error: Error };

/** 一条复用到底的连接（一行一条 JSON；回执按 id 对号，多请求可以同时在飞） */
class GuestTcpLink {
  readonly socket: Socket;
  private buffer = "";
  private readonly pending = new Map<number, PendingTcpRequest>();
  private helloWaiter: PendingTcpRequest | null = null;
  private closedReason: string | null = null;
  private nextId = 0;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (cause: Error) => this.fail(`连接出错：${cause.message}`));
    socket.on("close", () => this.fail("连接被关"));
  }

  /** 首行 hello + token，等桥回 hello-ok；失败一律算「没发出去」（此时还没有命令在飞） */
  async handshake(token: string, timeoutMs: number): Promise<void> {
    if (this.closedReason !== null) throw new TcpFailure("undispatched", this.closedReason);
    const reply = this.waitForHello(timeoutMs);
    try {
      this.socket.write(`${JSON.stringify({ t: bridgeTcpHello.type, token })}\n`);
    } catch (cause) {
      throw new TcpFailure("undispatched", cause instanceof Error ? cause.message : String(cause));
    }
    const message = await reply;
    const type = message["t"];
    if (type === bridgeTcpHello.ok) return;
    throw new TcpFailure(
      "undispatched",
      type === bridgeTcpHello.fail ? "桥回 hello-fail（令牌不符）" : `桥的握手回执异常：${String(type)}`,
    );
  }

  request(
    command: string,
    fields: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (this.closedReason !== null) return Promise.reject(new TcpFailure("undispatched", this.closedReason));
    const id = (this.nextId += 1);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 读超时：连接已经不可信，扭断它；这条命令**不重放**
        this.pending.delete(id);
        reject(new TcpFailure("timeout", `读回执超时（${timeoutMs}ms）`));
        this.destroy(`读回执超时（${timeoutMs}ms）`);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(`${JSON.stringify({ id, command, fields })}\n`);
      } catch (cause) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new TcpFailure("undispatched", cause instanceof Error ? cause.message : String(cause)));
        this.destroy("写入失败");
      }
    });
  }

  close(): void {
    this.destroy("客户端关闭连接");
  }

  private waitForHello(timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.helloWaiter = null;
        reject(new TcpFailure("undispatched", `握手超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.helloWaiter = { resolve, reject, timer };
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (at < 0) break;
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line !== "") this.onLine(line);
    }
    // 单帧上限：被换掉的 guest 不该能把宿主的主进程内存吃掉
    if (this.buffer.length > 16 * 1024 * 1024) this.destroy("单帧超过 16MB");
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // 不是合法 JSON 的行只能忽略（断帧由超时兜底）
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = parsed as Record<string, unknown>;
    const id = message["id"];
    if (typeof id === "number") {
      const wait = this.pending.get(id);
      if (wait !== undefined) {
        this.pending.delete(id);
        clearTimeout(wait.timer);
        wait.resolve(message);
        return;
      }
    }
    const hello = this.helloWaiter;
    if (hello !== null) {
      this.helloWaiter = null;
      clearTimeout(hello.timer);
      hello.resolve(message);
    }
  }

  private destroy(reason: string): void {
    try {
      this.socket.destroy();
    } catch {
      // 已经断了
    }
    this.fail(reason);
  }

  /** 连接不可用了：所有在飞请求都按「发出去了但没回执」结算 */
  private fail(reason: string): void {
    if (this.closedReason === null) this.closedReason = reason;
    for (const [id, wait] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(wait.timer);
      wait.reject(new TcpFailure("closed", reason));
    }
    const hello = this.helloWaiter;
    if (hello !== null) {
      this.helloWaiter = null;
      clearTimeout(hello.timer);
      hello.reject(new TcpFailure("undispatched", reason));
    }
  }
}

/** 一局沙箱的通道状态（resetGuestCommandSeq / 换 outDir 时整体作废） */
interface TcpChannelState {
  outDir: string;
  channel: GuestTcpChannel | null;
  link: GuestTcpLink | null;
  cooldownUntil: number;
  /** 上一次打出来的通道选择日志（同一个结论不重复刷屏）；空串 = 还没打过 */
  loggedChannel: string;
  /** 已排上的探活定时器（非空 = 不再排第二个） */
  probeTimer: NodeJS.Timeout | null;
  /** 正在试（一次只跑一个，不并发撞同一个端口） */
  probing: boolean;
  /** 本轮短退避已试了几次（成功后 / 进冷却后归零） */
  burstAttempts: number;
  /** 从开局算起的累计尝试次数（日志里的「第 N 次尝试后」）；成功也不归零 */
  totalAttempts: number;
  /** 已原样记过几次失败原因（日志预算，见 logProbeFailure） */
  failureLines: number;
  /** 上一次失败原因（日志预算：后文只在原因变了才记） */
  lastFailure: string;
  /** 连续探活失败次数（成功一次就归零；到 2 次进冷却） */
  probeFailures: number;
  /** 探活失败日志的去重账：上次的原因与时刻 */
  probeLogReason: string;
  probeLogAt: number;
  /** 桥自报的防火墙放行结果（bridge.json 的 fwAllowed；undefined = 老桥没这个字段） */
  fwAllowed: boolean | undefined;
  /** 第一次连不上时已经解释过防火墙了吗（只解释一次，不刷屏） */
  fwHintLogged: boolean;
  /** 桥是不是回环模式（bridge.json 的 loopback:true；false = 老桥 / .wsb 那条路） */
  loopback: boolean;
  /** 回环模式连不上时已经解释过了吗（同样只解释一次） */
  loopbackHintLogged: boolean;
}

let tcpState: TcpChannelState | null = null;

function closeTcpState(): void {
  const state = tcpState;
  tcpState = null;
  if (state === null) return;
  if (state.probeTimer !== null) {
    clearTimeout(state.probeTimer);
    state.probeTimer = null;
  }
  if (state.link !== null) state.link.close();
}

/** bridge.json 里我们关心的三件事：TCP 通道、它自报的防火墙状态、是不是回环模式 */
interface BridgeTcpInfo {
  channel: GuestTcpChannel | null;
  fwAllowed: boolean | undefined;
  /** 缺字段一律当 false（老桥 / .wsb：都是 0.0.0.0 + 入站放行那套） */
  loopback: boolean;
}

async function readTcpChannel(outDir: string): Promise<BridgeTcpInfo> {
  try {
    const raw = await readFile(join(outDir, BRIDGE_INFO_FILE), "utf8");
    const info = parseBridgeInfo(raw);
    return { channel: info?.tcp ?? null, fwAllowed: info?.fwAllowed, loopback: info?.loopback === true };
  } catch {
    // 桥还没写通告 / 映射目录还没同步：当老桥，走文件协议
    return { channel: null, fwAllowed: undefined, loopback: false };
  }
}

/**
 * 取（或建）通道状态。`channel` 为空时**每次都重读 bridge.json**：那是宿主本地的一张小文件，
 * 代价可忽略，而好处是桥重启换了端口 / 老桥升级成 0.8.0 的下一条命令就能用上 TCP。
 *
 * 这里**只读本地文件、不碰网络**：TCP 建连一律交给后台探活（armProbe）。命令永远不为
 * 「通道还没好」付时间——真机开局那次 10 秒就是被同步建连 + 冷却吃掉的（2026-10-25）。
 */
async function channelStateFor(outDir: string): Promise<TcpChannelState> {
  if (tcpState === null || tcpState.outDir !== outDir) {
    closeTcpState();
    tcpState = {
      outDir,
      channel: null,
      link: null,
      cooldownUntil: 0,
      loggedChannel: "",
      probeTimer: null,
      probing: false,
      burstAttempts: 0,
      totalAttempts: 0,
      failureLines: 0,
      lastFailure: "",
      probeFailures: 0,
      probeLogReason: "",
      probeLogAt: 0,
      fwAllowed: undefined,
      fwHintLogged: false,
      loopback: false,
      loopbackHintLogged: false,
    };
  }
  const state = tcpState;
  if (state.channel === null) {
    const tcp = await readTcpChannel(outDir);
    state.channel = tcp.channel;
    state.fwAllowed = tcp.fwAllowed;
    state.loopback = tcp.loopback;
  }
  if (state.channel !== null && state.link === null) armProbe(state);
  return state;
}

/** 通道选择日志：一行，同样的结论不重复打（排障时一眼看出走的哪条） */
function logChannel(state: TcpChannelState, line: string): void {
  if (state.loggedChannel === line) return;
  state.loggedChannel = line;
  console.log(`[computer-use] 通道：${line}`);
}

// ── 后台探活（命令不等它）─────────────────────────────────────────────────────
//
// 真机第一轮的两个教训（2026-10-25，沙箱 21209ms 起）：
//  ① 桥通告 bridge.json 之后，guest 的网卡/路由还要几秒才真的能连（通告那一刻连不上不是监听没起）；
//  ② 旧策略「首次失败就 10s 冷却」把开局那几条命令全送给了每跳 6 秒的文件协议。
//
// 所以：建连从命令路径里拿出去，改成后台探活；命令到了没连上就直接走文件协议（不阻塞）。
// 探活失败用短退避再试一轮（间隔 0 / 500ms / 1s / 2s，合计约 3.5s——正好盖住「网卡刚起来」那个窗口），
// 这一轮全失败才进 10s 冷却；冷却结束后**自动再起一轮**，直到连上。

/** 一轮探活的启动间隔（毫秒，从第一发算起）；长度 = 一轮最多试几次 */
const PROBE_DELAYS_MS = [0, 500, 1_000, 2_000] as const;
/** 失败原因全额记录的行数预算：之后只在原因变了时再记（否则 TCP 一直不可用时日志会无限长） */
const PROBE_FAILURE_LOG_LINES = 8;

// ── 每条命令发送前的连接探活 ─────────────────────────────────────────────────
//
// 真沙箱里宿主→guest 的 TCP 是**间歇可达**的（2026-10-25 真机三轮 + 独立的 netecho 监听共同证实：
// 同一段 60 秒里 ICMP 与 TCP 都忽通忽不通，gate.accept 心跳里「已接入 0 条」而宿主连了 8 次）。
// 两端代码都改不动这件事，所以 TCP 降级成**机会型加速器**：发正式命令前先在这条连接上打一发
// ping（健康时 0–1ms），回执没来就说明这条连接已经不可信——**这一条命令干脆不出 TCP**，
// 直接走文件协议（不报错、不重放、不进冷却），命令语义与纯文件协议完全一样。

/**
 * 探活一发的预算。**必须容得下 guest 里排在前面的一条大命令**（Execute 是串行闸门，
 * 实测截图 463ms），否则会把一条健康的连接误判成死的；1.5s 与建连预算同档。
 * 宁可偶尔丢一条健康连接（代价：这条命令走文件 + 后台重连），也不要把一条命令发进黑洞。
 */
const TCP_PROBE_TIMEOUT_MS = 1_500;
/** 连续几次探活失败才进冷却：一次失败只丢这条连接，下一条命令照常重连并再探 */
const PROBE_FAILURES_BEFORE_COOLDOWN = 2;
/** 探活失败日志的去重窗口：同一原因 10s 内只打一行（间歇性丢包会反复触发） */
const PROBE_LOG_DEDUPE_MS = 10_000;

/** 排一次探活；已有排程 / 正在试 / 已经有连接时什么都不做 */
function armProbe(state: TcpChannelState): void {
  if (state.probeTimer !== null || state.probing || state.link !== null) return;
  const waitMs = Math.max(state.cooldownUntil - Date.now(), 0);
  const timer = setTimeout(() => {
    state.probeTimer = null;
    void runProbe(state);
  }, waitMs);
  // 探活不许拖住进程退出（测试里尤其明显）
  timer.unref();
  state.probeTimer = timer;
}

/** 失败原因：前几次逐条记（看得出是超时 / 拒绝 / 握手被拒），之后只在换了原因时记 */
function logProbeFailure(state: TcpChannelState, reason: string): void {
  if (state.failureLines < PROBE_FAILURE_LOG_LINES || reason !== state.lastFailure) {
    console.log(`[computer-use] 通道：TCP 连接失败（第 ${state.totalAttempts} 次）：${reason}`);
    state.failureLines += 1;
    state.lastFailure = reason;
  }
}

/** 一趟探活：连一次（多网卡逐个试在 connectTcpLink 里）；成功就换回 TCP，失败就退避或进冷却 */
async function runProbe(state: TcpChannelState): Promise<void> {
  if (tcpState !== state || state.probing || state.link !== null) return;
  if (Date.now() < state.cooldownUntil) {
    armProbe(state); // 冷却还没过（提前触发了）：靠回冷却末尾
    return;
  }
  if (state.channel === null) {
    const tcp = await readTcpChannel(state.outDir);
    state.channel = tcp.channel;
    state.fwAllowed = tcp.fwAllowed;
    state.loopback = tcp.loopback;
  }
  const channel = state.channel;
  if (tcpState !== state) return;
  if (channel === null) {
    logChannel(state, "文件（TCP 不可用：bridge.json 里没有 port / token / ipv4）");
    return;
  }

  state.probing = true;
  state.burstAttempts += 1;
  state.totalAttempts += 1;
  let opened: { link: GuestTcpLink; address: string } | { reason: string };
  try {
    opened = await connectTcpLink(channel);
  } catch (cause) {
    opened = { reason: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    state.probing = false;
  }
  if (tcpState !== state) {
    // 这一局已经被 reset（停沙箱 / 换目录）：把刚建好的连接丢掉，别再改状态
    if ("link" in opened) opened.link.close();
    return;
  }

  if ("link" in opened) {
    state.link = opened.link;
    state.burstAttempts = 0;
    state.cooldownUntil = 0;
    logChannel(state, `TCP ${opened.address}（第 ${state.totalAttempts} 次尝试后）`);
    return;
  }

  // 桥说它自己没放行防火墙：那「连不上」几乎必然是沙箱弹的那个提示没人点（2026-10-25 真机）。
  // 只解释第一次，后面照常走文件协议——不在这里做任何「等用户点」的假设。
  if (state.fwAllowed === false && !state.fwHintLogged) {
    state.fwHintLogged = true;
    console.log(
      "[computer-use] 通道：TCP 连不上，且沙箱防火墙未放行（bridge.json 的 fwAllowed=false）——" +
        "用户需要在沙箱里点「允许」；在点之前一律走文件协议",
    );
  }
  // 回环模式（0.15.1，L2b）：桥只绑 127.0.0.1、一条 netsh 都没跑（那条后端与宿主同一个内核、
  // 同一套防火墙，去关它就是改用户整机设置）。这里连不上最可能是**跨登录会话的回环被系统策略
  // 拦住**——它不是防火墙没放行，也不该去放行任何东西：退回文件协议（每命令 3–7 秒，功能不变）。
  // 同样只解释一次，之后只在原因变了时记一行。
  if (state.loopback && !state.loopbackHintLogged) {
    state.loopbackHintLogged = true;
    console.log(
      "[computer-use] 通道：回环模式——宿主连不上会话内的 127.0.0.1（跨登录会话可能被策略拦住），" +
        "改走文件协议（每条命令更慢，功能不变；桥本来就没有碰宿主防火墙）",
    );
  }
  logProbeFailure(state, opened.reason);
  const nextDelay = PROBE_DELAYS_MS[state.burstAttempts];
  if (nextDelay !== undefined) {
    const timer = setTimeout(() => {
      state.probeTimer = null;
      void runProbe(state);
    }, nextDelay);
    timer.unref();
    state.probeTimer = timer;
    return;
  }
  // 一轮都没成：进冷却，冷却结束后自动再起一轮（后台，命令照旧走文件协议）
  state.burstAttempts = 0;
  state.cooldownUntil = Date.now() + BRIDGE_TCP_COOLDOWN_MS;
  state.channel = null; // 重读 bridge.json：桥可能重启换端口 / 换令牌
  logChannel(
    state,
    `文件（TCP 暂时连不上：${opened.reason}；${Math.round(BRIDGE_TCP_COOLDOWN_MS / 1000)}s 后后台再试）`,
  );
  armProbe(state);
}

/** 连接结果：失败要带「为什么」（超时 / 拒绝 / 握手被拒——排障时这三个完全不是同一件事） */
type ConnectOutcome = { ok: true; socket: Socket } | { ok: false; reason: string };

/** 连一个地址（含 TCP 握手）；超时 / 出错带回原因（换下一个地址） */
function connectOnce(address: string, port: number, timeoutMs: number): Promise<ConnectOutcome> {
  return new Promise<ConnectOutcome>((resolve) => {
    const socket = connect({ host: address, port });
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (outcome: ConnectOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.removeListener("error", onError);
      if (!outcome.ok) socket.destroy();
      resolve(outcome);
    };
    const onError = (cause: Error): void => {
      const code = (cause as Error & { code?: string }).code;
      finish({ ok: false, reason: `连接失败：${code ?? cause.message}` });
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      // 建连成功之后错误交给 GuestTcpLink；这里留一个空监听，保证 await 期间不会因无监听而抛
      socket.on("error", () => {});
      finish({ ok: true, socket });
    });
    timer = setTimeout(() => finish({ ok: false, reason: `连接超时（${timeoutMs}ms）` }), timeoutMs);
    timer.unref();
  });
}

/** 按 bridge.json 的 ipv4 顺序逐个连（每个 1.5s 含握手）；全失败回原因 */
async function connectTcpLink(
  channel: GuestTcpChannel,
): Promise<{ link: GuestTcpLink; address: string } | { reason: string }> {
  const reasons: string[] = [];
  for (const address of channel.ipv4) {
    const outcome = await connectOnce(address, channel.port, BRIDGE_TCP_CONNECT_TIMEOUT_MS);
    if (!outcome.ok) {
      reasons.push(`${address}:${channel.port} ${outcome.reason}`);
      continue;
    }
    const link = new GuestTcpLink(outcome.socket);
    try {
      await link.handshake(channel.token, BRIDGE_TCP_CONNECT_TIMEOUT_MS);
      return { link, address: `${address}:${channel.port}` };
    } catch (cause) {
      link.close();
      const why = cause instanceof Error ? cause.message : String(cause);
      reasons.push(`${address}:${channel.port} 握手失败：${why}`);
    }
  }
  return { reason: reasons.length === 0 ? "bridge.json 的 ipv4 是空的" : reasons.join("；") };
}

function parseTcpResp(value: unknown): Resp | null {
  if (typeof value !== "object" || value === null) return null;
  if (typeof (value as Resp).ok !== "boolean") return null;
  return value as Resp;
}

function decodeJpegInline(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return new Uint8Array(Buffer.from(value, "base64"));
}

/**
 * 在一条现成的连接上打一发 ping。返回 null = 健康；否则是给人看的原因（超时 / 连接被关）。
 *
 * 为什么值得多花一跳：连接「看着还在、其实已经半开」时，正式命令会被写进黑洞——宿主只能
 * 等到命令预算耗尽再报「没有响应」，模型于是重试同一个动作。一发 0–1ms 的 ping 把它变成
 * 「这一条命令改走文件」，用户只看到这一次慢一点。
 */
async function probeLink(link: GuestTcpLink): Promise<string | null> {
  try {
    const message = await link.request(computerUseGuestCommands.ping, {}, TCP_PROBE_TIMEOUT_MS);
    const resp = parseTcpResp(message["resp"]);
    if (resp === null) return "探活回执缺 resp";
    if (resp.ok !== true) return "探活回执 ok 不是 true";
    return null;
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
}

/** 探活失败那一行：**同一原因 10s 内只打一次**（间歇丢包会反复触发，不能刷屏） */
function logProbeFallback(state: TcpChannelState, reason: string): void {
  const now = Date.now();
  if (state.probeLogReason === reason && now - state.probeLogAt < PROBE_LOG_DEDUPE_MS) return;
  state.probeLogReason = reason;
  state.probeLogAt = now;
  console.log(`[computer-use] 通道：TCP 探活失败（${reason}），本条命令改走文件`);
}

/**
 * 连接不可用了（在飞回执丢了 / 写不出去）：丢掉连接、进冷却、**后台**排一轮重连。
 * 命令路径永不在这里等——下一个命令直接用文件协议。
 */
function failChannel(state: TcpChannelState): void {
  state.link = null;
  state.burstAttempts = 0;
  state.cooldownUntil = Date.now() + BRIDGE_TCP_COOLDOWN_MS;
  state.channel = null; // 下次重读 bridge.json（桥重启会换端口 / 令牌）
  armProbe(state);
}

/**
 * 「发出去了但没回执」那句人话。超时沿用文件协议同一套文案（下一步该怎么试完全一样）；
 * 连接断了则说清「下一条命令起自动走文件通道」——模型看不见 UI，一句话得能照着做。
 */
const CJK_TEXT = /[一-鿿]/;

export function tcpChannelFailureMessage(command: string, failure: TcpFailure, timeoutMs: number): Error {
  if (failure.kind === "timeout") return new GuestCommandTimeoutError(command, timeoutMs);
  // detail 会进 agent 回执：中文原文只进日志；这里保留一条机器可读的 ASCII 事实。
  const detail = CJK_TEXT.test(failure.message) ? "channel broke" : failure.message;
  return new BridgeTransportError(command, detail);
}

/**
 * 提前排一次后台探活（沙箱启动链在 bridge.json 就绪那一刻调一次）。
 *
 * 为什么不让它等到第一条命令：真机上通告一到就可以试连，而开局那条 ping 往往正好落在
 * 「guest 网卡还没就绪」的窗口里——早开始早连上，且它**不阻塞任何命令**（只读本地
 * bridge.json + 排一个定时器）。老桥（没有 tcp 字段）时什么都不做。
 */
export async function startGuestTcpProbe(outDir: string): Promise<void> {
  await channelStateFor(outDir);
}

/**
 * 命令路径里的通道选择：**只做三件事**——读通道状态、看有没有现成的连接、发出去。
 * 没连上就立刻走文件协议（不在命令里建连、不等冷却），这是本刀最关键的一条纪律。
 */
async function sendGuestCommandOverTcp(
  outDir: string,
  command: string,
  fields: Record<string, unknown>,
  timeoutMs: number,
): Promise<TcpAttempt> {
  const state = await channelStateFor(outDir);
  if (state.channel === null) {
    logChannel(state, "文件（TCP 不可用：bridge.json 里没有 port / token / ipv4）");
    return { kind: "fallback", reason: "老桥（bridge.json 无 TCP 字段）" };
  }
  const link = state.link;
  if (link === null) {
    // 探活在后台跑；这条命令不为它等一秒（等它就会把 45s 预算拿去填建连）
    logChannel(state, "文件（TCP 还没连上，后台探活中）");
    return { kind: "fallback", reason: "TCP 通道未就绪（后台探活中）" };
  }

  // ── 发送前的连接探活（真沙箱里 TCP 间歇可达，见 TCP_PROBE_TIMEOUT_MS 的注释）──
  // 失败就**不带这条命令上路**：不出 TCP 就不存在「发出去没回执」的重放问题，
  // 直接 fallback 走文件协议——本次命令不报错、不重放、不进冷却。
  const unhealthy = await probeLink(link);
  if (unhealthy !== null) {
    link.close();
    state.link = null;
    state.probeFailures += 1;
    logProbeFallback(state, unhealthy);
    // 丢掉的连接在**后台**重连一条：网络恢复之后，下一条命令就能重新用上 TCP
    // （不在这里等：这条命令已经决定走文件协议了）。
    armProbe(state);
    if (state.probeFailures >= PROBE_FAILURES_BEFORE_COOLDOWN) {
      // 连续两次：这次不是抖动，进冷却（这期间命令直接走文件），冷却结束再后台重连
      state.probeFailures = 0;
      state.cooldownUntil = Date.now() + BRIDGE_TCP_COOLDOWN_MS;
      state.channel = null; // 重读 bridge.json：桥重启会换端口 / 令牌
      logChannel(
        state,
        `文件（TCP 连续探活失败：${unhealthy}；${Math.round(BRIDGE_TCP_COOLDOWN_MS / 1000)}s 后后台重连）`,
      );
      armProbe(state);
    }
    return { kind: "fallback", reason: `TCP 探活失败：${unhealthy}` };
  }
  state.probeFailures = 0;

  try {
    const message = await link.request(command, fields, timeoutMs);
    const resp = parseTcpResp(message["resp"]);
    if (resp === null) throw new TcpFailure("closed", `malformed reply`);
    const jpegInline = decodeJpegInline(message["jpegBase64"]);
    return { kind: "reply", resp, ...(jpegInline === undefined ? {} : { jpegInline }) };
  } catch (cause) {
    const failure =
      cause instanceof TcpFailure
        ? cause
        : new TcpFailure("closed", cause instanceof Error ? cause.message : String(cause));
    link.close();
    failChannel(state);
    if (failure.kind === "undispatched") {
      // 没发出去：这条命令可以安全地走文件协议（上层拿到的结果与纯文件协议完全一样）
      logChannel(state, `文件（TCP 不可用：${failure.message}；后台重连中）`);
      return { kind: "fallback", reason: failure.message };
    }
    // 已经发出去了：**不重放**——宁可报一次错，也不能让一次点击悄悄变成两下
    logChannel(state, `TCP 回执丢失（${command}：${failure.message}），下一条命令起走文件`);
    return { kind: "failed", error: tcpChannelFailureMessage(command, failure, timeoutMs) };
  }
}

/**
 * 一次命令往返的结果。`file` 非空 = 走的是文件协议，调用方按原有纪律读兄弟文件与清理；
 * `file` 为空 = 走的是 TCP，截图已经在 `jpegInline` 里（映射目录里没有任何残留）。
 */
interface GuestReply {
  resp: Resp;
  /** TCP 回执里内联的 JPEG（文件协议没有：它走同名 .jpg 兄弟文件） */
  jpegInline?: Uint8Array;
  /** 文件协议路径的清理信息；TCP 路径为 null */
  file: { cmdDir: string; baseName: string } | null;
}

/**
 * **TCP 优先，失败回退文件协议**。两条通道拿到的 resp 形状完全一样，上层感知不到区别。
 * 抛错：超时 / 桥回的错误响应（原话）/ TCP 回执丢了（不重放）。
 */
async function sendGuestCommandRaw(
  outDir: string,
  command: string,
  fields: Record<string, unknown>,
  timeoutMs: number,
): Promise<GuestReply> {
  // 发出时刻（毫秒，内部字段，不进 shared 契约）：桥用它和取消标记的 cancelledAt 比较，
  // 判断收到的标记是「本轮取消」还是上一轮遗留。必须在两条通道（TCP / 文件）之前盖戳，
  // 否则 request 先落盘、cancel 后落盘、桥稍后才处理时，这枚取消会被当成旧标记吃掉。
  //
  // commandId 同一条纪律：一次逻辑下发只生成一个，TCP 失败回退文件协议时原样复用——
  // 桥端账本（0.18.0）保证同一个 id 的重试回原回执、不重复执行。调用方显式给的 id 优先。
  const explicitId = fields["commandId"];
  const commandId =
    typeof explicitId === "string" && explicitId.trim() !== "" ? explicitId : newGuestCommandId();
  const stamped: Record<string, unknown> = { ...fields, sentAt: Date.now(), commandId };
  const attempt = await sendGuestCommandOverTcp(outDir, command, stamped, timeoutMs);
  if (attempt.kind === "failed") throw attempt.error;
  if (attempt.kind === "reply") {
    if (attempt.resp.ok === false) {
      const raw = typeof attempt.resp.error === "string" ? attempt.resp.error : undefined;
      logGuestRejection(attempt.resp, raw);
      throw new GuestCommandRejected(
        raw,
        parseComputerUseDelivery(attempt.resp["delivery"]),
        typeof attempt.resp["errorCode"] === "string" ? attempt.resp["errorCode"] : undefined,
        attempt.resp["recoverable"] === true,
        parseComputerUsePendingDialog(attempt.resp["dialog"]),
      );
    }
    return {
      resp: attempt.resp,
      ...(attempt.jpegInline === undefined ? {} : { jpegInline: attempt.jpegInline }),
      file: null,
    };
  }

  // ── 以下是改动前的文件协议，一条行为都没变（它是回退通道）──
  commandSeq += 1;
  const baseName = `cmd-${String(commandSeq).padStart(6, "0")}`;
  const cmdDir = join(outDir, COMPUTER_USE_CMD_DIR);
  const reqTmp = join(cmdDir, `${baseName}.tmp`);
  const reqPath = join(cmdDir, `${baseName}.req.json`);
  const respPath = join(cmdDir, `${baseName}.resp.json`);

  // tmp + rename：桥轮询读目录，不许它读到半截请求
  await mkdir(cmdDir, { recursive: true });
  // tmp + rename：桥轮询读目录，不许它读到半截请求
  await writeFile(reqTmp, JSON.stringify({ seq: commandSeq, command, ...stamped }), "utf8");
  await rename(reqTmp, reqPath);

  const cleanup = async (jpgName?: string): Promise<void> => {
    // 清理是尽力而为：残留文件不影响协议（名字不重），下次会话 start() 会整个清掉
    await rm(reqPath, { force: true }).catch(() => {});
    await rm(respPath, { force: true }).catch(() => {});
    if (jpgName !== undefined) await rm(join(cmdDir, jpgName), { force: true }).catch(() => {});
  };

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let raw: string | null = null;
    try {
      raw = await readFile(respPath, "utf8");
    } catch {
      // 还没写好，继续等
    }
    if (raw !== null) {
      const resp = parseResp(raw);
      if (resp !== null) {
        if (resp.ok === false) {
          const raw = typeof resp.error === "string" ? resp.error : undefined;
          logGuestRejection(resp, raw);
          await cleanup();
          throw new GuestCommandRejected(
            raw,
            parseComputerUseDelivery(resp["delivery"]),
            typeof resp["errorCode"] === "string" ? resp["errorCode"] : undefined,
            resp["recoverable"] === true,
            parseComputerUsePendingDialog(resp["dialog"]),
          );
        }
        return { resp, file: { cmdDir, baseName } };
      }
    }
    if (Date.now() >= deadline) {
      await cleanup();
      throw new GuestCommandTimeoutError(command, timeoutMs);
    }
    await sleep(RESP_POLL_INTERVAL_MS);
  }
}

/**
 * 通用命令往返：写 req → 等 resp → 清理。回执是桥给的扁平 JSON（`ok` 已保证为 true）。
 * 所有失败以 Error 抛出（消息已是人话，调用方直接展示）。
 *
 * 超时缺省按**命令类**取（`computerUseGuestTimeoutMs`）：cdp-* 要容下 guest 里 40s 的
 * worker 杀线 + 那句话走回宿主的一跳（实测 8–19s），像素命令仍是 45s。
 *
 * 截图那条单独走 fetchGuestScreenshot：它除了 resp 还要读同名 .jpg 兄弟文件。
 */
export async function sendGuestCommand(
  outDir: string,
  command: string,
  fields: Record<string, unknown> = {},
  timeoutMs: number = computerUseGuestTimeoutMs(command),
): Promise<Record<string, unknown>> {
  const reply = await sendGuestCommandRaw(outDir, command, fields, timeoutMs);
  if (reply.file !== null) {
    const { cmdDir, baseName } = reply.file;
    await rm(join(cmdDir, `${baseName}.req.json`), { force: true }).catch(() => {});
    await rm(join(cmdDir, `${baseName}.resp.json`), { force: true }).catch(() => {});
  }
  return reply.resp;
}

/**
 * 就绪探针：桥通告了 bridge.json ≠ 命令通道已通（host→guest 有开机热身期）。
 * start() 必须在宣布 running 之前等到 ping 应答。
 */
export async function pingGuest(outDir: string, timeoutMs: number): Promise<void> {
  const resp = await sendGuestCommand(outDir, computerUseGuestCommands.ping, {}, timeoutMs);
  if (resp.ok !== true) throw new BridgeProtocolError("ping-shape");
}

/**
 * 向 guest 桥要一张**桌面**截图（像素路径，固定用 45s 那条线）。
 * 所有失败都以 Error 抛出（消息已是人话，调用方直接展示）：
 * 超时 / 桥回的错误命令响应 / 响应缺字段 / 文件名非法 / JPEG 缺失。
 */
export async function fetchGuestScreenshot(
  outDir: string,
  options: number | { maxWidth?: number; region?: { x: number; y: number; width: number; height: number } },
  timeoutMs: number = GUEST_COMMAND_TIMEOUT_MS,
): Promise<GuestScreenshot> {
  const normalized = typeof options === "number" ? { maxWidth: options } : options;
  const fields: Record<string, unknown> = {};
  if (normalized.maxWidth !== undefined) fields["maxWidth"] = normalized.maxWidth;
  if (normalized.region !== undefined) {
    fields["regionX"] = normalized.region.x;
    fields["regionY"] = normalized.region.y;
    fields["regionWidth"] = normalized.region.width;
    fields["regionHeight"] = normalized.region.height;
  }
  const shot = await fetchGuestShot(
    outDir,
    computerUseGuestCommands.screenshot,
    fields,
    timeoutMs,
  );

  const nativeWidth = shot.resp.nativeWidth;
  const nativeHeight = shot.resp.nativeHeight;
  const width = shot.resp.width;
  const height = shot.resp.height;
  if (
    typeof nativeWidth !== "number" ||
    typeof nativeHeight !== "number" ||
    nativeWidth <= 0 ||
    nativeHeight <= 0 ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    width <= 0 ||
    height <= 0
  ) {
    throw new BridgeProtocolError("shot-shape");
  }

  const capture = captureFrom(shot.resp);
  const originX = typeof shot.resp.regionX === "number" ? shot.resp.regionX : undefined;
  const originY = typeof shot.resp.regionY === "number" ? shot.resp.regionY : undefined;
  return {
    jpeg: shot.jpeg,
    width,
    height,
    nativeWidth,
    nativeHeight,
    ...(originX === undefined ? {} : { originX }),
    ...(originY === undefined ? {} : { originY }),
    ...(capture === undefined ? {} : { capture }),
  };
}

/**
 * 带同名 `.jpg` 兄弟文件的命令（像素截图与 cdp-shot 共用）：resp 里只放**纯文件名**，
 * 二进制不进 JSON。读盘前过 isPlainScreenshotFileName 那道闸门（resp 是整条协议里唯一的
 * 不可信输入，被换掉的 guest 可以回一个 `..\..\Users\<me>\.ssh\id_ed25519`）。
 */
export async function fetchGuestShot(
  outDir: string,
  command: string,
  fields: Record<string, unknown>,
  timeoutMs: number = computerUseGuestTimeoutMs(command),
): Promise<GuestShot> {
  const reply = await sendGuestCommandRaw(outDir, command, fields, timeoutMs);

  // TCP：JPEG 已经在回执里（回程 64KB 只要 2–6ms），映射目录里没有也不需要任何文件
  if (reply.jpegInline !== undefined) return { jpeg: reply.jpegInline, resp: reply.resp };
  if (reply.file === null) {
    throw new BridgeProtocolError("jpeg-missing", undefined, command);
  }

  const { cmdDir, baseName } = reply.file;
  const resp = reply.resp;
  const jpegName = resp.jpeg;
  if (typeof jpegName !== "string" || jpegName === "") {
    throw new BridgeProtocolError("jpeg-field-missing", undefined, command);
  }
  // 路径穿越闸门：读盘之前先卡死（理由见 isPlainScreenshotFileName）
  if (!isPlainScreenshotFileName(jpegName)) {
    throw new BridgeProtocolError("jpeg-name-invalid", jpegName, command);
  }

  // resp 里引用的 jpg 先于 resp 落盘（桥的顺序保证），读不到就是同步抖动，重读一次
  const jpgPath = join(cmdDir, jpegName);
  let jpeg: Buffer | null = null;
  try {
    jpeg = await readFile(jpgPath);
  } catch {
    await sleep(RESP_POLL_INTERVAL_MS);
    try {
      jpeg = await readFile(jpgPath);
    } catch {
      throw new BridgeProtocolError("jpeg-file-missing", undefined, command);
    }
  }

  // 读完清理（尽力而为；req 由桥在执行后删除）
  await rm(join(cmdDir, `${baseName}.req.json`), { force: true }).catch(() => {});
  await rm(join(cmdDir, `${baseName}.resp.json`), { force: true }).catch(() => {});
  await rm(jpgPath, { force: true }).catch(() => {});

  return { jpeg: new Uint8Array(jpeg), resp };
}
