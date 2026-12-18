/**
 * agent 的 computer use 工具请求（computerUseRequest）→ 沙箱 guest 桥 → 回执载荷。
 *
 * **沙箱与文件协议全在主进程**（SandboxController，browserRequest 同一条边界）：
 * agent 进程不碰沙箱、不碰 out/cmd，它那边只剩「工具定义 → requestId 问答」一层薄包装。
 * 沙箱是应用级一份（不按会话分）——多个会话同时使唤它时，事件按到达顺序注入，这正是
 * 「一个桌面」的语义。**浏览器车道不同**：sandbox_* 在 v1.5-1 起按会话各用一个 Edge 实例
 * （main/computer-use/cdp.ts），会话 id 在那里是路由键，不只是日志。宿主侧仍然按轮拿租约，
 * 本刀不动租约的资源切分。
 *
 * **坐标换算不在这里**：模型给的是它看到的那张截图的像素，换算在工具层做
 * （agent/computer-tools.ts 存下最近一次截图的几何），到这一层全是沙箱物理像素。
 * 这里只做三件事：动作 → guest 命令、回执 → 给模型的人话、「沙箱没在跑」→ 一句
 * 模型能转告用户的话（启沙箱是用户在设置页按的按钮，模型自己按不了）。
 *
 * 任何路径都必须回执：挂着不回的话 agent 进程里那次工具调用会一直等下去
 * （terminalRequest / readTaskRequest 同一条纪律）。
 *
 * 用户优先（桥 0.11.0）：像素动作在沙箱里被推迟过时，桥回 yielded / waitedMs，
 * 这一层把它变成正文里的一句「刚才那一下为什么晚了」——模型看不见沙箱窗口，
 * 只靠回执才知道“人在用它”（deferredNote）。不动任何命令的字段与租约。
 *
 * 密码框遮罩（桥 0.12.0）：截图回执带 capture（遮了几个密码框、清单过没过期、用户是不是
 * 正在打字），captureNote 把它翻成一句人话追在正文后面——**没遮必须明说**：让模型以为
 * 遮了比不遮更坏（它会放心地读图）。
 *
 * 首图 fail-closed（PR1）：WSB / L2b 这类有 UIA 的后端，截图出图前必须能证明「遮罩状态可信」：
 *   · 还没有任何控件清单（maskListed=false）→ 不退图（没挡过密码框的图不进上下文）；
 *   · 清单过期（maskStale=true）→ 不退图；
 *   · 老桥根本没有 capture 字段 → 无法断言，也不退图，并明说升级 / 重启。
 * 模型看到的是一句「先 computer_uia list 再截图」的下一步，而不是一张可能露密码的图。
 * 没有 UIA 的后端（L3 Linux 桌面）不受此限：它根本没有密码框遮罩这回事，不会冒充可信。
 */
import {
  COMPUTER_USE_MASK_CACHE_MAX_AGE_MS,
  computerUseGuestCommands,
  parseComputerUseDelivery,
  parseComputerUseEvidence,
  settleComputerUseDelivery,
  type ComputerUseAdmission,
  type ComputerUseCaptureInfo,
  type ComputerUseAdmissionFact,
  type ComputerUseClipboardResult,
  type ComputerUseFailure,
  type ComputerUseDelivery,
  type ComputerUseDialogResult,
  type ComputerUseGuestCommand,
  type ComputerUseScreenshotOptions,
  type ComputerUseScreenshotResult,
  validScreenshotRegion,
  type ComputerUseToolOutcome,
  type ComputerUseToolRequest,
  type ComputerUseUiaAction,
  type ComputerUseUiaActResult,
  type ComputerUseUiaFindResult,
  type ComputerUseUiaListResult,
  type ComputerUseUiaWaitResult,
  type ComputerUseUiaWmResult,
  type ComputerUseWinActResult,
  type ComputerUseWindowInfo,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
} from "../../shared/computer-use.ts";
import type { GuestCommandReply } from "./sandbox.ts";
import type { SandboxCapabilities } from "./provider.ts";

/**
 * 这一层真正要的那几个能力。**收窄成接口而不是直接吃 SandboxController**：
 * 回执组装是纯翻译，测试注入一个只有这几个方法的假沙箱就够，不必起状态机、
 * 不必碰文件协议（SandboxController 结构上满足它，生产环境直接传实例）。
 */
