/**
 * computer_* / sandbox_* 的**回执渲染层**（H5 阶段 2）。
 *
 * 主进程从这一阶段起只回「结构化的成功事实」（`ComputerUseReceipt`）与「原因码 + 事实」
 * （`reason: ComputerUseFailure`），不再拼模型可读的整句；所有句子在这一层按本轮
 * `ComputerUseTurnContext.uiLanguage` 从 shared 的文案表组装。切界面语言不再需要主进程
 * 重取回执，主进程也不再持有「当前界面语言」来决定工具输出。
 *
 * 这一层是**纯函数**：输入工具名、原始请求、回执与语言，输出要交给模型的字符串。它不
 * import electron、不碰沙箱，只复用 shared 的文案表与桥错误映射（`computer-use-bridge-error.ts`）。
 */
import type {
  ComputerUseAdmissionFact,
  ComputerUseDialogFact,
  ComputerUseReceipt,
  ComputerUseToolOutcome,
  ComputerUseUiaActReply,
  ComputerUseUiaListReply,
  ComputerUseUiaWmReply,
  ComputerUseVerification,
  ComputerUseWinActReply,
  ComputerUseClipboardReply,
  ComputerUseDialogReply,
  ComputerUseDelivery,
  ComputerUseFailure,
} from "../shared/computer-use.ts";
import {
  COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
  COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE,
  captureNote,
  computerUseShotMaskNote,
} from "../shared/computer-use.ts";
import type { ComputerUseStatusFacts } from "../shared/computer-use-ops.ts";
import { computerUseUiTexts, type ComputerUseUiTexts } from "../shared/computer-use-texts.ts";
import { computerUseClosureTexts } from "../shared/computer-use-closure-texts.ts";
import { computerUseConsentTexts } from "../shared/computer-use.ts";
import { computerUseFailureText } from "../shared/computer-use-failure-texts.ts";
import { guestErrorText, guestNoteText, hasCjk } from "../shared/computer-use-bridge-error.ts";
import { networkFailureError, type SandboxNetworkFacts } from "./computer-network.ts";

export type ComputerUseUiLanguage = "zh" | "en";

/** 成功后要交给模型的正文 */
export function computerUseReceiptText(
  outcome: Extract<ComputerUseToolOutcome, { ok: true }>,
  uiLanguage: ComputerUseUiLanguage = "en",
): string {
  const ui = computerUseUiTexts(uiLanguage);
  const closure = computerUseClosureTexts(uiLanguage);
  const receipt = outcome.receipt;
  let text = receipt === undefined ? "" : renderReceipt(receipt, ui, uiLanguage);
  // 收口的三件事实（迁移前由主进程追加在正文后面，现在统一在 agent 层拼）
  // verify 动作的正文已经由 receipt 渲染过一遍：别把同一句核对结论叠两次
  if (outcome.verification !== undefined && receipt?.code !== "verify") {
    text += ` ${verificationText(outcome.verification, ui, uiLanguage)}`;
  }
  if (outcome.failureKind !== undefined) text += closure.failureLine(outcome.failureKind, outcome.nextRung ?? "observe");
  if (outcome.safeStop !== undefined) text += ` ${closure.safeStopTriggered(outcome.safeStop.invalidCount)}`;
  const fallback = receipt?.browserFallback;
  return fallback === undefined ? text : `${fallback}${text}`;
}

/**
 * 失败后要抛给模型的 Error 正文。
 *
 * 组成顺序与迁移前逐字一致：原因句 → safe stop 触发句（若有）→ `[failureKind=…]` 机器标签。
 * `network` 只在 sandbox_* 车道上给（像素车道没有「沙箱不出网」这条设置语义）。
 */
export function computerUseFailureMessage(
  outcome: Extract<ComputerUseToolOutcome, { ok: false }>,
  uiLanguage: ComputerUseUiLanguage = "en",
  options: { toolName?: string; network?: SandboxNetworkFacts } = {},
): string {
  const ui = computerUseUiTexts(uiLanguage);
  const closure = computerUseClosureTexts(uiLanguage);
  const text = failureBody(outcome, ui, uiLanguage, options);
  const safeStop =
    outcome.safeStop !== undefined && outcome.reason?.code !== "safe-stop-blocked"
      ? ` ${closure.safeStopTriggered(outcome.safeStop.invalidCount)}`
      : "";
  const hint =
    outcome.failureKind === undefined
      ? ""
      : `\n[failureKind=${outcome.failureKind} nextRung=${outcome.nextRung ?? "observe"}]`;
  return `${text}${safeStop}${hint}`;
}

