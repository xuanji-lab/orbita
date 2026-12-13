/**
 * 眼睛：形状（矢量，单位 = 球径）、32 px 点阵、按星球亮度自动配色。纯函数，不碰 DOM（node --test 直接测）。
 * 与原型 diy.html 的 eyeShapes / eyePalette / STAMPS32 同源；自定义颜色的规则取自 v2 的 eye_palette2。
 */
import type { AppIconEyeStyle } from "@shared/app-icon";
import {
  DARK_INK,
  GLOW_AMBER,
  GLOW_HALO,
  GLOW_WARM,
  LIGHT_INK,
  LIGHT_PLANET_LUM,
  PURE_WHITE,
  STAR_GOLD,
  lumOf,
  type Rgb,
} from "./graphics.ts";

/** 每种眼睛的默认放大倍数：让各样式和竖胶囊的视觉分量相当 */
const BASE: Readonly<Record<AppIconEyeStyle, number>> = {
  none: 1,
  capsule: 1.0,
  dots: 1.35,
  star: 1.08,
  smile: 1.3,
  sleepy: 1.3,
  glow: 1.25,
  cyclops: 1.0,
  shiny: 1.22,
  squint: 1.35,
};

export interface EyeAdjust {
  spacing: number;
  aspect: number;
  rotation: number;
  highlight: number;
  highlightX: number;
  highlightY: number;
}

interface EyeTransform {
  rotation?: number;
  pivotX?: number;
  pivotY?: number;
}

/** 一笔形状画成什么颜色：ink 主色 / hi 高光 / glow 发光芯 / halo 光晕 */
export type EyeRole = "ink" | "hi" | "glow" | "halo";
export type Point = readonly [number, number];
export type EyeShape = (
  | { kind: "ell"; cx: number; cy: number; rx: number; ry: number; role: EyeRole }
  | { kind: "rrect"; x0: number; y0: number; x1: number; y1: number; radius: number; role: EyeRole }
  | { kind: "poly"; points: Point[]; role: EyeRole }
  | { kind: "stroke"; points: Point[]; width: number; role: EyeRole }
  | { kind: "halo"; cx: number; cy: number; r: number; role: EyeRole }
) & EyeTransform;

/** 内凹四角星（超椭圆，p < 1 时四边往里凹） */
function superstar(cx: number, cy: number, R: number, p = 0.55, N = 96): Point[] {
  const out: Point[] = [];
  for (let i = 0; i < N; i += 1) {
    const t = (2 * Math.PI * i) / N;
    const c = Math.cos(t);
    const s = Math.sin(t);
    out.push([cx + R * Math.sign(c) * Math.pow(Math.abs(c), 2 / p), cy + R * Math.sign(s) * Math.pow(Math.abs(s), 2 / p)]);
  }
  return out;
}

/** 抛物线弧：h < 0 向上拱（笑眼），h > 0 向下兜（睡眼） */
function arcPoints(cx: number, cy: number, w: number, h: number, N = 40): Point[] {
  const out: Point[] = [];
  for (let i = 0; i <= N; i += 1) {
    const q = (2 * i) / N - 1;
    out.push([cx + w * q, cy + h * (1 - q * q) - h / 2]);
  }
  return out;
}

/**
 * 眼睛形状。坐标原点 = 眼睛中心，单位 = 球径；m = 用户的大小倍数（再乘各样式的基准）。
 * 左眼是远侧眼，统一 ×0.84。
 */
