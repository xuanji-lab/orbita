/**
 * 「仰望 / 底部球冠」的显式可选布局。这里只有几何、参数与确定性数据，不碰 DOM。
 * 默认 AppIconDesign / renderIcon512 不读它；只有 icon-lab.html 的 IconLab 调用。
 */
import { APP_ICON_EYE_STYLES, type AppIconEyeColor, type AppIconEyeStyle, isAppIconEyeColor } from "../../../../../shared/app-icon.ts";
import { HORIZON_SKY_BOTTOM, HORIZON_SKY_MID, HORIZON_SKY_TOP, type Rgb } from "./graphics.ts";
import type { EyeAdjust } from "./eyes.ts";
import { experimentalPupilX, isExperimentalEyeStyle, type ExperimentalEyeParams, type ExperimentalEyeStyle } from "./lab-eyes.ts";
import type { NatureLeafLayout, NatureLeafMode } from "./nature-leaf.ts";

export type HorizonSubject = "planet" | "natureLeaf" | "leafSpiral";

export type LabEyeStyle = AppIconEyeStyle | ExperimentalEyeStyle;

export type HorizonEyeAdjust = EyeAdjust;

export type HorizonSky = "natural" | "dipper";

export interface HorizonConfig {
  subject: HorizonSubject;
  leafMode: NatureLeafMode;
  leafLayout: NatureLeafLayout;
  leafAngle: number;
  leafWidth: number;
  leafTeeth: number;
  leafVeins: number;
  leafShade: number;
  spiralScale: number;
  spiralDensity: number;
  eye: LabEyeStyle;
  eyeSize: number;
  eyeColor: AppIconEyeColor;
  /** 球冠中央露出高度 / 底板宽 */
  cap: number;
  /** 连续球面明暗强度；0 = 仅保留生产白素球已有明暗 */
  shade: number;
  /** 光照水平方向，负数偏左、正数偏右；与 cap 无关 */
  lightDirection: number;
  sky: HorizonSky;
  seed: number;
  /** 瞳孔在眼睑参照内的垂直位置；不是 eyeY / highlightY */
  pupilY: number;
  lidArc: number;
  lidThickness: number;
  lidY: number;
  socketOpen: number;
  /** 自然主亮星相对双眼中线的水平偏移；实验眼的 pupilX 与它联动 */
  targetX: number;
  adjust: HorizonEyeAdjust;
}

export const HORIZON_RANGES = {
  cap: { min: 0.24, max: 0.36, step: 0.005 },
  shade: { min: 0, max: 1.5, step: 0.05 },
  lightDirection: { min: -70, max: 70, step: 1 },
  eyeSize: { min: 0.6, max: 1.6, step: 0.02 },
  spacing: { min: 0.7, max: 1.5, step: 0.02 },
  aspect: { min: 0.65, max: 1.6, step: 0.02 },
  rotation: { min: -35, max: 35, step: 1 },
  highlight: { min: 0, max: 1.8, step: 0.05 },
  highlightX: { min: -1, max: 1, step: 0.05 },
  highlightY: { min: -1, max: 1, step: 0.05 },
  pupilY: { min: -0.35, max: 0.15, step: 0.01 },
  lidArc: { min: 0.04, max: 0.32, step: 0.01 },
  lidThickness: { min: 0.025, max: 0.1, step: 0.005 },
  lidY: { min: 0.35, max: 0.65, step: 0.01 },
  socketOpen: { min: 0.35, max: 0.85, step: 0.01 },
  targetX: { min: -0.16, max: 0.16, step: 0.01 },
  leafAngle: { min: -40, max: 40, step: 1 },
  leafWidth: { min: 0.75, max: 1.3, step: 0.01 },
  leafTeeth: { min: 1, max: 3, step: 1 },
  leafVeins: { min: 0, max: 2, step: 1 },
  leafShade: { min: 0, max: 1.5, step: 0.05 },
  spiralScale: { min: 0.65, max: 1.35, step: 0.05 },
  spiralDensity: { min: 0, max: 2, step: 0.1 },
} as const;

