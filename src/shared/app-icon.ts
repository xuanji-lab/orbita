/**
 * 应用图标 DIY 的契约 —— IPC 四层的第 1 层。
 *
 * 用户在设置 › 外观 › 应用图标里自己拼一枚图标：中间一颗星球（内置 / 自己主智能体的星 / 上传图片），
 * 外圈三选一（星环 / 日冕 / 无），星球大小可调，眼睛选样式、颜色、大小。
 * 图在 renderer 用 canvas 画成 512×512 的 PNG，经 `app-icon:apply` 交给主进程；主进程只校验 PNG、
 * 原子写进 userData/app-icon.png，再交给 Dock（macOS）/ 窗口任务栏图标（Windows / Linux），不碰任何绘制逻辑。
 *
 * settings 里只存「怎么画」（AppIconDesign，几十字节）；上传的图片另存 userData/app-icon-upload.png，
 * 不塞进 settings JSON。`appIcon` 缺席 = 用打包图标（没有应用过 DIY，或点过「恢复默认」）。
 */

/** 外圈三选一：星环（璇玑的轨道）/ 日冕 / 无 */
export const APP_ICON_OUTERS = ["ring", "corona", "none"] as const;
export type AppIconOuter = (typeof APP_ICON_OUTERS)[number];

export function isAppIconOuter(value: unknown): value is AppIconOuter {
  return typeof value === "string" && (APP_ICON_OUTERS as readonly string[]).includes(value);
}

/**
 * 星球大小 = 球径占底板宽的比例（底板 = 图标里那块圆角方形，宽记为 1）。
 * 下限所有外圈一样；默认值与上限按外圈分：
 * - 星环：默认 0.47（定稿 F3 的球径）；上限 0.53——再大环的内缘就贴到球上，空隙没了，读成「游泳圈」；
 * - 日冕：默认 0.60；上限 0.62——再大冕流就伸出底板；
 * - 无：外圈让出来的地方给球，默认 0.75，上限 0.85。
 * 数字来自原型 v2（engine2.py 的 OUTERS，上限按「环与球的空隙」「冕不出框」量出来的）。
 */
export const APP_ICON_SIZE_MIN = 0.35;
export const APP_ICON_OUTER_SIZES: Readonly<Record<AppIconOuter, { readonly default: number; readonly max: number }>> = {
  ring: { default: 0.47, max: 0.53 },
  corona: { default: 0.6, max: 0.62 },
  none: { default: 0.75, max: 0.85 },
};

/** 把一个球径夹进该外圈允许的区间；非有限数回该外圈的默认值 */
export function clampPlanetSize(outer: AppIconOuter, value: number): number {
  const spec = APP_ICON_OUTER_SIZES[outer];
  if (!Number.isFinite(value)) return spec.default;
  return Math.min(spec.max, Math.max(APP_ICON_SIZE_MIN, value));
}

/** 眼睛样式：无眼 + 9 种（与原型 eyes/ 同一套） */
export const APP_ICON_EYE_STYLES = ["none", "capsule", "dots", "star", "smile", "sleepy", "glow", "cyclops", "shiny", "squint"] as const;
export type AppIconEyeStyle = (typeof APP_ICON_EYE_STYLES)[number];

export function isAppIconEyeStyle(value: unknown): value is AppIconEyeStyle {
  return typeof value === "string" && (APP_ICON_EYE_STYLES as readonly string[]).includes(value);
}

/** 眼睛大小（相对各样式自己的基准大小的倍数） */
export const APP_ICON_EYE_SIZE = { min: 0.6, max: 1.6, default: 1 } as const;

/** 眼睛颜色：`auto` = 按星球亮度自动选（浅星配深眼，深星配浅色 / 金色眼）；否则是 `#rrggbb` */
export type AppIconEyeColor = "auto" | `#${string}`;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export function isAppIconEyeColor(value: unknown): value is AppIconEyeColor {
  return value === "auto" || (typeof value === "string" && HEX_COLOR.test(value));
}

