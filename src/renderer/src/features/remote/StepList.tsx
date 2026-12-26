import { useState, type ReactNode } from "react";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { copyText } from "./setup-guide.ts";
import type { StepState } from "./step-rows.ts";

export interface StepItem {
  id: string;
  name: string;
  state: StepState;
  broken: boolean;
  right: string;
  onReopen?: () => void;
  more?: ReactNode;
}

export function StepList(props: { items: readonly StepItem[]; current: ReactNode; label: string }) {
  const t = useT();
  const states = t.cloud.rows.linkState;
  return (
    <ol className="cl-steps" aria-label={props.label}>
      {props.items.map((item) => {
        const mark = item.broken ? "broken" : item.state === "done" ? "ok" : item.state;
        const spoken = item.broken ? states.broken : item.state === "done" ? states.ok : states.todo;
        const head = (
          <>
            <i className="cl-step-mark" data-state={mark} role="img" aria-label={spoken} />
            <span className="cl-step-name">{item.name}</span>
            {item.right !== "" && <span className="cl-step-right cloud-secondary">{item.right}</span>}
          </>
        );
        return (
          <li key={item.id} className="cl-step" data-step={item.id} data-state={item.state} aria-current={item.state === "current" ? "step" : undefined}>
            {item.onReopen !== undefined && item.state === "done" ? (
              <button type="button" className="cl-step-row cl-step-reopen" onClick={item.onReopen}>
                {head}
                <Icon name="chevron-down" size={14} strokeWidth={1.8} />
              </button>
            ) : (
              <div className="cl-step-row">{head}</div>
            )}
            {item.state === "current" && props.current !== null && props.current !== undefined && props.current !== false && <div className="cl-step-more">{props.current}</div>}
            {item.state !== "current" && item.more !== undefined && <div className="cl-step-more">{item.more}</div>}
          </li>
        );
      })}
    </ol>
  );
}

export function StepSay(props: { children: ReactNode; bad?: boolean }) {
  return (
    <p className="cl-step-say" data-bad={props.bad || undefined}>
      {props.children}
    </p>
  );
}

export function StepActions(props: { children: ReactNode }) {
  return <div className="cl-step-actions">{props.children}</div>;
}

export function CopyAction(props: { text: string; label: string; onCopied: () => void }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  return (
    <>
      {failed && (
        <span className="cloud-field-hint" data-bad role="status">
          {t.cloud.copyFailed}
        </span>
      )}
      <button
        type="button"
        className="pv-btn line"
        data-copy-message
        data-focus
        onClick={() =>
          void copyText((text) => navigator.clipboard.writeText(text), props.text).then((result) => {
            setFailed(result === "failed");
            if (result === "copied") props.onCopied();
          })
        }
      >
        <Icon name="copy" size={14} strokeWidth={1.8} />
        {props.label}
      </button>
    </>
  );
}