export function eyeShapes(style: AppIconEyeStyle, size: number): EyeShape[] {
  const L = 0.84;
  const m = size * BASE[style];
  const out: EyeShape[] = [];
  switch (style) {
    case "none":
      break;
    case "capsule": {
      const eh = 0.28 * m;
      const ew = eh / 2.3;
      const gap = ew * 0.9;
      const w1 = ew * 0.72;
      const xl = -(w1 + gap + ew) / 2;
      out.push(
        { kind: "rrect", x0: xl, y0: (-eh * 0.93) / 2, x1: xl + w1, y1: (eh * 0.93) / 2, radius: w1 / 2, role: "ink" },
        { kind: "rrect", x0: xl + w1 + gap, y0: -eh / 2, x1: xl + w1 + gap + ew, y1: eh / 2, radius: ew / 2, role: "ink" },
      );
      break;
    }
    case "dots":
      out.push(
        { kind: "ell", cx: -0.105 * m, cy: 0.008 * m, rx: 0.06 * m * L, ry: 0.06 * m * L, role: "ink" },
        { kind: "ell", cx: 0.105 * m, cy: 0.008 * m, rx: 0.06 * m, ry: 0.06 * m, role: "ink" },
      );
      break;
    case "star":
      out.push(
        { kind: "poly", points: superstar(0.095 * m, 0, 0.135 * m), role: "ink" },
        { kind: "poly", points: superstar(-0.115 * m, 0.02 * m, 0.088 * m), role: "ink" },
        { kind: "poly", points: superstar(0.235 * m, -0.135 * m, 0.045 * m), role: "ink" },
      );
      break;
    case "smile":
      out.push(
        { kind: "stroke", points: arcPoints(-0.105 * m, 0, 0.062 * m * L, -0.07 * m * L), width: 0.044 * m, role: "ink" },
        { kind: "stroke", points: arcPoints(0.105 * m, 0, 0.062 * m, -0.07 * m), width: 0.044 * m, role: "ink" },
      );
      break;
    case "sleepy":
      out.push(
        { kind: "stroke", points: arcPoints(-0.105 * m, 0.01 * m, 0.064 * m * L, 0.06 * m * L), width: 0.04 * m, role: "ink" },
        { kind: "stroke", points: arcPoints(0.105 * m, 0.01 * m, 0.064 * m, 0.06 * m), width: 0.04 * m, role: "ink" },
      );
      break;
    case "glow":
      for (const [x, k] of [[-0.105, L], [0.105, 1]] as const) out.push({ kind: "halo", cx: x * m, cy: 0, r: 0.12 * m * k, role: "halo" });
      for (const [x, k] of [[-0.105, L], [0.105, 1]] as const) out.push({ kind: "ell", cx: x * m, cy: 0, rx: 0.05 * m * k, ry: 0.068 * m * k, role: "glow" });
      break;
    case "cyclops":
      out.push(
        { kind: "ell", cx: 0.07, cy: 0.04, rx: 0.125 * m, ry: 0.125 * m, role: "ink" },
        { kind: "ell", cx: 0.07 - 0.045 * m, cy: 0.04 - 0.048 * m, rx: 0.04 * m, ry: 0.04 * m, role: "hi" },
      );
      break;
    case "shiny":
      for (const [x, k] of [[-0.11, L], [0.11, 1]] as const) {
        const cx = x * m;
        out.push(
          { kind: "ell", cx, cy: 0, rx: 0.066 * m * k, ry: 0.08 * m * k, role: "ink" },
          { kind: "ell", cx: cx - 0.02 * m * k, cy: -0.03 * m * k, rx: 0.026 * m * k, ry: 0.026 * m * k, role: "hi" },
          { kind: "ell", cx: cx + 0.022 * m * k, cy: 0.03 * m * k, rx: 0.012 * m * k, ry: 0.012 * m * k, role: "hi" },
        );
      }
      break;
    case "squint":
      for (const [x, k] of [[-0.11, L], [0.11, 1]] as const) {
        const w = 0.068 * m * k;
        const h = 0.02 * m;
        out.push({ kind: "rrect", x0: x * m - w, y0: -h, x1: x * m + w, y1: h, radius: h, role: "ink" });
      }
      break;
  }
  return out;
}

