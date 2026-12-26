import type { CardSize } from "@shared/settings";
import { Icon, type IconName } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import { useT } from "../../locale.ts";
import { selectedOption, wallFilterItems, type WallFilterOption } from "./wall-toolbar.ts";
import "./card-wall.css";

export function WallToolbar(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="wall-toolbar" role="toolbar" aria-label={props.label}>
      {props.children}
    </div>
  );
}

export function WallSearch(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  const t = useT();
  return (
    <label className="wall-search">
      <Icon name="search" size={14} strokeWidth={1.8} />
      <input
        ref={props.inputRef}
        value={props.value}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        spellCheck={false}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && props.value !== "") {
            event.stopPropagation();
            props.onChange("");
          }
        }}
      />
      {props.value !== "" && (
        <button type="button" className="wall-search-clear" aria-label={t.common.clearSearch} title={t.common.clearSearch} onClick={() => props.onChange("")}>
          <Icon name="x" size={12} strokeWidth={1.8} />
        </button>
      )}
    </label>
  );
}

export function WallFilter(props: {
  label: string;
  options: readonly WallFilterOption[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const current = selectedOption(props.options, props.selected);
  return (
    <Menu
      items={wallFilterItems(props.options, props.selected, props.onSelect)}
      panelMinWidth={200}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="wall-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${props.label}: ${current?.label ?? ""}`}
          title={props.label}
          onClick={toggle}
        >
          <span className="wall-btn-label">{current?.label ?? props.label}</span>
          {current?.count !== undefined && <span className="wall-count">{current.count}</span>}
          <Icon name="chevron-down" size={12} strokeWidth={2} />
        </button>
      )}
    />
  );
}

export function WallToggle(props: { label: string; count?: number; pressed: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="wall-btn" aria-pressed={props.pressed} onClick={props.onToggle}>
      <Icon name="list-filter" size={13} strokeWidth={1.8} />
      <span className="wall-btn-label">{props.label}</span>
      {props.count !== undefined && <span className="wall-count">{props.count}</span>}
    </button>
  );
}

export function WallSize(props: {
  label: string;
  names: Record<CardSize, string>;
  size: CardSize;
  onSize: (size: CardSize) => void;
  className?: string;
}) {
  return (
    <span className={`seg-control wall-size${props.className === undefined ? "" : ` ${props.className}`}`} role="group" aria-label={props.label}>
      {(["large", "small"] as const).map((size) => (
        <button key={size} type="button" aria-pressed={props.size === size} title={props.names[size]} onClick={() => props.onSize(size)}>
          <Icon name={size === "large" ? "layout-grid" : "grid-3x3"} size={13} strokeWidth={1.8} /> {props.names[size]}
        </button>
      ))}
    </span>
  );
}

export function WallButton(props: {
  icon: IconName;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
  /** 页面自己找这只键用的 data-* 属性（焦点回落、测试） */
  data?: Readonly<Record<`data-${string}`, string | true>>;
}) {
  return (
    <button
      type="button"
      ref={props.buttonRef}
      className="wall-btn"
      aria-pressed={props.pressed}
      disabled={props.disabled}
      title={props.title}
      onClick={props.onClick}
      {...props.data}
    >
      <Icon name={props.icon} size={13} strokeWidth={1.8} />
      <span className="wall-btn-label">{props.label}</span>
    </button>
  );
}

export function WallFactsMenu(props: { icon: IconName; label: string; items: MenuItem[] }) {
  return (
    <Menu
      items={props.items}
      align="end"
      panelMinWidth={240}
      trigger={({ open, toggle }) => (
        <button type="button" className="wall-btn" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          <Icon name={props.icon} size={13} strokeWidth={1.8} />
          <span className="wall-btn-label">{props.label}</span>
          <Icon name="chevron-down" size={12} strokeWidth={2} />
        </button>
      )}
    />
  );
}

/** end：组头右端放这一组自己的操作；不传就只有标题 */
export function WallGroupHead(props: { title: string; count?: number; hint?: string; end?: React.ReactNode }) {
  const heading = (
    <h3 className="wall-heading" title={props.hint}>
      <span className="wall-heading-title">{props.title}</span>
      {props.count !== undefined && <span className="wall-count">{props.count}</span>}
    </h3>
  );
  if (props.end === undefined || props.end === null || props.end === false) return heading;
  return (
    <div className="wall-heading-row">
      {heading}
      <span className="wall-heading-end">{props.end}</span>
    </div>
  );
}