export interface ComputerUseGuest {
  screenshot(options?: ComputerUseScreenshotOptions | number): Promise<ComputerUseScreenshotResult>;
  /**
   * 像素命令的下发（click / type / key / scroll）。成功时**带 resp**：交付档位（confirmed /
   * unverifiable / refused …）就在里面，这一层不替桥猜。
   */
  guestCommand(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply>;
  /**
   * 按**窗口**截图（桥 0.9.0 的 win-shot）。hwnd 优先，否则 title 不区分大小写包含匹配。
   * 失败时 error 是桥给出的人话（「这个窗口拍不到…——改用整桌面截图或 computer_screenshot」），
   * 这一层**只追加候选窗口清单**，不改写那句话。
   */
  windowShot(options: {
    hwnd?: number;
    title?: string;
    maxWidth?: number;
  }): Promise<ComputerUseWindowShotResult>;
  /** 可截图的顶层窗口列表（win-list）。按标题拍失败时用它把候选窗口告诉模型 */
  listWindows(timeoutMs?: number): Promise<ComputerUseWindowListResult>;
  /**
   * 列出一个窗口里可动作的控件（桥 0.10.0 的 uia-list）。只读、不抢焦点。
   * 失败时 error 是桥的人话（「没找到标题包含…的窗口」/「目标窗口没有响应（UIA 调用超时…）」），
   * 这一层**不改写**。
   */
  uiaList(options: {
    hwnd?: number;
    title?: string;
    maxItems?: number;
    /** 只回这一代之后的变化（带上一次回执里的 generation）；缺省 = 全量 */
    since?: number;
  }): Promise<ComputerUseUiaListResult>;
  /**
   * 对控件执行 UIA 模式（桥 0.10.0 的 uia-act）。不抢前台，所以不占桌面租约。
   * 动作集里没有 focus（桥 0.11.0 删）：它动的是桌面级焦点，接线层会直接拒并回替代路径。
   */
  uiaAct(options: {
    hwnd?: number;
    title?: string;
    /** 带代次的 ref token（"g12:r3"），来自该窗口最近一次 list */
    ref?: string;
    name?: string;
    perform: ComputerUseUiaAction;
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaActResult>;
  /** 条件等待（桥 0.18.0 的 uia-wait）。只读、不抢焦点。 */
  uiaFind?(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    property: "name" | "automationId" | "controlType" | "className";
    value: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaFindResult>;
  uiaWait?(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    condition: "exists" | "value" | "checked" | "expanded" | "selected" | "range";
    value?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaWaitResult>;
  /** 会话内 PostMessage（桥 0.18.0 接到宿主的 wm-act）。不抢前台。 */
  uiaWm?(options: {
    hwnd?: number;
    title?: string;
    ref?: string;
    name?: string;
    perform: "type" | "click";
    text?: string;
    timeoutMs?: number;
  }): Promise<ComputerUseUiaWmResult>;
  /** 窗口动作（桥 0.18.0 的 win-act）：会移动前台，走桌面租约 */
  winAct?(options: {
    hwnd?: number;
    title?: string;
    perform: "activate" | "minimize" | "maximize" | "restore" | "close";
  }): Promise<ComputerUseWinActResult>;
  /** 文件对话框助手（桥 0.18.0 的 dialog） */
  dialog?(options: { perform: "fill" | "accept" | "cancel"; path?: string }): Promise<ComputerUseDialogResult>;
  /** 剪贴板（桥 0.18.0 的 clipboard）：只有设置里开启共享时才会被下发 */
  clipboard?(options: { perform: "read" | "write"; text?: string; allow: boolean }): Promise<ComputerUseClipboardResult>;
  /**
   * 设置里是否允许共享剪贴板（WSB 的 ClipboardRedirection）。缺省 = 不支持（按关闭处理）。
   * 只有它为 true 时才把命令下发到桥；关闭时不发命令、直接回一句明确的拒绝。
   */
  clipboardAllowed?(): boolean | Promise<boolean>;
}

/**
 * 按标题拍失败后列候选窗口的预算。不能吃默认的 45s：那条路刚白等过一次（可能已经超时），
 * 再用一整条命令预算去列清单，agent 那边的 broker（60s）会先放弃——模型只看到「主进程没有回执」，
 * 而候选人话里其实已经有「该传 hwnd 还是换标题」的答案。TCP 通道下这条命令是毫秒级。
 */
const WINDOW_LIST_TIMEOUT_MS = 5_000;

export async function applyComputerUseRequest(
  controller: ComputerUseGuest,
  /** 只用于日志与观测，不改变任何命令的语义 */
  sessionId: string,
  request: ComputerUseToolRequest,
  capabilities: SandboxCapabilities | null = null,
): Promise<ComputerUseToolOutcome> {
  const evidence = evidenceOf(controller, capabilities);
  console.log(`[computer-use] ${sessionId} → ${request.action}`);
  try {
    switch (request.action) {
      case "screenshot": {
        if (request.window !== undefined) {
          return await windowShot(controller, request.window, request.maxWidth, uiaCapableOf(controller, capabilities));
        }
        if (request.region !== undefined && !validScreenshotRegion(request.region)) {
          return { ok: false, reason: { code: "invalid-region" } };
        }
        const shot = await controller.screenshot({
          ...(request.maxWidth === undefined ? {} : { maxWidth: request.maxWidth }),
          ...(request.region === undefined ? {} : { region: request.region }),
        });
        if (!shot.ok) {
          const { ok: _ok, ...failure } = shot;
          return { ok: false, reason: failure };
        }
        const blocked = maskUnavailable(shot.capture, uiaCapableOf(controller, capabilities));
        if (blocked !== null) return { ok: false, reason: blocked };
        return {
          ok: true,
          receipt: {
            code: "desktop-shot",
            params: {
              width: shot.width,
              height: shot.height,
              nativeWidth: shot.nativeWidth,
              nativeHeight: shot.nativeHeight,
            },
            ...(shot.capture === undefined ? {} : { capture: shot.capture }),
          },
          shot: {
            width: shot.width,
            height: shot.height,
            nativeWidth: shot.nativeWidth,
            nativeHeight: shot.nativeHeight,
            ...(shot.originX === undefined ? {} : { originX: shot.originX }),
            ...(shot.originY === undefined ? {} : { originY: shot.originY }),
            data: shot.jpegBase64,
            ...(shot.mime === undefined ? {} : { mime: shot.mime }),
          },
          ...(shot.capture === undefined ? {} : { capture: shot.capture }),
        };
      }
      case "click": {
        const button = request.button ?? "left";
        const reply = await controller.guestCommand(computerUseGuestCommands.click, {
          session: sessionId,
          x: request.x,
          y: request.y,
          button,
          double: request.double === true,
        });
        if (!reply.ok) return failedReply(reply, evidence);
        const delivery = deliveryOf(reply.resp, evidence);
        const note = noteOf(reply.resp);
        return {
          ok: true,
          delivery,
          receipt: {
            code: "click",
            params: {
              button,
              double: request.double === true,
              x: request.x,
              y: request.y,
              delivery,
              noEvidence: evidence === "none",
            },
            ...(note === undefined ? {} : { guestNote: note }),
            ...(reply.admission === undefined ? {} : { admission: admissionFact(reply.admission, sessionId) }),
            ...(reply.yielded === true ? { deferredMs: reply.waitedMs ?? 0 } : {}),
          },
        };
      }
      case "type": {
        const reply = await controller.guestCommand(computerUseGuestCommands.type, {
          session: sessionId,
          text: request.text,
        });
        if (!reply.ok) return failedReply(reply, evidence);
        const delivery = deliveryOf(reply.resp, evidence);
        const note = noteOf(reply.resp);
        return {
          ok: true,
          delivery,
          receipt: {
            code: "typed",
            params: { chars: request.text.length, delivery, noEvidence: evidence === "none" },
            ...(note === undefined ? {} : { guestNote: note }),
            ...(reply.yielded === true ? { deferredMs: reply.waitedMs ?? 0 } : {}),
          },
        };
      }
      case "key": {
        const reply = await controller.guestCommand(computerUseGuestCommands.key, {
          session: sessionId,
          key: request.key,
        });
        if (!reply.ok) return failedReply(reply, evidence);
        const delivery = deliveryOf(reply.resp, evidence);
        const note = noteOf(reply.resp);
        return {
          ok: true,
          delivery,
          receipt: {
            code: "key",
            params: { key: request.key, delivery, noEvidence: evidence === "none" },
            ...(note === undefined ? {} : { guestNote: note }),
            ...(reply.yielded === true ? { deferredMs: reply.waitedMs ?? 0 } : {}),
          },
        };
      }
      case "scroll": {
        const reply = await controller.guestCommand(computerUseGuestCommands.scroll, {
          session: sessionId,
          x: request.x,
          y: request.y,
          deltaY: request.deltaY,
        });
        if (!reply.ok) return failedReply(reply, evidence);
        const delivery = deliveryOf(reply.resp, evidence);
        const note = noteOf(reply.resp);
        return {
          ok: true,
          delivery,
          receipt: {
            code: "scroll",
            params: { deltaY: request.deltaY, x: request.x, y: request.y, delivery, noEvidence: evidence === "none" },
            ...(note === undefined ? {} : { guestNote: note }),
            ...(reply.admission === undefined ? {} : { admission: admissionFact(reply.admission, sessionId) }),
            ...(reply.yielded === true ? { deferredMs: reply.waitedMs ?? 0 } : {}),
          },
        };
      }
      case "uia-list": {
        const size = request.maxItems === undefined ? {} : { maxItems: request.maxItems };
        const since = request.since === undefined ? {} : { since: request.since };
        const reply = await controller.uiaList({ ...targetOf(request.window), ...size, ...since });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return { ok: true, receipt: { code: "uia-list", uiaList: reply } };
      }
      case "uia-act": {
        const reply = await controller.uiaAct({
          ...targetOf(request.window),
          ...(request.ref === undefined ? {} : { ref: request.ref }),
          ...(request.name === undefined ? {} : { name: request.name }),
          perform: request.perform,
          ...(request.value === undefined ? {} : { value: request.value }),
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        });
        if (!reply.ok) return failedReply(reply, evidence);
        const delivery =
          reply.delivery === undefined
            ? undefined
            : gateForBackend(settleComputerUseDelivery(reply.delivery, reply.evidence), evidence);
        return {
          ok: true,
          receipt: {
            code: "uia-act",
            uiaAct: reply,
            params: { delivery, noEvidence: evidence === "none" },
          },
          ...(delivery === undefined ? {} : { delivery }),
        };
      }
      case "uia-find": {
        if (controller.uiaFind === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const reply = await controller.uiaFind({
          ...targetOf(request.window),
          ...(request.ref === undefined ? {} : { ref: request.ref }),
          ...(request.name === undefined ? {} : { name: request.name }),
          property: request.property,
          value: request.value,
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return {
          ok: true,
          receipt: reply.found
            ? {
                code: "uia-find-found",
                params: {
                  property: reply.property,
                  value: reply.value,
                  name: reply.name ?? "",
                  controlType: reply.controlType ?? "",
                  scrolled: reply.scrolledIntoView === true,
                },
              }
            : { code: "uia-find-missing", params: { property: reply.property, value: reply.value } },
        };
      }
      case "uia-wait": {
        if (controller.uiaWait === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const reply = await controller.uiaWait({
          ...targetOf(request.window),
          ...(request.ref === undefined ? {} : { ref: request.ref }),
          ...(request.name === undefined ? {} : { name: request.name }),
          condition: request.condition,
          ...(request.value === undefined ? {} : { value: request.value }),
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return {
          ok: true,
          receipt: {
            code: "uia-wait",
            params: {
              condition: reply.condition,
              matched: reply.matched,
              timedOut: reply.timedOut,
              polls: reply.polls,
              elapsedMs: reply.elapsedMs,
              state: JSON.stringify(reply.state),
            },
          },
        };
      }
      case "uia-wm": {
        if (controller.uiaWm === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const reply = await controller.uiaWm({
          ...targetOf(request.window),
          ...(request.ref === undefined ? {} : { ref: request.ref }),
          ...(request.name === undefined ? {} : { name: request.name }),
          perform: request.perform,
          ...(request.text === undefined ? {} : { text: request.text }),
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        const delivery =
          reply.delivery === undefined
            ? undefined
            : gateForBackend(settleComputerUseDelivery(reply.delivery, reply.evidence), evidence);
        return {
          ok: true,
          receipt: { code: "uia-wm", uiaWm: reply, ...(delivery === undefined ? {} : { params: { delivery } }) },
          ...(delivery === undefined ? {} : { delivery }),
        };
      }
      case "win-act": {
        if (controller.winAct === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const reply = await controller.winAct({ ...targetOf(request.window), perform: request.perform });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return { ok: true, receipt: { code: "win-act", winAct: reply } };
      }
      case "dialog": {
        if (controller.dialog === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const reply = await controller.dialog({
          perform: request.perform,
          ...(request.path === undefined ? {} : { path: request.path }),
        });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return { ok: true, receipt: { code: "dialog", dialogReply: reply } };
      }
      case "clipboard": {
        if (controller.clipboard === undefined) {
          return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "uia" } } };
        }
        const allow = controller.clipboardAllowed === undefined ? false : await controller.clipboardAllowed();
        const reply = await controller.clipboard({
          perform: request.perform,
          ...(request.text === undefined ? {} : { text: request.text }),
          allow,
        });
        if (!reply.ok) return { ok: false, reason: { code: "guest-error", detail: reply.error } };
        return { ok: true, receipt: { code: "clipboard", clipboardReply: reply } };
      }
      default:
        return { ok: false, reason: { code: "wrong-lane", params: { action: request.action, lane: "pixel" } } };
    }
  } catch (cause: unknown) {
    return {
      ok: false,
      reason: { code: "internal-error", detail: cause instanceof Error ? cause.message : String(cause) },
    };
  }
}

/**
 * 能力声明里的「证据级别」。null = 不知道（后端没在跑 / 调用方没给），与 "none" 不是一回事：
 * "none" 是「这个后端确实没有读回」，null 是「我还不知道它有没有」——后者不能拿来降档。
 */
type EvidenceLevel = SandboxCapabilities["evidence"];

/**
 * 这一层用的证据级别：**优先用调用方传的当前后端能力**（index.ts 传 `computerUse.capabilities()`，
 * 那是门面回答的「现在在跑谁」），没有时**退一步读控制器自己声明的 `capabilities`**
 * （`SandboxProvider` 上就是一个只读属性）。
 */
function evidenceOf(controller: ComputerUseGuest, capabilities: SandboxCapabilities | null): EvidenceLevel | null {
  if (capabilities !== null) return capabilities.evidence;
  const declared: unknown = (controller as { capabilities?: unknown }).capabilities;
  if (typeof declared !== "object" || declared === null) return null;
  const level: unknown = (declared as { evidence?: unknown }).evidence;
  return level === "value" || level === "window" || level === "none" ? level : null;
}

/**
 * 这个后端有没有 UI Automation（有没有密码框遮罩这回事）。与 `evidenceOf` 同一条读法：
 * 优先当前后端的能力声明，没有时退一步读控制器自己声明的那份；拿不到就按 false（不冒充可信）。
 */
function uiaCapableOf(controller: ComputerUseGuest, capabilities: SandboxCapabilities | null): boolean {
  if (capabilities !== null) return capabilities.uia;
  const declared: unknown = (controller as { capabilities?: unknown }).capabilities;
  if (typeof declared !== "object" || declared === null) return false;
  return (declared as { uia?: unknown }).uia === true;
}

/**
 * 首图 fail-closed 的唯一判据：返回 null = 这张图可以出；返回原因码 = 不出图（句子在 agent 层）。
 */
function maskUnavailable(capture: ComputerUseCaptureInfo | undefined, uiaCapable: boolean): ComputerUseFailure | null {
  if (capture === undefined) {
    return uiaCapable ? { code: "mask-unavailable", params: { variant: "old-bridge" } } : null;
  }
  if (!capture.maskListed) return { code: "mask-unavailable", params: { variant: "not-listed" } };
  if (capture.maskStale) {
    const ttlSeconds = COMPUTER_USE_MASK_CACHE_MAX_AGE_MS / 1000;
    return {
      code: "mask-unavailable",
      params: {
        variant: "stale",
        ageSeconds: Math.max(0, Math.round(capture.maskCacheAgeMs / 1000)),
        ttlSeconds,
      },
    };
  }
  return null;
}

/** 后端证据级别 → 这一层能不能出这个档位（拿不到读回的后端永不出 confirmed / suspected_noop） */
function gateForBackend(delivery: ComputerUseDelivery, evidence: EvidenceLevel | null): ComputerUseDelivery {
  if (evidence !== "none") return delivery;
  return delivery === "confirmed" || delivery === "suspected_noop" ? "unverifiable" : delivery;
}

/** 回执里的 delivery → 契约档位，并当场过两道闸门 */
function deliveryOf(resp: Record<string, unknown>, evidence: EvidenceLevel | null): ComputerUseDelivery {
  const readback = parseComputerUseEvidence(resp["evidence"]);
  const settled = settleComputerUseDelivery(parseComputerUseDelivery(resp["delivery"]) ?? "unverifiable", readback);
  return gateForBackend(settled, evidence);
}

/** 桥在成功回执里给的补充说明（原文；由 agent 层按界面语言翻译） */
function noteOf(resp: Record<string, unknown>): string | undefined {
  const note = resp["note"];
  return typeof note === "string" && note !== "" ? note : undefined;
}

/** 应用级准入的归属观察：日志留在主进程，事实随回执交给 agent 层渲染。 */
function admissionFact(admission: ComputerUseAdmission, sessionId: string): ComputerUseAdmissionFact {
  const target = admission.targetExe === "" ? "(unknown process)" : admission.targetExe;
  console.log(
    `[computer-use] ${sessionId} admission=${admission.admission} targetExe=${target}` +
      (admission.targetPid === undefined ? "" : ` pid=${admission.targetPid}`),
  );
  return {
    admission: admission.admission,
    targetExe: admission.targetExe,
    ...(admission.targetPid === undefined ? {} : { targetPid: admission.targetPid }),
  };
}

/**
 * 下发失败 → 回执。桥明确说的 `delivery:"refused"` 原样带出；超时 / 沙箱没在跑这类没有那一档。
 */
function failedReply(
  reply: Extract<GuestCommandReply, { ok: false }>,
  evidence: EvidenceLevel | null,
): ComputerUseToolOutcome {
  const delivery =
    reply.delivery === undefined
      ? undefined
      : gateForBackend(settleComputerUseDelivery(reply.delivery), evidence);
  return {
    ok: false,
    reason: { code: "guest-error", detail: reply.error },
    ...(delivery === undefined ? {} : { delivery }),
    ...(reply.errorCode === undefined ? {} : { errorCode: reply.errorCode }),
    ...(reply.recoverable ? { recoverable: true } : {}),
    ...(reply.dialog === undefined ? {} : { dialog: reply.dialog }),
  };
}

/** 按窗口截图：失败带候选窗口事实，成功带几何与遮罩事实（句子都在 agent 层） */
async function windowShot(
  controller: ComputerUseGuest,
  target: string | number,
  maxWidth: number | undefined,
  uiaCapable: boolean,
): Promise<ComputerUseToolOutcome> {
  const size = maxWidth === undefined ? {} : { maxWidth };
  const options = typeof target === "number" ? { hwnd: target, ...size } : { title: target, ...size };
  const shot = await controller.windowShot(options);
  if (!shot.ok) {
    const candidates = typeof target === "string" ? await candidatesOf(controller) : [];
    return {
      ok: false,
      reason: { code: "guest-error", detail: shot.error },
      ...(candidates.length === 0 ? {} : { candidates }),
    };
  }
  const blocked = maskUnavailable(shot.capture, uiaCapable);
  if (blocked !== null) return { ok: false, reason: blocked };
  return {
    ok: true,
    receipt: {
      code: "window-shot",
      params: {
        title: shot.title,
        hwnd: shot.hwnd,
        width: shot.width,
        height: shot.height,
        nativeWidth: shot.nativeWidth,
        nativeHeight: shot.nativeHeight,
        restored: shot.restoredFromMinimized,
      },
      ...(shot.capture === undefined ? {} : { capture: shot.capture }),
    },
    shot: {
      width: shot.width,
      height: shot.height,
      nativeWidth: shot.nativeWidth,
      nativeHeight: shot.nativeHeight,
      data: shot.jpegBase64,
      ...(shot.mime === undefined ? {} : { mime: shot.mime }),
    },
    ...(shot.capture === undefined ? {} : { capture: shot.capture }),
  };
}

/** 候选窗口（best effort：列不出来就当没有） */
async function candidatesOf(controller: ComputerUseGuest): Promise<ComputerUseWindowInfo[]> {
  const list = await controller.listWindows(WINDOW_LIST_TIMEOUT_MS).catch(() => null);
  if (list === null || !list.ok) return [];
  return list.windows.slice(0, 12);
}

/**
 * 请求里的 window → 桥要的 hwnd / title 两个字段（数字 = hwnd，字符串 = 标题片段）。
 * 空的字符串也照发：让桥回「没找到标题包含「」的窗口」比宿主静默丢掉它更不容易错。
 */
function targetOf(window: string | number | undefined): { hwnd?: number; title?: string } {
  if (window === undefined) return {};
  return typeof window === "number" ? { hwnd: window } : { title: window };
}