// ── 失败 ────────────────────────────────────────────────────────────────

function failureBody(
  outcome: Extract<ComputerUseToolOutcome, { ok: false }>,
  ui: ComputerUseUiTexts,
  language: ComputerUseUiLanguage,
  options: { toolName?: string; network?: SandboxNetworkFacts },
): string {
  const reason = outcome.reason;
  // 密码框拒绝优先认机器码：不依赖中英文案词根（桥 / 旧回执都可能给不同说法）
  if (outcome.errorCode === COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE) return ui.passwordFieldRefused;
  if (outcome.errorCode === COMPUTER_USE_DIALOG_PENDING_ERROR_CODE) {
    return ui.dialogPendingBlocked(outcome.dialog?.type ?? "dialog");
  }
  let text: string;
  if (reason.code === "guest-error") {
    const raw = reason.detail ?? "";
    // 密码框 / pending dialog 是**已带下一步**的结构化拒绝：不能再叠「退回像素工具」。
    const structured = outcome.errorCode !== undefined;
    text =
      raw === ""
        ? ui.bridgeNoReason
        : options.toolName?.startsWith("sandbox") === true && !structured
          ? browserFailureText(raw, ui, language)
          : guestErrorText(raw, language);
  } else {
    text = reasonText(reason, ui, language);
    if (options.toolName?.startsWith("sandbox") === true && reason.code.startsWith("browser-")) {
      text = browserFallback(text, ui);
    }
  }
  if (options.network !== undefined) text = networkFailureError(text, options.network, language);
  const candidates =
    outcome.candidates === undefined || outcome.candidates.length === 0
      ? ""
      : ui.rcptCandidates(
          outcome.candidates
            .map((window) => {
              const process = window.process === "" ? "" : ` (${window.process})`;
              const state = window.minimized ? ui.rcptWindowMinimized : "";
              return `hwnd ${window.hwnd} "${window.title}"${process}${state}`;
            })
            .join("; "),
        );
  return `${text}${candidates}`;
}

/** 给失败句追加「退回像素工具」提示（已有完整指引时不重复叠） */
function browserFallback(message: string, ui: ComputerUseUiTexts): string {
  if (message.includes("computer_screenshot") || message.includes("computer_click")) return message;
  return /[.。！？!?]$/.test(message) ? `${message} ${ui.cdpFallbackHint}` : `${message}. ${ui.cdpFallbackHint}`;
}

/** 桥 / CDP 失败 + 「退回像素工具」提示（browserFailure 的逐字行为） */
function browserFailureText(message: string, ui: ComputerUseUiTexts, language: ComputerUseUiLanguage): string {
  return browserFallback(guestErrorText(message, language), ui);
}

/** 原因码 → 一句话。认不出的码交给阶段 1 的共享失败文案表（启动 / 探测 / 隔离那一套）。 */
function reasonText(reason: ComputerUseFailure, ui: ComputerUseUiTexts, language: ComputerUseUiLanguage): string {
  const params = reason.params;
  switch (reason.code) {
    case "request-cancelled":
      return ui.requestCancelled;
    case "hold-expired":
      return ui.leaseHoldExpired(params?.seconds ?? 15);
    case "safe-stop-blocked":
      return computerUseClosureTexts(language).safeStopBlocked(params?.count ?? 0);
    case "uia-focus-removed":
      return ui.uiaFocusRemoved;
    case "wrong-lane":
      return ui.internalWrongLane(params?.action ?? "", params?.lane ?? "pixel");
    case "invalid-region":
      return ui.invalidScreenshotRegion;
    case "mask-unavailable":
      if (params?.variant === "old-bridge") return ui.rcptCaptureUnavailableOldBridge;
      if (params?.variant === "not-listed") return ui.rcptCaptureUnavailableNotListed;
      return ui.rcptCaptureUnavailableStale(params?.ageSeconds ?? 0, params?.ttlSeconds ?? 0);
    case "consent-denied":
      return computerUseConsentTexts(language).denied;
    case "consent-denied-unanswered":
      return computerUseConsentTexts(language).deniedUnanswered;
    case "consent-stopped":
      return computerUseConsentTexts(language).stopped;
    case "consent-main-session-only":
      return computerUseConsentTexts(language).mainSessionOnly;
    case "consent-unattended":
      return computerUseConsentTexts(language).unattended;
    case "lease-busy":
      return ui.leaseBusy(params?.owner ?? "");
    case "lease-queue-full":
      return ui.leaseQueueFull(params?.owner ?? "", params?.limit ?? 0);
    case "lease-timeout":
      return ui.leaseTimeout(params?.owner ?? "");
    case "lease-revoked":
      return ui.leaseRevoked(leaseReasonText(params, ui));
    case "guest-transport-error": {
      const command = params?.action ?? "";
      const detail = reason.detail ?? "";
      if (language === "zh" || detail === "" || !hasCjk(detail)) {
        return ui.tcpChannelBroke(command, detail);
      }
      // en：中文 TCP 原文先过桥错误映射；认不出时 guestErrorText 自身会退到通用英文兜底。
      return ui.tcpChannelBroke(command, guestErrorText(detail, language));
    }
    case "internal-error":
      return reason.detail === undefined ? ui.unknownError : guestErrorText(reason.detail, language);
    case "pdf-missing":
      return ui.rcptPdfMissing(params?.path ?? "");
    case "download-quarantined": {
      const files = (params?.files ?? []).map((path) => `- ${path}`).join("\n");
      const reasons = (params?.reasons ?? []).join("; ");
      return ui.rcptDownloadQuarantined(params?.selector ?? "", files, reasons);
    }
    case "isolation-bridge-ping-failed":
      return reason.detail === undefined ? ui.isolationBridgePingFailed("") : ui.isolationBridgePingFailed(reason.detail);
    case "backend-switch-stop-failed":
      return ui.backendSwitchStopFailed(params?.backend ?? "", causeText(reason, ui, language));
    case "start-failed":
    case "qemu-start-failed":
    case "screenshot-failed":
      // detail 是 OS / 启动器的原文：ASCII 细节原样保留；只有中文才过桥错误映射（英文界面不漏 CJK）
      if (reason.detail === undefined) return ui.startFailed;
      return hasCjk(reason.detail) ? guestErrorText(reason.detail, language) : reason.detail;
    default:
      return computerUseFailureText(reason, ui);
  }
}

