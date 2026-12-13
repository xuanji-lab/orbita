/**
 * 应用图标画布里的图形常量。
 *
 * 这里的颜色是**图标这张图的像素数据**（底板墨色、白环、日冕暖白、眼睛墨色……），会被画进交给 Dock 的 PNG，
 * 不是界面样式：它们不随主题变，也不该从 CSS token 取（换主题图标不能变色）。所以单放一个模块、写成 RGB 三元组，
 * 和 UI 的 CSS 分开；界面本身的颜色照旧只用 design-system 的 token。
 * 数值与原型（icon-diy/diy.html、engine.py、v2/engine2.py）一致，原型和 Python 版逐像素比对过。
 */
import type { AppIconOuter } from "@shared/app-icon";

export type Rgb = readonly [number, number, number];

/** 底板墨色 */
export const BOARD: Rgb = [27, 28, 30];
/** 环（深底上的白） */
export const RING_WHITE: Rgb = [244, 244, 242];
/** 前半段环压在球上的颜色与不透明度 */
export const RING_ON_SPHERE: Rgb = [250, 251, 253];
export const RING_ON_SPHERE_K = 0.8;
/** 眼睛的深 / 浅墨 */
export const DARK_INK: Rgb = [24, 25, 28];
export const LIGHT_INK: Rgb = [250, 248, 242];
export const PURE_WHITE: Rgb = [255, 255, 255];
/** 深星上的星星眼：暖金 */
export const STAR_GOLD: Rgb = [255, 236, 170];
/** 发光眼：浅星上的琥珀芯 / 深星上的暖白芯 / 光晕 */
export const GLOW_AMBER: Rgb = [255, 176, 60];
export const GLOW_WARM: Rgb = [255, 240, 196];
export const GLOW_HALO: Rgb = [255, 190, 90];
/** 日冕：暖白，和白环同一家族 */
export const CORONA: Rgb = [250, 242, 226];

/** 眼睛调色板：「自动」之外的 7 个现成色（与原型 v2 同一组），还可以自定义 */
export const EYE_PRESETS: readonly Rgb[] = [
  [24, 25, 28], // 墨黑
  [250, 248, 242], // 暖白
  [255, 214, 110], // 金
  [255, 138, 101], // 珊瑚
  [111, 227, 212], // 青
  [255, 163, 196], // 粉
  [127, 180, 255], // 天蓝
]

export function rgbToHex(rgb: Rgb): `#${string}` {
  return `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;
}

export function hexToRgb(hex: string): Rgb | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return match === null ? null : [parseInt(match[1] ?? "0", 16), parseInt(match[2] ?? "0", 16), parseInt(match[3] ?? "0", 16)];
}

export const css = (c: Rgb): string => `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;

/** 相对亮度（0..1） */
export const lumOf = (r: number, g: number, b: number): number => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

// ── 几何（tile 坐标：底板宽为 1；图标 1024 里底板占 824、四周各留 100） ──

/** 定稿 F3 的球径（底板宽为 1），投影 / 高光宽度按「当前球径 / 它」等比缩放 */
export const BASE_DIAMETER = 0.4702110572877250;
/** 球径 = BASE_DIAMETER 时的投影、柔化、高光宽度缩放 */
export const BASE_F = 0.7124409958904924;
/** 月牙暗面圆心偏移（相对球半径） */
export const SHADE = { dx: -0.05323144044766697 / 0.2351055286438625, dy: -0.06210334718894482 / 0.2351055286438625 } as const;
/** 环：内外半径（tile 单位，不随球缩放）、绕 z 转 15°、倾 33° */
export const RING = { Ri: 0.3352663510072906, Ro: 0.4609912326350245, rot: 15, tilt: 33 } as const;
/** 球心纵坐标：星环沿用定稿的 0.52（给环让位），其余居中 */
export const SPHERE_CY: Readonly<Record<AppIconOuter, number>> = { ring: 0.52, corona: 0.5, none: 0.5 };
/** 眼睛中心（相对球半径，球心左上） */
export const EYE_POS = { dx: -0.4, dy: -0.22 } as const;
/** 大图的环投影 */
export const SH_BIG = { dx: 0.014, dy: 0.04, k: 0.82, blur: 0.008 } as const;
/** 花纹起伏超过它，眼睛外描一圈反差色 */
export const BUSY = 0.038;
/** 眼睛一带平均亮度超过它，自动配深色眼 */
export const LIGHT_PLANET_LUM = 0.56;
/** 32 px 像素眼只在球不大时用（点阵按定稿球径手调）；更大的球用矢量眼缩下来 */
export const STAMP_MAX_DIAMETER = 0.55;

/** 「仰望」显式布局的藏蓝三段天空；与 BOARD 一样，是图标像素色，不随 UI 主题变 */
export const HORIZON_SKY_TOP: Rgb = [7, 19, 33];
export const HORIZON_SKY_MID: Rgb = [13, 35, 58];
export const HORIZON_SKY_BOTTOM: Rgb = [25, 59, 84];

/** 预览条里模拟的深色 / 浅色桌面壁纸（不随主题变：看的是图标在别人桌面上的样子） */
export const DESKTOP_DARK: Rgb = [38, 52, 79];
export const DESKTOP_LIGHT: Rgb = [196, 214, 232];
