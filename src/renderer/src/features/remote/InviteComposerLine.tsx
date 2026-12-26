import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";

export function InviteComposerLine(props: { onGo: () => void }) {
  const t = useT();
  return (
    <div className="share-scope" data-invite-line>
      <div className="share-scope-line">
        <Icon name="users" size={12} strokeWidth={1.8} className="share-scope-icon" />
        <span className="share-scope-text">{t.inviteInComposer.line}</span>
        <button type="button" className="notice-exit share-scope-toggle" onClick={props.onGo}>
          {t.inviteInComposer.go}
        </button>
      </div>
    </div>
  );
}
