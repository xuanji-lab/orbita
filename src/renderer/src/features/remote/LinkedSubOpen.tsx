/**
 * 发起会话的对话里 linked_subsession 那一步下面的「打开子会话」：谁能读发起会话，谁就能从这里打开它交出去的那条
 * （我的进主对话区，别人的在右栏只读，同侧栏点开的那条）。
 */
import { useContext } from "react";
import { linkedSubCardOf } from "../../../../shared/linked-sub.ts";
import { useT } from "../../locale.ts";
import { linkedSubTargetOf, linkedSubWho } from "./linked-sub-rows.ts";
import { RemoteRefsContext } from "./mirror-refs.ts";

export function LinkedSubOpen(props: { details: unknown }) {
  const t = useT();
  const remote = useContext(RemoteRefsContext);
  const card = linkedSubCardOf(props.details);
  if (card === null || remote === null) return null;
  const target = linkedSubTargetOf(remote.snapshot, card.sessionId);
  return (
    <div className="proc-step-plan">
      <button
        type="button"
        disabled={target === null}
        title={target === null ? t.chat.linkedSubGone : undefined}
        onClick={() => {
          if (target !== null) remote.open(target);
        }}
        style={{
          border: "none",
          background: "none",
          padding: 0,
          cursor: target === null ? "default" : "pointer",
          font: "inherit",
          fontSize: "var(--font-size-sm)",
          color: target === null ? "var(--color-text-tertiary)" : "var(--color-chat-link)",
        }}
      >
        {t.chat.openLinkedSub(linkedSubWho(card))}
      </button>
    </div>
  );
}
