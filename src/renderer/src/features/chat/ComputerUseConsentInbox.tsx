/**
 * 全局待答提示（G）：后台会话的电脑使用授权提问被新视图挡住时，用户在任何视图
 * （首页 / 新任务 / 别的会话 / 设置页）都能看到它，并能切过去逐条处理。
 *
 * 为什么不直接把确认行搬到全局：授权确认的语义仍是「本会话」的——回答按钮、确认行、
 * 记录行都在那条会话自己的视图里；这里只做**队列与切换**，不复制授权入口。
 * 提问按会话分槽存在（session-states），切视图不会清掉；结果仍按 requestId 隔离。
 */
import type { AgentEvent } from "@shared/agent-ipc";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import "./computer-consent.css";

export interface PendingConsentView {
  sessionId: string;
  ask: Extract<AgentEvent, { type: "computerUseConsentAsk" }>;
  title: string;
  /** 正是当前主槽正看着、且没被设置页盖住的会话：它的确认行就在对话里，不必再切 */
  current: boolean;
}

export function ComputerUseConsentInbox(props: {
  pending: readonly PendingConsentView[];
  onOpen: (sessionId: string) => void;
}) {
  const t = useT();
  if (props.pending.length === 0) return null;
  return (
    <div className="cu-inbox-host">
      <div className="cu-inbox" role="status" aria-live="polite" aria-label={t.computerUse.consentInboxLabel}>
        <span className="cu-inbox-lead">
          <Icon name="monitor" size={14} />
        </span>
        <span className="cu-inbox-title">{t.computerUse.consentInboxTitle(props.pending.length)}</span>
        <ul className="cu-inbox-list">
          {props.pending.map((item) => (
            <li key={item.sessionId} className="cu-inbox-item" data-current={item.current ? "true" : undefined}>
              <span className="cu-inbox-name" title={item.title}>
                {item.title}
              </span>
              {item.current ? (
                <span className="cu-inbox-current">{t.computerUse.consentInboxCurrent}</span>
              ) : (
                <button
                  type="button"
                  className="cu-inbox-open"
                  onClick={() => props.onOpen(item.sessionId)}
                >
                  {t.computerUse.consentInboxOpen}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
