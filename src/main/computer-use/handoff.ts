/**
 * 沙箱里的交接卡（`computer_request_user_action`，P0-2）。
 *
 * 场景：沙箱里撞上登录墙 / 验证码 / 二次授权，用户只能亲手在**沙箱桌面**上完成一步。
 * 工具挂起等回答，renderer 在那条工具调用的行上画一张交接卡（复用浏览器交接的 ExitCard
 * 骨架），用户点「我已完成」或取消。
 *
 * 与浏览器交接（browser/sandbox.ts 的 beginHandoff）的差别只在挂载点：那边绑一个 tab，
 * 这边没有 tab（桌面是全局的），所以按 `handoffId`（= 工具调用 id）挂起。回答走
 * `computer-use:handoff-answer` IPC，主进程按 id 对号；陈旧 / 已结束的 id 一律丢弃。
 *
 * 超时与停轮都按 **cancelled** 结：用户没表态，不是「拒绝」，也不是「完成」。
 */
import {
  COMPUTER_USE_HANDOFF_TIMEOUT_MS,
  type ComputerUseHandoffAnswer,
} from "../../shared/computer-use-ops.ts";
import type {
  ComputerUseHandoffAskEvent,
  ComputerUseHandoffStateEvent,
} from "../../shared/computer-use.ts";

export interface ComputerUseHandoffOutcome {
  decision: ComputerUseHandoffAnswer;
  /** answered = 用户点了；cancelled = 停轮 / 会话删除 / agent 退出；timeout = 没有人回答 */
  source: "answered" | "cancelled" | "timeout";
  /** 从挂起到结掉花了多少毫秒 */
  waitedMs: number;
}

interface PendingHandoff {
  handoffId: string;
  sessionId: string;
  reason: string;
  startedAt: number;
  promise: Promise<ComputerUseHandoffOutcome>;
  settle: (outcome: ComputerUseHandoffOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ComputerUseHandoffWaiterDeps {
  timeoutMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /**
   * 询问出现 / 结掉的广播口（生产接 broadcastAgentEvent）。**renderer 的输入框 banner
   * 只认这两条事件**：工具行还在流程带里 / 被折叠时也必须看见这张卡。
   */
  onAsk?: (event: ComputerUseHandoffAskEvent) => void;
  onState?: (event: ComputerUseHandoffStateEvent) => void;
}

export class ComputerUseHandoffWaiter {
  private readonly pending = new Map<string, PendingHandoff>();
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly onAsk: ((event: ComputerUseHandoffAskEvent) => void) | null;
  private readonly onState: ((event: ComputerUseHandoffStateEvent) => void) | null;

  constructor(deps: ComputerUseHandoffWaiterDeps = {}) {
    this.timeoutMs = deps.timeoutMs ?? COMPUTER_USE_HANDOFF_TIMEOUT_MS;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.log(`[computer-use] ${message}`));
    this.onAsk = deps.onAsk ?? null;
    this.onState = deps.onState ?? null;
  }

  /**
   * 挂起一次交接。同一个 handoffId 重复调用返回同一个 promise（agent 重发同一条请求时
   * 不会出现两张卡）。
   */
  ask(sessionId: string, handoffId: string, reason: string): Promise<ComputerUseHandoffOutcome> {
    const existing = this.pending.get(handoffId);
    if (existing !== undefined) return existing.promise;
    const startedAt = this.now();
    let settle: (outcome: ComputerUseHandoffOutcome) => void = () => undefined;
    const promise = new Promise<ComputerUseHandoffOutcome>((resolve) => {
      settle = resolve;
    });
    const entry: PendingHandoff = {
      handoffId,
      sessionId,
      reason,
      startedAt,
      promise,
      settle,
      timer: setTimeout(() => {
        this.log(`交接超时（${Math.round(this.timeoutMs / 60_000)} 分钟）：${sessionId}`);
        this.finish(handoffId, "cancelled", "timeout");
      }, this.timeoutMs),
    };
    this.pending.set(handoffId, entry);
    this.onAsk?.({ type: "computerUseHandoffAsk", sessionId, handoffId, reason, askedAt: startedAt });
    return promise;
  }

  /** 用户回答：只认 done / cancelled；陈旧 id 返回 false */
  answer(handoffId: string, answer: ComputerUseHandoffAnswer): boolean {
    if (answer !== "done" && answer !== "cancelled") return false;
    return this.finish(handoffId, answer, "answered");
  }

  /** 这一轮结束了 / 会话删了：按 cancelled 结（不写任何账） */
  cancelSession(sessionId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.sessionId === sessionId) this.finish(entry.handoffId, "cancelled", "cancelled");
    }
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) this.finish(entry.handoffId, "cancelled", "cancelled");
  }

  /** 观测：现在挂着几张卡（测试与诊断用） */
  size(): number {
    return this.pending.size;
  }

  private finish(handoffId: string, decision: ComputerUseHandoffAnswer, source: "answered" | "cancelled" | "timeout"): boolean {
    const entry = this.pending.get(handoffId);
    if (entry === undefined) return false;
    this.pending.delete(handoffId);
    clearTimeout(entry.timer);
    const at = this.now();
    this.onState?.({
      type: "computerUseHandoffState",
      sessionId: entry.sessionId,
      handoffId,
      decision,
      source,
      at,
    });
    entry.settle({ decision, source, waitedMs: Math.max(0, at - entry.startedAt) });
    return true;
  }
}