function shapeCenter(shape: EyeShape): Point {
  if (shape.kind === "ell" || shape.kind === "halo") return [shape.cx, shape.cy];
  if (shape.kind === "rrect") return [(shape.x0 + shape.x1) / 2, (shape.y0 + shape.y1) / 2];
  const xs = shape.points.map((p) => p[0]);
  const ys = shape.points.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

/**
 * 仰望实验室的眼形精调。生产默认 adjust=undefined，直接返回原形状，连对象也不复制。
 * 旋转信息挂在每一笔上，render.ts 的 paint 统一绕同一只眼的主墨中心旋转；高光不会各自乱转。
 */
export function eyeShapesAdjusted(style: AppIconEyeStyle, size: number, adjust?: EyeAdjust): EyeShape[] {
  const original = eyeShapes(style, size);
  if (adjust === undefined) return original;
  const withHighlights = [...original];
  if (style === "dots" && adjust.highlight > 0) {
    for (const shape of original) {
      if (shape.kind !== "ell" || shape.role !== "ink") continue;
      withHighlights.push({
        kind: "ell",
        cx: shape.cx - shape.rx * 0.28,
        cy: shape.cy - shape.ry * 0.35,
        rx: shape.rx * 0.22,
        ry: shape.ry * 0.22,
        role: "hi",
      });
    }
  }
  const ink = withHighlights.filter((shape) => shape.role === "ink");
  const first = ink[0] ?? withHighlights[0];
  if (first === undefined) return [];
  const left = ink.find((shape) => shapeCenter(shape)[0] < 0) ?? first;
  const right = ink.find((shape) => shapeCenter(shape)[0] >= 0) ?? left;
  const angle = (adjust.rotation * Math.PI) / 180;
  return withHighlights.flatMap((shape): EyeShape[] => {
    if (shape.role === "hi" && adjust.highlight <= 0) return [];
    const center = shapeCenter(shape);
    const side = center[0] < 0 ? -1 : 1;
    const pivotShape = side < 0 ? left : right;
    const pivot = shapeCenter(pivotShape);
    const shift = side * (adjust.spacing - 1) * 0.105 * size;
    const hiK = shape.role === "hi" ? adjust.highlight : 1;
    const hiX = shape.role === "hi" ? adjust.highlightX * 0.04 * size : 0;
    const hiY = shape.role === "hi" ? adjust.highlightY * 0.04 * size : 0;
    const tx = (x: number): number => x + shift + hiX;
    const ty = (y: number): number => pivot[1] + (y - pivot[1] + hiY) * adjust.aspect;
    const transform = { rotation: angle, pivotX: pivot[0] + shift, pivotY: pivot[1] };
    if (shape.kind === "ell") {
      return [{ ...shape, cx: tx(shape.cx), cy: ty(shape.cy), rx: shape.rx * hiK, ry: shape.ry * hiK * adjust.aspect, ...transform }];
    }
    if (shape.kind === "halo") return [{ ...shape, cx: tx(shape.cx), cy: ty(shape.cy), ...transform }];
    if (shape.kind === "rrect") {
      return [{ ...shape, x0: tx(shape.x0), x1: tx(shape.x1), y0: ty(shape.y0), y1: ty(shape.y1), ...transform }];
    }
    return [{ ...shape, points: shape.points.map(([x, y]) => [tx(x), ty(y)] as const), ...transform }];
  });
}

export interface EyePalette {
  ink: Rgb;
  hi: Rgb;
  glow: Rgb;
  halo: Rgb;
  /** 发光眼在浅星上：光晕不画（会糊成一片），芯外描一圈深色 */
  outline: boolean;
}

/**
 * 眼睛配色。custom = null 是「自动」：量眼睛一带的平均亮度 lum，> 0.56 算浅星配深眼，否则配浅色眼；
 * 深星上的星星眼换暖金，发光眼浅星用琥珀芯、深星用暖白芯；高光圆眼 / 独眼的墨在中等亮度以上就用深色（高光要白）。
 * custom 给了颜色：主色 / 芯 / 光晕都用它，高光取它的反差色。
 */
export function eyePalette(lum: number, style: AppIconEyeStyle, custom: Rgb | null): EyePalette {
  const lightPlanet = lum > LIGHT_PLANET_LUM;
  if (custom !== null) {
    const lightInk = lumOf(custom[0], custom[1], custom[2]) > 0.5;
    return { ink: custom, hi: lightInk ? DARK_INK : PURE_WHITE, glow: custom, halo: custom, outline: style === "glow" && lightPlanet };
  }
  let ink: Rgb = lightPlanet ? DARK_INK : LIGHT_INK;
  let hi: Rgb = lightPlanet ? PURE_WHITE : DARK_INK;
  if (style === "glow") return { ink, hi, glow: lightPlanet ? GLOW_AMBER : GLOW_WARM, halo: GLOW_HALO, outline: lightPlanet };
  if (style === "star" && !lightPlanet) ink = STAR_GOLD;
  if ((style === "shiny" || style === "cyclops") && lum > 0.22) {
    ink = DARK_INK;
    hi = PURE_WHITE;
  }
  return { ink, hi, glow: ink, halo: GLOW_HALO, outline: false };
}

/** 描边用的反差色：主色偏深就描浅，偏浅就描深 */
export function contrastInk(ink: Rgb): Rgb {
  return (ink[0] + ink[1] + ink[2]) / 3 < 128 ? LIGHT_INK : DARK_INK;
}

/** 32 px 的手点像素眼：# = 主色，o = 高光，. = 空 */
export const STAMPS32: Readonly<Record<Exclude<AppIconEyeStyle, "none">, readonly string[]>> = {
  capsule: ["#.#", "#.#", "#.#", "..#"],
  dots: ["##.##", "##.##"],
  star: [".....#.", ".#..###", "###..#.", ".#....."],
  smile: [".#..#.", "#.##.#"],
  sleepy: ["#.##.#", ".#..#."],
  glow: ["##.##", "##.##"],
  cyclops: [".##.", "#o##", "####", ".##."],
  shiny: ["o#.o#", "##.##", "##.##"],
  squint: ["##.###"],
};
