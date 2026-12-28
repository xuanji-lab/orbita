import { Icon } from "../../shell/Icon";

/**
 * 「一行的选项是几张小图」的卡壳：100×64 的缩略窗、下面的名字、选中时的 accent 细环与角上的勾。
 * 外观行（ThemeCard.tsx）与布局页签共用这一份，样式是 `.theme-card*`。
 */
export function PictureCard(props: {
  name: string;
  selected: boolean;
  onSelect: () => void;
  /** 额外挂在按钮上的属性（System 卡的悬停说明） */
  anchor?: React.ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.Ref<HTMLButtonElement> };
  children: React.ReactNode;
}) {
  return (
    <button type="button" className="theme-card" aria-pressed={props.selected} onClick={props.onSelect} {...props.anchor}>
      <span className="theme-card-check" aria-hidden="true">
        <Icon name="check" size={11} strokeWidth={2.5} />
      </span>
      <span className="theme-card-thumb">{props.children}</span>
      <span className="theme-card-name">{props.name}</span>
    </button>
  );
}

/** 一行卡：一行排开、不折行，组名给读屏 */
export function PictureCardRow(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="picture-card-row" role="group" aria-label={props.label}>
      {props.children}
    </div>
  );
}