/** 内置星球：纯白素球、日冕恒星、类木星（平面纹理包成球）、岩石星 */
export const APP_ICON_BUILTIN_PLANETS = ["white", "star", "gas", "rock"] as const;
export type AppIconBuiltinPlanet = (typeof APP_ICON_BUILTIN_PLANETS)[number];

/** 上传图片怎么用：球体图片（图里已是一颗球）/ 平面纹理（包到球上，统一打光） */
export const APP_ICON_UPLOAD_MODES = ["sphere", "texture"] as const;
export type AppIconUploadMode = (typeof APP_ICON_UPLOAD_MODES)[number];

/** 星球从哪来 */
export type AppIconPlanet =
  | { kind: "builtin"; id: AppIconBuiltinPlanet }
  /**
   * 继承某个工作区主智能体的星（星系设计面板「生成形象」选定的地表）。
   * surfaceKey = 应用时那张地表的指纹（appIconSurfaceKey）：主智能体换了形象、指纹对不上，renderer 就按同一套
   * 外圈 / 大小 / 眼睛重画并重新应用（应用没开时换的，下次启动读到星系稿后补上）。缺席 = 还没按地表应用过。
   */
  | { kind: "agent"; workspaceId: string; surfaceKey?: string }
  /** 用户上传的图（存在 userData/app-icon-upload.png，见 appIconChannels.saveUpload） */
  | { kind: "upload"; mode: AppIconUploadMode };

export interface AppIconDesign {
  planet: AppIconPlanet;
  outer: AppIconOuter;
  /** 每种外圈各自记住的球径（用户拖过才有）；缺的外圈用该外圈的默认值。见 planetSizeOf */
  sizes: Partial<Record<AppIconOuter, number>>;
  eye: AppIconEyeStyle;
  eyeColor: AppIconEyeColor;
  eyeSize: number;
}

/** 编辑器打开时的起点（也是「恢复默认」后编辑器回到的样子）：素球 + 星环 + 星星眼 */
export const DEFAULT_APP_ICON_DESIGN: AppIconDesign = {
  planet: { kind: "builtin", id: "white" },
  outer: "ring",
  sizes: {},
  eye: "star",
  eyeColor: "auto",
  eyeSize: APP_ICON_EYE_SIZE.default,
};

/** 当前外圈下的球径：记住的值（夹进区间）或该外圈的默认值 */
export function planetSizeOf(design: Pick<AppIconDesign, "outer" | "sizes">): number {
  const remembered = design.sizes[design.outer];
  return remembered === undefined ? APP_ICON_OUTER_SIZES[design.outer].default : clampPlanetSize(design.outer, remembered);
}

const SURFACE_KEY = /^[0-9a-f]{8}-[0-9]{1,12}$/;

/**
 * 一张地表图（data URL）的指纹：FNV-1a 32 位 + 长度。只用来判断「主智能体的星换没换」，不防碰撞攻击；
 * 地表 data URL 几十 KB，算一次不到一毫秒。
 */
export function appIconSurfaceKey(src: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < src.length; i += 1) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16).padStart(8, "0")}-${src.length}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePlanet(raw: unknown): AppIconPlanet | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw["kind"] === "builtin") {
    const id = raw["id"];
    return typeof id === "string" && (APP_ICON_BUILTIN_PLANETS as readonly string[]).includes(id)
      ? { kind: "builtin", id: id as AppIconBuiltinPlanet }
      : undefined;
  }
  if (raw["kind"] === "agent") {
    const workspaceId = raw["workspaceId"];
    if (typeof workspaceId !== "string" || workspaceId.trim() === "") return undefined;
    const surfaceKey = raw["surfaceKey"];
    return typeof surfaceKey === "string" && SURFACE_KEY.test(surfaceKey)
      ? { kind: "agent", workspaceId, surfaceKey }
      : { kind: "agent", workspaceId };
  }
  if (raw["kind"] === "upload") {
    const mode = raw["mode"];
    return typeof mode === "string" && (APP_ICON_UPLOAD_MODES as readonly string[]).includes(mode)
      ? { kind: "upload", mode: mode as AppIconUploadMode }
      : undefined;
  }
  return undefined;
}

