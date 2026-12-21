/**
 * docx 编辑宿主登记表：**谁在这台窗口里开着那份文档，由谁去写**。
 *
 * 主进程把 agent 的 `edit_docx` 请求推过来（`api.docx.onEditRequest`），这里按路径找到
 * 当前挂着的 docx 编辑器，把请求交给它（`applyDocxEdit`），再用 `replyEdit` 把结论送回去。
 * 没开着的文档一律回 `not-open`——**没有任何兜底写盘**：docx 的权威副本在编辑器内存里。
 *
 * **提交握手**（2026-12-14 第三轮）：
 *   apply 只把修订写进内存，**不记账、不标脏、不排自动保存**；主进程收到回执并结算之后
 *   发 ack（`docxEditAck`），`accepted: true` 才 `commit`（groupsRef / editNote / markDirty /
 *   refreshReview），`accepted: false` 或最终超时的 `docxEditCancel` 则 `rollback`（整组回滚、
 *   不标脏）。这样「写内存」与「提交标脏 / 自动保存」之间隔着一道主进程的许可，
 *   hardDeadline-1 ms 的决定与最终宽限之后的结算不会再各说各话。
 *
 *   ack 本身可能丢（同一条 IPC、主进程没了），所以回执发出后起一个短时限
 *   （`DOCX_EDIT_ACK_TIMEOUT_MS`，5 s）：到点没 ack 就回滚。cancel 在 apply 在途时到达，
 *   只标 `cancelled`，等 apply 返回后先回滚再回执。
 *
 * 只登记当前可见的那一个（文件面板同一时刻只渲染激活标签的预览），所以这里是一张
 * 「路径 → 宿主」的小表，不做多窗口 / 多实例调度。
 */
import { DOCX_EDIT_ACK_TIMEOUT_MS, sameDocxPath } from "../../../../shared/docx.ts";
import type { DocxAgentEditRequest, DocxEditDeadlines } from "@shared/docx";
import type {
  DocxEditAckMessage,
  DocxEditAnswer,
  DocxEditCancelMessage,
  DocxEditOutcome,
  DocxEditReplyMessage,
  DocxEditRequestMessage,
} from "@shared/docx";
import { api } from "../../api.ts";
import { expiredEditOutcome, softDeadlinePassed } from "./docx-edit-deadline.ts";

export interface DocxEditHost {
  /** 宿主开着的那份文档（与 `request.dir` 同一个字符串） */
  path: string;
  /**
   * 把一条请求写进活编辑器；抛错由这里兜成 `engine` 失败，别让主进程等到超时。
   * `author` 是主进程给的修订署名（用户本人，模型不能选）；`deadlines` 是两道时限的
   * 绝对时刻——宿主在 not-ready 重试之间判软的，apply 之后判硬的（见 docx-edit-deadline.ts）。
   *
   * **只写内存**：不记账、不 markDirty、不自动保存。回执带「做出结论的绝对时刻」，
   * 主进程按它结算之后发 ack；commit / rollback 由 ack / cancel 触发。
   */
  apply: (
    request: DocxAgentEditRequest,
    author: string,
    deadlines: DocxEditDeadlines,
  ) => DocxEditAnswer | Promise<DocxEditAnswer>;
  /** 主进程采信了这次写入（ack accepted）：记账 + 标脏 + 刷新审阅条，1.5 s 后自动保存 */
  commit: (outcome: DocxEditOutcome) => void;
  /** 主进程拒绝 / 最终超时 / ack 丢失：整组回滚，不标脏、不自动保存 */
  rollback: (outcome: DocxEditOutcome) => void;
}

const hosts: DocxEditHost[] = [];

function hostFor(path: string): DocxEditHost | null {
  // 后登记的优先（同一个路径重挂时旧的退订回调可能还没跑完）
  for (let i = hosts.length - 1; i >= 0; i -= 1) {
    const host = hosts[i] as DocxEditHost;
    if (sameDocxPath(host.path, path)) return host;
  }
  return null;
}

/** 回执出口：默认走 preload 桥；测试换成记录器，不必加载整份 renderer */
export type DocxEditReplyPort = (message: DocxEditReplyMessage) => void;

