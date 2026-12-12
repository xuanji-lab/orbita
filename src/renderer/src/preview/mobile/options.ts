import { LANGUAGES, type Language } from "../../../../shared/settings.ts";

/**
 * 手机端设计稿的 URL 参数（2026-11-25）。只在 preview.html 上、带 `surface=mobile` 时生效；
 * 其余参数缺省或写错都退回一个确定的画面，不读本机数据。
 *
 *   preview.html?surface=mobile&screen=list&scene=full&device=android&theme=light&lang=zh
 *   preview.html?surface=mobile&screen=chat&state=full&device=wide&theme=light&lang=zh&fold=both
 *
 * - screen：pair（配对）/ list（会话清单）/ chat（对话）/ overview（总览图）/ sheet（某一屏的全部状态排一行）
 * - scene：清单的三档量 empty / typical / full
 * - state：pair 的 empty / expired / offline；chat 的 typical / full / loading / reconnecting / reply-running / waiting
 * - device：直板 android（412×915）/ android-s（小屏安卓 360×780）/ x300pro（459×1021）/ iphone（440×956）；
 *   大折叠 fold（vivo X Fold6：外屏 392×886、内屏 805×744）；阔折叠 wide（华为 Pura X Max：外屏 459×672、
 *   内屏 939×664，官方 vp）；ipad（iPad mini 竖屏 744×1133）。尺寸与出处在 DEVICES 的注释里
 * - fold：折叠屏画哪一块——out（只画外屏，合上）/ in（只画内屏，展开）/ both（两块并排，看开合前后内容怎么重排）；
 *   直板与 iPad 忽略这个参数
 * - theme：light / black（玄）
 * - compare=desktop：手机旁边放一份同主题的桌面预览（同屏对照）
 * - tall=1：清单不裁到屏高，整列画出来（看满载时下面的工作区）
 * - offline=1：和电脑断开（清单的主机条与状态饼退灰）；对话的 reconnecting 自带断线
 * - open=<工作区 id>：清单里先展开这个工作区（例如 ws-orbita）
 */

export const MOBILE_SCREENS = ["pair", "list", "chat", "overview", "sheet"] as const;
export type MobileScreen = (typeof MOBILE_SCREENS)[number];
export const MOBILE_SCENES = ["empty", "typical", "full"] as const;
export type MobileScene = (typeof MOBILE_SCENES)[number];
export const PAIR_STATES = ["empty", "expired", "offline"] as const;
export type PairState = (typeof PAIR_STATES)[number];
export const CHAT_STATES = ["typical", "full", "waiting", "loading", "reconnecting", "reply-running"] as const;
export type ChatState = (typeof CHAT_STATES)[number];
export const MOBILE_DEVICES = ["android", "android-s", "x300pro", "iphone", "fold", "wide", "ipad"] as const;
export type MobileDevice = (typeof MOBILE_DEVICES)[number];
/** 折叠屏画哪一块屏（直板、iPad 没有内外屏之分，忽略） */
export const FOLD_PARTS = ["out", "in", "both"] as const;
export type FoldPart = (typeof FOLD_PARTS)[number];

/**
 * 每台设备的逻辑尺寸（CSS px；安卓记作 dp、鸿蒙记作 vp、iOS 记作 pt，三者在这里都是「1 倍逻辑像素」）。
 * 外框按它画，里面的界面也按它排版——所以预览里看到的就是真机上这一档宽高下的排版，不是缩略图。
 *
 * - android / android-s / ipad：11-25 第一刀定的三档（安卓 412×915 是 Pixel 一类常见逻辑宽；iPad mini 竖屏 744×1133）。
 * - x300pro：vivo X300 Pro，物理 2800×1260、20:9。逻辑宽按 459 算（约 2.81x 密度），高按比例 1021。
 * - iphone：iPhone 16 Pro Max，CSS 视口 440×956（物理 1320×2868 @3x）。
 * - fold（vivo X Fold6）：外屏物理 2528×1120、20.31:9 → 约 392×886（与 412 宽的安卓同档，略窄）；
 *   内屏物理 2504×2312（官方比例 4:3.69，长边在前）→ 竖向持握约 744×805：近方、略高于宽。密度取整会有 ±几像素的出入。
 * - wide（华为 Pura X Max）：官方开发者文档给的 vp——折叠态 459×672（10:14，比直板宽、矮）、
 *   展开态 939×664（14:10，横窗；横向断点 lg、纵向断点 sm，与平板横屏同一档）。这是华为自己的数，不是推算。
 */
