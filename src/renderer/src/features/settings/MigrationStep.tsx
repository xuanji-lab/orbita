import { Icon, type IconName } from "../../shell/Icon";
import { useSettingTip } from "./InfoTip";
import type { StepState } from "./migration-page.ts";
import { useT } from "../../locale.ts";
import { PanelButton } from "../../shell/RightPanel";
import { SettingRow } from "./SettingRow";

/**
 * Migration 页几处共用的小件：步骤行名前的状态记号、带悬停说明的事实。
 * MigrationView / MigrationSkills / MigrationMcp 三处都用，所以单放一个文件。
 *
 * 说明的机制与 General / Providers 同一套（useSettingTip）：常驻的只有图标和短语，
 * 整句在悬停里，读屏走 aria-describedby。
 */

const MARK_ICON: Record<StepState, IconName> = {
  pending: "circle-dashed",
  current: "circle-dot",
  done: "circle-check",
};

/** 步骤行名前的记号：没轮到是虚线圈，当前步是带点的圈（accent），做完了是绿勾 */
export function StepMark(props: { n: number; state: StepState }) {
  const t = useT();
  return (
    <span
      className="mg-mark"
      data-state={props.state}
      role="img"
      aria-label={props.state === "done" ? t.migration.stepDone(props.n) : t.migration.step(props.n)}
    >
      <Icon name={MARK_ICON[props.state]} size={14} strokeWidth={1.8} />
    </span>
  );
}

/** 一项事实：图标 + 短语，整句进悬停。坐在说明那一行里，字样与说明相同。 */
export function Fact(props: { icon: IconName; tip: string; tone?: "danger"; children: React.ReactNode }) {
  const tip = useSettingTip<HTMLSpanElement>(props.tip);
  return (
    <>
      <span className="mg-fact" data-tone={props.tone} tabIndex={0} {...tip.anchor}>
        <Icon name={props.icon} size={12} strokeWidth={1.8} />
        {props.children}
      </span>
      {tip.layer}
    </>
  );
}

/** 悬停说明锚在一段普通内容上（模型名、固定去向），不改它的长相。 */
export function Tipped(props: { className: string; tip: string; focusable?: boolean; children: React.ReactNode }) {
  const tip = useSettingTip<HTMLSpanElement>(props.tip);
  return (
    <>
      <span className={props.className} tabIndex={props.focusable ? 0 : undefined} {...tip.anchor}>
        {props.children}
      </span>
      {tip.layer}
    </>
  );
}

/** 可展开的行名：chevron + 名字，整块是一个按钮（展开到单条会话 / 技能） */
export function Disclosure(props: { label: string; expanded: boolean; onToggle: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className="mg-disclose"
      aria-expanded={props.expanded}
      title={props.expanded ? t.migration.collapse : t.migration.expand}
      onClick={props.onToggle}
    >
      <Icon name="chevron-right" size={14} />
      <span className="mg-disclose-label">{props.label}</span>
    </button>
  );
}

/** 「再显示 N 条 / 收起」：展开的组超过 ROWS_BEFORE_MORE 条时，列表末尾的一行 */
export function MoreRow(props: { hidden: number; showAll: boolean; onClick: () => void }) {
  const t = useT();
  return (
    <SettingRow className="mg-kid" name="">
      <PanelButton onClick={props.onClick}>
        {props.showAll ? t.migration.showFewer : t.migration.showMore(props.hidden)}
      </PanelButton>
    </SettingRow>
  );
}

