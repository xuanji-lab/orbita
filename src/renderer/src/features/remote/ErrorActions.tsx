/**
 * 出了错停在那里时，终端下面「再试一次」旁边的「问璇玑」：带过去的是点开的这一行（这台电脑）此刻的状态。
 * 没有能发消息的模型时按钮灰着，后面一句为什么、一个「添加服务商」。
 */
import { useContext, useEffect, useRef } from "react";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { askRowOf, type AskPageState } from "./ask-orbita.ts";
import { AskOrbitaActionsContext, AskOrbitaContext } from "./ask-orbita-report.ts";
import { CHAT_ICON } from "./remote-chat.ts";

export function ErrorActions(props: { retry: { label: string; busy: boolean; onRetry: () => void } | null; snapshot: () => AskPageState; children?: React.ReactNode }) {
  const t = useT();
  const a = t.cloud.ask;
  const actions = useContext(AskOrbitaActionsContext);
  const reporter = useContext(AskOrbitaContext);
  const latest = useRef(props.snapshot);
  latest.current = props.snapshot;
  const read = useRef<() => AskPageState>(() => latest.current());
  useEffect(() => {
    const mine = read.current;
    return () => reporter?.clear(mine);
  }, [reporter]);
  const row = askRowOf(actions);
  const ask = (): void => {
    if (actions === null) return;
    reporter?.set(read.current);
    actions.ask();
  };
  return (
    <div className="cl-actions">
      <span className="cl-actions-buttons">
        {props.children}
        {props.retry !== null && (
          <button type="button" className="pv-btn line" data-focus data-retry disabled={props.retry.busy} onClick={props.retry.onRetry}>
            {props.retry.busy && <Icon name="loader-circle" size={14} spin />}
            {props.retry.label}
          </button>
        )}
        {row.ask !== null && (
          <button type="button" className="pv-btn line" data-ask-orbita disabled={row.ask.disabled} title={row.ask.disabled ? undefined : a.tip} onClick={ask}>
            <Icon name={CHAT_ICON} size={14} strokeWidth={1.8} />
            {a.action}
          </button>
        )}
      </span>
      {row.why && actions !== null && (
        <span className="cl-actions-why" role="status">
          <span className="cloud-secondary">{a.noModel}</span>
          <button type="button" className="pv-btn line" onClick={actions.addProvider}>
            {a.addProvider}
          </button>
        </span>
      )}
    </div>
  );
}
