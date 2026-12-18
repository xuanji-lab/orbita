/**
 * computerUseRequest 的授权 + 自动启沙箱接线（index.ts 的唯一调用点）。
 *
 * 顺序固定为「授权先行 → 必要时 ensureRunning → dispatch」：
 *   1. 授权拒绝 / 取消（含超时、急停 cancelAll）时一次都不启动，也不下发；
 *   2. 授权通过且沙箱 off 时调用 runtime.ensureRunning()，并发请求共用同一次启动；
 *   3. 启动失败不下发，回执原样返回启动失败原因；
 *   4. 已处于取消位（急停 / 停轮）时不启动，仍交给 dispatch——由它在入口拦下并写审计行；
 *   5. 启动期间被取消的，dispatch 入口的取消位会拦住动作（这里不替它绕过）。
 *
 * 动作仍全部经过 dispatch 的租约、取消、审计与后端能力门；本层只加「先启动」这一步。
 */
import type { ComputerUseToolOutcome, ComputerUseToolRequest } from "../../shared/computer-use.ts";
import type { ComputerUseStartOutcome } from "./provider.ts";
import type { ComputerUseConsentGate } from "./consent.ts";
import type { ComputerUseDispatcher } from "./dispatch.ts";
import type { ComputerUseRuntime } from "./runtime.ts";

export interface ComputerUseAutoStartDeps {
  consent: Pick<ComputerUseConsentGate, "ensure">;
  runtime: Pick<ComputerUseRuntime, "ensureRunning">;
  dispatcher: Pick<ComputerUseDispatcher, "dispatch" | "isCancelled" | "requestEpoch">;
}

export async function applyComputerUseRequestWithAutoStart(
  deps: ComputerUseAutoStartDeps,
  sessionId: string,
  request: ComputerUseToolRequest,
): Promise<ComputerUseToolOutcome> {
  // 请求到达时就钉住取消轮次代号：启动期间若发生 cancel→resume，dispatch 仍拿这个旧代号
  // 校验，旧请求不会被新一轮的 resume 放行。
  const entryEpoch = deps.dispatcher.requestEpoch(sessionId);
  const verdict = await deps.consent.ensure(sessionId, request.action);
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  const alreadyCancelled =
    deps.dispatcher.isCancelled(sessionId) || deps.dispatcher.requestEpoch(sessionId) !== entryEpoch;
  if (!alreadyCancelled) {
    const started: ComputerUseStartOutcome = await deps.runtime.ensureRunning();
    if (!started.ok) {
      return {
        ok: false,
        reason: {
          code: started.code,
          ...(started.detail === undefined ? {} : { detail: started.detail }),
          ...(started.params === undefined ? {} : { params: started.params }),
        },
      };
    }
  }
  return deps.dispatcher.dispatch(sessionId, request, entryEpoch);
}