export interface DeviceSize {
  width: number;
  height: number;
}

/** 直板与 iPad：一块屏 */
const SLATE_SIZE = {
  android: { width: 412, height: 915 },
  "android-s": { width: 360, height: 780 },
  x300pro: { width: 459, height: 1021 },
  iphone: { width: 440, height: 956 },
  ipad: { width: 744, height: 1133 },
} as const satisfies Readonly<Record<SlabDevice, DeviceSize>>;

/** 折叠屏：[外屏（合上）, 内屏（展开）] */
const FOLDABLE_SIZE = {
  fold: [
    { width: 392, height: 886 },
    { width: 744, height: 805 },
  ],
  wide: [
    { width: 459, height: 672 },
    { width: 939, height: 664 },
  ],
} as const satisfies Readonly<Record<FoldableDevice, readonly [DeviceSize, DeviceSize]>>;

export const DEVICE_SIZE: Readonly<Record<MobileDevice, DeviceSize | readonly [DeviceSize, DeviceSize]>> = {
  ...SLATE_SIZE,
  ...FOLDABLE_SIZE,
};

/** 直板机（含 iPad）与折叠屏分开记：「只有折叠屏才有内外屏」的几处判断用 */
export type SlabDevice = Exclude<MobileDevice, "fold" | "wide">;
export type FoldableDevice = "fold" | "wide";

/** 这一台是不是折叠屏 */
export function isFoldable(device: MobileDevice): device is FoldableDevice {
  return device === "fold" || device === "wide";
}

/** 某台设备在「画哪一块」下要画的屏：直板与 iPad 恒一块；折叠屏按 fold 取外屏 / 内屏 / 两块（外屏在前） */
export function screensOf(device: MobileDevice, fold: FoldPart): readonly DeviceSize[] {
  if (!isFoldable(device)) return [SLATE_SIZE[device]];
  const [out, inner] = FOLDABLE_SIZE[device];
  if (fold === "out") return [out];
  if (fold === "in") return [inner];
  return [out, inner];
}

/** 这一块是不是折叠屏的内屏（排版规则按尺寸走；只有图注要用到它） */
export function isInnerScreen(device: MobileDevice, index: number): boolean {
  return isFoldable(device) && index === 1;
}

export const MOBILE_THEMES = ["light", "black"] as const;
export type MobileTheme = (typeof MOBILE_THEMES)[number];

export interface MobileOptions {
  screen: MobileScreen;
  /** sheet 要排的那一屏 */
  sheetOf: Exclude<MobileScreen, "sheet" | "overview">;
  scene: MobileScene;
  pairState: PairState;
  chatState: ChatState;
  device: MobileDevice;
  fold: FoldPart;
  theme: MobileTheme;
  language: Language;
  compare: boolean;
  tall: boolean;
  offline: boolean;
  open: string | null;
}

function pick<T extends string>(values: readonly T[], raw: string | null, fallback: T): T {
  return (values as readonly string[]).includes(raw ?? "") ? (raw as T) : fallback;
}

/** 不是手机设计稿（没有 surface=mobile）→ null，预览照常起桌面 App */
export function parseMobileOptions(search: string): MobileOptions | null {
  const query = new URLSearchParams(search);
  if (query.get("surface") !== "mobile") return null;
  const screen = pick(MOBILE_SCREENS, query.get("screen"), "list");
  const state = query.get("state");
  return {
    screen,
    sheetOf: pick(["pair", "list", "chat"] as const, query.get("of"), "list"),
    scene: pick(MOBILE_SCENES, query.get("scene"), "typical"),
    pairState: pick(PAIR_STATES, state, "empty"),
    chatState: pick(CHAT_STATES, state, "typical"),
    device: pick(MOBILE_DEVICES, query.get("device"), "android"),
    fold: pick(FOLD_PARTS, query.get("fold"), "both"),
    theme: pick(MOBILE_THEMES, query.get("theme"), "light"),
    language: pick(LANGUAGES, query.get("lang"), "zh"),
    compare: query.get("compare") === "desktop",
    tall: query.get("tall") === "1",
    offline: query.get("offline") === "1",
    open: query.get("open"),
  };
}