const bridgeReply: DocxEditReplyPort = (message) => {
  api.docx.replyEdit(message);
};

/** 宿主调用失败（组件卸载 / 引擎异常）不能把异常漏进 IPC 回调 */
function safeCommit(host: DocxEditHost | null, outcome: DocxEditOutcome): void {
  try {
    host?.commit(outcome);
  } catch {
    // 宿主已经卸载：这次提交没有落点，保持静默（主进程已结算，模型会去读文档核实）
  }
}

function safeRollback(host: DocxEditHost | null, outcome: DocxEditOutcome): void {
  try {
    host?.rollback(outcome);
  } catch {
    // 同上：回滚失败由宿主自己写进回执 / 日志，这里只负责不让异常逃逸
  }
}

interface Timing {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  ackTimeoutMs: number;
}

export interface DocxEditHostOptions {
  reply?: DocxEditReplyPort;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  ackTimeoutMs?: number;
}

type HandleOptions = DocxEditHostOptions | DocxEditReplyPort;

function timingOf(options: HandleOptions): Timing {
  if (typeof options === "function") {
    return {
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown,
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      ackTimeoutMs: DOCX_EDIT_ACK_TIMEOUT_MS,
    };
  }
  return {
    now: options.now ?? (() => Date.now()),
    setTimeout: options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms) as unknown),
    clearTimeout:
      options.clearTimeout ??
      ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)),
    ackTimeoutMs: options.ackTimeoutMs ?? DOCX_EDIT_ACK_TIMEOUT_MS,
  };
}

function replyPortOf(options: HandleOptions): DocxEditReplyPort {
  return typeof options === "function" ? options : (options.reply ?? bridgeReply);
}

interface PendingRendererEdit {
  requestId: string;
  host: DocxEditHost | null;
  /** applying = apply 还没回来（cancel 只标取消）；awaiting-ack = 已回执、等主进程许可 */
  phase: "applying" | "awaiting-ack";
  answer: DocxEditAnswer | null;
  cancelled: boolean;
  timer: unknown;
  timing: Timing;
}

/** 在途请求：ack / cancel / ack 超时都按 requestId 找它 */
const pendingEdits = new Map<string, PendingRendererEdit>();

function armAckTimer(pending: PendingRendererEdit): void {
  pending.timer = pending.timing.setTimeout(() => {
    if (pendingEdits.get(pending.requestId) !== pending) return;
    pendingEdits.delete(pending.requestId);
    // ack 丢了：不能留下「改了内存却没得到许可」的修订被自动保存
    if (pending.answer !== null) safeRollback(pending.host, pending.answer.outcome);
  }, pending.timing.ackTimeoutMs);
}

function clearAckTimer(pending: PendingRendererEdit): void {
  if (pending.timer !== null) {
    pending.timing.clearTimeout(pending.timer);
    pending.timer = null;
  }
}

function registerPending(
  requestId: string,
  host: DocxEditHost | null,
  timing: Timing,
): PendingRendererEdit {
  const pending: PendingRendererEdit = {
    requestId,
    host,
    phase: "applying",
    answer: null,
    cancelled: false,
    timer: null,
    timing,
  };
  pendingEdits.set(requestId, pending);
  return pending;
}

/**
 * 处理一条主进程推来的编辑请求。导出它是为了让「软 deadline 已过 → 不动编辑器」
 * 与提交流程能在单测里钉住（`reply` 注入一个记录器）。
 *
 * 第二个参数兼容旧调用（直接传回执记录器），新测试传 `DocxEditHostOptions` 注入假时钟
 * 与 ack 时长。
 */
