/**
 * natureLeaf 的独立几何：长椭圆叶片侧弧、少量大圆齿、有限层级叶脉与叶面透光。
 * 不读 AppIconEyeStyle / 球面法线；叶片不是 planet-white 的材质。
 */
import type { Rgb } from "./graphics.ts";

export type NatureLeafMode = "front" | "back" | "branches";

export interface NatureLeafParams {
  layout: NatureLeafLayout;
  angle: number;
  width: number;
  teeth: number;
  veins: number;
  shade: number;
  cap: number;
  mode: NatureLeafMode;
}

export type LeafPoint = readonly [number, number];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function leafAxis(t: number): number {
  return 0.075 * Math.sin(Math.PI * t) - 0.035 * t;
}

function baseWidth(t: number): number {
  if (t <= 0 || t >= 1) return 0;
  return Math.sin(Math.PI * t) ** 0.72 * (0.25 + 0.045 * t);
}

function toothCenters(side: "left" | "right", count: number): number[] {
  const left = [[0.48], [0.3, 0.66], [0.22, 0.46, 0.72]];
  const right = [[0.55], [0.24, 0.62], [0.18, 0.42, 0.68]];
  return (side === "left" ? left : right)[clamp(Math.round(count), 1, 3) - 1] ?? [0.5];
}

function widthAt(t: number, side: "left" | "right", params: NatureLeafParams): number {
  if (t <= 0 || t >= 1) return 0;
  let teeth = 0;
  for (const center of toothCenters(side, params.teeth)) {
    // 大圆齿，不是密集三角齿轮；两侧错开，避免电路板式规则。
    teeth += 0.065 * Math.exp(-(((t - center) / 0.075) ** 2));
  }
  return (baseWidth(t) + teeth) * params.width;
}

export function natureLeafOutline(params: NatureLeafParams): { left: LeafPoint[]; right: LeafPoint[] } {
  const left: LeafPoint[] = [];
  const right: LeafPoint[] = [];
  for (let i = 0; i <= 96; i += 1) {
    const t = i / 96;
    const axis = leafAxis(t);
    left.push([axis - widthAt(t, "left", params), 0.85 - 1.7 * t]);
    right.push([axis + widthAt(t, "right", params), 0.85 - 1.7 * t]);
  }
  return { left, right: right.reverse() };
}

export function natureLeafContains(x: number, y: number, params: NatureLeafParams): boolean {
  const t = (0.85 - y) / 1.7;
  if (t <= 0 || t >= 1) return false;
  const axis = leafAxis(t);
  return x >= axis - widthAt(t, "left", params) && x <= axis + widthAt(t, "right", params);
}

export function natureLeafVeins(params: NatureLeafParams): { main: LeafPoint[]; branches: LeafPoint[][] } {
  const main: LeafPoint[] = [];
  for (let i = 0; i <= 48; i += 1) {
    const t = 0.02 + (0.94 * i) / 48;
    main.push([leafAxis(t), 0.85 - 1.7 * t]);
  }
  const count = params.mode === "back" ? 0 : params.mode === "front" ? Math.min(1, params.veins) : params.veins;
  const branches: LeafPoint[][] = [];
  for (let index = 0; index < count; index += 1) {
    const from = index === 0 ? 0.3 : 0.46;
    const to = index === 0 ? 0.56 : 0.72;
    const side = index === 0 ? -1 : 1;
    const branch: LeafPoint[] = [];
    for (let i = 0; i <= 20; i += 1) {
      const u = i / 20;
      const t = from + (to - from) * u;
      const edge = index === 0 ? widthAt(t, "left", params) : widthAt(t, "right", params);
      const bend = side * 0.028 * Math.sin(Math.PI * u);
      branch.push([leafAxis(t) + side * edge * u + bend, 0.85 - 1.7 * t]);
    }
    branches.push(branch);
  }
  return { main, branches };
}

