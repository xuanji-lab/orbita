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
  // 这里给的是 **24 网格的盒边长**，不是图形边长；lucide 图形在盒内约占 75%，
  // 具体比例随形状变化。手机视距 30cm，档位按角色取，不再用“盒边长=图形边长”的旧口径。
  // 当前：sm 28（行内小记号）· base 24（列表行 / 错误条）· lg 28（大号顶栏动作）· xl 56（空态）。
  // 首页 / 大号记号经 2026-12-17 两轮反馈连续各收两档：base 40→32→24，lg 44→36→28。
  // 宽屏（窗口 ≥ 840vp 的平板 / 2in1）不再缩小，手机与平板同档（见 `ui/Icon.ets`）。
  // 聊天输入台的 iconNav / iconTool / iconSend 是独立角色档，不随这里变化。
  static readonly iconSm: number = 28;
  /** 折叠行 / 行内 affordance（时钟、搜索入口、收起箭头）：比 iconSm 再小一档。 */
  static readonly iconInline: number = 18;
  static readonly iconBase: number = 24;
  static readonly iconLg: number = 28;
  static readonly iconXl: number = 56;
  // 方案 A（2026-12-17）：20/22/22 版仍反馈偏大，按用户要求再小两个号。
  // 顶栏导航与搜索 16，输入台上方工具条/书签 18，发送箭头 18；触控目标仍 44。
  // Path 已按 vp×密度正确绘制，这里只调视觉档位；16/18 已接近电脑端 16/14 的字形比例。
  static readonly iconNav: number = 16;
  static readonly iconTool: number = 18;
  static readonly iconSend: number = 18;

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
