import { useState } from "react";
import { Icon } from "./Icon";
import { InlineName } from "./InlineName";
import { useT } from "../locale.ts";
import { startRefDrag, type RefDrag } from "./ref-drop.ts";

/**
 * 会话胶囊（工具栏里的会话信息，2026-11-22 改左对齐，用户：「右侧面板……顶部名字都是居左的，我们的名字也可以居左」）：
 * [父会话面包屑] [标题]，成组靠左——和右栏面板标题同一条规矩。会话 id 不摆（要用时侧栏那一行的菜单里复制）；
 * 标题可以当胶囊拖进输入框（与侧栏那一行拖出去的同一份）。胶囊本身的左缘由工具栏几何
 * 给（window-tools.ts 的 sessionCapsule）：侧栏展开时在对话列左缘，侧栏收起时紧跟左胶囊的专注键。
 * 子会话数量不在这里（右栏「状态」面板里看），完成键已随会话「完成」一起删除。
 * 改名铅笔悬停才显形（visibility 占位，不挤标题）；重命名时标题就地变输入框，外框不动。
 */
export function SessionCapsule(props: {
  title: string;
  onRename?: (title: string) => void;
  /** 左端面包屑「↑ 父标题」（子会话被 Open as main 时才有） */
  crumb: { title: string; onClick: () => void } | null;
  /** 标题的悬停说明（互联电脑上的会话：工作区、电脑、目录、是谁的）；缺席 = 不加 */
  titleTip?: string;
  /** 标题拖出去带什么（ref-drop.ts）；缺席 = 拖不动（新开的、还没落盘的） */
  drag?: RefDrag | undefined;
  /** 标题右边的动作（聊天的「转交给智能体」）；缺席 = 不占位 */
  trailing?: React.ReactNode;
}) {
  const t = useT();

  return (
    <div className="cap-sess" style={{ width: "100%", height: "100%" }}>
      {/* 左端：父会话面包屑；没有就留空（不占位） */}
      <div className="cap-sl">
        {props.crumb !== null && (
          <button
            type="button"
            className="cap-crumb"
            onClick={props.crumb.onClick}
            title={t.chat.backToParent(props.crumb.title)}
          >
            <Icon name="arrow-up" size={11} strokeWidth={1.8} />
            <span>{props.crumb.title}</span>
          </button>
        )}
      </div>

      {/* 标题（重命名就地变输入框，外框不动）；铅笔悬停显形 */}
      <div className="cap-sc">
        <CapTitle title={props.title} onRename={props.onRename} tip={props.titleTip} drag={props.drag} />
      </div>
      {props.trailing !== undefined && <div className="cap-sr">{props.trailing}</div>}
    </div>
  );
}

/**
 * 会话标题：双击或点铅笔就地改名（InlineName，外框不动）。会话胶囊与辅助对话胶囊共用，
 * 改名的手势、悬停显形的铅笔都只有这一份。
 */
export function CapTitle(props: {
  title: string;
  onRename?: ((title: string) => void) | undefined;
  /** 标题前的小图标（辅助对话用会话图标与主会话的分支图标区分），可选 */
  leading?: React.ReactNode;
  tip?: string | undefined;
  drag?: RefDrag | undefined;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const drag = props.drag;
  return (
    <>
      {props.leading}
      <InlineName
        editing={editing}
        value={props.title}
        onCommit={(value) => {
          setEditing(false);
          props.onRename?.(value);
        }}
        onCancel={() => setEditing(false)}
      >
        <strong
          className="cap-title"
          title={props.tip}
          draggable={drag !== undefined && !editing}
          onDragStart={drag === undefined ? undefined : (event) => startRefDrag(event, drag)}
          onDoubleClick={() => props.onRename !== undefined && setEditing(true)}
        >
          {props.title}
        </strong>
      </InlineName>
      {props.onRename !== undefined && !editing && (
        <button
          type="button"
          className="quiet-control cap-mini cap-hov"
          title={t.chat.renameTask}
          aria-label={t.chat.renameTask}
          onClick={() => setEditing(true)}
        >
          <Icon name="pencil-line" size={14} strokeWidth={1.8} />
        </button>
      )}
    </>
  );
}
