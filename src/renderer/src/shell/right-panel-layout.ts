/**
 * 普通右栏页（文件 / 能力 / 自动化 / 终端……，文档与演示文稿之外的全部）的版式规则：
 * 并排还是覆盖层、并排时多宽、要不要请 App 收起左侧栏腾地方。纯函数，单测钉。
 *
 * 让位顺序（窗口一路变窄时谁先让）：
 * 1. 右栏先让：从用户记住的宽度往下让，保住对话列 CHAT_COLUMN_MIN（480），让到地板 260 为止
 *    （clampRightPanelWidth；用户定的 1/3–2/3 比例照旧，480 只是再加的一条上限）；
 * 2. 侧栏再让：右栏到地板还放不下 480（pane < 740）就报 `tight`，App 先自动收起左侧栏
 *    （与文档面板同一条纪律：记住是面板收的，关面板或窗口宽回来就还原）；
 * 3. 对话列最后让：侧栏收不了（用户又手动展开了）时，对话列从 480 让到绝对底线 330；
 * 4. 连「右栏 260 + 对话 330」都放不下（pane < 590）才转右侧覆盖层。
 * 宽度只在渲染时夹，不回写 settings：窗口宽回来，右栏回到用户记住的宽度。
 *
 * 为什么不再按「窗口 < 960」一刀切转覆盖层：那条断点当初的理由是「并排守不住 chat ≥ 480」
 * （App 的旧注释），但 960 以下侧栏已经自动收起，900 窗口 pane 还有 840，并排右栏 320 之后
 * 对话列 520——守得住。覆盖层反而盖住输入框右半（发送键在那边）。所以改成和文档面板一样按
 * 量到的 pane 判，断点的初衷（守 480）由上面第 1、2 步直接保证。
 */
import {
  CHAT_COLUMN_ABS_MIN,
  CHAT_COLUMN_MIN,
  clampRightPanelWidth,
  RIGHT_PANEL_WIDTH_DEFAULT,
  RIGHT_PANEL_WIDTH_FLOOR,
} from "../../../shared/settings.ts";
import { docOverlayWidth } from "../features/doc-panel/doc-panel-width.ts";

export interface PanelLayout {
  overlay: boolean;
  width: number;
  /** 并排，但对话列已经低于首选的 480：调用方该先收起左侧栏腾地方 */
  tight?: boolean;
  /** 文档面板专用（想要的宽被对话列底线压低），普通页不报 */
  squeezed?: boolean;
}

/**
 * @param pane 量到的 pane 宽（对话主区 + 右栏，= 右栏的父级宽）；0 = 还没量到
 * @param wanted 用户记住的宽度；null = 没记过（按默认 320）
 * @param windowWidth 窗口宽，覆盖层宽度用
 */
export function rightPanelLayout(pane: number, wanted: number | null, windowWidth: number): PanelLayout {
  const want = wanted ?? RIGHT_PANEL_WIDTH_DEFAULT;
  // 还没量到：先按想要的宽并排（下一帧量到就夹），不拿假的 pane 去判覆盖层
  if (!Number.isFinite(pane) || pane <= 0) return { overlay: false, width: clampRightPanelWidth(want, 0) };
  const room = Math.round(pane) - RIGHT_PANEL_WIDTH_FLOOR;
  if (room < CHAT_COLUMN_ABS_MIN) {
    return { overlay: true, width: Math.min(RIGHT_PANEL_WIDTH_DEFAULT, docOverlayWidth(windowWidth)) };
  }
  const width = clampRightPanelWidth(want, pane);
  return room < CHAT_COLUMN_MIN ? { overlay: false, width, tight: true } : { overlay: false, width };
}

/** 侧栏与 pane 之间的缝（= `.layer` 的 gap，`--space-3`）：侧栏展开时 pane 少掉「侧栏宽 + 这条缝」 */
export const SIDEBAR_GAP = 12;
/** 还原侧栏时多留的余量：贴着边界时「展开 → 又挤 → 又收」会来回跳 */
export const SIDEBAR_RESTORE_SLACK = 16;

/**
 * 自动收起的侧栏能不能还原：按「把侧栏展开之后的 pane」再走一遍同一条版式规则，
 * 不挤（不转覆盖层、对话列不低于首选、文档面板不被压窄）才还原。
 * @param pane 侧栏收着时量到的 pane 宽
 */
export function sidebarFitsBack(
  resolve: (pane: number, wanted: number | null, windowWidth: number) => PanelLayout,
  pane: number,
  sidebarWidth: number,
  wanted: number | null,
  windowWidth: number,
): boolean {
  if (!Number.isFinite(pane) || pane <= 0) return false;
  const after = resolve(pane - sidebarWidth - SIDEBAR_GAP - SIDEBAR_RESTORE_SLACK, wanted, windowWidth);
  return !after.overlay && after.tight !== true && after.squeezed !== true;
}
