/**
 * 鸿蒙端的设计 token（手写，数值对齐 `design-system/tokens/colors.css` 的 light / black）。
 *
 * 为什么不直接 import tokens.gen.ts：那是给 RN 生成的 TS（带 `as const`、索引访问），
 * ArkTS 不能吃；这里改成显式 interface + 常量对象，字段名与取值不变。
 *
 * 两套主题：
 * - 浅色 = 设计系统 light；深色 = 玄（black，桌面上 system 的深色落点也是它）。
 * - 只收第一版四屏用得到的那些（背景、纸面、文字三级、边框、accent、状态色、字号、间距、圆角）。
 */

/** 一套主题的颜色。字段名照 tokens.gen.ts。 */
export interface Palette {
  bgApp: string;
  bgPanel: string;
  bgMuted: string;
  bgHover: string;
  glassBg: string;
  glassBorder: string;
  accent: string;
  accentFg: string;
  accentStrong: string;
  borderDefault: string;
  borderStrong: string;
  borderSubtle: string;
  chatCardBg: string;
  chatLink: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  success: string;
  warning: string;
  danger: string;
  dangerSoft: string;
  dangerFg: string;
  info: string;
  infoFg: string;
}

/** 浅色：tokens.gen.ts 的 `light` */
export const LIGHT: Palette = {
  bgApp: '#e7ebef',
  bgPanel: '#fbfcfd',
  bgMuted: '#eef1f4',
  bgHover: 'rgba(63,74,87,0.12)',
  glassBg: '#ffffff',
  glassBorder: '#d5dbe1',
  accent: '#1d4ed8',
  accentFg: '#ffffff',
  accentStrong: '#16379c',
  borderDefault: '#d5dbe1',
  borderStrong: '#c3cbd3',
  borderSubtle: '#e3e7eb',
  chatCardBg: '#eef1f4',
  chatLink: '#2762ea',
  textPrimary: '#18202a',
  textSecondary: '#3f4a57',
  textTertiary: '#5d6774',
  success: '#1a7f37',
  warning: '#b7791f',
  danger: '#b42318',
  dangerSoft: '#fdecea',
  dangerFg: '#ffffff',
  info: '#2563eb',
  infoFg: '#ffffff',
};

/** 玄：tokens.gen.ts 的 `black` */
export const BLACK: Palette = {
  bgApp: '#1b1e23',
  bgPanel: '#121418',
  bgMuted: '#1f232a',
  bgHover: 'rgba(180,186,195,0.08)',
  glassBg: '#1f232a',
  glassBorder: 'rgba(255,255,255,0.11)',
  accent: '#d6c245',
  accentFg: '#1b1a15',
  accentStrong: '#e2d05e',
  borderDefault: 'rgba(255,255,255,0.11)',
  borderStrong: 'rgba(255,255,255,0.16)',
  borderSubtle: 'rgba(255,255,255,0.07)',
  chatCardBg: '#1f232a',
  chatLink: '#52a8ff',
  textPrimary: '#e4e7eb',
  textSecondary: '#b4bac3',
  textTertiary: '#8d95a0',
  success: '#56d364',
  warning: '#d4a72c',
  danger: '#ff7b72',
  dangerSoft: '#3b1f1d',
  dangerFg: '#ffffff',
  info: '#52a8ff',
  infoFg: '#1b1a15',
};

/** 主题名（浅色 / 玄） */
export class ThemeName {
  static readonly Light: string = 'light';
  static readonly Black: string = 'black';
}

/** 按深浅开关取一套色板 */
export function paletteOf(dark: boolean): Palette {
  return dark ? BLACK : LIGHT;
}

/**
 * 设计系统的尺寸（METRICS）。字重按安卓端 theme.ts 的口径落到整百：
 * 450 → 400、500 → 500、600 → 600、650 → 600、700 → 700。
 */
export class Metrics {
  // 字号档（fp）
  static readonly fontSizeXl: number = 18;
  static readonly fontSizeLg: number = 16;
  static readonly fontSizeBase: number = 14;
  static readonly fontSizeSm: number = 12;
  static readonly fontSizeXs: number = 11;

