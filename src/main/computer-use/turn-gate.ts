/**
 * 开轮胶水：把「这一轮是谁发起的」与「开轮时挂号的取消清理」从 index.ts 抽出来。
 *
 * 为什么要有这一层：这两个状态都只由开轮 / 弃轮 / idle / 会话删除四处写，语义却是同一件事——
 * **新轮开轮会先 cancel 旧轮，随后必须把取消标记清掉，新轮第一条命令才放行**；而单纯的 abort
 * 没有开轮挂号，只能 cancel，不能 resume（否则用户在运行中按了停止，下一条命令反而放行）。
 *
 * 顺序不能颠倒：开轮的 `setTurnOrigin` 紧跟着就是 `onTurnAbandoned`，当场清完又会被 cancel
 * 标上，新轮的第一条命令被封死。所以 `setTurnOrigin` 只挂号，由 `onTurnAbandoned` 在 cancel
 * 之后消费。旧在飞命令不靠这个标记，而靠 dispatch 的轮次代号作废（见 dispatch.ts）。
 *
 * 纯胶水：不读盘、不碰 electron，dispatch 的 cancel / resume 由调用方注入，单测直接验。
 */
import type { ComputerUseTurnOrigin } from "../../shared/computer-use.ts";

export interface ComputerUseTurnGateDeps {
  /** 弃轮：作废在飞结果、拦下后续命令（dispatch.cancel） */
  cancel(sessionId: string): void;
  /** 解封：清取消标记（dispatch.resume） */
  resume(sessionId: string): void;
}

export interface ComputerUseTurnGate {
  /** 开轮：记发起者，并挂号「弃轮之后清取消标记」 */
  setTurnOrigin(sessionId: string, origin: ComputerUseTurnOrigin): void;
  /** 这一轮是谁发起的；缺席按 `user` 算（用户手点是默认路径） */
  originOf(sessionId: string): ComputerUseTurnOrigin;
  /** 旧轮被放弃（submit / interrupt / compact 抢跑或 abort）：先 cancel，有挂号才 resume */
  onTurnAbandoned(sessionId: string): void;
  /** 这一轮真的结束了（phase idle）：取消位与挂号都过期，解封 */
  onTurnIdle(sessionId: string): void;
  /** 会话删除：两个账本都清掉，同一个 id 以后不会带着旧挂号复活 */
  forget(sessionId: string): void;
}

export function createComputerUseTurnGate(deps: ComputerUseTurnGateDeps): ComputerUseTurnGate {
  const origins = new Map<string, ComputerUseTurnOrigin>();
  const resumePending = new Set<string>();

  return {
    setTurnOrigin(sessionId, origin) {
      origins.set(sessionId, origin);
      resumePending.add(sessionId);
    },
    originOf(sessionId) {
      return origins.get(sessionId) ?? "user";
    },
    onTurnAbandoned(sessionId) {
      deps.cancel(sessionId);
      // 只有开轮挂过号才解封：纯 abort（停止按钮）保持取消，直到 idle 或下一轮开始。
      if (resumePending.delete(sessionId)) deps.resume(sessionId);
    },
    onTurnIdle(sessionId) {
      // idle 是这一轮真的结束了：再留着挂号，下一次 abort 会被误当成「新轮开轮」而解封。
      resumePending.delete(sessionId);
      deps.resume(sessionId);
    },
    forget(sessionId) {
      origins.delete(sessionId);
      resumePending.delete(sessionId);
    },
  };
}
