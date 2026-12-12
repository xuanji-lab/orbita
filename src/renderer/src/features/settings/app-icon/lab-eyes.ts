/**
 * IconLab 专用的两种真仰望眼。不扩展共享 AppIconEyeStyle，生产设置页永远读不到这里。
 * 坐标以单眼基准宽为单位，y 向下；pupilY 为负时瞳孔在眼睑参照内上移。
 */
export const EXPERIMENTAL_EYE_STYLES = ["lidDot", "crescentGaze"] as const;
export type ExperimentalEyeStyle = (typeof EXPERIMENTAL_EYE_STYLES)[number];

export function isExperimentalEyeStyle(value: string): value is ExperimentalEyeStyle {
  return (EXPERIMENTAL_EYE_STYLES as readonly string[]).includes(value);
}

export type LabPoint = readonly [number, number];

export interface ExperimentalEyeParams {
  pupilX: number;
  pupilY: number;
  lidArc: number;
  lidThickness: number;
  lidY: number;
  socketOpen: number;
  aspect: number;
}

export interface ExperimentalEyeGeometry {
  pupil: { cx: number; cy: number; rx: number; ry: number };
  /** 短、开放的下眼睑；不会随 pupilY 整体搬动 */
  lid: { points: LabPoint[]; thickness: number };
  /** 仅下月牙半眼眶有的下方局部眼白 */
  whiteBowl?: LabPoint[];
  /** 只用于裁瞳孔，不描完整白圈 */
  clip?: { cx: number; cy: number; rx: number; ry: number };
}

function lowerArc(rx: number, ry: number, centerY = 0): LabPoint[] {
  const points: LabPoint[] = [];
  for (let i = 0; i <= 40; i += 1) {
    const theta = Math.PI - (Math.PI * i) / 40;
    points.push([rx * Math.cos(theta), centerY + ry * Math.sin(theta)]);
  }
  return points;
}

export function experimentalEyeGeometry(kind: ExperimentalEyeStyle, params: ExperimentalEyeParams): ExperimentalEyeGeometry {
  if (kind === "lidDot") {
    const lid: LabPoint[] = [];
    for (let i = 0; i <= 32; i += 1) {
      const q = (2 * i) / 32 - 1;
      // 中央低、两端高的短 U；长度固定，不跟瞳孔上下移动。
      lid.push([q * 0.38, params.lidY + params.lidArc * (1 - q * q)]);
    }
    return {
      pupil: { cx: params.pupilX, cy: params.pupilY, rx: 0.36, ry: 0.43 * params.aspect },
      lid: { points: lid, thickness: params.lidThickness },
    };
  }
  const clip = { cx: 0, cy: 0, rx: 0.48, ry: params.socketOpen * params.aspect };
  const lower = lowerArc(clip.rx, clip.ry);
  return {
    pupil: { cx: params.pupilX, cy: params.pupilY, rx: 0.4, ry: 0.46 * params.aspect },
    // 只填下半个椭圆，瞳孔盖上去以后露出下月牙；绝不填完整白圈。
    whiteBowl: [...lower, lower[0] ?? [0, 0]],
    lid: { points: lower, thickness: 0.04 },
    clip,
  };
}

/** 保守检查瞳孔是否越出半眼眶；render.ts 对这些像素实际执行 ellipse clip。 */
export function experimentalPupilNeedsClip(geometry: ExperimentalEyeGeometry): boolean {
  const clip = geometry.clip;
  if (clip === undefined) return false;
  const { pupil } = geometry;
  return (
    pupil.cx - pupil.rx < clip.cx - clip.rx ||
    pupil.cx + pupil.rx > clip.cx + clip.rx ||
    pupil.cy - pupil.ry < clip.cy - clip.ry ||
    pupil.cy + pupil.ry > clip.cy + clip.ry
  );
}

/** targetX 是底板内相对中线的偏移；换算成单眼内 pupilX，夹住避免斜出眼眶。 */
export function experimentalPupilX(targetX: number): number {
  return Math.min(0.32, Math.max(-0.32, targetX * 2));
}