  // 图标边长档（vp）：按角色取档，调用点不写死数字
  // sm 行内小记号（折叠箭头、计数旁的小标）· base 列表行图标 / 错误条
  // lg 顶栏动作（返回、停止、搜索折叠态、发送）· xl 空态大记号
  //
  // 这里给的是 **24 网格的边长**，不是图形边长：lucide 的图形在 24×24 里只占约 75%
  // （四周留 2–3 单位内边距）。所以 20 的图标看起来只有 15。手机视距 30cm，图形
  // 小于 16vp 就显小、小于 14vp 就发虚；档位按「图形边长 ≈ 目标」反算：
  // sm 18 → 图形 ~13.5 · base 22 → ~16.5 · lg 24 → ~18 · xl 32 → ~24
  // 宽屏（窗口 ≥ 840vp 的平板 / 2in1）不再缩小，手机与平板同档（见 `ui/Icon.ets`）
  static readonly iconSm: number = 28;
  static readonly iconBase: number = 40;
  static readonly iconLg: number = 44;
  static readonly iconXl: number = 56;
  // 方案 A（2026-12-13）：移动端顶栏 / 输入台按角色再分三档。顶栏导航与搜索 30，
  // 输入台上方工具条 32，发送箭头 32；其余旧档位留给列表行、空态与过程条目。
  // 这组值按“手机手指操作 + 30cm 视距”取，图形约 23–26vp；不要照搬电脑端的 16px 盒，
  // 那是鼠标/大屏视距的尺寸（2026-12-13 真机反馈图标偏小后连续上调）。
  static readonly iconNav: number = 30;
  static readonly iconTool: number = 32;
  static readonly iconSend: number = 32;

  // 行高倍数（按字号相乘取整）
  static readonly lineHeightTight: number = 1.4;
  static readonly lineHeightUi: number = 1.5;
  static readonly lineHeightReading: number = 1.75;

  // 字重
  static readonly weightRegular: number = 400;
  static readonly weightMedium: number = 500;
  static readonly weightSemibold: number = 600;
  static readonly weightBold: number = 700;

  // 间距
  static readonly s0_5: number = 2;
  static readonly s1: number = 4;
  static readonly s1_5: number = 6;
  static readonly s2: number = 8;
  static readonly s2_5: number = 10;
  static readonly s3: number = 12;
  static readonly s4: number = 16;
  static readonly s5: number = 20;
  static readonly s6: number = 24;
  static readonly s8: number = 32;

  // 行宽（vp）：正文 / 清单的一行读多长。lg 及以下 720，宽屏（xl）放宽到 800——
  // 桌面设计系统的阅读栏是 900px，那是 1440 桌面窗口的尺度；平板上按同一比例落一档，别拉满整窗。
  static readonly readWidth: number = 720;
  static readonly readWidthWide: number = 800;

  // 圆角
  static readonly radiusSm: number = 6;
  static readonly radiusMd: number = 6;
  static readonly radiusLg: number = 8;
  static readonly radiusXl: number = 8;
  static readonly radiusBubble: number = 14;
  static readonly radiusPill: number = 999;

  // 控件高度（桌面台阶，手机上只作参考）
  static readonly controlHeightXs: number = 24;
  static readonly controlHeightSm: number = 28;
  static readonly controlHeightMd: number = 32;
  static readonly controlHeightLg: number = 36;
}

/** 触控目标的最小边长（手指，不是鼠标） */
export const TOUCH: number = 44;

/** 行高：token 是倍数，ArkUI 要像素，按字号乘出来 */
export function lineHeight(size: number, kind: string): number {
  let factor: number = Metrics.lineHeightUi;
  if (kind === 'tight') {
    factor = Metrics.lineHeightTight;
  } else if (kind === 'reading') {
    factor = Metrics.lineHeightReading;
  }
  return Math.round(size * factor);
}

/** 等宽（机器事实：时间、计数、配对码） */
export const MONO: string = 'monospace';
