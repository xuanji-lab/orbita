/**
 * lucide 单色线图标（与桌面同一份 lucide-static@1.33.0，元素表由 `scripts/gen-icons.mjs` 生成）。
 *
 * 这里不再用「24 盒 + 父 Stack.scale」画图标：ArkUI 的 Path 在真机/模拟器上不会按父
 * Stack 的 scale 放大 commands，布局盒虽然是 32vp，字形仍只有约 30 物理 px（2026-12-15
 * 双端验收实测）。改为在生成 commands 时直接把 24 坐标缩放到 `side(vp) × density`，
 * Path 的布局盒仍是 side vp；这样字形、布局和触控目标三者在手机与平板上才真正一致。
 *
 * 描边按最终 vp 给：默认 1.5vp；显式 strokeWidth 仍保留「24 坐标系里的值」语义，
 * 换算成最终物理像素。图标缓存按 name + side + density，避免每次重绘都解析路径。
 */
import { display } from '@kit.ArkUI';
import { iconPath } from './Icons.gen';
import { LIGHT } from 'common';
import { breakpointOf, isSplitBreakpoint } from '../shell/Breakpoint';

/** 宽屏（lg 及以上）上的缩放比例。手机与平板同档，不再缩到 0.8。 */
const WIDE_SCALE: number = 1.0;
/** 设计系统规定的最终视觉线宽（vp）。 */
const TARGET_STROKE_VP: number = 1.5;
/** Lucide / SVG 的 viewBox 边长。 */
const ICON_COORD: number = 24;
/** 已经按尺寸与密度展开的路径；图标集合是静态的，缓存后不会无限增长。 */
const PATH_CACHE: Map<string, string> = new Map<string, string>();

/** SVG path 命令的参数个数；生成器已经把隐式重复展开成显式命令。 */
function commandArity(cmd: string): number {
  switch (cmd.toUpperCase()) {
    case 'M':
    case 'L':
    case 'T':
      return 2;
    case 'H':
    case 'V':
      return 1;
    case 'C':
      return 6;
    case 'S':
    case 'Q':
      return 4;
    case 'A':
      return 7;
    case 'Z':
      return 0;
    default:
      return -1;
  }
}

/** 数字去掉浮点尾巴；路径坐标不需要超过 4 位小数。 */
function scaledNumber(raw: string, scale: number): string {
  const value: number = Number(raw);
  if (!Number.isFinite(value)) return raw;
  const scaled: number = value * scale;
  return Number.isInteger(scaled) ? String(scaled) : String(Number(scaled.toFixed(4)));
}

/**
 * 把 24 坐标的 Lucide path 展开到最终物理像素。
 * Arc 的 rotation / large-arc / sweep 三个参数不是坐标，保持原值；其余坐标与半径都乘 scale。
 */
function scaledPath(name: string, sideVp: number, density: number): string {
  const source: string = iconPath(name);
  if (sideVp <= 0 || density <= 0) return source;
  const key: string = `${name}|${sideVp}|${density}`;
  const cached: string | undefined = PATH_CACHE.get(key);
  if (cached !== undefined) return cached;

  const scale: number = sideVp * density / ICON_COORD;
  const tokens: string[] = source.match(/[a-zA-Z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
  const out: string[] = [];
  let i: number = 0;
  while (i < tokens.length) {
    const cmd: string = tokens[i] ?? '';
    i += 1;
    const arity: number = commandArity(cmd);
    if (arity < 0) break;
    out.push(cmd);
    if (arity === 0) continue;

    const args: string[] = tokens.slice(i, i + arity);
    i += arity;
    const arc: boolean = cmd.toUpperCase() === 'A';
    for (let j: number = 0; j < arity; j += 1) {
      const raw: string = args[j] ?? '0';
      const coordinate: boolean = !arc || j === 0 || j === 1 || j >= 5;
      out.push(coordinate ? scaledNumber(raw, scale) : raw);
    }
  }
  const result: string = out.join(' ');
  PATH_CACHE.set(key, result);
  return result;
}

@Component
export struct Icon {
  /** 图标名（见 Icons.gen.ets 的 iconPath） */
  @Prop name: string = '';
  /** 边长（vp）：手机与平板同档。 */
  @Prop side: number = 24;
  /** 描边色；空串 = 一级墨（只在没传色时兜底） */
  @Prop color: string = '';
  /** 24 坐标系里的描边粗细；0 = 最终 1.5vp，显式传值按比例换算。 */
  @Prop strokeWidth: number = 0;
  /** 当前窗口内容宽度（vp），键与 shell/Breakpoint.ets 一致。 */
  @StorageProp('windowWidthVp') windowWidthVp: number = 0;

  private realSide(): number {
    if (!isSplitBreakpoint(breakpointOf(this.windowWidthVp))) return this.side;
    return Math.round(this.side * WIDE_SCALE);
  }

  private density(): number {
    try {
      return display.getDefaultDisplaySync().densityPixels;
    } catch {
      return 1;
    }
  }

  /** Path 的 strokeWidth 单位是 vp；默认 1.5vp，显式值保留 24 坐标语义。 */
  private pen(): number {
    const side: number = this.realSide();
    if (side <= 0) return TARGET_STROKE_VP;
    if (this.strokeWidth > 0) return this.strokeWidth * side / ICON_COORD;
    return TARGET_STROKE_VP;
  }

  build() {
    Stack() {
      Path()
        .commands(scaledPath(this.name, this.realSide(), this.density()))
        .width(this.realSide())
        .height(this.realSide())
        .fill(Color.Transparent)
        .stroke(this.ink())
        .strokeWidth(this.pen())
        .strokeLineCap(LineCapStyle.Round)
        .strokeLineJoin(LineJoinStyle.Round)
    }
    .width(this.realSide())
    .height(this.realSide())
    .alignContent(Alignment.Center)
  }

  private ink(): string {
    return this.color !== '' ? this.color : LIGHT.textPrimary;
  }
}
