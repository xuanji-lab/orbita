import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../../shell/Icon";
import { IconButton } from "../../shell/IconButton";
import { CapSessionId, CapTitle } from "../../shell/SessionCapsule";
import { useT } from "../../locale.ts";
import { SPINE_CARD_DELAY_MS } from "../chat/file-shelf.ts";

export interface CardEar {
  /** 会话种类图标 */
  icon: IconName;
  title: string;
  /** 工作区的标签色；null = 不属于任何工作区 */
  color: string | null;
  /** 短 id（悬停小卡里）；null = 还没落盘的新任务 */
  shortId: string | null;
  onRename?: ((title: string) => void) | undefined;
}

/**
 * 一张会话卡（书架原型）：左上角是标签耳朵（种类图标 + 名字，顶上一截工作区色；悬停出小卡：改名、短 id），
 * 右上角「收起」「关闭」，右边可带附页（状态卡），附页与卡算一整块参与等分。
 * 只摆样子：数据与动作全从 props 来，不碰 api（接线在 useShelfDesk）。
 */
export function CardFrame(props: {
  ear: CardEar | null;
  /** 「收起」= 插回书架最前面；「关闭」= 从书架里拿掉。null = 不摆（空的新任务） */
  actions: { onCollapse: () => void; onClose: () => void } | null;
  /** 选中的那张（点书脊、滚轮翻页换的是它）；只有一张卡时恒为真 */
  focused: boolean;
  onFocus: () => void;
  paper?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const t = useT();
  return (
    <div
      className={`card-unit${props.className === undefined ? "" : ` ${props.className}`}`}
      data-focused={props.focused || undefined}
      onPointerDownCapture={props.onFocus}
    >
      <div className="card" data-eared={props.ear !== null || undefined}>
        {props.ear !== null && <Ear ear={props.ear} />}
        {props.actions !== null && (
          <div className="card-acts no-drag">
            <IconButton label={t.shelf.collapse} size="var(--titlebar-control)" onClick={props.actions.onCollapse}>
              <Icon name="minimize-2" size={14} strokeWidth={1.8} />
            </IconButton>
            <IconButton label={t.shelf.close} size="var(--titlebar-control)" onClick={props.actions.onClose}>
              <Icon name="x" size={15} strokeWidth={1.8} />
            </IconButton>
          </div>
        )}
        <div className="card-body">{props.children}</div>
      </div>
      {props.paper !== undefined && props.paper !== null && <div className="card-paper">{props.paper}</div>}
    </div>
  );
}

/** 标签耳朵：停留一会儿出小卡（改名、短 id 与复制），离开耳朵和小卡就收 */
function Ear(props: { ear: CardEar }) {
  const { ear } = props;
  const [open, setOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const clear = (): void => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  const enter = (): void => {
    clear();
    timer.current = window.setTimeout(() => setOpen(true), SPINE_CARD_DELAY_MS);
  };
  const leave = (): void => {
    clear();
    setOpen(false);
  };
  return (
    <div
      className="card-ear no-drag"
      style={ear.color === null ? undefined : ({ "--tag": ear.color } as React.CSSProperties)}
      onPointerEnter={enter}
      onPointerLeave={leave}
    >
      <Icon name={ear.icon} size={15} strokeWidth={1.8} className="card-ear-icon" />
      <strong className="card-ear-title cap-title">{ear.title}</strong>
      {open && (
        <div className="card-ear-pop cap-sess" role="dialog" aria-label={ear.title}>
          <div className="cap-sc">
            <CapTitle title={ear.title} onRename={ear.onRename} />
          </div>
          {ear.shortId !== null && (
            <div className="cap-sr">
              <CapSessionId shortId={ear.shortId} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