/** 租约撤销原因码 → 当前语言短语；未知字符串按自由文本原样带上 */
function leaseReasonText(params: NonNullable<ComputerUseFailure["params"]> | undefined, ui: ComputerUseUiTexts): string {
  const code = params?.reasonCode;
  switch (code) {
    case "session-stopped":
      return ui.leaseReasonSessionStopped;
    case "sandbox-stopped":
      return ui.leaseReasonSandboxStopped;
    case "sandbox-error":
      return ui.leaseReasonSandboxError;
    case "isolation-stopped":
      return ui.leaseReasonIsolationStopped;
    case "isolation-error":
      return ui.leaseReasonIsolationError;
    case "agent-exited":
      return ui.leaseReasonAgentExited;
    case "app-exiting":
      return ui.leaseReasonAppExiting;
    case undefined:
      return params?.reason ?? "";
    default:
      return code;
  }
}

/** `params.causeCode` → 「由于…」那一句（与 computerUseFailureText 内部同一条规则） */
function causeText(reason: ComputerUseFailure, ui: ComputerUseUiTexts, language: ComputerUseUiLanguage): string {
  const params = reason.params;
  if (params?.causeCode === undefined) return "";
  return computerUseFailureText(
    { code: params.causeCode, ...(params.causeDetail === undefined ? {} : { detail: params.causeDetail }) },
    ui,
  );
}

// ── 成功 ────────────────────────────────────────────────────────────────

