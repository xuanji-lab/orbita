/**
 * 输入框上方的全局「待交接」banner（PR7，用户选择方案 1）。
 *
 * 为什么要它：`computer_request_user_action` 的工具行在轮内可能还没进流程带 / 被折叠，
 * 用户看不到有任何事在等自己——主进程却已经挂起等回答。banner 只认广播事件
 * （computerUseHandoffAsk / computerUseHandoffState），不依赖转录 ToolLine；
 * 历史转录里的交接卡仍保留作轮后记录。
 *
 * 状态全部来自 session-states 的 reducer：
 *   · handoff 非空 = 挂起 → 两个按钮（我已完成 / 取消这一步）；
 *   · handoffResult = 最近结局 → 短暂显示「已交还 / 已取消」后自行收起（4s）。
 * 陈旧的 handoffId 在 reducer 就被挡住，这里不再判一次。
 */
import { useEffect, useState } from "react";
import type { AgentEvent } from "@shared/agent-ipc";
import { useT } from "../../locale.ts";
import { ExitCard } from "./ExitCard";

/** 结局在 banner 里停留多久（毫秒）：够看见，不长期占输入框上方 */
export const HANDOFF_RESULT_VISIBLE_MS = 4_000;

export type ComputerUseHandoffBannerProps = {
  /** 挂起的那张卡；null = 没有 */
  handoff: Extract<AgentEvent, { type: "computerUseHandoffAsk" }> | null;
  /** 最近一张卡的结局；null = 没有 */
  result: Extract<AgentEvent, { type: "computerUseHandoffState" }> | null;
  /** 回答（done / cancelled）；主进程用 handoffId 对号，陈旧号丢弃 */
  onAnswer: (handoffId: string, answer: "done" | "cancelled") => void;
};

export function ComputerUseHandoffBanner(props: ComputerUseHandoffBannerProps) {
  const t = useT();
  const [visibleResultId, setVisibleResultId] = useState<string | null>(null);

  /**
   * 结局出现时先显形，4 秒后自己收起。按 handoffId 记住「已经展示过」，
   * 同一结局不会因为父组件重渲染而重新计时；换了一张新卡则重新计时。
   */
  useEffect(() => {
    if (props.result === null) {
      setVisibleResultId(null);
      return;
    }
    const id = props.result.handoffId;
    setVisibleResultId(id);
    // 依赖里**不放 visibleResultId**：本 effect 会 setState 触发一次重渲染，若把 state
    // 列进依赖，cleanup 会在定时器刚排上时就把它清掉，banner 永远不会自己收起（真机抓到）。
    const timer = setTimeout(() => {
      setVisibleResultId((current) => (current === id ? null : current));
    }, HANDOFF_RESULT_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [props.result]);

  const pending = props.handoff;
  const result = props.result;
  const showResult = pending === null && result !== null && visibleResultId === result.handoffId;
  if (pending === null && !showResult) return null;

  if (pending !== null) {
    return (
      <div className="cu-handoff-banner" role="status" aria-live="polite">
        <ExitCard
          className="cu-handoff-card"
          kicker={t.computerUse.handoffKicker}
          icon="user"
          title={pending.reason.trim() === "" ? t.computerUse.handoffWaiting : pending.reason.trim()}
          status={{ text: t.computerUse.handoffWaiting, color: "var(--color-accent)", active: true }}
          preview={t.computerUse.handoffNote}
          actions={
            <>
              <button
                type="button"
                className="card-btn"
                onClick={() => props.onAnswer(pending.handoffId, "done")}
              >
                {t.computerUse.handoffDone}
              </button>
              <button
                type="button"
                className="card-btn"
                onClick={() => props.onAnswer(pending.handoffId, "cancelled")}
              >
                {t.computerUse.handoffCancelled}
              </button>
            </>
          }
        />
      </div>
    );
  }

  if (result === null) return null;
  const done = result.decision === "done";
  return (
    <div className="cu-handoff-banner" role="status" aria-live="polite">
      <ExitCard
        className="cu-handoff-card"
        kicker={t.computerUse.handoffKicker}
        icon="user"
        title={done ? t.computerUse.handoffHandedBack : t.computerUse.handoffStopped}
        status={{
          text: done ? t.computerUse.handoffHandedBack : t.computerUse.handoffStopped,
          color: done ? "var(--color-success)" : "var(--color-text-tertiary)",
          active: false,
        }}
        preview={t.computerUse.handoffNote}
      />
    </div>
  );
}
