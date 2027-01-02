import { featureOn, type AppSettings, type SettingsPatch } from "@shared/settings";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import { useChatStatusFlag } from "../context/chat-status-flag.ts";
import { useTeams } from "../remote/team-source.ts";
import { PicturedQuestion } from "./PicturedChoice";
import { WallGroupHead } from "./WallToolbar";
import {
  CHAT_STATUS_CHOICES,
  chatStatusChoiceOf,
  layoutChosen,
  layoutGroups,
  PROCESS_VIEW_CHOICES,
  SIDEBAR_INTERCONNECT_CHOICES,
  type LayoutChoice,
  type LayoutRow,
  type ThumbBoxRow,
  type ThumbPart,
  type ThumbSidePart,
  type ThumbSideRow,
  type ThumbSpec,
  type ThumbStatusCard,
} from "./layout-choices.ts";

/** 设置 › 布局：改界面排法的几项，每个取值画成那种排法下的真实界面缩小版，点了当场生效 */
export function LayoutSettings(props: { settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const teams = useTeams();
  const groups = layoutGroups({ interconnectOn: featureOn(props.settings, "interconnect"), teamCount: teams === null ? null : teams.teams.length });
  return (
    <div className="wall-page">
      <div className="pick-page">
        {groups.map((group) => (
          <section key={group.id} className="pick-block">
            <WallGroupHead title={group.id === "chat" ? t.settings.layoutChatGroup : t.settings.layoutSidebarGroup} />
            {group.rows.map((row) => (
              <LayoutQuestion key={row} row={row} settings={props.settings} onChange={props.onChange} />
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function LayoutQuestion(props: { row: LayoutRow; settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const chosen = layoutChosen(props.settings);
  if (props.row === "processView") {
    return (
      <ChoiceQuestion
        name={t.settings.processView}
        label={t.settings.processViewAria}
        choices={PROCESS_VIEW_CHOICES}
        value={chosen.processView}
        onChange={(processView) => props.onChange({ processView })}
      />
    );
  }
  if (props.row === "sidebarInterconnect") {
    return (
      <ChoiceQuestion
        name={t.settings.sidebarInterconnect}
        label={t.settings.sidebarInterconnect}
        choices={SIDEBAR_INTERCONNECT_CHOICES}
        value={chosen.sidebarInterconnect}
        onChange={(sidebarInterconnect) => props.onChange({ sidebarInterconnect })}
      />
    );
  }
  return <ChatStatusQuestion />;
}

/** 状态卡存在 localStorage（不进设置文件），走它自己的开关钩子 */
function ChatStatusQuestion() {
  const t = useT();
  const [on, setOn] = useChatStatusFlag();
  return (
    <ChoiceQuestion
      name={t.chatStatus.toggleName}
      label={t.chatStatus.toggleName}
      choices={CHAT_STATUS_CHOICES}
      value={chatStatusChoiceOf(on)}
      onChange={(next) => setOn(next === "shown")}
    />
  );
}

function ChoiceQuestion<V extends string>(props: {
  name: string;
  label: string;
  choices: readonly LayoutChoice<V>[];
  value: V;
  onChange: (value: V) => void;
}) {
  const t = useT();
  return (
    <PicturedQuestion
      name={props.name}
      label={props.label}
      value={props.value}
      onChange={props.onChange}
      options={props.choices.map((choice) => ({
        value: choice.value,
        name: choice.name(t),
        picture: <LayoutThumb spec={choice.thumb(t)} />,
      }))}
    />
  );
}

/** 照 ThumbSpec 画一张缩小版：只用当前主题的 token，字是界面语言的真字 */
function LayoutThumb(props: { spec: ThumbSpec }) {
  const { spec } = props;
  return (
    <span className="layout-thumb">
      {spec.side !== null && (
        <span className="layout-thumb-side">
          {spec.side.map((part, index) => (
            <SidePartView key={index} part={part} />
          ))}
        </span>
      )}
      <span className="layout-thumb-main">
        <span className="layout-thumb-column" data-column={spec.column}>
          {spec.main.map((part, index) => (
            <ThumbPartView key={index} part={part} />
          ))}
        </span>
        {spec.statusCard !== null && <StatusCardView card={spec.statusCard} />}
      </span>
    </span>
  );
}

function ThumbPartView(props: { part: ThumbPart }) {
  const { part } = props;
  switch (part.kind) {
    case "bubble":
      return <span className="layout-thumb-bubble">{part.text}</span>;
    case "head":
      return (
        <span className="layout-thumb-head" data-folded={part.folded || undefined}>
          <span className="layout-thumb-clip">{part.text}</span>
          <Icon name={part.folded ? "chevron-right" : "chevron-down"} size={9} strokeWidth={1.8} />
        </span>
      );
    case "box":
      return (
        <span className="layout-thumb-box">
          {part.rows.map((row, index) => (
            <BoxRowView key={index} row={row} />
          ))}
        </span>
      );
    case "text":
      return (
        <span className="layout-thumb-text" style={{ WebkitLineClamp: part.lines }}>
          {part.text}
        </span>
      );
    case "meta":
      return <span className="layout-thumb-meta layout-thumb-clip">{part.text}</span>;
    case "composer":
      return (
        <span className="layout-thumb-composer">
          <span className="layout-thumb-clip">{part.text}</span>
        </span>
      );
  }
}

function BoxRowView(props: { row: ThumbBoxRow }) {
  const { row } = props;
  if (row.kind === "chapter") {
    return (
      <span className="layout-thumb-box-row">
        <span className="layout-thumb-line">
          <Icon name="message-square" size={9} strokeWidth={1.8} />
          <span className="layout-thumb-clip">{row.text}</span>
          <span className="layout-thumb-tail">{row.tail}</span>
        </span>
        <span className="layout-thumb-chips">
          {row.chips.map((chip) => (
            <span key={chip} className="layout-thumb-chip">
              {chip}
            </span>
          ))}
        </span>
      </span>
    );
  }
  return (
    <span className="layout-thumb-box-row">
      <span className="layout-thumb-line">
        <Icon name={row.icon} size={9} strokeWidth={1.8} />
        <span className="layout-thumb-clip">
          {row.text}
          {row.arg !== null && <span className="layout-thumb-arg"> {row.arg}</span>}
        </span>
      </span>
    </span>
  );
}

function SidePartView(props: { part: ThumbSidePart }) {
  const { part } = props;
  switch (part.kind) {
    case "segments":
      return (
        <span className="layout-thumb-segments">
          <span data-on="true">{part.items[0]}</span>
          <span>{part.items[1]}</span>
        </span>
      );
    case "label":
      return (
        <span className="layout-thumb-label">
          {part.text}
          <Icon name="chevron-down" size={9} strokeWidth={1.8} />
        </span>
      );
    case "team":
      return (
        <span className="layout-thumb-team">
          {part.rows.map((row, index) => (
            <SideRowView key={index} row={row} />
          ))}
        </span>
      );
    case "row":
      return <SideRowView row={part.row} />;
  }
}

function SideRowView(props: { row: ThumbSideRow }) {
  const { row } = props;
  return (
    <span className="layout-thumb-side-row" data-strong={row.strong || undefined} data-selected={row.selected || undefined}>
      {row.icon === "dot" ? (
        <span className="layout-thumb-dot" />
      ) : row.icon !== null ? (
        <Icon name={row.icon} size={9} strokeWidth={1.8} />
      ) : null}
      <span className="layout-thumb-clip">{row.text}</span>
      {row.tail !== null && <span className="layout-thumb-tail">{row.tail}</span>}
    </span>
  );
}

function StatusCardView(props: { card: ThumbStatusCard }) {
  const { card } = props;
  return (
    <span className="layout-thumb-status">
      <span className="layout-thumb-status-top">
        <Icon name="minimize-2" size={8} strokeWidth={1.8} />
      </span>
      {card.toggles.map((toggle) => (
        <span key={toggle.text} className="layout-thumb-status-row">
          <Icon name={toggle.icon} size={9} strokeWidth={1.8} />
          <span className="layout-thumb-clip">{toggle.text}</span>
          <span className="layout-thumb-switch" data-on={toggle.on || undefined} />
        </span>
      ))}
      <span className="layout-thumb-status-sec">
        <span className="layout-thumb-status-head">
          {card.progress.label}
          <span className="layout-thumb-tail">{card.progress.count}</span>
        </span>
        {card.progress.steps.map((step) => (
          <span key={step} className="layout-thumb-status-step">
            <Icon name="check" size={9} strokeWidth={2} />
            <span className="layout-thumb-clip">{step}</span>
          </span>
        ))}
      </span>
    </span>
  );
}
