/**
 * lucide 单色线图标（与桌面同一份 lucide-static@1.33.0，元素表由 `scripts/gen-icons.mjs` 生成）。
 *
 * 画法：一张 24×24 的坐标系（SVG viewBox 原样），用 `Shape.viewPort` 映射到 `side` 的盒子上——
 * **布局尺寸 = 视觉尺寸 = side**。这一点很关键：早先的写法是「24 盒 + scale(side/24)」，
 * scale 只改视觉不改布局，lucide 的图形又只画在 24 网格的左上角一块，于是缩得越大、
 * 图越被推向左上（实测偏移 ≈ 0.36 × side），行里看起来就是「偏上、不居中」。
 *
 * 显示列表里一个图标有多个图元（圆 + 手柄），但 `Shape` 只接受静态子节点（不能用 ForEach），
 * 所以生成器在构建期就把每个图标合并成**一条 path**，这里只画一条 `Path`。
 *
 * 描边按 `side` 补偿：视觉粗细 = strokeWidth × side / 24，小记号沿用 1.8 会淡到看不见；
 * ≤28 用 2.0、30–40 用 1.8、更大用 1.6。显式传 `strokeWidth` 可覆盖。
 * 描边色由调用方给 token 色（`paletteOf(dark).xxx`），不在这里取默认主题色。
 *
 * 设计系统禁用 emoji / Unicode 字形当图标，界面里的记号一律走这里。
 */
import { iconPath } from './Icons.gen';
import { LIGHT } from 'common';

@Component
export struct Icon {
  /** 图标名（见 Icons.gen.ets 的 iconPath） */
  @Prop name: string = '';
  /** 边长（vp）：布局与视觉都是这个值 */
  @Prop side: number = 24;
  /** 描边色；空串 = 一级墨（只在没传色时兜底） */
  @Prop color: string = '';
  /** 描边粗细（24 坐标系里的值，随 side 缩放）；0 = 按 side 自动取，显式传值表示强调 */
  @Prop strokeWidth: number = 0;

  /** 按尺寸取描边：小图标要更粗才和大图标一样看得见 */
  private pen(): number {
    if (this.strokeWidth > 0) {
      return this.strokeWidth;
    }
    if (this.side <= 28) {
      return 2.0;
    }
    if (this.side <= 40) {
      return 1.8;
    }
    return 1.6;
  }

  private ink(): string {
    // 调用方一律给 token 色；这里只是兜底（浅色一级墨），不放裸 hex
    return this.color !== '' ? this.color : LIGHT.textPrimary;
  }

  build() {
    // 三层：外盒 = side（布局尺寸=视觉尺寸，行高与对齐都按 side 算）；
    // 中层的 24×24 是 SVG 坐标系，居中放在外盒里再按 side/24 缩放——
    // scale 绕自身中心放大，内外同心，所以图形正中外盒。
    // 注意：Shape 的 viewPort 只改坐标视口、不做缩放（图形会画在盒子左上角），别用它。
    Stack() {
      Stack() {
        Path()
          .commands(iconPath(this.name))
          .fill(Color.Transparent)
          .stroke(this.ink())
          .strokeWidth(this.pen())
          .strokeLineCap(LineCapStyle.Round)
          .strokeLineJoin(LineJoinStyle.Round)
      }
      .width(24)
      .height(24)
      .scale({ x: this.side / 24, y: this.side / 24 })
    }
    .width(this.side)
    .height(this.side)
    .alignContent(Alignment.Center)
  }
}