function renderReceipt(receipt: ComputerUseReceipt, ui: ComputerUseUiTexts, language: ComputerUseUiLanguage): string {
  switch (receipt.code) {
    case "desktop-shot": {
      const p = receipt.params ?? {};
      return (
        ui.rcptDesktopShot(num(p["width"]), num(p["height"]), num(p["nativeWidth"]), num(p["nativeHeight"])) +
        captureNote(receipt.capture, ui)
      );
    }
    case "window-shot": {
      const p = receipt.params ?? {};
      return (
        ui.rcptWindowShot(
          str(p["title"]),
          num(p["hwnd"]),
          num(p["width"]),
          num(p["height"]),
          num(p["nativeWidth"]),
          num(p["nativeHeight"]),
        ) +
        (p["restored"] === true ? ui.rcptWindowRestored : "") +
        ` ${ui.rcptWindowShotFooter}` +
        captureNote(receipt.capture, ui)
      );
    }
    case "click": {
      const p = receipt.params ?? {};
      return (
        ui.rcptClickSent(str(p["button"]), p["double"] === true, num(p["x"]), num(p["y"])) +
        " " +
        deliveryNote(p, ui) +
        guestNote(receipt.guestNote, language) +
        admissionNote(receipt.admission, ui) +
        deferredNote(receipt.deferredMs, ui)
      );
    }
    case "typed": {
      const p = receipt.params ?? {};
      return (
        ui.rcptTypedChars(num(p["chars"])) +
        " " +
        deliveryNote(p, ui) +
        guestNote(receipt.guestNote, language) +
        deferredNote(receipt.deferredMs, ui)
      );
    }
    case "key": {
      const p = receipt.params ?? {};
      return (
        ui.rcptKeyPressed(str(p["key"])) +
        " " +
        deliveryNote(p, ui) +
        guestNote(receipt.guestNote, language) +
        deferredNote(receipt.deferredMs, ui)
      );
    }
    case "scroll": {
      const p = receipt.params ?? {};
      return (
        `${ui.rcptScrolled(num(p["deltaY"]), num(p["x"]), num(p["y"]))} ${deliveryNote(p, ui)}` +
        guestNote(receipt.guestNote, language) +
        admissionNote(receipt.admission, ui) +
        deferredNote(receipt.deferredMs, ui)
      );
    }
    case "uia-list":
      return receipt.uiaList === undefined ? "" : uiaListText(receipt.uiaList, ui);
    case "uia-act":
      return receipt.uiaAct === undefined
        ? ""
        : uiaActText(receipt.uiaAct, deliveryOf(receipt), evidenceNone(receipt), ui);
    case "uia-find-missing": {
      const p = receipt.params ?? {};
      return ui.rcptUiaFindMissing(str(p["property"]), JSON.stringify(str(p["value"])));
    }
    case "uia-find-found": {
      const p = receipt.params ?? {};
      return ui.rcptUiaFindFound(
        str(p["name"]),
        str(p["controlType"]) || "?",
        str(p["property"]),
        JSON.stringify(str(p["value"])),
        p["scrolled"] === true,
      );
    }
    case "uia-wait": {
      const p = receipt.params ?? {};
      return uiaWaitText(
        {
          condition: str(p["condition"]),
          matched: p["matched"] === true,
          polls: num(p["polls"]),
          elapsedMs: num(p["elapsedMs"]),
          state: str(p["state"]),
        },
        ui,
      );
    }
    case "uia-wm":
      return receipt.uiaWm === undefined ? "" : uiaWmText(receipt.uiaWm, deliveryOf(receipt), ui);
    case "win-act":
      return receipt.winAct === undefined ? "" : winActText(receipt.winAct, ui);
    case "dialog":
      return receipt.dialogReply === undefined ? "" : dialogText(receipt.dialogReply, ui);
    case "clipboard":
      return receipt.clipboardReply === undefined ? "" : clipboardText(receipt.clipboardReply, ui);
    case "verify":
      return receipt.verification === undefined ? "" : verificationText(receipt.verification, ui, language);
    case "status":
      return receipt.statusFacts === undefined ? "" : ui.rcptStatus(receipt.statusFacts);
    case "handoff": {
      const p = receipt.params ?? {};
      if (p["decision"] === "done") return ui.rcptHandoffDone(num(p["seconds"]));
      return ui.rcptHandoffCancelled(str(p["source"]) === "timeout" ? "timeout" : "cancelled");
    }
    case "nav-opened": {
      const p = receipt.params ?? {};
      const ms = p["ms"] === undefined ? "" : `${num(p["ms"])} ms`;
      return ui.rcptNavOpened(str(p["url"]), str(p["title"]), ms, str(p["warning"])) + dialogNote(receipt.dialogFact, ui);
    }
    case "observe": {
      const p = receipt.params ?? {};
      const elements = receipt.elements ?? [];
      const body = str(p["body"]).trim();
      const total = p["total"] === undefined ? undefined : num(p["total"]);
      const list = elements.length === 0 ? ui.rcptObserveNoElements : elements.map((element) => elementLine(element, ui)).join("\n");
      return (
        `${ui.rcptObserveTitleLine(str(p["url"]), str(p["title"]))}\n\n` +
        `${body === "" ? ui.rcptObserveNoText : body}\n\n` +
        `${ui.rcptElementsHeader(elements.length)}\n${list}` +
        (p["truncated"] === true && total !== undefined ? `\n\n${ui.rcptObserveTruncated(body.length, total)}` : "") +
        `\n\n${ui.rcptObserveFooter}`
      );
    }
    case "page-click": {
      const p = receipt.params ?? {};
      const action = str(p["action"]);
      const base =
        action === "" || action === "left"
          ? ui.rcptClickDone(
              str(p["tag"]),
              str(p["label"]),
              str(p["selector"]),
              str(p["x"]),
              str(p["y"]),
              str(p["url"]),
            )
          : ui.rcptClickVariant(
              action,
              str(p["tag"]),
              str(p["label"]),
              str(p["selector"]),
              str(p["x"]),
              str(p["y"]),
              str(p["url"]),
            );
      return base + dialogNote(receipt.dialogFact, ui);
    }
    case "page-type": {
      const p = receipt.params ?? {};
      const fieldChars = p["fieldChars"] === undefined ? undefined : num(p["fieldChars"]);
      const outcome = str(p["outcome"]);
      return (
        ui.rcptTypeDone(
          num(p["chars"]),
          str(p["selector"]),
          p["clear"] === false,
          fieldChars,
          p["submitted"] === true,
        ) +
        (outcome === "confirmed"
          ? ui.rcptTypeConfirmed(num(p["fieldChars"]))
          : outcome === "mismatch"
            ? ui.rcptTypeMismatch(num(p["fieldChars"]), num(p["expected"]))
            : "") +
        dialogNote(receipt.dialogFact, ui)
      );
    }
    case "extract": {
      const p = receipt.params ?? {};
      const body = str(p["body"]);
      const warning = str(p["warning"]);
      const total = p["total"] === undefined ? undefined : num(p["total"]);
      if (body === "" && warning === "" && p["noSelector"] === true) return ui.rcptExtractNoText;
      return (
        (body === "" ? ui.rcptExtractNothingMatched : body) +
        (warning === "" ? "" : `\n\n[${warning}]`) +
        (total === undefined
          ? ""
          : `\n\n${p["truncated"] === true ? ui.rcptExtractTruncated(total, body.length) : ui.rcptExtractTotal(total)}`)
      );
    }
    case "wait": {
      const p = receipt.params ?? {};
      const waitedRaw = p["waitedMs"];
      const waited =
        typeof waitedRaw === "number"
          ? `${Math.max(0, Math.round(waitedRaw))} ms`
          : str(p["waited"]) !== ""
            ? str(p["waited"])
            : language === "zh"
              ? "一会儿"
              : "a while";
      const selector = str(p["selector"]);
      if (selector === "") return ui.rcptWaitSettled(waited);
      return p["appeared"] === true ? ui.rcptWaitAppeared(selector, waited) : ui.rcptWaitMissing(selector, waited);
    }
    case "page-shot": {
      const p = receipt.params ?? {};
      return (
        ui.rcptShotPage(
          str(p["url"]),
          str(p["title"]),
          num(p["width"]),
          num(p["height"]),
          num(p["nativeWidth"]),
          num(p["nativeHeight"]),
        ) +
        computerUseShotMaskNote(receipt.mask, ui) +
        ` ${ui.rcptShotPageFooter}`
      );
    }
    case "upload": {
      const p = receipt.params ?? {};
      return ui.rcptUploadAttached(str(p["fileName"]), str(p["selector"]), str(p["guestFileName"]));
    }
    case "download": {
      const p = receipt.params ?? {};
      const selector = str(p["selector"]);
      const hostDir = str(p["hostDir"]);
      const files = receipt.files ?? [];
      const quarantined = receipt.quarantined ?? [];
      if (files.length === 0 && quarantined.length === 0) return ui.rcptDownloadNone(selector, hostDir);
      const reasons = [...new Set(quarantined.map((item) => ui.rcptDownloadQuarantineReason(item.reason)))].join("; ");
      const quarantinedLines = quarantined.map((item) => `- ${item.path}`).join("\n");
      if (files.length === 0) return ui.rcptDownloadQuarantined(selector, quarantinedLines, reasons);
      const done = ui.rcptDownloadDone(files.length, selector, files.map((path) => `- ${path}`).join("\n"));
      return quarantined.length === 0
        ? done
        : `${done}\n\n${ui.rcptDownloadQuarantineNote(quarantined.length, quarantinedLines, reasons)}`;
    }
    case "tabs": {
      const p = receipt.params ?? {};
      const tabs = receipt.tabs ?? [];
      const lines = tabs.map(
        (tab) =>
          `${tab.active ? "* " : "  "}[${tab.index}] ${tab.title === "" ? ui.rcptTabsUntitled : tab.title} — ${tab.url}`,
      );
      const op = str(p["op"]);
      return (
        `${ui.rcptTabsHeader(tabs.length)}\n` +
        `${lines.length === 0 ? ui.rcptTabsNone : lines.join("\n")}\n` +
        (op === "switch" ? ui.rcptTabsSwitched(String(p["active"] ?? "?")) : "") +
        ui.rcptTabsFooter
      );
    }
    case "page-key": {
      const p = receipt.params ?? {};
      return ui.rcptPageKeySent(str(p["key"]), num(p["repeat"])) + dialogNote(receipt.dialogFact, ui);
    }
    case "reload": {
      const p = receipt.params ?? {};
      const ms = p["ms"] === undefined ? "" : `${num(p["ms"])} ms`;
      return ui.rcptReloaded(ms) + (str(p["warning"]) === "" ? "" : ` ${str(p["warning"])}`) + dialogNote(receipt.dialogFact, ui);
    }
    case "page-scroll": {
      const p = receipt.params ?? {};
      const where = str(p["where"]);
      return (
        ui.rcptPageScrolled(num(p["deltaY"]), where === "viewport" || where === "" ? ui.rcptScrollViewport : where) +
        dialogNote(receipt.dialogFact, ui)
      );
    }
    case "select": {
      const p = receipt.params ?? {};
      return ui.rcptSelectDone(str(p["selector"]), str(p["value"]), str(p["label"])) + dialogNote(receipt.dialogFact, ui);
    }
    case "dialog-policy": {
      const p = receipt.params ?? {};
      return ui.rcptDialogPolicy(p["auto"] !== false);
    }
    case "dialog-none": {
      const p = receipt.params ?? {};
      const last = str(p["last"]);
      return last === ""
        ? ui.rcptDialogNone
        : ui.rcptDialogHandled(last, str(p["message"]), str(p["action"]));
    }
    case "dialog-handled": {
      const p = receipt.params ?? {};
      return ui.rcptDialogHandled(str(p["type"]), str(p["message"]), str(p["action"]));
    }
    case "pdf-done": {
      const p = receipt.params ?? {};
      return ui.rcptPdfDone(str(p["path"]), str(p["bytes"]));
    }
  }
}