export const DEFAULT_HORIZON_CONFIG: HorizonConfig = {
  subject: "natureLeaf",
  leafMode: "front",
  leafLayout: "arc",
  leafAngle: 28,
  leafWidth: 1.1,
  leafTeeth: 2,
  leafVeins: 2,
  leafShade: 0.85,
  spiralScale: 1.2,
  spiralDensity: 0.7,
  eye: "lidDot",
  eyeSize: 0.8,
  eyeColor: "auto",
  cap: 0.4,
  shade: 0.95,
  lightDirection: -35,
  sky: "natural",
  seed: 20261212,
  pupilY: -0.18,
  lidArc: 0.12,
  lidThickness: 0.05,
  lidY: 0.38,
  socketOpen: 0.55,
  targetX: 0,
  adjust: { spacing: 1, aspect: 1.05, rotation: 0, highlight: 0.8, highlightX: 0.2, highlightY: -0.2 },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberIn(raw: unknown, fallback: number, min: number, max: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

/** 唯一有效裁切值：主体切换、URL / 存储归一化与 render 几何都从这里取。 */
export function horizonCapOf(config: Pick<HorizonConfig, "subject" | "cap">): number {
  return numberIn(config.cap, DEFAULT_HORIZON_CONFIG.cap, HORIZON_RANGES.cap.min, config.subject === "planet" ? HORIZON_RANGES.cap.max : 0.45);
}

/** 当次切换就归一化，保证 hash / localStorage / 复制配置与画面使用同一份状态。 */
export function horizonSubjectChange(current: HorizonConfig, subject: HorizonSubject): HorizonConfig {
  return normalizeHorizonConfig({ ...current, subject });
}

/** URL / localStorage 的坏值逐字段回默认，不让整枚图标作废。 */
export function normalizeHorizonConfig(raw: unknown): HorizonConfig {
  if (!isRecord(raw)) return DEFAULT_HORIZON_CONFIG;
  const d = DEFAULT_HORIZON_CONFIG;
  const adjust = isRecord(raw["adjust"]) ? raw["adjust"] : {};
  const eye = raw["eye"];
  const sky = raw["sky"];
  const seed = raw["seed"];
  const subject = raw["subject"];
  const leafMode = raw["leafMode"];
  const leafLayout = raw["leafLayout"];
  return {
    subject: subject === "planet" || subject === "natureLeaf" || subject === "leafSpiral" ? subject : d.subject,
    leafLayout: leafLayout === "whole" || leafLayout === "arc" ? leafLayout : d.leafLayout,
    leafMode: leafMode === "front" || leafMode === "back" || leafMode === "branches" ? leafMode : d.leafMode,
    spiralScale: numberIn(raw["spiralScale"], d.spiralScale, HORIZON_RANGES.spiralScale.min, HORIZON_RANGES.spiralScale.max),
    spiralDensity: numberIn(raw["spiralDensity"], d.spiralDensity, HORIZON_RANGES.spiralDensity.min, HORIZON_RANGES.spiralDensity.max),
    leafAngle: numberIn(raw["leafAngle"], d.leafAngle, HORIZON_RANGES.leafAngle.min, HORIZON_RANGES.leafAngle.max),
    leafWidth: numberIn(raw["leafWidth"], d.leafWidth, HORIZON_RANGES.leafWidth.min, HORIZON_RANGES.leafWidth.max),
    leafTeeth: Math.round(numberIn(raw["leafTeeth"], d.leafTeeth, HORIZON_RANGES.leafTeeth.min, HORIZON_RANGES.leafTeeth.max)),
    leafVeins: Math.round(numberIn(raw["leafVeins"], d.leafVeins, HORIZON_RANGES.leafVeins.min, HORIZON_RANGES.leafVeins.max)),
    leafShade: numberIn(raw["leafShade"], d.leafShade, HORIZON_RANGES.leafShade.min, HORIZON_RANGES.leafShade.max),
    eye:
      typeof eye === "string" && ((APP_ICON_EYE_STYLES as readonly string[]).includes(eye) || isExperimentalEyeStyle(eye))
        ? (eye as LabEyeStyle)
        : d.eye,
    eyeSize: numberIn(raw["eyeSize"], d.eyeSize, HORIZON_RANGES.eyeSize.min, HORIZON_RANGES.eyeSize.max),
    eyeColor: isAppIconEyeColor(raw["eyeColor"]) ? raw["eyeColor"] : d.eyeColor,
    cap: horizonCapOf({ cap: typeof raw["cap"] === "number" ? raw["cap"] : d.cap, subject: subject === "planet" ? "planet" : subject === "natureLeaf" || subject === "leafSpiral" ? subject : d.subject }),
    shade: numberIn(raw["shade"], d.shade, HORIZON_RANGES.shade.min, HORIZON_RANGES.shade.max),
    lightDirection: numberIn(raw["lightDirection"], d.lightDirection, HORIZON_RANGES.lightDirection.min, HORIZON_RANGES.lightDirection.max),
    sky: sky === "natural" || sky === "dipper" ? sky : d.sky,
    seed: typeof seed === "number" && Number.isSafeInteger(seed) ? seed : d.seed,
    pupilY: numberIn(raw["pupilY"], d.pupilY, HORIZON_RANGES.pupilY.min, HORIZON_RANGES.pupilY.max),
    lidArc: numberIn(raw["lidArc"], d.lidArc, HORIZON_RANGES.lidArc.min, HORIZON_RANGES.lidArc.max),
    lidThickness: numberIn(raw["lidThickness"], d.lidThickness, HORIZON_RANGES.lidThickness.min, HORIZON_RANGES.lidThickness.max),
    lidY: numberIn(raw["lidY"], d.lidY, HORIZON_RANGES.lidY.min, HORIZON_RANGES.lidY.max),
    socketOpen: numberIn(raw["socketOpen"], d.socketOpen, HORIZON_RANGES.socketOpen.min, HORIZON_RANGES.socketOpen.max),
    targetX: numberIn(raw["targetX"], d.targetX, HORIZON_RANGES.targetX.min, HORIZON_RANGES.targetX.max),
    adjust: {
      spacing: numberIn(adjust["spacing"], d.adjust.spacing, HORIZON_RANGES.spacing.min, HORIZON_RANGES.spacing.max),
      aspect: numberIn(adjust["aspect"], d.adjust.aspect, HORIZON_RANGES.aspect.min, HORIZON_RANGES.aspect.max),
      rotation: numberIn(adjust["rotation"], d.adjust.rotation, HORIZON_RANGES.rotation.min, HORIZON_RANGES.rotation.max),
      highlight: numberIn(adjust["highlight"], d.adjust.highlight, HORIZON_RANGES.highlight.min, HORIZON_RANGES.highlight.max),
      highlightX: numberIn(adjust["highlightX"], d.adjust.highlightX, HORIZON_RANGES.highlightX.min, HORIZON_RANGES.highlightX.max),
      highlightY: numberIn(adjust["highlightY"], d.adjust.highlightY, HORIZON_RANGES.highlightY.min, HORIZON_RANGES.highlightY.max),
    },
  };
}

export interface HorizonGeometry {
  cx: number;
  cy: number;
  r: number;
}

/** 球径固定，球冠高度只决定同一个球被窗口裁到哪里。 */
export function horizonGeometry(capRaw: number, subject: HorizonSubject = "planet"): HorizonGeometry {
  const cap = horizonCapOf({ cap: capRaw, subject });
  const r = 670 / 824;
  return { cx: 0.5, cy: 1 + r - cap, r };
}

export interface HorizonLightVector {
  x: number;
  y: number;
  z: number;
}

/** 光向只由用户方向决定；这里刻意不接收 cap，防止裁切改变光向。 */
export function horizonLightVector(directionRaw: number): HorizonLightVector {
  const direction = numberIn(directionRaw, DEFAULT_HORIZON_CONFIG.lightDirection, HORIZON_RANGES.lightDirection.min, HORIZON_RANGES.lightDirection.max);
  const a = (direction * Math.PI) / 180;
  const x = Math.sin(a) * 0.78;
  const y = -Math.cos(a) * 0.78;
  const z = 0.48;
  const length = Math.hypot(x, y, z);
  return { x: x / length, y: y / length, z: z / length };
}

/** 生产白球采样之后乘的连续明暗：漫反射 + 临边昏暗，不是平面白灰渐变。 */
export function horizonSphereShade(nx: number, ny: number, strengthRaw: number, direction: number, knownLight?: HorizonLightVector): number {
  const strength = numberIn(strengthRaw, DEFAULT_HORIZON_CONFIG.shade, HORIZON_RANGES.shade.min, HORIZON_RANGES.shade.max);
  const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
  const light = knownLight ?? horizonLightVector(direction);
  const diffuse = Math.max(0, nx * light.x + ny * light.y + nz * light.z);
  const shade = 1 - strength * (0.28 * (1 - diffuse) + 0.12 * (1 - nz));
  return Math.min(1.04, Math.max(0.45, shade));
}

function mixRgb(a: Rgb, b: Rgb, tRaw: number): Rgb {
  const t = Math.min(1, Math.max(0, tRaw));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** 藏蓝三段渐变：上暗、近地平线略亮且略偏青蓝。 */
export function horizonSkyColor(y: number): Rgb {
  return y < 0.58 ? mixRgb(HORIZON_SKY_TOP, HORIZON_SKY_MID, y / 0.58) : mixRgb(HORIZON_SKY_MID, HORIZON_SKY_BOTTOM, (y - 0.58) / 0.42);
}

export interface HorizonStar {
  x: number;
  y: number;
  r: number;
  alpha: number;
  cross: boolean;
}

function random01(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function topAt(x: number, geo: HorizonGeometry): number {
  return geo.cy - Math.sqrt(Math.max(0, geo.r * geo.r - (x - geo.cx) ** 2));
}

/** 92 颗自然星：宽的疏密带 + 两片空区，不用均匀噪点。 */
export function naturalHorizonStars(seed: number, cap = DEFAULT_HORIZON_CONFIG.cap, targetX = 0): readonly HorizonStar[] {
  const rng = random01(seed);
  const geo = horizonGeometry(cap);
  const stars: HorizonStar[] = [
    { x: 0.5 + targetX, y: 175 / 824, r: 5.5 / 824, alpha: 0.96, cross: true },
    { x: 150 / 824, y: 120 / 824, r: 3.1 / 824, alpha: 0.8, cross: true },
    { x: 730 / 824, y: 330 / 824, r: 2.8 / 824, alpha: 0.8, cross: true },
    { x: 405 / 824, y: 65 / 824, r: 2.6 / 824, alpha: 0.78, cross: true },
  ];
  let attempts = 0;
  while (stars.length < 92 && attempts < 5000) {
    attempts += 1;
    const x = 38 / 824 + rng() * (748 / 824);
    const y = 42 / 824 + rng() * (483 / 824);
    if (y > topAt(x, geo) - 38 / 824) continue;
    const gx = stars[0]?.x ?? 0.7;
    const gy = stars[0]?.y ?? 0.2;
    if (Math.hypot(x - gx, y - gy) < 68 / 824) continue;
    const voidA = Math.exp(-(((x - 200 / 824) / (145 / 824)) ** 2 + ((y - 250 / 824) / (135 / 824)) ** 2));
    const voidB = Math.exp(-(((x - 630 / 824) / (120 / 824)) ** 2 + ((y - 90 / 824) / (105 / 824)) ** 2));
    const band = 0.5 + 0.5 * Math.sin(x * 824 * 0.011 + y * 824 * 0.008 + 0.6);
    const accept = Math.min(0.88, Math.max(0.1, 0.24 + 0.58 * band - 0.46 * voidA - 0.38 * voidB));
    if (rng() > accept) continue;
    const q = rng();
    const r = q < 0.72 ? 0.65 + rng() * 0.6 : q < 0.95 ? 1.3 + rng() * 0.85 : 2.25 + rng() * 0.9;
    const alpha = q < 0.72 ? 0.28 + rng() * 0.34 : q < 0.95 ? 0.49 + rng() * 0.35 : 0.75 + rng() * 0.18;
    stars.push({ x, y, r: r / 824, alpha, cross: false });
  }
  return stars;
}

/** 北斗：碗四颗、柄三颗；坐标为底板单位。 */
export const BIG_DIPPER_STARS: readonly HorizonStar[] = [
  { x: 180 / 824, y: 180 / 824, r: 7 / 824, alpha: 0.94, cross: true },
  { x: 200 / 824, y: 330 / 824, r: 6.5 / 824, alpha: 0.9, cross: false },
  { x: 390 / 824, y: 330 / 824, r: 6 / 824, alpha: 0.88, cross: false },
  { x: 380 / 824, y: 200 / 824, r: 4.8 / 824, alpha: 0.72, cross: false },
  { x: 490 / 824, y: 220 / 824, r: 6 / 824, alpha: 0.88, cross: false },
  { x: 600 / 824, y: 190 / 824, r: 5.5 / 824, alpha: 0.86, cross: false },
  { x: 720 / 824, y: 110 / 824, r: 7 / 824, alpha: 0.94, cross: true },
];

export const BIG_DIPPER_SEGMENTS: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [3, 4],
  [4, 5],
  [5, 6],
];

export function supportsEyeHighlight(style: string): boolean {
  return style === "dots" || style === "shiny";
}

/** 北斗没有单颗主亮星；旧眼型也没有实验瞳孔，因此这些状态都回 0，禁用控件不留暗效果。 */
export function effectiveTargetX(config: HorizonConfig): number {
  return config.sky === "natural" && config.subject === "planet" && isExperimentalEyeStyle(config.eye) ? config.targetX : 0;
}

/** 只取实验瞳孔真正需要的参数：cap / eyeY 与 highlightY 改动不会影响这份相对几何。 */
export function experimentalParamsOf(config: HorizonConfig): ExperimentalEyeParams {
  return {
    pupilX: experimentalPupilX(effectiveTargetX(config)),
    pupilY: config.pupilY,
    lidArc: config.lidArc,
    lidThickness: config.lidThickness,
    lidY: config.lidY,
    socketOpen: config.socketOpen,
    aspect: config.adjust.aspect,
  };
}
