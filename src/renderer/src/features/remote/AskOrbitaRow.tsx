import { useContext, type ReactNode } from "react";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { AskOrbitaActionsContext } from "./ask-orbita-report.ts";
import { CHAT_ICON } from "./remote-chat.ts";

/**
 * 互联三页内容的最后一行：「问璇玑」（列表页跟在「添加互联电脑」后面）。
 * 没有能发消息的模型时按钮灰着，后面一句为什么、一个「添加服务商」；放不下时这两样整体换到下一行，从同一条左边起
 */
export function AskOrbitaRow(props: { lead?: ReactNode }) {
  const a = useT().cloud.ask;
  const actions = useContext(AskOrbitaActionsContext);
  if (actions === null) return props.lead === undefined ? null : <div className="ask-row">{props.lead}</div>;
  return (
    <div className="ask-row">
      <span className="ask-row-buttons">
        {props.lead}
        <button type="button" className="pv-btn line" data-ask-orbita disabled={!actions.enabled} title={actions.enabled ? a.tip : undefined} onClick={actions.ask}>
          <Icon name={CHAT_ICON} size={14} strokeWidth={1.8} />
          {a.action}
        </button>
      </span>
      {!actions.enabled && (
        <span className="ask-row-why" role="status">
          <span className="cloud-secondary">{a.noModel}</span>
          <button type="button" className="pv-btn line" onClick={actions.addProvider}>
            {a.addProvider}
          </button>
        </span>
      )}
    </div>
  );
}