// ── 复用的小片段（迁移前在 agent-requests.ts / cdp.ts 里）────────────────

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 回执参数里的交付档位（只用于 uia-act / uia-wm 这两条带读回的车道） */
function deliveryOf(receipt: ComputerUseReceipt): ComputerUseDelivery | undefined {
  const raw = receipt.params?.["delivery"];
  return raw === "confirmed" || raw === "partial" || raw === "unverifiable" || raw === "suspected_noop" || raw === "refused"
    ? raw
    : undefined;
}

function evidenceNone(receipt: ComputerUseReceipt): boolean {
  return receipt.params?.["noEvidence"] === true;
}

/** 五档交付说明 + 「这个后端永远拿不到读回」那一句 */
function deliveryNote(params: NonNullable<ComputerUseReceipt["params"]>, ui: ComputerUseUiTexts): string {
  const delivery = params["delivery"];
  const hint =
    delivery === "confirmed"
      ? ui.deliveryConfirmed
      : delivery === "partial"
        ? ui.deliveryPartial
        : delivery === "unverifiable"
          ? ui.deliveryUnverifiable
          : delivery === "suspected_noop"
            ? ui.deliverySuspectedNoop
            : ui.deliveryRefused;
  return hint + (params["noEvidence"] === true ? ui.noEvidenceHint : "");
}

