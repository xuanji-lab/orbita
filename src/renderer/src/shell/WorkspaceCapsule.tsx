import { Icon } from "./Icon";
import { CapTitle } from "./SessionCapsule.tsx";
import { StatusPie } from "./StatusPie";
import { DustFigure, StarFigure } from "../features/galaxy-designer/StarFigure.tsx";
import { useGalaxyDesign } from "../features/galaxy-designer/useGalaxyDesign.ts";
import { useProtoVariants } from "../features/chat/proto-variants-store.ts";
import { nameOrderOf } from "../features/chat/proto-variants.ts";
import type { HeaderStatus } from "../features/chat/agent-status.ts";
import { useT } from "../locale.ts";
import "./agent-row.css";

/**
 * 编排的页头（照 Claude 桌面版 Bots 的页头：头像 + 名字 + 状态胶囊）。New Task 页与对话页都是它：
 * - 头像就是主智能体本身（这座星系的主星，与侧栏行同一份设计稿，静态），不是缩小的星系；
 *   名字以工作区名为主、智能体名（烛霓）为副（候选 agentName=on 时反过来）——与侧栏、设计面板同一个顺序；
 *   头像 + 名字是一个按钮：点了回这个主智能体的 New Task 页（对话页回主星系的正门，设计审查 R4）；
 * - 窄窗让位顺序：会话标题先省略、再是副名、再是主名；状态胶囊永远保留（设计审查 R3）；
 * - 状态胶囊说真话：有等你的 → 「等你 · N」，点了直达那一件；有在跑的 → 「在跑 · N」；否则「空闲」；
 * - 对话页（正看着一条会话）在状态后面多一个次级的会话标题（可改名），不露会话 id；New Task 页没有这一段。
 * - 右侧不再列 Worker：主智能体是 Bot 的唯一入口，状态只读、不可点。
 */
export function WorkspaceCapsule(props: {
  workspaceId: string | null;
  name: string;
  status: HeaderStatus;
  /** 给了 = 正看着这个工作区的一条会话（对话页）：状态后面接一个次级的会话标题，不露会话 id */
  task?: { title: string; onRename?: ((title: string) => void) | undefined } | null;
  /** 点头像 + 名字：回这个主智能体的 New Task 页 */
  onOpenHome: () => void;
}) {
  const t = useT();
  const { design } = useGalaxyDesign(props.workspaceId ?? "");
  const variants = useProtoVariants();
  const names = nameOrderOf(variants.agentName, props.name, props.workspaceId === null ? "" : (design.star?.name ?? ""));
  const { status } = props;
  const word = t.agents.status[status.status];
  const statusText = status.count === null ? word : `${word} · ${status.count}`;
  const statusBody = (
    <>
      {status.status === "idle" ? (
        <span className="cap-status-dot" aria-hidden="true" />
      ) : (
        <StatusPie state={status.status} />
      )}
      <span>{statusText}</span>
    </>
  );
  return (
    <div className="cap-sess" style={{ width: "100%", height: "100%" }}>
      <div className="cap-sl" />
      <div className="cap-sc">
        <button type="button" className="quiet-control cap-home" title={t.agents.openHomeTip(names.primary)} onClick={props.onOpenHome}>
          <span className="cap-avatar">
            {props.workspaceId === null ? (
              <DustFigure size={22} label={t.agents.homeAvatar} />
            ) : (
              // 固定直径（不按质量缩放）：页头与侧栏同一档，见 StarFigure 的 bySize
              <StarFigure bySize={false} design={design} size={22} label={t.agents.avatar(props.name)} />
            )}
          </span>
          {/* 主名一档粗墨，副名淡墨一档；还没起名的只有主名 */}
          <strong className="cap-title" data-secondary={names.secondary ?? undefined}>
            {names.primary}
          </strong>
          {names.secondary !== null && <span className="cap-ws">{names.secondary}</span>}
        </button>
        {props.task != null && (
          <span className="cap-task">
            <Icon name="chevron-right" size={12} strokeWidth={1.8} className="cap-sep" />
            <CapTitle title={props.task.title} onRename={props.task.onRename} />
          </span>
        )}
        {/* 状态只读：Bot 不给 Worker 的入口 */}
        <span className="cap-status" data-kind={status.status}>
          {statusBody}
        </span>
      </div>
    </div>
  );
}
