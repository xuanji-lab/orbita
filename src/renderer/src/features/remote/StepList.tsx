import type { ReactNode } from "react";
import { useT } from "../../locale.ts";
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