function guestNote(note: string | undefined, language: ComputerUseUiLanguage): string {
  return note === undefined || note === "" ? "" : ` ${guestNoteText(note, language)}`;
}

function deferredNote(waitedMs: number | undefined, ui: ComputerUseUiTexts): string {
  return waitedMs === undefined ? "" : ui.rcptDeferred(waitedMs);
}

function admissionNote(fact: ComputerUseAdmissionFact | undefined, ui: ComputerUseUiTexts): string {
  if (fact === undefined) return "";
  const target = fact.targetExe === "" ? "(unknown process)" : fact.targetExe;
  const tail =
    fact.admission === "bypassed"
      ? ui.rcptAdmissionBypassed
      : fact.admission === "unknown"
        ? ui.rcptAdmissionUnknown
        : ui.rcptAdmissionOwned;
  return ui.rcptAdmission(fact.admission, target, tail);
}

/** cdp 回执里的 dialog 事实 → 一句提醒（原来在 cdp.ts 的 dialogNote） */
function dialogNote(fact: ComputerUseDialogFact | undefined, ui: ComputerUseUiTexts): string {
  if (fact === undefined || fact.type === "") return "";
  if (!fact.handled) return ui.rcptDialogPendingNote(fact.type, fact.message);
  return ui.rcptDialogAutoNote(fact.type, fact.message, fact.action);
}

function verificationText(verification: ComputerUseVerification, ui: ComputerUseUiTexts, language: ComputerUseUiLanguage): string {
  const texts = computerUseClosureTexts(language);
  const rung = verification.nextRung ?? "observe";
  if (verification.matched === null) return texts.verifyUnsupported(verification.kind, verification.detail, rung);
  return verification.matched
    ? texts.verifyMatched(verification.kind, verification.detail)
    : texts.verifyFailed(verification.kind, verification.detail, rung);
}

