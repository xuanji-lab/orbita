import { Icon } from "../../shell/Icon";
import "./pictured-choice.css";

/**
 * 设置页的第三种版式「图选」（另两种是行 SettingRow、卡片墙 WallToolbar）：一页若干问题，
 * 每个问题是独占一行的名字，下面一格排开几张互斥的图，铺满内容列宽；点一张当场生效。
 * 页框照旧——外层仍是 `.set-page` 与 SettingGroup，名字与行名同一种字（`.set-row-name`）。
 * 页上唯一的框是图本身：问题不套框，图不套第二层。
 * 列数 = 选项数：按 2、3 列设计；4 个也排在一行，但每张窄到图里的字多半被截断。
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
