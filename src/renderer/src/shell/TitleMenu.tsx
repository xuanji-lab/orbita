import { Icon } from "./Icon";
import { IconButton } from "./IconButton";
import { Menu, type MenuItem } from "./Menu";
import { remoteSessionMenuItems, sessionKindLabel, type SessionKind, type TitleMenuSpec } from "./session-menu-items.ts";
import { copyToClipboard, useCopiedFlag, useSessionMenu } from "./use-session-menu.ts";
import { useT } from "../locale.ts";

/**
 * 标题后的下拉键与类别标签。下拉键常驻；类别是标签不是控件（不接悬停、不画框）。
 * onRename = 这个标题能改：菜单里才有「重命名」，选了就地改标题。
 */
export function TitleAfter(props: { menu?: TitleMenuSpec | undefined; kind?: SessionKind | null | undefined; onRename: (() => void) | null }) {
  const t = useT();
  const label = sessionKindLabel(props.kind ?? null, t);
  if (props.menu === undefined && label === null) return null;
  return (
    <span className="cap-after">
      {props.menu?.kind === "local" && <LocalTitleMenu spec={props.menu} onRename={props.onRename} />}
      {props.menu?.kind === "remote" && <RemoteTitleMenu sessionId={props.menu.sessionId} />}
      {label !== null && (
        <span className="cap-kind" data-kind={props.kind ?? undefined}>
          {label}
        </span>
      )}
    </span>
  );
}

function LocalTitleMenu(props: { spec: Extract<TitleMenuSpec, { kind: "local" }>; onRename: (() => void) | null }) {
  const { spec } = props;
  const menu = useSessionMenu({
    meta: spec.meta,
    session: spec.session,
    moveIds: [spec.meta.id],
    onMove: spec.onMove,
    scope: spec.scope,
    onRename: props.onRename,
  });
  return <TitleMenuButton items={menu.items} beforeToggle={menu.beforeToggle} />;
}

function RemoteTitleMenu(props: { sessionId: string }) {
  const t = useT();
  const [copied, markCopied] = useCopiedFlag();
  const items = remoteSessionMenuItems(props.sessionId, copied, t, (id) => {
    copyToClipboard(id);
    markCopied();
  });
  return <TitleMenuButton items={items} />;
}

function TitleMenuButton(props: { items: MenuItem[]; beforeToggle?: (open: boolean) => void }) {
  const t = useT();
  return (
    <Menu
      items={props.items}
      align="start"
      panelMinWidth={160}
      panelMaxWidth={240}
      trigger={({ open, toggle }) => (
        <IconButton
          label={t.chat.sessionMenu}
          size={20}
          active={open}
          ariaExpanded={open}
          className="cap-menu"
          onClick={() => {
            props.beforeToggle?.(open);
            toggle();
          }}
        >
          <Icon name="chevron-down" size={14} strokeWidth={1.8} />
        </IconButton>
      )}
    />
  );
}