// ── UIA 车道（从 agent-requests.ts 原样搬来，只把 cuTexts() 换成传入的 ui）──────────

function uiaListText(reply: ComputerUseUiaListReply, ui: ComputerUseUiTexts): string {
  const title = reply.window.title === "" ? ui.rcptUiaNoTitle : reply.window.title;
  const body = reply.mode === "diff" ? uiaDiffBody(reply, ui) : reply.items.map((item) => uiaItemLine(item, ui)).join("\n");
  const bodyText =
    body === "" ? (reply.mode === "diff" ? ui.rcptUiaNothingChanged : ui.rcptUiaNoControls) : body;
  const head =
    reply.mode === "diff"
      ? ui.rcptUiaDiffHead(
          title,
          reply.hwnd,
          reply.generation,
          reply.items.length,
          reply.removed.length,
          reply.unchanged,
          reply.rectMoved,
          String(reply.since ?? "?"),
          reply.truncated,
        )
      : ui.rcptUiaListHead(title, reply.hwnd, reply.generation, reply.items.length, reply.truncated);
  const noteLine = reply.note === undefined ? "" : ui.rcptUiaNoteLine(reply.note);
  const tail = ui.rcptUiaTail(reply.generation, reply.mode === "diff");
  const passwordNote =
    reply.passwordFields > 0
      ? ui.rcptUiaPasswordNote(reply.passwordFields)
      : reply.editFields > 0
        ? ui.rcptUiaEditNote(reply.editFields)
        : "";
  return `${head}${noteLine}\n${bodyText}\n\n${tail}${passwordNote}`;
}

function uiaItemLine(item: ComputerUseUiaListReply["items"][number], ui: ComputerUseUiTexts): string {
  const name = item.name === "" ? ui.rcptUiaItemUnnamed(item.automationId) : `"${item.name}"`;
  const patterns = item.patterns.length === 0 ? ui.rcptUiaItemNoPattern : item.patterns.join("/");
  const flags: string[] = [];
  if (item.isPassword) flags.push(ui.rcptUiaFlagPassword);
  if (!item.enabled) flags.push(ui.rcptUiaFlagDisabled);
  if (item.offscreen) flags.push(ui.rcptUiaFlagOffscreen);
  const id = item.automationId === "" ? "" : ` id=${item.automationId}`;
  const state = flags.length === 0 ? "" : `${ui.rcptUiaStateSeparator}${flags.join(ui.rcptUiaFlagJoiner)}`;
  const change =
    item.change === "added"
      ? ui.rcptUiaChangeNew
      : item.change === "changed"
        ? ui.rcptUiaChangeChanged((item.changed ?? []).join("/"))
        : "";
  return (
    `${change}${item.ref} · ${item.controlType} ${name} · ${ui.rcptUiaItemSupports} ${patterns}${state} · ` +
    `${ui.rcptUiaItemAt} ${item.x},${item.y} ${item.w}×${item.h}${id}`
  );
}

function uiaDiffBody(reply: ComputerUseUiaListReply, ui: ComputerUseUiTexts): string {
  const lines = reply.items.map((item) => uiaItemLine(item, ui));
  for (const gone of reply.removed) {
    const name = gone.name === "" ? ui.rcptUiaGoneUnnamed : `"${gone.name}"`;
    lines.push(ui.rcptUiaGoneLine(gone.controlType, name));
  }
  return lines.join("\n");
}

function uiaActText(
  reply: ComputerUseUiaActReply,
  delivery: ComputerUseDelivery | undefined,
  noEvidence: boolean,
  ui: ComputerUseUiTexts,
): string {
  const name = reply.name === "" ? ui.rcptUiaActUnnamed : `"${reply.name}"`;
  const verb =
    reply.action === "setValue"
      ? ui.rcptUiaVerbSetValue
      : reply.action === "selection"
        ? ui.rcptUiaVerbSelection
        : ui.rcptUiaVerbInvoke;
  const head =
    ui.rcptUiaActHead(verb, name, reply.controlType, reply.hwnd, reply.usedPattern, reply.elapsedMs) +
    ui.rcptUiaActFooter(reply.hwnd) +
    (delivery === undefined ? "" : ` ${deliveryNote({ delivery, noEvidence }, ui)}`) +
    (reply.admission === undefined ? "" : admissionNote(reply.admission, ui));
  if (reply.autoSetFocus) return head;
  const warning = reply.autoSetFocusWarning ?? ui.rcptUiaActAutoFocusDefault;
  return `${head}\n\n${ui.rcptUiaActWarningLabel}${warning}`;
}