export interface LeafShade {
  rgb: Rgb;
  alpha: number;
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** 叶面自己的透光：中轴亮带 + 边缘衰减 + 沿叶身变化，不套球面法线。 */
export function natureLeafShadeAt(x: number, y: number, params: NatureLeafParams): LeafShade {
  const t = clamp((0.85 - y) / 1.7, 0, 1);
  const axis = leafAxis(t);
  const width = Math.max(0.035, baseWidth(t) * params.width);
  const centered = Math.exp((-Math.abs(x - axis) / width) * 1.8);
  const edge = 1 - 0.2 * params.shade * (Math.abs(x - axis) / width) ** 1.4;
  const long = 0.8 + 0.2 * t;
  const central = params.mode === "back" ? 0.86 + 0.14 * centered : params.mode === "branches" ? 0.78 + 0.22 * centered : 0.76 + 0.24 * centered;
  const light = Math.max(0.42, central * edge * long);
  const colorT = clamp(0.28 + 0.42 * centered + 0.18 * t, 0, 1);
  const dark: Rgb = params.mode === "back" ? [24, 105, 66] : [24, 110, 64];
  const bright: Rgb = params.mode === "back" ? [117, 196, 108] : [125, 205, 125];
  const alpha = params.mode === "front" ? 0.68 + 0.24 * centered : params.mode === "branches" ? 0.94 : 1;
  const shaded = mix(dark, bright, colorT);
  return { rgb: [shaded[0] * light, shaded[1] * light, shaded[2] * light], alpha };
}

/** 清透天蓝，不画太阳、星点或白昼光晕。 */
export function natureLeafSkyColor(y: number): Rgb {
  if (y < 0.58) return mix([166, 216, 237], [104, 181, 218], y / 0.58);
  return mix([104, 181, 218], [63, 141, 193], (y - 0.58) / 0.42);
}

/** 组合款只稍加深为黄昏蓝，仍不是 Astra 黑金。 */
export function natureSpiralSkyColor(y: number): Rgb {
  if (y < 0.58) return mix([92, 156, 196], [66, 127, 174], y / 0.58);
  return mix([66, 127, 174], [43, 103, 150], (y - 0.58) / 0.42);
}

export interface NatureSpiralParams {
  scale: number;
  density: number;
}

/** 旋臂焦点跟叶尖走，不另放亮核；单位是底板宽。 */
export function natureSpiralFocus(tip: LeafPoint): LeafPoint {
  return [clamp(tip[0] + 0.03, 0.2, 0.8), clamp(tip[1] - 0.22, 0.16, 0.45)];
}

/** 两条非闭合对数螺旋，外侧只附少量小点；没有数字 6、中心亮核或粒子墙。 */
export function natureSpiralArcs(params: NatureSpiralParams): { paths: LeafPoint[][]; points: LeafPoint[] } {
  const paths: LeafPoint[][] = [];
  const turns = Math.PI * 1.75;
  const start = -2.2;
  for (const offset of [0, Math.PI]) {
    const path: LeafPoint[] = [];
    for (let i = 0; i <= 72; i += 1) {
      const u = i / 72;
      const theta = start + turns * u + offset;
      const radius = 0.015 * Math.exp(0.45 * (start + turns * u)) * params.scale;
      path.push([radius * Math.cos(theta), radius * Math.sin(theta)]);
    }
    paths.push(path);
  }
  const points: LeafPoint[] = [];
  const count = Math.round(8 + params.density * 10);
  const outer = paths[0] ?? [];
  for (let i = 0; i < count; i += 1) {
    const index = Math.min(outer.length - 1, Math.round((0.2 + 0.75 * (i / Math.max(1, count - 1))) * (outer.length - 1)));
    const point = outer[index];
    if (point !== undefined) points.push(point);
  }
  return { paths, points };
}

export type NatureLeafLayout = "whole" | "arc";

/** 巨大叶面的中轴：不是整叶缩放，而是一条横跨下方的长弧。 */
function arcCenter(t: number, params: NatureLeafParams): LeafPoint {
  return [-0.15 + 1.3 * t, 1.35 - params.cap - 0.82 * t + 0.42 * t * t];
}

function arcNormal(t: number): LeafPoint {
  const dx = 1.3;
  const dy = -0.82 + 0.84 * t;
  const length = Math.hypot(dx, dy);
  return [-dy / length, dx / length];
}

function arcWidthAt(t: number, side: "left" | "right", params: NatureLeafParams): number {
  if (t <= 0 || t >= 1) return 0;
  let teeth = 0;
  for (const center of toothCenters(side, params.teeth)) {
    teeth += 0.028 * Math.exp(-(((t - center) / 0.08) ** 2));
  }
  return (0.16 * Math.sin(Math.PI * t) ** 0.55 + teeth) * params.width;
}

export function arcLeafOutline(params: NatureLeafParams): { left: LeafPoint[]; right: LeafPoint[]; midrib: LeafPoint[] } {
  const left: LeafPoint[] = [];
  const right: LeafPoint[] = [];
  const midrib: LeafPoint[] = [];
  for (let i = 0; i <= 96; i += 1) {
    const t = i / 96;
    const [cx, cy] = arcCenter(t, params);
    const [nx, ny] = arcNormal(t);
    midrib.push([cx, cy]);
    left.push([cx - nx * arcWidthAt(t, "left", params), cy - ny * arcWidthAt(t, "left", params)]);
    right.push([cx + nx * arcWidthAt(t, "right", params), cy + ny * arcWidthAt(t, "right", params)]);
  }
  return { left, right: right.reverse(), midrib };
}

function arcProjection(x: number, y: number, params: NatureLeafParams): { t: number; side: number } {
  const t = clamp((x + 0.15) / 1.3, 0, 1);
  const [cx, cy] = arcCenter(t, params);
  const [nx, ny] = arcNormal(t);
  const width = Math.max(0.025, arcWidthAt(t, "left", params));
  return { t, side: ((x - cx) * nx + (y - cy) * ny) / width };
}

export function arcLeafContains(x: number, y: number, params: NatureLeafParams): boolean {
  if (x < -0.15 || x > 1.15) return false;
  return Math.abs(arcProjection(x, y, params).side) <= 1;
}

export function arcLeafVeins(params: NatureLeafParams): { main: LeafPoint[]; branches: LeafPoint[][] } {
  const { midrib } = arcLeafOutline(params);
  const count = params.mode === "back" ? 0 : params.mode === "front" ? Math.min(2, params.veins) : params.veins;
  const branches: LeafPoint[][] = [];
  for (let index = 0; index < count; index += 1) {
    const from = index === 0 ? 0.3 : 0.46;
    const to = index === 0 ? 0.58 : 0.74;
    const side = index === 0 ? -1 : 1;
    const branch: LeafPoint[] = [];
    for (let i = 0; i <= 20; i += 1) {
      const u = i / 20;
      const t = from + (to - from) * u;
      const [cx, cy] = arcCenter(t, params);
      const [nx, ny] = arcNormal(t);
      const width = arcWidthAt(t, index === 0 ? "left" : "right", params);
      branch.push([cx + side * width * u * nx, cy + side * width * u * ny]);
    }
    branches.push(branch);
  }
  return { main: midrib, branches };
}

export function arcLeafShadeAt(x: number, y: number, params: NatureLeafParams): LeafShade {
  const { t, side } = arcProjection(x, y, params);
  const centered = Math.exp(-Math.abs(side) * 1.4);
  const edge = 1 - 0.18 * params.shade * Math.abs(side) ** 1.2;
  const long = 0.82 + 0.18 * t;
  const light = Math.max(0.42, (0.78 + 0.22 * centered) * edge * long);
  const colorT = clamp(0.26 + 0.44 * centered + 0.18 * t, 0, 1);
  const dark: Rgb = params.mode === "back" ? [24, 105, 66] : [32, 118, 72];
  const bright: Rgb = params.mode === "back" ? [117, 196, 108] : [145, 213, 136];
  const shaded = mix(dark, bright, colorT);
  const alpha = params.mode === "front" ? 0.68 + 0.24 * centered : params.mode === "branches" ? 0.94 : 1;
  return { rgb: [shaded[0] * light, shaded[1] * light, shaded[2] * light], alpha };
}

/** arc 的焦点只由可见中轴决定，不再引用可能已出画的叶尖。 */
export function natureArcFocus(params: NatureLeafParams): LeafPoint {
  const [x, y] = arcCenter(0.62, params);
  return [clamp(x + 0.03, 0.2, 0.8), clamp(y - 0.22, 0.16, 0.45)];
}
