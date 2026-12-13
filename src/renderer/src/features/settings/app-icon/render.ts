/**
 * 应用图标的绘制引擎（canvas）。逐像素移植自原型 diy.html（它和 Python 版 engine.py 逐像素比对过，
 * 512 px 平均绝对差 < 0.6 / 255），外圈三选一与星球大小取自 v2 的 engine2.py。
 *
 * 图层顺序：底板 → 后半段环 → 日冕（滤色）→ 星球 → 环投在球上的影子 → 眼睛 → 前半段环（压在球上的部分
 * 是白色半透明）→ 球上环边的细高光 → 圆角底板蒙版。
 *
 * 坐标：tile 边长 n，tile 单位 = 底板宽；图标里底板占 824/1024，四周各留 100/1024（macOS 图标网格）。
 */
import { planetSizeOf, type AppIconDesign, type AppIconEyeStyle, type AppIconOuter } from "@shared/app-icon";
import mask1024 from "../../../../../../design-system/assets/app-icon/mask-1024.png";
import mask512 from "../../../../../../design-system/assets/app-icon/mask-512.png";
import mask128 from "../../../../../../design-system/assets/app-icon/mask-128.png";
import mask64 from "../../../../../../design-system/assets/app-icon/mask-64.png";
import mask32 from "../../../../../../design-system/assets/app-icon/mask-32.png";
import { contrastInk, eyePalette, eyeShapesAdjusted, STAMPS32, type EyeAdjust, type EyeShape } from "./eyes.ts";
import {
  BASE_DIAMETER,
  BASE_F,
  BOARD,
  BUSY,
  CORONA,
  DARK_INK,
  EYE_POS,
  RING,
  RING_ON_SPHERE,
  RING_ON_SPHERE_K,
  RING_WHITE,
  SH_BIG,
  SHADE,
  SPHERE_CY,
  STAMP_MAX_DIAMETER,
  css,
  hexToRgb,
  lumOf,
  type Rgb,
} from "./graphics.ts";
import {
  BIG_DIPPER_SEGMENTS,
  BIG_DIPPER_STARS,
  DEFAULT_HORIZON_CONFIG,
  effectiveTargetX,
  experimentalParamsOf,
  horizonGeometry,
  horizonCapOf,
  horizonLightVector,
  horizonSkyColor,
  horizonSphereShade,
  naturalHorizonStars,
  normalizeHorizonConfig,
  type HorizonConfig,
  type HorizonStar,
} from "./horizon.ts";
import {
  experimentalEyeGeometry,
  isExperimentalEyeStyle,
  type ExperimentalEyeStyle,
  type LabPoint,
} from "./lab-eyes.ts";
import {
  natureLeafContains,
  natureLeafOutline,
  natureLeafShadeAt,
  natureLeafSkyColor,
  natureLeafVeins,
  natureSpiralArcs,
  natureSpiralFocus,
  natureSpiralSkyColor,
  arcLeafContains,
  arcLeafOutline,
  arcLeafShadeAt,
  arcLeafVeins,
  natureArcFocus,
  type LeafPoint,
  type NatureLeafParams,
} from "./nature-leaf.ts";

// ── 星球 ─────────────────────────────────────────────────────────────

/** 一颗可采样的星球：sample(nx, ny) → RGB，nx / ny 是球面单位坐标（-1..1，y 向下） */
export interface PlanetPixels {
  /** 缓存键（同一张图同一个 id） */
  id: string;
  sample: (nx: number, ny: number) => Rgb;
  /** 眼睛一带的平均亮度与花纹起伏（自动配色与描边用），第一次用时算 */
  stats?: PlanetStats;
}

export interface PlanetStats {
  lum: number;
  sd: number;
}

export interface PlanetSource {
  id: string;
  src: string;
  mode: "sphere" | "texture";
  /** 平面纹理的经度起点（弧度） */
  lon0?: number;
  /** 上下翻转（星系设计面板的 flip：地表风暴落在眼睛下方会被读成嘴） */
  flip?: boolean;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("图片解不出来"));
    image.src = src;
  });
}

function canvas(width: number, height = width): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function ctx(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const g = c.getContext("2d", { willReadFrequently: true });
  if (g === null) throw new Error("canvas 2d 上下文不可用");
  return g;
}

