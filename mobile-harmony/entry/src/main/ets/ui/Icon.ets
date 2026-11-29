/**
 * lucide 单色线图标（与桌面同一份 lucide-static@1.33.0，元素表由 `scripts/gen-icons.mjs` 生成）。
 *
 * 画法：一张 24×24 的坐标系（SVG viewBox 原样），整张按 `size / 24` 缩放——
 * 与安卓端 react-native-svg 的 viewBox 缩放同一口径。
 * 描边默认按 `side` 自动补偿：视觉粗细 = strokeWidth × side / 24，小记号若沿用 1.8 只剩 1vp 出头、
 * 淡到看不见，所以 ≤16 用 2.1、17–19 用 1.95、20–22 用 1.85、≥23 用 1.75；显式传 strokeWidth 覆盖。
 * 描边色由调用方给 token 色（`paletteOf(dark).xxx`），不在这里取默认主题色。
 *
 * 设计系统禁用 emoji / Unicode 字形当图标，界面里的记号一律走这里。
 */
import { IconElement, iconElements } from './Icons.gen';
import { LIGHT } from 'common';

@Component
export struct Icon {
  /** 图标名（见 Icons.gen.ets 的 iconElements） */
  @Prop name: string = '';
  /** 边长（vp） */
  @Prop side: number = 16;
  /** 描边色；空串 = 一级墨（只在没传色时兜底） */
  @Prop color: string = '';
  /** 描边粗细（24 坐标系里的值，随 size 缩放）；0 = 按 side 自动取，显式传值表示强调 */
  @Prop strokeWidth: number = 0;

  /** 按尺寸取描边：小图标要更粗才和 24 的大图标一样看得见 */
  private pen(): number {
    if (this.strokeWidth > 0) {
      return this.strokeWidth;
    }
    if (this.side <= 16) {
      return 2.1;
    }
    if (this.side <= 19) {
      return 1.95;
    }
    if (this.side <= 22) {
      return 1.85;
    }
    return 1.75;
  }

  private ink(): string {
    // 调用方一律给 token 色；这里只是兜底（浅色一级墨），不放裸 hex
    return this.color !== '' ? this.color : LIGHT.textPrimary;
  }

  private fillOf(el: IconElement): ResourceColor {
    return el.fill !== undefined ? this.ink() : Color.Transparent;
  }

  build() {
    Stack() {
      Stack() {
        ForEach(iconElements(this.name), (el: IconElement, index: number) => {
          if (el.tag === 'path') {
            Path()
              .width(24)
              .height(24)
              .commands(el.d ?? '')
              .fill(this.fillOf(el))
              .stroke(this.ink())
              .strokeWidth(this.pen())
              .strokeLineCap(LineCapStyle.Round)
              .strokeLineJoin(LineJoinStyle.Round)
          } else if (el.tag === 'circle') {
            Circle({ width: (el.r ?? 0) * 2, height: (el.r ?? 0) * 2 })
              .position({ x: (el.cx ?? 0) - (el.r ?? 0), y: (el.cy ?? 0) - (el.r ?? 0) })
              .fill(this.fillOf(el))
              .stroke(this.ink())
              .strokeWidth(this.pen())
          } else if (el.tag === 'rect') {
            Rect({ width: el.width ?? 0, height: el.height ?? 0 })
              .position({ x: el.x ?? 0, y: el.y ?? 0 })
              .radius(el.rx ?? 0)
              .fill(this.fillOf(el))
              .stroke(this.ink())
              .strokeWidth(this.pen())
          } else if (el.tag === 'ellipse') {
            Ellipse({ width: (el.rx ?? 0) * 2, height: (el.ry ?? 0) * 2 })
              .position({ x: (el.cx ?? 0) - (el.rx ?? 0), y: (el.cy ?? 0) - (el.ry ?? 0) })
              .fill(this.fillOf(el))
              .stroke(this.ink())
              .strokeWidth(this.pen())
          } else if (el.tag === 'line') {
            Line()
              .width(24)
              .height(24)
              .startPoint([el.x1 ?? 0, el.y1 ?? 0])
              .endPoint([el.x2 ?? 0, el.y2 ?? 0])
              .stroke(this.ink())
              .strokeWidth(this.pen())
              .strokeLineCap(LineCapStyle.Round)
          } else if (el.tag === 'polyline') {
            Polyline({ width: 24, height: 24 })
              .points(el.points ?? [])
              .fill(Color.Transparent)
              .stroke(this.ink())
              .strokeWidth(this.pen())
              .strokeLineJoin(LineJoinStyle.Round)
          } else if (el.tag === 'polygon') {
            Polygon({ width: 24, height: 24 })
              .points(el.points ?? [])
              .fill(this.fillOf(el))
              .stroke(this.ink())
              .strokeWidth(this.pen())
              .strokeLineJoin(LineJoinStyle.Round)
          }
        }, (el: IconElement, index: number) => `${index}-${el.tag}`)
      }
      .width(24)
      .height(24)
    }
    // 布局固定占 24×24（lucide 的 viewBox），视觉按 side 缩。两层都缩会得到
    // 「side × side / 24」的双重缩小——22 的图标只画出 14。
    .width(24)
    .height(24)
    .scale({ x: this.side / 24, y: this.side / 24 })
  }
}
