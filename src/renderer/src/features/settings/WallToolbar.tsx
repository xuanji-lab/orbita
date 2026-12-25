/**
 * 卡片墙一类页签（模型服务、能力、记忆库、实验功能）的同一条工具条与同一种组头。
 * 一行：搜索框占满剩下的宽，后面依次是筛选（菜单）、开关态按钮（仅显示已…）、大 / 小、页签自己的动作。
 * 高度统一 32（--control-height-md）；字是卡片说明那一档（sm、regular、secondary），数是卡片底行那一档
 * （等宽、xs、tertiary）——工具条不给页面添新的字样。样式在 card-wall.css。
 */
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

/** 筛选：触发键写当前档（与条数），点开是一张勾选菜单 */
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

/** 开关态按钮（仅显示已添加 / 已启用）：按下铺选中底 */
export function WallToggle(props: { label: string; count?: number; pressed: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="wall-btn" aria-pressed={props.pressed} onClick={props.onToggle}>
      <Icon name="list-filter" size={13} strokeWidth={1.8} />
      <span className="wall-btn-label">{props.label}</span>
      {props.count !== undefined && <span className="wall-count">{props.count}</span>}
    </button>
  );
}

/** 大 / 小两档：全应用同一个分段配方（.seg-control），在工具条里拉到 32 高 */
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

/** 页签自己的动作（接入本地插件、手动添加…）；pressed 给「点一下打开、再点收起」的那种 */
export function WallButton(props: {
  icon: IconName;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      className="wall-btn"
      aria-pressed={props.pressed}
      disabled={props.disabled}
      title={props.title}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={13} strokeWidth={1.8} />
      <span className="wall-btn-label">{props.label}</span>
    </button>
  );
}

/** 只读的事实菜单（实验功能的面板打开次数）：触发键是一枚普通动作键 */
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

/** 卡片组（或记忆行组）上方的组头：一种字样，条数可选、紧跟在名字后面 */
export function WallGroupHead(props: { title: string; count?: number; hint?: string }) {
  return (
    <h3 className="wall-heading" title={props.hint}>
      <span className="wall-heading-title">{props.title}</span>
      {props.count !== undefined && <span className="wall-count">{props.count}</span>}
    </h3>
  );
}
