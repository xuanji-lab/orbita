import { Icon } from "../../shell/Icon";
import "./pictured-choice.css";

/**
 * 设置页的第三种版式「图选」（另两种是行 SettingRow、卡片墙 WallToolbar）：页框与卡片墙同一个 `.wall-page`，
 * 内容从页的左内边距铺到右内边距（封顶 .pick-page 的 max-width）；每块是组头（WallGroupHead）加几个问题，
 * 每个问题是独占一行的名字，下面一格互斥的图，点一张当场生效。块与问题之间只靠留白，图是页上唯一的框。
 * 一行最多放「选项数」张；放不下最小可读宽就折行，折下去的卡与上面同宽。
 * 图里的画按 --pick-ref 的宽排好、整体缩放到卡宽，所以窄卡与宽卡里截断的字一样多（pictured-choice.css）。
 */
export interface PicturedOption<V extends string> {
  value: V;
  name: string;
  picture: React.ReactNode;
}

export function PicturedQuestion<V extends string>(props: {
  name: string;
  /** 这一组图给读屏的名字 */
  label: string;
  options: readonly PicturedOption<V>[];
  value: V;
  onChange: (value: V) => void;
}) {
  return (
    <div className="pick-question">
      <span className="set-row-name">{props.name}</span>
      <div
        className="pick-grid"
        role="group"
        aria-label={props.label}
        data-columns={props.options.length}
        style={{ "--pick-columns": props.options.length } as React.CSSProperties}
      >
        {props.options.map((option) => (
          <button
            key={option.value}
            type="button"
            className="pick-card"
            aria-pressed={props.value === option.value}
            onClick={() => props.onChange(option.value)}
          >
            <span className="pick-check" aria-hidden="true">
              <Icon name="check" size={11} strokeWidth={2.5} />
            </span>
            <span className="pick-picture" aria-hidden="true">
              {option.picture}
            </span>
            <span className="pick-name">{option.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