function uiaWaitText(
  reply: { condition: string; matched: boolean; polls: number; elapsedMs: number; state: string },
  ui: ComputerUseUiTexts,
): string {
  return reply.matched
    ? ui.rcptUiaWaitMatched(reply.condition, reply.polls, reply.elapsedMs, reply.state)
    : ui.rcptUiaWaitTimedOut(reply.condition, reply.elapsedMs, reply.polls, reply.state);
}

function uiaWmText(
  reply: ComputerUseUiaWmReply,
  delivery: ComputerUseDelivery | undefined,
  ui: ComputerUseUiTexts,
): string {
  if (reply.action === "type") {
    if (delivery === "confirmed" || reply.verified === true) {
      return ui.rcptUiaWmTypedConfirmed(
        reply.name,
        reply.controlType,
        reply.targetHwnd,
        reply.posted ?? 0,
        reply.expected ?? 0,
      );
    }
    return ui.rcptUiaWmTypedUnverifiable(
      reply.name,
      reply.controlType,
      reply.targetHwnd,
      reply.posted ?? 0,
      reply.expected ?? 0,
      reply.readbackSource ?? "none",
    );
  }
  if (reply.strategy === "uia-invoke" || reply.invoked === true) {
    return ui.rcptUiaWmClickedInvoke(reply.name, reply.controlType, reply.targetHwnd, delivery ?? "confirmed");
  }
  return ui.rcptUiaWmClickedPosted(reply.name, reply.controlType, reply.targetHwnd, reply.delivered === true);
}

function winActText(reply: ComputerUseWinActReply, ui: ComputerUseUiTexts): string {
  const name = reply.title === "" ? `hwnd ${reply.hwnd}` : `"${reply.title}"`;
  const lines: string[] = [];
  if (reply.action === "activate") {
    lines.push(
      reply.activated === true
        ? ui.rcptWinActivated(name)
        : ui.rcptWinActivateRefused(name, reply.frontHwnd ?? 0),
    );
  } else if (reply.action === "close") {
    lines.push(
      reply.closed === true ? ui.rcptWinClosed(name) : ui.rcptWinCloseRefused(name, reply.note ?? ""),
    );
  } else {
    lines.push(ui.rcptWinActionApplied(reply.action, name, reply.applied === true, reply.minimized === true));
  }
  if (reply.newWindowCount > 0) {
    lines.push(
      ui.rcptWinNewWindows(
        reply.newWindows.slice(0, 5).map((title) => `"${title}"`).join(", "),
        Math.max(0, reply.newWindowCount - 5),
      ),
    );
  }
  if (reply.note !== undefined) lines.push(reply.note);
  return lines.join(" ");
}

function dialogText(reply: ComputerUseDialogReply, ui: ComputerUseUiTexts): string {
  const kind = ui.rcptDialogKindLabel(reply.dialogKind);
  if (reply.action === "fill") {
    return `${ui.rcptDialogFilled(kind, reply.title, reply.pathSet === true)} ${ui.rcptDialogFillFooter}`;
  }
  return ui.rcptDialogConfirmResult(
    reply.action,
    kind,
    reply.title,
    reply.closed === true,
    reply.cleaned === true,
    reply.strategy ?? "",
    reply.note ?? "",
  );
}

function clipboardText(reply: ComputerUseClipboardReply, ui: ComputerUseUiTexts): string {
  if (reply.action === "write") return ui.rcptClipboardWrote(reply.length ?? 0);
  if (reply.hasText !== true) return ui.rcptClipboardEmpty(reply.note ?? "");
  return ui.rcptClipboardTextRead(reply.length ?? 0, reply.truncated === true, reply.text ?? "");
}

function elementLine(element: { tag: string; role?: string; editable?: boolean; selector: string; text: string; x: number; y: number }, ui: ComputerUseUiTexts): string {
  const role = element.role === undefined || element.role === "" ? "" : ` role=${element.role}`;
  const label = element.text === "" ? "" : ` "${element.text}"`;
  return ui.rcptElementLine(element.tag, role, element.editable === true, element.selector, label, element.x, element.y);
}

/** computer_status 的事实包（供外部直接渲染时用；与 receipts 的 "status" 同一句） */
export function computerUseStatusText(facts: ComputerUseStatusFacts, uiLanguage: ComputerUseUiLanguage = "en"): string {
  return computerUseUiTexts(uiLanguage).rcptStatus(facts);
}