/**
 * 盘上 / IPC 里的设计稿。不是对象（含 #498 分支留下的旧字符串款式 id，如 `"basic-ink"`）= undefined，
 * 即没有应用过 DIY、用打包图标。是对象时逐项宽容：坏掉的一项回默认值，球径夹进各外圈的区间，
 * 不认识的外圈键丢掉——手改坏一项不该让整枚图标作废。
 */
export function parseAppIconDesign(raw: unknown): AppIconDesign | undefined {
  if (!isRecord(raw)) return undefined;
  const sizes: Partial<Record<AppIconOuter, number>> = {};
  const rawSizes = raw["sizes"];
  if (isRecord(rawSizes)) {
    for (const outer of APP_ICON_OUTERS) {
      const value = rawSizes[outer];
      if (typeof value === "number" && Number.isFinite(value)) sizes[outer] = clampPlanetSize(outer, value);
    }
  }
  const eyeSize = raw["eyeSize"];
  return {
    planet: parsePlanet(raw["planet"]) ?? DEFAULT_APP_ICON_DESIGN.planet,
    outer: isAppIconOuter(raw["outer"]) ? raw["outer"] : DEFAULT_APP_ICON_DESIGN.outer,
    sizes,
    eye: isAppIconEyeStyle(raw["eye"]) ? raw["eye"] : DEFAULT_APP_ICON_DESIGN.eye,
    eyeColor: isAppIconEyeColor(raw["eyeColor"]) ? raw["eyeColor"] : DEFAULT_APP_ICON_DESIGN.eyeColor,
    eyeSize:
      typeof eyeSize === "number" && Number.isFinite(eyeSize)
        ? Math.min(APP_ICON_EYE_SIZE.max, Math.max(APP_ICON_EYE_SIZE.min, eyeSize))
        : APP_ICON_EYE_SIZE.default,
  };
}

/** renderer 画出的 PNG 的边长（px）。512 够 Dock 的 @2x，也够 Windows 的任务栏大图标 */
export const APP_ICON_PNG_SIZE = 512;

/** 主进程接收的图标 PNG 字节上限：512² 的 PNG 实际一两百 KB，4 MB 之外一律当坏请求 */
export const APP_ICON_PNG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 上传星球图：renderer 先把用户挑的图（PNG / JPEG / WebP / SVG……浏览器能解的都行）画进 canvas、
 * 长边缩到 ≤ 1024、转成 PNG 再发，主进程只认 PNG。
 */
export const APP_ICON_UPLOAD_MAX_SIDE = 1024;
export const APP_ICON_UPLOAD_MAX_BYTES = 8 * 1024 * 1024;

/** 应用图标的 IPC 通道（全部 renderer → 主进程 invoke） */
export const appIconChannels = {
  /** 载荷 AppIconApplyRequest，回 AppIconResult：校验、落盘、换 Dock / 任务栏图标 */
  apply: "app-icon:apply",
  /** 无载荷，回 AppIconResult：删缓存，Dock / 任务栏回到打包图标 */
  reset: "app-icon:reset",
  /** 载荷 AppIconUploadSaveRequest，回 AppIconResult：把上传的星球图存进 userData */
  saveUpload: "app-icon:save-upload",
  /** 无载荷，回 AppIconUploadReadResult：读回上次上传的星球图 */
  readUpload: "app-icon:read-upload",
} as const;

export type AppIconChannel = (typeof appIconChannels)[keyof typeof appIconChannels];

export interface AppIconApplyRequest {
  /** 512×512 的 PNG 字节（renderer 按 macOS 图标网格画好：圆角底板 + 四周留白，透明底） */
  png: Uint8Array;
}

export interface AppIconUploadSaveRequest {
  /** PNG 字节，长边 ≤ APP_ICON_UPLOAD_MAX_SIDE */
  png: Uint8Array;
}

export type AppIconResult = { ok: true } | { ok: false; error: string };

/** dataUrl = null：还没上传过（或文件坏了） */
export type AppIconUploadReadResult = { ok: true; dataUrl: string | null } | { ok: false; error: string };
