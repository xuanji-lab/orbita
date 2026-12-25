import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { CHAT_ICON } from "./remote-chat.ts";

/**
 * 顶栏胶囊里设置页标题后的「问璇玑」，与聊天页标题后的「转交给智能体」同一个位置、同一种按钮。
 * 没有能发消息的模型时按钮灰着，后面一句为什么、一个去添加服务商的小按钮
 */
export function AskOrbitaButton(props: { enabled: boolean; onAsk: () => void; onAddProvider: () => void }) {
  const a = useT().cloud.ask;
  return (
    <>
      <button type="button" className="quiet-control cap-handoff" data-ask-orbita disabled={!props.enabled} title={props.enabled ? a.tip : undefined} onClick={props.onAsk}>
        <Icon name={CHAT_ICON} size={13} strokeWidth={1.8} />
        <span>{a.action}</span>
      </button>
      {!props.enabled && (
        <span className="cap-ask-why" role="status">
          <span>{a.noModel}</span>
          <button type="button" className="notice-exit" onClick={props.onAddProvider}>
            {a.addProvider}
          </button>
        </span>
      )}
    </>
  );
}
