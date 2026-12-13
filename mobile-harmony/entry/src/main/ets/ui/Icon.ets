/**
 * lucide 单色线图标（与桌面同一份 lucide-static@1.33.0，元素表由 `scripts/gen-icons.mjs` 生成）。
 *
 * 画法：一张 24×24 的坐标系（SVG viewBox 原样），用 `Shape.viewPort` 映射到 `side` 的盒子上——
 * **布局尺寸 = 视觉尺寸 = 实际边长**（手机上是 `side`，宽屏上是 0.8×`side`，见下）。
 * 这一点很关键：早先的写法是「24 盒 + scale(side/24)」，
 * scale 只改视觉不改布局，lucide 的图形又只画在 24 网格的左上角一块，于是缩得越大、
 * 图越被推向左上（实测偏移 ≈ 0.36 × side），行里看起来就是「偏上、不居中」。
 *
 * 显示列表里一个图标有多个图元（圆 + 手柄），但 `Shape` 只接受静态子节点（不能用 ForEach），
 * 所以生成器在构建期就把每个图标合并成**一条 path**，这里只画一条 `Path`。
 *
 * 描边按 `side` 反算：Path 在 24 坐标系里，外层再缩放 `side / 24`，所以要让最终视觉线宽
 * 固定为 1.5vp，24 坐标系里的值必须是 `1.5 × 24 / side`。手机与平板因此同一粗细，
 * 不会因为图标档位不同而出现「大图标更粗」。显式传 `strokeWidth` 可覆盖。
 *
 * 宽屏（平板 / 2in1 / 平板分屏，窗口宽 ≥ 840vp，即 `shell/Breakpoint.ets` 的 lg 及以上）上
 * **不再缩小**：手机与平板同一档位（2026-12-13 真机反馈平板图标偏小后取消 0.8 降档）。
 * 窗口宽度从 AppStorage 取（键 = `WINDOW_WIDTH_KEY`，唯一写入方是 `pages/Index.ets` 的
 * `WindowSizeWatcher`），`@StorageProp` 单向同步：窗口变宽 / 变窄 / 旋转 / 分屏都触发重绘重算，
 * Icon 自己不写回、也不自己去调 display、不自己挂窗口监听。16 个调用点因此一行不用改。
 *
 * 描边色由调用方给 token 色（`paletteOf(dark).xxx`），不在这里取默认主题色。
 *
 * 设计系统禁用 emoji / Unicode 字形当图标，界面里的记号一律走这里。
 */
import { iconPath } from './Icons.gen';
import { LIGHT } from 'common';
import { breakpointOf, isSplitBreakpoint } from '../shell/Breakpoint';

/** 宽屏（lg 及以上）上的缩放比例。2026-12-13 真机反馈平板图标偏小，取消原先的 0.8 降档；
 *  保留这个比例位，以后若要大屏再调只需改这一处。 */
const WIDE_SCALE: number = 1.0;
/** 设计系统规定的最终视觉线宽（vp）；Path 的 24 坐标系会随外盒缩放 */
const TARGET_STROKE_VP: number = 1.5;
const ICON_COORD: number = 24;

@Component
export struct Icon {
  /** 图标名（见 Icons.gen.ets 的 iconPath） */
  @Prop name: string = '';
  /** 边长（vp）：手机上的布局与视觉都是这个值；宽屏上乘 0.8 */
  @Prop side: number = 24;
  /** 描边色；空串 = 一级墨（只在没传色时兜底） */
  @Prop color: string = '';
  /** 描边粗细（24 坐标系里的值，随 side 缩放）；0 = 按 side 自动取，显式传值表示强调 */
  @Prop strokeWidth: number = 0;
  /**
   * 当前窗口内容宽度（vp）。键与 `shell/Breakpoint.ets` 的 `WINDOW_WIDTH_KEY` 一致
   * （装饰器参数只能是字面量，引用不了常量）；写入方只有 `pages/Index.ets` 一处。
   * 0 = 还没量到 / 拿不到窗口 → 断点落 xs，不降档（与旧行为一致）。
   */
  @StorageProp('windowWidthVp') windowWidthVp: number = 0;

  /**
   * 实际边长：宽屏保持与手机相同（WIDE_SCALE=1）；手机也保持调用方给的原值。
   * 取整到整数 vp——半像素会让描边发虚。
   */
  private realSide(): number {
    if (!isSplitBreakpoint(breakpointOf(this.windowWidthVp))) {
      return this.side;
    }
    return Math.round(this.side * WIDE_SCALE);
  }

  /** 按最终边长反算 24 坐标系里的描边，让缩放后所有档位都是 1.5vp */
  private pen(): number {
    if (this.strokeWidth > 0) {
      return this.strokeWidth;
    }
    const side: number = this.realSide();
    return side > 0 ? TARGET_STROKE_VP * ICON_COORD / side : TARGET_STROKE_VP;
  }

  private ink(): string {
    // 调用方一律给 token 色；这里只是兜底（浅色一级墨），不放裸 hex
    return this.color !== '' ? this.color : LIGHT.textPrimary;
  }

  build() {
    // 三层：外盒 = 实际边长（布局尺寸=视觉尺寸，行高与对齐都按它算）；
    // 中层的 24×24 是 SVG 坐标系，居中放在外盒里再按 实际边长/24 缩放——
    // scale 绕自身中心放大，内外同心，所以图形正中外盒。
    // 注意：Shape 的 viewPort 只改坐标视口、不做缩放（图形会画在盒子左上角），别用它。
    // 实际边长 = 手机上的 side / 宽屏上的 0.8×side（见 realSide），调用点不用知道这件事。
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
      .scale({ x: this.realSide() / 24, y: this.realSide() / 24 })
    }
    .width(this.realSide())
    .height(this.realSide())
    .alignContent(Alignment.Center)
  }
}