function pixelsOf(image: CanvasImageSource, w: number, h: number, crop?: { x: number; y: number; d: number }): Uint8ClampedArray {
  const c = canvas(w, h);
  const g = ctx(c);
  if (crop === undefined) g.drawImage(image, 0, 0, w, h);
  else g.drawImage(image, crop.x, crop.y, crop.d, crop.d, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}

/** 透明底：按 alpha > 128 的外接框找球；否则取中间的正方形 */
function findSphere(image: HTMLImageElement): { x: number; y: number; d: number } {
  const W = image.naturalWidth;
  const H = image.naturalHeight;
  const sc = Math.min(1, 512 / Math.max(W, H));
  const w = Math.max(1, Math.round(W * sc));
  const h = Math.max(1, Math.round(H * sc));
  const d = pixelsOf(image, w, h);
  let x0 = w;
  let x1 = -1;
  let y0 = h;
  let y1 = -1;
  let opaque = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if ((d[(y * w + x) * 4 + 3] ?? 0) > 128) {
        opaque += 1;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (opaque > 0 && opaque < w * h * 0.97) {
    const cx = (x0 + x1 + 1) / 2 / sc;
    const cy = (y0 + y1 + 1) / 2 / sc;
    const dd = (Math.max(x1 + 1 - x0, y1 + 1 - y0) / sc) * 0.994;
    return { x: cx - dd / 2, y: cy - dd / 2, d: dd };
  }
  const dd = Math.min(W, H);
  return { x: (W - dd) / 2, y: (H - dd) / 2, d: dd };
}

function sphereSampler(image: HTMLImageElement, flip: boolean): PlanetPixels["sample"] {
  const S = 600;
  const px = pixelsOf(image, S, S, findSphere(image));
  return (nx, ny0) => {
    const ny = flip ? -ny0 : ny0;
    const fx = (nx * 0.5 + 0.5) * S - 0.5;
    const fy = (ny * 0.5 + 0.5) * S - 0.5;
    const x0 = Math.max(0, Math.min(S - 2, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(S - 2, Math.floor(fy)));
    const tx = Math.min(1, Math.max(0, fx - x0));
    const ty = Math.min(1, Math.max(0, fy - y0));
    const at = (i: number): number => px[i] ?? 0;
    const o: number[] = [0, 0, 0];
    for (let c = 0; c < 3; c += 1) {
      const i = (y0 * S + x0) * 4 + c;
      o[c] = (at(i) * (1 - tx) + at(i + 4) * tx) * (1 - ty) + (at(i + S * 4) * (1 - tx) + at(i + S * 4 + 4) * tx) * ty;
    }
    return [o[0] ?? 0, o[1] ?? 0, o[2] ?? 0];
  };
}

/** 平面纹理按「赤道 = 环平面」包到球上，加临边昏暗与月牙暗面 */
function textureSampler(image: HTMLImageElement, lon0: number, flip: boolean): PlanetPixels["sample"] {
  const TW = Math.min(image.naturalWidth, 1536);
  const TH = Math.max(2, Math.round((TW * image.naturalHeight) / image.naturalWidth));
  const px = pixelsOf(image, TW, TH);
  const a = (RING.tilt * Math.PI) / 180;
  const b = (RING.rot * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const cb = Math.cos(b);
  const sb = Math.sin(b);
  return (nx, ny0) => {
    const ny = flip ? -ny0 : ny0;
    const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
    const x = nx * cb + ny * sb;
    const y2 = -nx * sb + ny * cb;
    const lat = Math.asin(Math.max(-1, Math.min(1, -y2 * ca + nz * sa)));
    const lon = Math.atan2(y2 * sa + nz * ca, x) + lon0;
    let u = ((lon + Math.PI) / (2 * Math.PI)) % 1;
    if (u < 0) u += 1;
    const v = (Math.PI / 2 - lat) / Math.PI;
    const ix = Math.min(TW - 1, Math.floor(u * TW));
    const iy = Math.min(TH - 1, Math.max(0, Math.floor(v * TH)));
    const i = (iy * TW + ix) * 4;
    const out = (nx - SHADE.dx) ** 2 + (ny0 - SHADE.dy) ** 2 > 1.02 * 1.02; // 月牙暗面（按屏幕方向，不随 flip）
    const k = (0.8 + 0.2 * Math.pow(nz, 0.6)) * (out ? 0.8 : 1);
    return [(px[i] ?? 0) * k, (px[i + 1] ?? 0) * k, (px[i + 2] ?? 0) * k];
  };
}

export async function loadPlanet(source: PlanetSource): Promise<PlanetPixels> {
  const image = await loadImage(source.src);
  const flip = source.flip === true;
  const sample = source.mode === "texture" ? textureSampler(image, source.lon0 ?? 0, flip) : sphereSampler(image, flip);
  return { id: source.id, sample };
}

/** 星球缩略图（圆形，边长 size） */
export function planetThumb(planet: PlanetPixels, size: number): string {
  const c = canvas(size);
  const g = ctx(c);
  const d = g.createImageData(size, size);
  const h = size / 2;
  for (let j = 0; j < size; j += 1) {
    for (let i = 0; i < size; i += 1) {
      const nx = (i + 0.5) / h - 1;
      const ny = (j + 0.5) / h - 1;
      if (nx * nx + ny * ny > 1) continue;
      const rgb = planet.sample(nx, ny);
      const p = (j * size + i) * 4;
      d.data[p] = rgb[0];
      d.data[p + 1] = rgb[1];
      d.data[p + 2] = rgb[2];
      d.data[p + 3] = 255;
    }
  }
  g.putImageData(d, 0, 0);
  return c.toDataURL();
}

/** 眼睛一带的平均亮度 + 高通起伏（与原型 planetStats 一致；与球径无关，按定稿球径算一次缓存） */
export function planetStats(planet: PlanetPixels): PlanetStats {
  if (planet.stats !== undefined) return planet.stats;
  const r0 = BASE_DIAMETER / 2;
  const N = 1648;
  const D = 2 * r0 * N;
  const R = 0.45 * r0 * N;
  const ex = EYE_POS.dx * r0 * N;
  const ey = EYE_POS.dy * r0 * N;
  const k = Math.max(3, Math.floor(0.1 * r0 * N));
  const M = Math.ceil(R + k + 2);
  const sz = 2 * M + 1;
  const L = new Float32Array(sz * sz);
  const inS = new Uint8Array(sz * sz);
  for (let j = 0; j < sz; j += 1) {
    for (let i = 0; i < sz; i += 1) {
      const nx = (ex + i - M) / (D / 2);
      const ny = (ey + j - M) / (D / 2);
      if (nx * nx + ny * ny <= 1) {
        const c = planet.sample(nx, ny);
        L[j * sz + i] = Math.min(1, lumOf(c[0], c[1], c[2]));
        inS[j * sz + i] = 1;
      }
    }
  }
  const box = (a: Float32Array, horiz: boolean): Float32Array => {
    const o = new Float32Array(a.length);
    for (let j = 0; j < sz; j += 1) {
      for (let i = 0; i < sz; i += 1) {
        let s = 0;
        for (let q = Math.max(0, i - k); q <= Math.min(sz - 1, i + k); q += 1) s += horiz ? (a[j * sz + q] ?? 0) : (a[q * sz + j] ?? 0);
        if (horiz) o[j * sz + i] = s / (2 * k + 1);
        else o[i * sz + j] = s / (2 * k + 1);
      }
    }
    return o;
  };
  const Lb = box(box(L, true), false);
  let sum = 0;
  let hp = 0;
  let n = 0;
  for (let j = 0; j < sz; j += 1) {
    for (let i = 0; i < sz; i += 1) {
      const dx = i - M;
      const dy = j - M;
      const id = j * sz + i;
      if (dx * dx + dy * dy <= R * R && inS[id] === 1) {
        sum += L[id] ?? 0;
        hp += Math.abs((L[id] ?? 0) - (Lb[id] ?? 0));
        n += 1;
      }
    }
  }
  const stats = n === 0 ? { lum: 1, sd: 0 } : { lum: sum / n, sd: hp / n };
  planet.stats = stats;
  return stats;
}

// ── 几何 ─────────────────────────────────────────────────────────────

interface Geometry {
  outer: AppIconOuter;
  cx: number;
  cy: number;
  r: number;
  /** 球径（底板宽为 1） */
  D: number;
  /** 投影 / 高光宽度缩放 */
  f: number;
}

function geometryOf(outer: AppIconOuter, D: number): Geometry {
  return { outer, cx: 0.5, cy: SPHERE_CY[outer], r: D / 2, D, f: (BASE_F * D) / BASE_DIAMETER };
}

const smooth = (e0: number, e1: number, x: number): number => {
  const k = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return k * k * (3 - 2 * k);
};

/**
 * 日冕（与原型 v2 一致）：贴球留一道细缝（0.045 r），再一圈实心暖白冕环（0.075 r）——和星环同一种「球—缝—环」构图；
 * 外面的冕流沿星环那条 15° 斜轴最长，没有环也留下「左高右低」的方向。两套画法：
 * - rays（≥ 64 px）：36 道细冕丝，长度随 |cos(与环轴夹角)|⁴ 变，像日全食的日冕；
 * - lobes（32 / 16 px）：细冕丝缩小会糊成一团光，换 6 片长短宽窄不等的冕瓣。
 * X / Y 是相对球心的 tile 坐标。
 */
const CORONA_GAP = 0.045;
const CORONA_BAND = 0.075;
/** 冕丝：[角度（弧度）, 长度（单位 r）, 离环轴的接近度 |cos|]。原型 v2 用固定种子生成，这里照抄数值保证同图 */
const CORONA_RAYS: readonly (readonly [number, number, number])[] = [
  [0.27431, 0.47475, 0.99992],
  [0.4639, 0.41441, 0.97965],
  [0.59088, 0.40637, 0.94634],
  [0.73592, 0.34409, 0.88969],
  [0.98964, 0.21905, 0.74661],
  [1.11477, 0.16756, 0.65775],
  [1.28448, 0.13732, 0.52108],
  [1.48398, 0.1223, 0.34159],
  [1.70761, 0.12972, 0.12466],
  [1.84481, 0.13945, 0.01222],
  [1.97866, 0.09816, 0.14554],
  [2.19292, 0.09745, 0.35257],
  [2.30976, 0.13087, 0.45926],
  [2.52735, 0.19297, 0.6402],
  [2.71818, 0.23791, 0.77429],
  [2.87948, 0.29349, 0.86587],
  [3.00551, 0.34519, 0.92188],
  [3.24806, 0.42395, 0.98796],
  [3.39035, 0.43007, 0.99991],
  [3.61093, 0.40947, 0.97854],
  [3.72922, 0.40791, 0.94739],
  [3.92797, 0.32318, 0.86554],
  [4.1155, 0.23873, 0.75699],
  [4.23521, 0.18703, 0.67354],
  [4.45137, 0.1547, 0.49933],
  [4.61125, 0.12531, 0.35502],
  [4.75558, 0.11013, 0.21687],
  [4.95649, 0.09751, 0.0177],
  [5.18036, 0.10957, 0.20471],
  [5.37113, 0.12709, 0.3866],
  [5.50829, 0.14473, 0.50907],
  [5.68997, 0.16058, 0.6562],
  [5.84088, 0.21673, 0.76219],
  [6.01164, 0.28178, 0.86111],
  [6.2427, 0.38316, 0.95466],
  [6.38763, 0.42853, 0.98765],
];
/** 冕瓣：[相对环轴的角度（度）, 长度, 根部宽, 不透明度] */
const CORONA_LOBES: readonly (readonly [number, number, number, number])[] = [
  [0, 0.5, 0.62, 0.92],
  [180, 0.5, 0.62, 0.92],
  [-62, 0.26, 0.4, 0.7],
  [-120, 0.21, 0.34, 0.62],
  [116, 0.24, 0.38, 0.66],
  [62, 0.18, 0.32, 0.58],
];
const RAY_DIRS = CORONA_RAYS.map(([ang, L, ax]) => ({ ex: Math.cos(ang), ey: Math.sin(ang), L, w: 0.55 + 0.35 * ax }));
const LOBE_DIRS = CORONA_LOBES.map(([deg, L, Wd, k]) => {
  const a = ((RING.rot + deg) * Math.PI) / 180;
  return { ex: Math.cos(a), ey: Math.sin(a), L, Wd, k };
});

type CoronaStyle = "rays" | "lobes";

function coronaAlpha(X: number, Y: number, r: number, style: CoronaStyle): number {
  const d = Math.hypot(X, Y) / r - 1;
  if (d < 0) return 0;
  const e = 0.012;
  const band = smooth(CORONA_GAP - e, CORONA_GAP + e, d) * (1 - smooth(CORONA_GAP + CORONA_BAND - e, CORONA_GAP + CORONA_BAND + e, d)) * 0.96;
  const outD = Math.max(0, d - CORONA_GAP - CORONA_BAND);
  let x = 0;
  let halo = 0;
  if (style === "rays") {
    halo = d > CORONA_GAP ? 0.2 * Math.exp(-outD / 0.12) : 0;
    if (d < 0.75) {
      for (const q of RAY_DIRS) {
        const u = (X * q.ex + Y * q.ey) / r - (1 + CORONA_GAP + CORONA_BAND * 0.5);
        if (u <= 0 || u >= q.L) continue;
        const v = Math.abs(-X * q.ey + Y * q.ex) / r;
        const t = u / q.L;
        const hw = 0.035 * (1 - t) + 0.006;
        const a = (1 - smooth(-0.012, 0.012, v - hw)) * Math.pow(1 - t, 0.9) * q.w;
        if (a > x) x = a;
      }
    }
  } else {
    halo = d > CORONA_GAP ? 0.22 * Math.exp(-outD / 0.14) : 0;
    if (d > CORONA_GAP + CORONA_BAND * 0.5 && d < 0.75) {
      for (const q of LOBE_DIRS) {
        const u = (X * q.ex + Y * q.ey) / r - (1 + CORONA_GAP);
        if (u <= -0.2 || u > q.L) continue;
        const v = Math.abs(-X * q.ey + Y * q.ex) / r;
        const t = Math.min(1, Math.max(0, u / q.L));
        const hw = (q.Wd / 2) * Math.sqrt(Math.max(0, 1 - t * t));
        const a = q.k * (1 - smooth(-0.035, 0.035, v - hw)) * (1 - 0.6 * t);
        if (a > x) x = a;
      }
    }
  }
  return Math.min(1, Math.max(0, 1 - (1 - band) * (1 - halo) * (1 - x)));
}

// ── 滤波 ─────────────────────────────────────────────────────────────

/** 三次盒式模糊 ≈ 高斯 */
function blur(src: Float32Array, n: number, sigma: number): Float32Array {
  if (sigma < 0.5) return src;
  let a: Float32Array<ArrayBufferLike> = src;
  let b: Float32Array<ArrayBufferLike> = new Float32Array(src.length);
  const r = Math.max(1, Math.round(Math.sqrt((12 * sigma * sigma) / 3 + 1) / 2 - 0.5));
  for (let pass = 0; pass < 3; pass += 1) {
    for (const horiz of [true, false]) {
      for (let j = 0; j < n; j += 1) {
        const at = (i: number): number => (horiz ? (a[j * n + i] ?? 0) : (a[i * n + j] ?? 0));
        let acc = 0;
        for (let i = -r; i <= r; i += 1) acc += at(Math.min(n - 1, Math.max(0, i)));
        for (let i = 0; i < n; i += 1) {
          if (horiz) b[j * n + i] = acc / (2 * r + 1);
          else b[i * n + j] = acc / (2 * r + 1);
          acc += at(Math.min(n - 1, i + r + 1)) - at(Math.max(0, i - r));
        }
      }
      const t = a;
      a = b;
      b = t;
    }
  }
  return a;
}

/** 方形腐蚀（PIL MinFilter） */
function minFilter(src: Float32Array, n: number, k: number): Float32Array {
  const r = k >> 1;
  const t = new Float32Array(src.length);
  const o = new Float32Array(src.length);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      let m = 1;
      for (let i = Math.max(0, x - r); i <= Math.min(n - 1, x + r); i += 1) m = Math.min(m, src[y * n + i] ?? 0);
      t[y * n + x] = m;
    }
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      let m = 1;
      for (let j = Math.max(0, y - r); j <= Math.min(n - 1, y + r); j += 1) m = Math.min(m, t[j * n + x] ?? 0);
      o[y * n + x] = m;
    }
  }
  return o;
}

/** 32 px：屏幕等宽的环（沿中线椭圆描边） */
function strokeRingMask(n: number, w: number, geo: Geometry): Float32Array {
  const c = canvas(n);
  const g = ctx(c);
  const a = (RING.tilt * Math.PI) / 180;
  const b = (RING.rot * Math.PI) / 180;
  const rm = (RING.Ri + RING.Ro) / 2;
  g.beginPath();
  for (let i = 0; i <= 800; i += 1) {
    const t = (2 * Math.PI * i) / 800;
    const x = rm * Math.cos(t);
    const y2 = rm * Math.sin(t) * Math.sin(a);
    const X = geo.cx + x * Math.cos(b) - y2 * Math.sin(b);
    const Y = geo.cy + x * Math.sin(b) + y2 * Math.cos(b);
    if (i === 0) g.moveTo(X * n, Y * n);
    else g.lineTo(X * n, Y * n);
  }
  g.closePath();
  g.lineWidth = w * n;
  g.strokeStyle = css(RING_WHITE);
  g.stroke();
  const d = g.getImageData(0, 0, n, n).data;
  const M = new Float32Array(n * n);
  for (let i = 0; i < n * n; i += 1) M[i] = (d[i * 4 + 3] ?? 0) > 127 ? 1 : 0;
  return M;
}

// ── 眼睛 ─────────────────────────────────────────────────────────────

function pathShape(g: CanvasRenderingContext2D, sh: EyeShape, P: (x: number, y: number) => [number, number], D: number): void {
  g.beginPath();
  if (sh.kind === "ell") {
    const [x, y] = P(sh.cx, sh.cy);
    g.ellipse(x, y, sh.rx * D, sh.ry * D, 0, 0, 2 * Math.PI);
  } else if (sh.kind === "rrect") {
    const [x0, y0] = P(sh.x0, sh.y0);
    const [x1, y1] = P(sh.x1, sh.y1);
    g.roundRect(x0, y0, x1 - x0, y1 - y0, sh.radius * D);
  } else if (sh.kind === "poly" || sh.kind === "stroke") {
    sh.points.forEach((p, i) => {
      const [x, y] = P(p[0], p[1]);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    });
    if (sh.kind === "poly") g.closePath();
  }
}

/**
 * 在画布上画眼睛。(ex, ey) 是眼睛中心的像素坐标，D 是球径（像素）。
 * stats 给眼睛一带的亮度（自动配色）与起伏（花纹复杂就描一圈反差色）。
 */
export function drawEyesAt(
  g: CanvasRenderingContext2D,
  ex: number,
  ey: number,
  D: number,
  style: AppIconEyeStyle,
  size: number,
  stats: PlanetStats,
  custom: Rgb | null,
  adjust?: EyeAdjust,
): void {
  const shapes = eyeShapesAdjusted(style, size, adjust);
  if (shapes.length === 0) return;
  const P = (x: number, y: number): [number, number] => [ex + x * D, ey + y * D];
  const pal = eyePalette(stats.lum, style, custom);
  const paint = (sh: EyeShape, color: Rgb, extra = 0): void => {
    g.save();
    if (sh.rotation !== undefined && sh.rotation !== 0) {
      const [px, py] = P(sh.pivotX ?? 0, sh.pivotY ?? 0);
      g.translate(px, py);
      g.rotate(sh.rotation);
      g.translate(-px, -py);
    }
    pathShape(g, sh, P, D);
    if (sh.kind === "stroke") {
      g.strokeStyle = css(color);
      g.lineCap = "round";
      g.lineJoin = "round";
      g.lineWidth = sh.width * D + extra;
      g.stroke();
    } else {
      g.fillStyle = css(color);
      g.fill();
      if (extra > 0) {
        g.strokeStyle = css(color);
        g.lineWidth = extra;
        g.lineJoin = "round";
        g.stroke();
      }
    }
    g.restore();
  };
  const ink = shapes.filter((s) => s.role === "ink");
  if (stats.sd > BUSY && ink.length > 0) {
    // 花纹复杂：主色外面描一圈反差色
    const k = 0.045 * D;
    g.save();
    g.globalAlpha = 0.92;
    g.filter = `blur(${k / 6}px)`;
    for (const s of ink) paint(s, contrastInk(pal.ink), k);
    g.restore();
  }
  for (const s of shapes) {
    if (s.kind !== "halo" || pal.outline) continue;
    const [x, y] = P(s.cx, s.cy);
    const R = s.r * D;
    g.save();
    g.globalCompositeOperation = "screen";
    g.globalAlpha = 0.85;
    g.filter = `blur(${0.05 * D}px)`;
    g.fillStyle = css(pal.halo);
    g.beginPath();
    g.ellipse(x, y, R * 0.55, R * 0.6, 0, 0, 2 * Math.PI);
    g.fill();
    g.restore();
  }
  for (const s of shapes) {
    if (s.role !== "glow") continue;
    if (pal.outline) paint(s, DARK_INK, 0.022 * D);
    paint(s, pal.glow);
  }
  for (const s of ink) paint(s, pal.ink);
  for (const s of shapes) if (s.role === "hi") paint(s, pal.hi);
}

// ── 合成 ─────────────────────────────────────────────────────────────

export interface IconParams {
  planet: PlanetPixels;
  outer: AppIconOuter;
  /** 球径（底板宽为 1），已按外圈夹过 */
  diameter: number;
  eye: AppIconEyeStyle;
  eyeSize: number;
  /** null = 自动 */
  eyeColor: Rgb | null;
  /** 内置日冕恒星：环投在自发光的球上要淡一些 */
  selfLit: boolean;
}

export function iconParamsOf(design: AppIconDesign, planet: PlanetPixels): IconParams {
  return {
    planet,
    outer: design.outer,
    diameter: planetSizeOf(design),
    eye: design.eye,
    eyeSize: design.eyeSize,
    eyeColor: design.eyeColor === "auto" ? null : hexToRgb(design.eyeColor),
    selfLit: design.planet.kind === "builtin" && design.planet.id === "star",
  };
}

interface TileOptions {
  sh: { dx: number; dy: number; k: number; blur: number };
  edge: boolean;
  eyeScale: number;
  /** 32 px 的版本：屏幕等宽环、眼睛按点阵后补（或大球用矢量眼加粗） */
  small32: boolean;
  coronaK: number;
}

function renderTile(p: IconParams, n: number, o: TileOptions): { canvas: HTMLCanvasElement; stats: PlanetStats; stampEyes: boolean } {
  const geo = geometryOf(p.outer, p.diameter);
  const ring = p.outer === "ring";
  const out = new Float32Array(n * n * 3);
  const a = (RING.tilt * Math.PI) / 180;
  const b = (RING.rot * Math.PI) / 180;
  const sa = Math.sin(a);
  const cb = Math.cos(b);
  const sb = Math.sin(b);
  const { r } = geo;
  const A = new Float32Array(n * n);
  const Sx = new Float32Array(n * n);
  const front = new Uint8Array(n * n);
  const sph = new Uint8Array(n * n);
  const small = ring && o.small32 ? strokeRingMask(n, 0.075, geo) : null;
  const rm = (RING.Ri + RING.Ro) / 2;
  for (let j = 0; j < n; j += 1) {
    for (let i = 0; i < n; i += 1) {
      const X = (i + 0.5) / n - geo.cx;
      const Y = (j + 0.5) / n - geo.cy;
      const id = j * n + i;
      sph[id] = X * X + Y * Y <= r * r ? 1 : 0;
      if (!ring) continue;
      const x = X * cb + Y * sb;
      const y2 = -X * sb + Y * cb;
      const z = y2 / sa;
      const rho = Math.hypot(x, z);
      front[id] = z > 0 ? 1 : 0;
      const side = rho > 0 ? z / rho : 0;
      if (small !== null) {
        if (small[id] === 1) A[id] = (rho < rm ? 0.96 : 0.5) * (0.52 + 0.48 * smooth(-0.3, 0.3, side));
        continue;
      }
      const u = (rho - RING.Ri) / (RING.Ro - RING.Ri);
      if (u >= 0 && u <= 1) {
        const f = 0.5 + 0.5 * smooth(-0.3, 0.3, side);
        A[id] = (u < 0.56 ? 0.96 : u >= 0.69 ? 0.52 : 0) * f;
        Sx[id] = f;
      }
    }
  }
  if (small !== null) Sx.set(A);
  // 1 底板 + 后半段环
  for (let i = 0; i < n * n; i += 1) {
    const ab = front[i] === 1 ? 0 : (A[i] ?? 0);
    for (let c = 0; c < 3; c += 1) out[i * 3 + c] = (BOARD[c] ?? 0) * (1 - ab) + (RING_WHITE[c] ?? 0) * ab;
  }
  // 2 日冕（滤色）
  if (p.outer === "corona") {
    for (let j = 0; j < n; j += 1) {
      for (let i = 0; i < n; i += 1) {
        const id = j * n + i;
        if (sph[id] === 1) continue;
        const al = Math.min(1, coronaAlpha((i + 0.5) / n - geo.cx, (j + 0.5) / n - geo.cy, r, o.small32 ? "lobes" : "rays") * o.coronaK);
        if (al <= 0) continue;
        for (let c = 0; c < 3; c += 1) out[id * 3 + c] = 255 - (255 - (out[id * 3 + c] ?? 0)) * (1 - (al * (CORONA[c] ?? 0)) / 255);
      }
    }
  }
  // 3 星球
  for (let j = 0; j < n; j += 1) {
    for (let i = 0; i < n; i += 1) {
      const id = j * n + i;
      if (sph[id] !== 1) continue;
      const c = p.planet.sample(((i + 0.5) / n - geo.cx) / r, ((j + 0.5) / n - geo.cy) / r);
      out[id * 3] = c[0];
      out[id * 3 + 1] = c[1];
      out[id * 3 + 2] = c[2];
    }
  }
  // 4 环投影（只落在球上）
  if (ring) {
    let mx = 0;
    const Sf = new Float32Array(n * n);
    for (let i = 0; i < n * n; i += 1) {
      Sf[i] = (Sx[i] ?? 0) * (front[i] ?? 0);
      if ((Sf[i] ?? 0) > mx) mx = Sf[i] ?? 0;
    }
    if (mx > 0) {
      const ox = Math.round(o.sh.dx * n);
      const oy = Math.round(o.sh.dy * n);
      const shifted = new Float32Array(n * n);
      for (let j = 0; j < n; j += 1) {
        for (let i = 0; i < n; i += 1) {
          const si = i - ox;
          const sj = j - oy;
          if (si >= 0 && sj >= 0 && si < n && sj < n) shifted[j * n + i] = (Sf[sj * n + si] ?? 0) / mx;
        }
      }
      const bl = blur(shifted, n, o.sh.blur * n);
      const k = p.selfLit ? 0.9 : o.sh.k;
      for (let i = 0; i < n * n; i += 1) {
        if (sph[i] !== 1) continue;
        const m = 1 - (1 - k) * (bl[i] ?? 0);
        out[i * 3] = (out[i * 3] ?? 0) * m;
        out[i * 3 + 1] = (out[i * 3 + 1] ?? 0) * m;
        out[i * 3 + 2] = (out[i * 3 + 2] ?? 0) * m;
      }
    }
  }
  // 5 眼睛（2D 画布）
  const cv = canvas(n);
  const g = ctx(cv);
  const im = g.createImageData(n, n);
  for (let i = 0; i < n * n; i += 1) {
    im.data[i * 4] = out[i * 3] ?? 0;
    im.data[i * 4 + 1] = out[i * 3 + 1] ?? 0;
    im.data[i * 4 + 2] = out[i * 3 + 2] ?? 0;
    im.data[i * 4 + 3] = 255;
  }
  g.putImageData(im, 0, 0);
  const stats = planetStats(p.planet);
  // 32 px：球不大时眼睛按手点点阵后补；大球的点阵没调过，用矢量眼放大一档缩下来
  const stampEyes = o.small32 && p.diameter <= STAMP_MAX_DIAMETER;
  if (p.eye !== "none" && !stampEyes) {
    g.save();
    g.beginPath();
    g.arc(geo.cx * n, geo.cy * n, r * n, 0, 2 * Math.PI);
    g.clip();
    const boost = o.small32 ? 1.35 : o.eyeScale;
    drawEyesAt(g, (geo.cx + EYE_POS.dx * r) * n, (geo.cy + EYE_POS.dy * r) * n, 2 * r * n, p.eye, p.eyeSize * boost, stats, p.eyeColor);
    g.restore();
  }
  if (!ring) return { canvas: cv, stats, stampEyes };
  const d = g.getImageData(0, 0, n, n);
  const px = d.data;
  // 6 前半段：球上白色半透明，深底上白
  const kon = o.small32 ? 1 : RING_ON_SPHERE_K;
  for (let i = 0; i < n * n; i += 1) {
    const af = (A[i] ?? 0) * (front[i] ?? 0);
    if (af === 0) continue;
    const q = i * 4;
    if (sph[i] === 1) {
      const on = af * kon;
      for (let c = 0; c < 3; c += 1) px[q + c] = (px[q + c] ?? 0) * (1 - on) + (RING_ON_SPHERE[c] ?? 0) * on;
    } else {
      for (let c = 0; c < 3; c += 1) px[q + c] = (px[q + c] ?? 0) * (1 - af) + (RING_WHITE[c] ?? 0) * af;
    }
  }
  // 7 球上环边高光
  if (o.edge) {
    const kk = Math.max(5, Math.floor((9 * geo.f * n) / 2472)) | 1;
    const M = new Float32Array(n * n);
    for (let i = 0; i < n * n; i += 1) M[i] = (A[i] ?? 0) * (front[i] ?? 0) > 0.25 ? 1 : 0;
    const er = minFilter(M, n, kk);
    const e0 = new Float32Array(n * n);
    for (let i = 0; i < n * n; i += 1) e0[i] = (M[i] ?? 0) - (er[i] ?? 0);
    const e = blur(e0, n, kk / 4);
    for (let i = 0; i < n * n; i += 1) {
      if (sph[i] !== 1 || (e[i] ?? 0) <= 0) continue;
      const al = Math.min(1, e[i] ?? 0) * 0.9;
      const q = i * 4;
      for (let c = 0; c < 3; c += 1) px[q + c] = (px[q + c] ?? 0) * (1 - al) + 255 * al;
    }
  }
  g.putImageData(d, 0, 0);
  return { canvas: cv, stats, stampEyes };
}

// ── 圆角底板蒙版与出图 ─────────────────────────────────────────────────

const MASK_URLS: Readonly<Record<number, string>> = { 1024: mask1024, 512: mask512, 128: mask128, 64: mask64, 32: mask32 };
let masks: Promise<Map<number, HTMLImageElement>> | null = null;

/** 底板圆角蒙版（macOS 图标网格的连续曲率圆角，各档手调过） */
export function loadMasks(): Promise<Map<number, HTMLImageElement>> {
  masks ??= Promise.all(Object.entries(MASK_URLS).map(async ([px, url]) => [Number(px), await loadImage(url)] as const)).then(
    (entries) => new Map(entries),
  );
  return masks;
}

function downscale(src: HTMLCanvasElement, w: number): HTMLCanvasElement {
  let c = src;
  while (c.width / 2 >= w * 1.0001 && c.width > w * 2) {
    const t = canvas(Math.ceil(c.width / 2));
    const g = ctx(t);
    g.imageSmoothingQuality = "high";
    g.drawImage(c, 0, 0, t.width, t.height);
    c = t;
  }
  return c;
}

/** tile → px 图标：底板铺满四周留白，再套圆角蒙版 */
function toIcon(tile: HTMLCanvasElement, px: number, maskSet: Map<number, HTMLImageElement>, target?: HTMLCanvasElement): HTMLCanvasElement {
  const big = canvas(Math.round((tile.width * 1024) / 824));
  const g = ctx(big);
  g.fillStyle = css(BOARD);
  g.fillRect(0, 0, big.width, big.height);
  const off = Math.round((big.width * 100) / 1024);
  g.drawImage(tile, off, off);
  const sm = downscale(big, px);
  const c = target ?? canvas(px);
  c.width = px;
  c.height = px;
  const h = ctx(c);
  h.clearRect(0, 0, px, px);
  h.imageSmoothingQuality = "high";
  h.drawImage(sm, 0, 0, px, px);
  const mask = maskSet.get(px) ?? maskSet.get(1024);
  if (mask !== undefined) {
    h.globalCompositeOperation = "destination-in";
    h.drawImage(mask, 0, 0, px, px);
    h.globalCompositeOperation = "source-over";
  }
  return c;
}

/** 32 px 手点像素眼 */
function stamp32(c: HTMLCanvasElement, stats: PlanetStats, p: IconParams): void {
  if (p.eye === "none") return;
  const g = ctx(c);
  const d = g.getImageData(0, 0, 32, 32);
  const pal = eyePalette(stats.lum, p.eye, p.eyeColor);
  const geo = geometryOf(p.outer, p.diameter);
  const tx = (u: number): number => ((100 + u * 824) / 1024) * 32;
  const ex = tx(geo.cx + (-0.3 + (p.eye === "cyclops" ? 0.25 : 0)) * geo.r);
  const ey = tx(geo.cy + EYE_POS.dy * geo.r);
  const S = STAMPS32[p.eye];
  const h = S.length;
  const w = Math.max(...S.map((row) => row.length));
  const x0 = Math.round(ex - w / 2);
  const y0 = Math.round(ey - h / 2);
  const ink = p.eye === "glow" ? pal.glow : pal.ink;
  const set = (x: number, y: number, col: Rgb, al = 1): void => {
    if (x < 0 || y < 0 || x > 31 || y > 31) return;
    const q = (y * 32 + x) * 4;
    for (let k = 0; k < 3; k += 1) d.data[q + k] = (d.data[q + k] ?? 0) * (1 - al) + (col[k] ?? 0) * al;
  };
  if (stats.sd > BUSY) {
    const oc = contrastInk(ink);
    S.forEach((row, j) => {
      [...row].forEach((ch, i) => {
        if (ch === ".") return;
        for (let dj = -1; dj <= 1; dj += 1) for (let di = -1; di <= 1; di += 1) set(x0 + i + di, y0 + j + dj, oc, 0.75);
      });
    });
  }
  S.forEach((row, j) => {
    [...row].forEach((ch, i) => {
      if (ch === "#") set(x0 + i, y0 + j, ink);
      else if (ch === "o") set(x0 + i, y0 + j, pal.hi);
    });
  });
  g.putImageData(d, 0, 0);
}

function bigShadow(f: number): TileOptions["sh"] {
  return { dx: SH_BIG.dx * f, dy: SH_BIG.dy * f, k: SH_BIG.k, blur: SH_BIG.blur * f };
}

/** 512 大图（也是交给 Dock 的那张） */
export async function renderIcon512(p: IconParams, target?: HTMLCanvasElement): Promise<HTMLCanvasElement> {
  const maskSet = await loadMasks();
  const f = geometryOf(p.outer, p.diameter).f;
  const tile = renderTile(p, 824, { sh: bigShadow(f), edge: true, eyeScale: 1, small32: false, coronaK: 1 });
  return toIcon(tile.canvas, 512, maskSet, target);
}

/**
 * 小尺寸预览：128 / 64 按原型加大眼睛、减淡投影、日冕加重一档；32 用屏幕等宽环 + 手点像素眼。
 * 这些手调只在预览里：Dock / 任务栏拿到的是 512 那张，由系统自己缩。
 */
export async function renderSmallIcons(p: IconParams): Promise<Record<128 | 64 | 32, HTMLCanvasElement>> {
  const maskSet = await loadMasks();
  const f = geometryOf(p.outer, p.diameter).f;
  const t128 = renderTile(p, 412, { sh: { ...bigShadow(f), k: 0.72 }, edge: true, eyeScale: 1.12, small32: false, coronaK: 1.1 });
  const t64 = renderTile(p, 412, { sh: { dx: SH_BIG.dx * f, dy: 0.05 * f, k: 0.64, blur: 0.006 * f }, edge: true, eyeScale: 1.3, small32: false, coronaK: 1.25 });
  const t32 = renderTile(p, 412, { sh: { dx: 0.01, dy: 0.045, k: 0.56, blur: 0 }, edge: false, eyeScale: 1, small32: true, coronaK: 1.15 });
  const i32 = toIcon(t32.canvas, 32, maskSet);
  if (t32.stampEyes) stamp32(i32, t32.stats, p);
  return { 128: toIcon(t128.canvas, 128, maskSet), 64: toIcon(t64.canvas, 64, maskSet), 32: i32 };
}

/** 仰望布局的四角星；只画图形资产，不是 UI 图标。 */
function horizonStarPath(g: CanvasRenderingContext2D, star: HorizonStar, n: number): void {
  const cx = star.x * n;
  const cy = star.y * n;
  const r = star.r * n;
  g.beginPath();
  for (let i = 0; i < 96; i += 1) {
    const t = (2 * Math.PI * i) / 96;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const power = 2 / 0.55;
    const x = r * Math.sign(c) * Math.abs(c) ** power;
    const y = r * 1.15 * Math.sign(s) * Math.abs(s) ** power;
    if (i === 0) g.moveTo(cx + x, cy + y);
    else g.lineTo(cx + x, cy + y);
  }
  g.closePath();
  g.fill();
}

function paintHorizonStars(g: CanvasRenderingContext2D, n: number, config: HorizonConfig): void {
  g.save();
  g.fillStyle = css(RING_WHITE);
  if (config.sky === "dipper") {
    g.strokeStyle = css(RING_WHITE);
    g.globalAlpha = 0.13;
    g.lineWidth = Math.max(1, n * 0.0014);
    for (const [a, b] of BIG_DIPPER_SEGMENTS) {
      const from = BIG_DIPPER_STARS[a];
      const to = BIG_DIPPER_STARS[b];
      if (from === undefined || to === undefined) continue;
      g.beginPath();
      g.moveTo(from.x * n, from.y * n);
      g.lineTo(to.x * n, to.y * n);
      g.stroke();
    }
  }
  const stars = config.sky === "natural" ? naturalHorizonStars(config.seed, config.cap, effectiveTargetX(config)) : BIG_DIPPER_STARS;
  for (const star of stars) {
    g.globalAlpha = star.alpha;
    if (star.cross) horizonStarPath(g, star, n);
    else {
      g.beginPath();
      g.arc(star.x * n, star.y * n, Math.max(0.45, star.r * n), 0, Math.PI * 2);
      g.fill();
    }
  }
  g.restore();
}

function labPointPath(g: CanvasRenderingContext2D, points: readonly LabPoint[], unit: number): void {
  g.beginPath();
  points.forEach(([x, y], index) => {
    if (index === 0) g.moveTo(x * unit, y * unit);
    else g.lineTo(x * unit, y * unit);
  });
}

function drawExperimentalPair(
  g: CanvasRenderingContext2D,
  config: HorizonConfig,
  ink: Rgb,
  centerX: number,
  centerY: number,
  eyeUnit: number,
  centerGap: number,
): void {
  if (!isExperimentalEyeStyle(config.eye)) return;
  const params = experimentalParamsOf(config);
  const geometry = experimentalEyeGeometry(config.eye, params);
  for (const side of [-1, 1]) {
    g.save();
    g.translate(centerX + side * centerGap, centerY);
    g.rotate((config.adjust.rotation * Math.PI) / 180);
    if (geometry.whiteBowl !== undefined) {
      labPointPath(g, geometry.whiteBowl, eyeUnit);
      g.closePath();
      g.fillStyle = css(RING_WHITE);
      g.fill();
    }
    g.fillStyle = css(ink);
    if (geometry.clip !== undefined) {
      g.save();
      g.beginPath();
      g.ellipse(geometry.clip.cx * eyeUnit, geometry.clip.cy * eyeUnit, geometry.clip.rx * eyeUnit, geometry.clip.ry * eyeUnit, 0, 0, Math.PI * 2);
      g.clip();
    }
    g.beginPath();
    g.ellipse(geometry.pupil.cx * eyeUnit, geometry.pupil.cy * eyeUnit, geometry.pupil.rx * eyeUnit, geometry.pupil.ry * eyeUnit, 0, 0, Math.PI * 2);
    g.fill();
    if (geometry.clip !== undefined) g.restore();
    labPointPath(g, geometry.lid.points, eyeUnit);
    g.strokeStyle = css(ink);
    g.lineWidth = Math.max(1, geometry.lid.thickness * eyeUnit);
    g.lineCap = "round";
    g.lineJoin = "round";
    g.stroke();
    g.restore();
  }
}

/** 新实验眼的选择格也由同一几何生成，不是两张手写静态缩略图。 */
export function experimentalEyeSwatch(kind: ExperimentalEyeStyle, size: number): string {
  const cv = canvas(size);
  const g = ctx(cv);
  g.fillStyle = css(BOARD);
  g.beginPath();
  g.roundRect(0, 0, size, size, size * 0.23);
  g.fill();
  g.fillStyle = css(RING_WHITE);
  g.beginPath();
  g.arc(size / 2, size / 2, size * 0.39, 0, Math.PI * 2);
  g.fill();
  const config: HorizonConfig = { ...DEFAULT_HORIZON_CONFIG, eye: kind };
  drawExperimentalPair(g, config, DARK_INK, size / 2, size * 0.51, size * 0.24, size * 0.12);
  return cv.toDataURL();
}

function leafParamsOfConfig(config: HorizonConfig): NatureLeafParams {
  return { layout: config.leafLayout, angle: config.leafAngle, width: config.leafWidth, teeth: config.leafTeeth, veins: config.leafVeins, shade: config.leafShade, cap: config.cap, mode: config.leafMode };
}

function leafTransform(point: LeafPoint, config: HorizonConfig, n: number): LeafPoint {
  const unit = config.cap * 0.85 * n;
  const originX = 0.5 * n;
  const originY = (1 - config.cap + 0.85 * config.cap * 0.85) * n;
  const angle = (config.leafAngle * Math.PI) / 180;
  const x = point[0] * config.leafWidth * unit;
  const y = point[1] * unit;
  return [originX + x * Math.cos(angle) - y * Math.sin(angle), originY + x * Math.sin(angle) + y * Math.cos(angle)];
}

function arcPointTransform(point: LeafPoint, config: HorizonConfig, n: number): LeafPoint {
  const angle = (config.leafAngle * Math.PI) / 180;
  const cx = 0.5 * n;
  const cy = 0.75 * n;
  const x = (point[0] - 0.5) * n;
  const y = (point[1] - 0.75) * n;
  return [cx + x * Math.cos(angle) - y * Math.sin(angle), cy + x * Math.sin(angle) + y * Math.cos(angle)];
}

function leafPathOf(points: readonly LeafPoint[], config: HorizonConfig, n: number): Path2D {
  const path = new Path2D();
  points.forEach((point, index) => {
    const [x, y] = config.leafLayout === "arc" ? arcPointTransform(point, config, n) : leafTransform(point, config, n);
    if (index === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  });
  return path;
}

function arcPointInverse(point: LeafPoint, config: HorizonConfig, n: number): LeafPoint {
  const angle = (config.leafAngle * Math.PI) / 180;
  const x = point[0] / n - 0.5;
  const y = point[1] / n - 0.75;
  return [0.5 + x * Math.cos(angle) + y * Math.sin(angle), 0.75 - x * Math.sin(angle) + y * Math.cos(angle)];
}

function paintNatureLeaf(g: CanvasRenderingContext2D, n: number, config: HorizonConfig): void {
  const params = leafParamsOfConfig(config);
  const arc = config.leafLayout === "arc";
  const outline = arc ? arcLeafOutline(params) : natureLeafOutline(params);
  const path = leafPathOf([...outline.left, ...outline.right], config, n);
  const layer = g.createImageData(n, n);
  const unit = config.cap * 0.85;
  const originX = 0.5;
  const originY = 1 - config.cap + 0.85 * config.cap * 0.85;
  const angle = (config.leafAngle * Math.PI) / 180;
  let minX = n;
  let minY = n;
  let maxX = 0;
  let maxY = 0;
  for (const point of [...outline.left, ...outline.right]) {
    const [x, y] = arc ? arcPointTransform(point, config, n) : leafTransform(point, config, n);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  for (let j = Math.max(0, Math.floor(minY)); j < Math.min(n, Math.ceil(maxY)); j += 1) {
    for (let i = Math.max(0, Math.floor(minX)); i < Math.min(n, Math.ceil(maxX)); i += 1) {
      const local = arc
        ? arcPointInverse([(i + 0.5), (j + 0.5)], config, n)
        : [
            (((i + 0.5) / n - originX) * Math.cos(angle) + ((j + 0.5) / n - originY) * Math.sin(angle)) / (unit * config.leafWidth),
            (-((i + 0.5) / n - originX) * Math.sin(angle) + ((j + 0.5) / n - originY) * Math.cos(angle)) / unit,
          ] satisfies LeafPoint;
      const inside = arc ? arcLeafContains(local[0], local[1], params) : natureLeafContains(local[0], local[1], params);
      if (!inside) continue;
      const shade = arc ? arcLeafShadeAt(local[0], local[1], params) : natureLeafShadeAt(local[0], local[1], params);
      const q = (j * n + i) * 4;
      layer.data[q] = shade.rgb[0];
      layer.data[q + 1] = shade.rgb[1];
      layer.data[q + 2] = shade.rgb[2];
      layer.data[q + 3] = Math.round(shade.alpha * 255);
    }
  }
  const layerCanvas = canvas(n);
  ctx(layerCanvas).putImageData(layer, 0, 0);
  g.drawImage(layerCanvas, 0, 0);
  g.save();
  g.strokeStyle = "rgba(24, 105, 66, 0.38)";
  g.lineWidth = Math.max(1, n * 0.002);
  g.stroke(path);
  g.clip(path);
  const veins = arc ? arcLeafVeins(params) : natureLeafVeins(params);
  const main = leafPathOf(veins.main, config, n);
  g.strokeStyle = config.leafMode === "back" ? "rgba(208, 235, 170, 0.64)" : "rgba(20, 93, 51, 0.82)";
  g.lineWidth = Math.max(1, n * (config.leafMode === "back" ? 0.0035 : 0.0042));
  g.lineCap = "round";
  g.lineJoin = "round";
  g.stroke(main);
  for (const branch of veins.branches) {
    g.strokeStyle = config.leafMode === "branches" ? "rgba(211, 235, 172, 0.76)" : arc ? "rgba(181, 224, 164, 0.52)" : "rgba(24, 105, 66, 0.66)";
    g.lineWidth = Math.max(1, n * (config.leafMode === "branches" ? 0.0024 : arc ? 0.0028 : 0.003));
    g.stroke(leafPathOf(branch, config, n));
  }
  g.restore();
}

function paintNatureSpiral(g: CanvasRenderingContext2D, n: number, config: HorizonConfig): void {
  const params = leafParamsOfConfig(config);
  let focus: LeafPoint;
  if (config.leafLayout === "arc") {
    focus = natureArcFocus(params);
  } else {
    const outline = natureLeafOutline(params);
    const tip = outline.left[outline.left.length - 1];
    if (tip === undefined) return;
    const [tipX, tipY] = leafTransform(tip, config, n);
    focus = natureSpiralFocus([tipX / n, tipY / n]);
  }
  const spiral = natureSpiralArcs({ scale: config.spiralScale, density: config.spiralDensity });
  g.save();
  g.translate(focus[0] * n, focus[1] * n);
  g.lineCap = "round";
  g.lineJoin = "round";
  spiral.paths.forEach((path, index) => {
    g.beginPath();
    path.forEach(([x, y], pointIndex) => {
      if (pointIndex === 0) g.moveTo(x * n, y * n);
      else g.lineTo(x * n, y * n);
    });
    g.strokeStyle = index === 0 ? "rgba(229, 238, 228, 0.74)" : "rgba(207, 225, 224, 0.44)";
    g.lineWidth = Math.max(1, n * 0.0042 * config.spiralScale);
    g.stroke();
  });
  g.fillStyle = "rgba(235, 240, 231, 0.52)";
  for (const [x, y] of spiral.points) {
    g.beginPath();
    g.arc(x * n, y * n, Math.max(0.6, n * 0.0022 * config.spiralScale), 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
}

/**
 * 显式「仰望」布局：复用同一 PlanetPixels、眼睛形状 / 调色、蒙版与 toIcon。
 * 不经过 renderTile 的星环 / 日冕路径，因此原设置页默认输出完全不变。
 */
function renderHorizonTile(p: IconParams, config: HorizonConfig, n: number): HTMLCanvasElement {
  // 即使调用方绕过 UI 归一化，几何、眼睛、叶片和导出也先得到同一份有效配置。
  config = normalizeHorizonConfig(config);
  const cv = canvas(n);
  const g = ctx(cv);
  const image = g.createImageData(n, n);
  const geo = horizonGeometry(horizonCapOf(config), config.subject);
  const light = horizonLightVector(config.lightDirection);
  for (let j = 0; j < n; j += 1) {
    const Y = (j + 0.5) / n;
    const sky = config.subject === "leafSpiral" ? natureSpiralSkyColor(Y) : config.subject === "natureLeaf" ? natureLeafSkyColor(Y) : horizonSkyColor(Y);
    for (let i = 0; i < n; i += 1) {
      const X = (i + 0.5) / n;
      const q = (j * n + i) * 4;
      const nx = (X - geo.cx) / geo.r;
      const ny = (Y - geo.cy) / geo.r;
      let color = sky;
      if (config.subject === "planet" && nx * nx + ny * ny <= 1) {
        const sample = p.planet.sample(nx, ny);
        const shade = horizonSphereShade(nx, ny, config.shade, config.lightDirection, light);
        color = [sample[0] * shade, sample[1] * shade, sample[2] * shade];
      }
      image.data[q] = color[0];
      image.data[q + 1] = color[1];
      image.data[q + 2] = color[2];
      image.data[q + 3] = 255;
    }
  }
  g.putImageData(image, 0, 0);
  if (config.subject === "natureLeaf" || config.subject === "leafSpiral") {
    paintNatureLeaf(g, n, config);
    if (config.subject === "leafSpiral") paintNatureSpiral(g, n, config);
    return cv;
  }
  paintHorizonStars(g, n, config);
  if (config.eye !== "none") {
    const stats = planetStats(p.planet);
    g.save();
    g.beginPath();
    g.arc(geo.cx * n, geo.cy * n, geo.r * n, 0, Math.PI * 2);
    g.clip();
    if (isExperimentalEyeStyle(config.eye)) {
      const ink = eyePalette(stats.lum, "dots", p.eyeColor).ink;
      drawExperimentalPair(
        g,
        config,
        ink,
        0.5 * n,
        (1 - config.cap + 0.088) * n,
        0.16 * n * p.eyeSize,
        0.095 * n * p.eyeSize * config.adjust.spacing,
      );
    } else {
      drawEyesAt(g, 0.5 * n, (1 - config.cap + 0.078) * n, 0.72 * n, config.eye, p.eyeSize, stats, p.eyeColor, config.adjust);
    }
    g.restore();
  }
  return cv;
}

export interface HorizonPreviewResult {
  master: HTMLCanvasElement;
  smalls: Record<128 | 64 | 32 | 16, HTMLCanvasElement>;
  mainMs: number;
  smallMs: number;
}

/** 主图 512；128 / 64 / 32 / 16 全部从这张同稿直缩，界面如实标注，不冒称像素手调。 */
export async function renderHorizonPreview(p: IconParams, config: HorizonConfig): Promise<HorizonPreviewResult> {
  const masks = await loadMasks();
  const start = performance.now();
  const master = toIcon(renderHorizonTile(p, config, 824), 512, masks);
  const middle = performance.now();
  const smalls = {} as Record<128 | 64 | 32 | 16, HTMLCanvasElement>;
  for (const px of [128, 64, 32, 16] as const) {
    const target = canvas(px);
    const g = ctx(target);
    g.imageSmoothingQuality = "high";
    g.drawImage(downscale(master, px), 0, 0, px, px);
    smalls[px] = target;
  }
  return { master, smalls, mainMs: middle - start, smallMs: performance.now() - middle };
}

/** 下载当前 512 / 1024 PNG；只有用户点击时画大母版，不在每次滑杆输入时白算。 */
export async function horizonPngBytes(p: IconParams, config: HorizonConfig, px: 512 | 1024): Promise<Uint8Array> {
  const masks = await loadMasks();
  const target = toIcon(renderHorizonTile(p, config, 824), px, masks);
  const blob = await new Promise<Blob | null>((resolve) => target.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("PNG 编码失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 交给主进程的 PNG 字节 */
export async function iconPngBytes(p: IconParams): Promise<Uint8Array> {
  const c = await renderIcon512(p);
  const blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("PNG 编码失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 上传的图：画进 canvas、长边缩到 ≤ max，转 PNG 字节（主进程只认 PNG） */
export async function normalizeUpload(src: string, max: number): Promise<{ png: Uint8Array; dataUrl: string }> {
  const image = await loadImage(src);
  const sc = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const c = canvas(Math.max(1, Math.round(image.naturalWidth * sc)), Math.max(1, Math.round(image.naturalHeight * sc)));
  const g = ctx(c);
  g.imageSmoothingQuality = "high";
  g.drawImage(image, 0, 0, c.width, c.height);
  const dataUrl = c.toDataURL("image/png");
  const blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("PNG 编码失败");
  return { png: new Uint8Array(await blob.arrayBuffer()), dataUrl };
}

/** 眼睛样式按钮上的小样：白球上居中一对眼（eyeColor null = 自动） */
export function eyeSwatch(style: AppIconEyeStyle, size: number): string {
  const c = canvas(size);
  const g = ctx(c);
  g.fillStyle = css(BOARD);
  g.beginPath();
  g.roundRect(0, 0, size, size, size * 0.23);
  g.fill();
  g.fillStyle = css(RING_WHITE);
  g.beginPath();
  g.arc(size / 2, size / 2, size * 0.39, 0, 2 * Math.PI);
  g.fill();
  if (style !== "none") drawEyesAt(g, size / 2, size / 2, size * 0.68, style, 1, { lum: 0.95, sd: 0 }, null);
  return c.toDataURL();
}
