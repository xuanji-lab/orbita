import { featureOn, type AppSettings, type SettingsPatch } from "@shared/settings";
import { useT } from "../../locale.ts";
import { useChatStatusFlag } from "../context/chat-status-flag.ts";
import { PictureCard, PictureCardRow } from "./PictureCard";
import { SettingGroup, SettingRow } from "./SettingRow";
import {
  CHAT_STATUS_CHOICES,
  chatStatusChoiceOf,
  layoutChosen,
  layoutGroups,
  PROCESS_VIEW_CHOICES,
  SIDEBAR_INTERCONNECT_CHOICES,
  type LayoutChoice,
  type LayoutRow,
  type ThumbPart,
  type ThumbSpec,
} from "./layout-choices.ts";

/** 设置 › 布局：改界面排法的几项，每个取值画成一张小图，点了当场生效 */
export function LayoutSettings(props: { settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  return (
    <div className="set-page">
      {layoutGroups(featureOn(props.settings, "interconnect")).map((group) => (
        <SettingGroup key={group.id} label={group.id === "chat" ? t.settings.layoutChatGroup : t.settings.layoutSidebarGroup}>
          {group.rows.map((row) => (
            <LayoutRowView key={row} row={row} settings={props.settings} onChange={props.onChange} />
          ))}
        </SettingGroup>
      ))}
    </div>
  );
}

function LayoutRowView(props: { row: LayoutRow; settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const chosen = layoutChosen(props.settings);
  if (props.row === "processView") {
    return (
      <ChoiceRow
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
      <ChoiceRow
        name={t.settings.sidebarInterconnect}
        label={t.settings.sidebarInterconnect}
        choices={SIDEBAR_INTERCONNECT_CHOICES}
        value={chosen.sidebarInterconnect}
        onChange={(sidebarInterconnect) => props.onChange({ sidebarInterconnect })}
      />
    );
  }
  return <ChatStatusRow />;
}

/** 状态卡存在 localStorage（不进设置文件），走它自己的开关钩子 */
function ChatStatusRow() {
  const t = useT();
  const [on, setOn] = useChatStatusFlag();
  return (
    <ChoiceRow
      name={t.chatStatus.toggleName}
      label={t.chatStatus.toggleName}
      choices={CHAT_STATUS_CHOICES}
      value={chatStatusChoiceOf(on)}
      onChange={(next) => setOn(next === "shown")}
    />
  );
}

function ChoiceRow<V extends string>(props: {
  name: string;
  label: string;
  choices: readonly LayoutChoice<V>[];
  value: V;
  onChange: (value: V) => void;
}) {
  const t = useT();
  return (
    <SettingRow name={props.name} className="set-picture-row">
      <PictureCardRow label={props.label}>
        {props.choices.map((choice) => (
          <PictureCard
            key={choice.value}
            name={choice.name(t)}
            selected={props.value === choice.value}
            onSelect={() => props.onChange(choice.value)}
          >
            <LayoutThumb spec={choice.thumb} />
          </PictureCard>
        ))}
      </PictureCardRow>
    </SettingRow>
  );
}

/** 照 ThumbSpec 画一张示意：只用当前主题的 token，不放字 */
function LayoutThumb(props: { spec: ThumbSpec }) {
  const { spec } = props;
  return (
    <span className="layout-thumb" aria-hidden="true">
      {spec.side !== null && (
        <span className="layout-thumb-side">
          {spec.side.map((part, index) => (
            <ThumbPartView key={index} part={part} />
          ))}
        </span>
      )}
      <span className="layout-thumb-main">
        <span className="layout-thumb-column" data-column={spec.column}>
          {spec.main.map((part, index) => (
            <ThumbPartView key={index} part={part} />
          ))}
        </span>
        {spec.statusCard && (
          <span className="layout-thumb-status">
            <span className="layout-thumb-status-row" />
            <span className="layout-thumb-status-row" />
          </span>
        )}
      </span>
    </span>
  );
}

function ThumbPartView(props: { part: ThumbPart }) {
  const { part } = props;
  switch (part.kind) {
    case "bubble":
      return <span className="layout-thumb-bubble" />;
    case "line":
      return <span className={`layout-thumb-line layout-thumb-line-${part.tone}`} style={{ width: `${part.width}%` }} />;
    case "head":
      return <span className="layout-thumb-head" />;
    case "label":
      return <span className="layout-thumb-label" />;
    case "segments":
      return (
        <span className="layout-thumb-segments">
          <span className="layout-thumb-segment-on" />
          <span />
        </span>
      );
    case "composer":
      return <span className="layout-thumb-composer" />;
    case "box":
      return (
        <span className="layout-thumb-box">
          {part.rows.map((row, index) => (
            <span key={index} className="layout-thumb-box-row">
              {row.chips === 0 ? (
                <span className="layout-thumb-inline">
                  <span className="layout-thumb-icon" />
                  <span className="layout-thumb-line layout-thumb-line-text" style={{ width: `${row.width}%` }} />
                </span>
              ) : (
                <>
                  <span className="layout-thumb-line layout-thumb-line-text" style={{ width: `${row.width}%` }} />
                  <span className="layout-thumb-chips">
                    {Array.from({ length: row.chips }, (_, chip) => (
                      <span key={chip} className="layout-thumb-chip" />
                    ))}
                  </span>
                </>
              )}
            </span>
          ))}
        </span>
      );
  }
}