export async function handleDocxEditMessage(
  message: DocxEditRequestMessage,
  options: HandleOptions = {},
): Promise<void> {
  const timing = timingOf(options);
  const reply = replyPortOf(options);
  const host = hostFor(message.request.path);

  // 请求在路上就已经过了软 deadline（主进程忙 / 窗口刚回到前台）：不要再去动编辑器。
  // 回执必须明确「没写」；主进程结算后回 ack accepted=false，rollback 只负责把这句话
  // 显示到界面上（没有修订可撤）。
  if (softDeadlinePassed(message, timing.now())) {
    const answer: DocxEditAnswer = { outcome: expiredEditOutcome(), decidedAt: timing.now() };
    const pending = registerPending(message.requestId, host, timing);
    pending.phase = "awaiting-ack";
    pending.answer = answer;
    armAckTimer(pending);
    reply({ requestId: message.requestId, decidedAt: answer.decidedAt, outcome: answer.outcome });
    return;
  }

  if (host === null) {
    const answer: DocxEditAnswer = {
      decidedAt: timing.now(),
      outcome: {
        ok: false,
        reason: "not-open",
        error: `这份文档现在没有在应用内打开：${message.request.path}。请让用户在文件面板里打开它再改。`,
      },
    };
    const pending = registerPending(message.requestId, null, timing);
    pending.phase = "awaiting-ack";
    pending.answer = answer;
    armAckTimer(pending);
    reply({ requestId: message.requestId, decidedAt: answer.decidedAt, outcome: answer.outcome });
    return;
  }

  const pending = registerPending(message.requestId, host, timing);
  let answer: DocxEditAnswer;
  try {
    answer = await host.apply(message.request, message.author, {
      softDeadline: message.softDeadline,
      hardDeadline: message.hardDeadline,
    });
  } catch (cause) {
    answer = {
      decidedAt: timing.now(),
      outcome: { ok: false, reason: "engine", error: cause instanceof Error ? cause.message : String(cause) },
    };
  }

  if (pending.cancelled) {
    // cancel 在 apply 在途时到达：主进程已经按最终超时结算。先回滚，再回执（回执会被丢弃）
    pendingEdits.delete(message.requestId);
    safeRollback(host, answer.outcome);
    reply({ requestId: message.requestId, decidedAt: answer.decidedAt, outcome: answer.outcome });
    return;
  }

  pending.phase = "awaiting-ack";
  pending.answer = answer;
  armAckTimer(pending);
  reply({ requestId: message.requestId, decidedAt: answer.decidedAt, outcome: answer.outcome });
}

/**
 * 主进程的提交许可证。**只有这一条路径会 commit**：ack accepted=true 且请求还在等。
 * 重复 ack 因为 pending 已删而被忽略——正常路径只会提交一次。
 */
export function handleDocxEditAck(message: DocxEditAckMessage): void {
  const pending = pendingEdits.get(message.requestId);
  if (pending === undefined) return;
  // apply 还没回来时不会收到 ack（主进程要等回执才结算）；防御性忽略
  if (pending.phase !== "awaiting-ack" || pending.answer === null) return;
  pendingEdits.delete(message.requestId);
  clearAckTimer(pending);
  if (message.accepted) safeCommit(pending.host, pending.answer.outcome);
  else safeRollback(pending.host, pending.answer.outcome);
}

/**
 * 主进程的取消令（最终宽限到点仍无回执）。apply 在途时只标 `cancelled`，等它返回后
 * 先回滚再回执；已经回执、等 ack 的立即回滚——两条路径都不标脏、不自动保存。
 */
export function handleDocxEditCancel(message: DocxEditCancelMessage): void {
  const pending = pendingEdits.get(message.requestId);
  if (pending === undefined) return;
  if (pending.phase === "applying") {
    pending.cancelled = true;
    return;
  }
  pendingEdits.delete(message.requestId);
  clearAckTimer(pending);
  if (pending.answer !== null) safeRollback(pending.host, pending.answer.outcome);
}

let unsubscribes: (() => void)[] = [];

function ensureSubscribed(): void {
  if (unsubscribes.length > 0) return;
  unsubscribes = [
    api.docx.onEditRequest((message) => {
      void handleDocxEditMessage(message);
    }),
    api.docx.onEditAck((message) => handleDocxEditAck(message)),
    api.docx.onEditCancel((message) => handleDocxEditCancel(message)),
  ];
}

/** 登记一个 host；返回值必须在该编辑器卸载时调用（否则请求会投给已经卸掉的视图） */
export function registerDocxEditHost(host: DocxEditHost): () => void {
  ensureSubscribed();
  const entry: DocxEditHost = host;
  hosts.push(entry);
  return () => {
    const at = hosts.indexOf(entry);
    if (at !== -1) hosts.splice(at, 1);
  };
}
