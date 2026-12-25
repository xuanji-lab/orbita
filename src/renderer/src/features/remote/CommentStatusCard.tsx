/**
 * 状态卡上的「评论」一行：未完成的有几串 + 开关（开 = 页边显示）。
 * 本机会话的状态卡里接在「不打岔」下面；没有本机智能体状态的地方（互联电脑上的会话、别人的会话、右栏）只有这一行的小卡。
 */
import { useEffect, useState } from "react";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { Switch } from "../settings/SettingControls";
import type { CommentStatus } from "./TranscriptComments.tsx";
import "../context/context-panel.css";
import "../context/chat-status.css";

/** 页边关着时来了新的：这一行闪一下 */
function useFlash(flash: number): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (flash === 0) return undefined;
    setOn(true);
    const timer = window.setTimeout(() => setOn(false), 1600);
    return () => window.clearTimeout(timer);
  }, [flash]);
  return on;
}

export function CommentsRow(props: { status: CommentStatus; variant: "card" | "pill" }) {
  const t = useT();
  const { status } = props;
  const flashing = useFlash(status.flash);
  const toggle = <Switch label={t.comments.status.toggle} checked={status.on} onChange={status.setOn} />;
  const lead = (
    <span className="cs-hold-lead">
      <Icon name="message-square" size={14} strokeWidth={1.8} />
    </span>
  );
  if (props.variant === "pill") {
    return (
      <div className="cs-hold-pill cs-comments" data-flash={flashing || undefined} title={t.comments.status.name}>
        {lead}
        <span className="cs-hold-name">{t.comments.status.name}</span>
        {status.open > 0 && <span className="cs-hold-n">{status.open}</span>}
        {toggle}
      </div>
    );
  }
  return (
    <div className="cs-hold-row cs-comments" data-flash={flashing || undefined}>
      {lead}
      <span className="cs-hold-text">
        <span className="cs-hold-name">{t.comments.status.name}</span>
        <span className="cs-hold-desc">{status.on ? t.comments.status.hintOn : t.comments.status.hintOff}</span>
      </span>
      {status.open > 0 && <span className="cs-hold-n">{t.comments.status.open(status.open)}</span>}
      {toggle}
    </div>
  );
}

/** 只有「评论」一行的状态卡：默认收成一枚小钮，点开看那一句说明 */
export function CommentStatusCard(props: { status: CommentStatus | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (props.status === null) return null;
  if (!open) {
    return (
      <div className="cs-host">
        <div className="cs-collapsed">
          <button type="button" className="cs-pill" aria-label={t.chatStatus.name} title={t.chatStatus.name} onClick={() => setOpen(true)}>
            <Icon name={FEATURE_ICON.status} size={14} strokeWidth={1.8} />
          </button>
          <CommentsRow status={props.status} variant="pill" />
        </div>
      </div>
    );
  }
  return (
    <div className="cs-host">
      <div className="cs-card cs-card-slim" role="complementary" aria-label={t.chatStatus.name} data-over>
        <div className="cs-top">
          <span className="cs-top-fill" />
          <button type="button" className="cs-close" aria-label={t.chatStatus.collapse} title={t.chatStatus.collapse} onClick={() => setOpen(false)}>
            <Icon name="minimize-2" size={12} strokeWidth={1.8} />
          </button>
        </div>
        <CommentsRow status={props.status} variant="card" />
      </div>
    </div>
  );
}
