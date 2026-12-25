import { useEffect, useRef, useState } from "react";
import { Icon } from "../../shell/Icon";
import { Chip } from "../../shell/Chip";
import { useCloudLinks } from "../../shell/use-cloud-links.ts";
import { useT } from "../../locale.ts";
import { ScopeMenu } from "./ChatView";
import type { ChatSession } from "./useChatSession";

/**
 * 聊天的「转交给智能体」：选工作区（新任务页同一个菜单，绑在转交专用的槽上）、补一句、确认。
 * 确认后在那个工作区开一条新任务并立刻发出去，人留在聊天里。
 * 选的是共享着的工作区时，新任务照那里的规矩默认共享，发出去之前可以点「这条先不共享」。
 */
export function ChatHandoffSheet(props: {
  target: ChatSession;
  busy: boolean;
  /** false = 聊天里还没有一条写完的回答，转交不了 */
  ready: boolean;
  onConfirm: (extra: string, keepLocal: boolean) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [extra, setExtra] = useState("");
  const links = useCloudLinks();
  const workspaceId = props.target.workspaceId;
  const shared = workspaceId !== null && links.some((link) => link.localWorkspaceId === workspaceId && link.state !== "pending-unlink");
  const [keepLocal, setKeepLocal] = useState(false);
  useEffect(() => {
    if (!shared) setKeepLocal(false);
  }, [shared]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const confirm = (): void => {
    if (!props.busy && props.ready) props.onConfirm(extra, shared && keepLocal);
  };
  return (
    <section role="region" aria-label={t.chat.handoff} className="glass-card glass-float chat-handoff-sheet">
      <div className="chat-handoff-head">
        <Icon name="corner-up-right" size={15} strokeWidth={1.9} />
        <span>{t.chat.handoff}</span>
      </div>
      <div className="chat-handoff-row">
        <span className="chat-handoff-label">{t.chat.handoffWhere}</span>
        <ScopeMenu
          session={props.target}
          namingWidth={200}
          placement="above"
          trigger={({ open, toggle, scope, title }) => (
            <button type="button" className="quiet-control chat-handoff-scope" aria-expanded={open} title={title} onClick={toggle}>
              <Icon name="folder" size={13} strokeWidth={1.8} />
              <span>{scope}</span>
              <Icon name="chevron-down" size={13} strokeWidth={1.8} />
            </button>
          )}
        />
      </div>
      <input
        ref={inputRef}
        className="chat-handoff-input"
        value={extra}
        placeholder={t.chat.handoffExtraPlaceholder}
        onChange={(event) => setExtra(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            confirm();
          } else if (event.key === "Escape") {
            event.preventDefault();
            props.onCancel();
          }
        }}
      />
      <div className="chat-handoff-actions">
        {shared && (
          <Chip
            icon="lock"
            active={keepLocal}
            title={keepLocal ? t.composer.keepLocalOnHint : t.composer.keepLocalOffHint}
            onClick={() => setKeepLocal(!keepLocal)}
            className="chip-keep-local chat-handoff-keep-local"
          >
            {t.composer.keepLocalToggle}
          </Chip>
        )}
        <button type="button" className="quiet-control chat-handoff-cancel" onClick={props.onCancel}>
          {t.common.cancel}
        </button>
        <button
          type="button"
          className="btn-accent chat-handoff-confirm"
          disabled={props.busy || !props.ready}
          title={props.ready ? undefined : t.chat.handoffNeedsReply}
          onClick={confirm}
        >
          {props.busy ? t.common.loading : t.chat.handoffConfirm}
        </button>
      </div>
    </section>
  );
}
