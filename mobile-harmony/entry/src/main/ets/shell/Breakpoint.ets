/**
 * 多端预埋：窗口宽度断点 + 窗口内容尺寸（vp）的订阅。
 *
 * 两条规矩：
 * 1. 断点看**窗口**宽度，不看整屏——2in1 自由窗口、平板分屏下窗口可以只占屏幕的一角。
 * 2. 尺寸一律换成 vp 再交给布局（`windowSizeChange` 给的是 px，除以屏幕密度）。
 *
 * 断点按 HarmonyOS 官方的档位：xs [0,320)、sm [320,600)、md [600,840)、lg [840,1440)、xl [1440,+∞)。
 * 两处用到它：组上限（按高度）与清单 / 对话的单双栏（lg、xl 起分栏，见 `shell/AppShell.ets`）。
 * 单栏 / 双栏由 Navigation 的 `NavigationMode` 管，这里只回答「这个断点该不该分栏」。
 */
import { common } from '@kit.AbilityKit';
import { display, window } from '@kit.ArkUI';
import { Metrics } from 'common';

/**
 * 窗口内容宽度（vp）在 AppStorage 里的键：深组件（`ui/Icon.ets` 的宽屏降档）自己取，
 * 不用逐层往下传 props。写入方只有一处：`pages/Index.ets` 的 `WindowSizeWatcher` 回调。
 * 键不存在（还没量到 / 拿不到窗口）= 按窄屏处理。
 */
export const WINDOW_WIDTH_KEY: string = 'windowWidthVp';

/** 断点名 */
export class BreakpointName {
  static readonly Xs: string = 'xs';
  static readonly Sm: string = 'sm';
  static readonly Md: string = 'md';
  static readonly Lg: string = 'lg';
  static readonly Xl: string = 'xl';
}

/** lg / xl：清单与对话并排（平板横屏、2in1 拉大窗口）；这里不判配对，配对状态由调用方管 */
export function isSplitBreakpoint(name: string): boolean {
  return name === BreakpointName.Lg || name === BreakpointName.Xl;
}

/** 窗口宽度（vp）→ 断点 */
export function breakpointOf(widthVp: number): string {
  if (widthVp < 320) {
    return BreakpointName.Xs;
  }
  if (widthVp < 600) {
    return BreakpointName.Sm;
  }
  if (widthVp < 840) {
    return BreakpointName.Md;
  }
  if (widthVp < 1440) {
    return BreakpointName.Lg;
  }
  return BreakpointName.Xl;
}

/** 手机小屏的分界（窗口内容高度，vp）：低于它组上限收紧成 3/2/2/2 */
export const SMALL_HEIGHT: number = 800;

/**
 * 正文 / 清单一行的宽上限（vp）：lg 及以下 720，xl 放宽到 800。
 * 数值在 `Tokens.Metrics` 里（一处真源），这里只回答「这个断点取哪一档」。
 */
export function readWidthOf(name: string): number {
  return name === BreakpointName.Xl ? Metrics.readWidthWide : Metrics.readWidth;
}

/** 窗口内容尺寸（vp） */
export interface WindowViewport {
  width: number;
  height: number;
}

/**
 * 盯住当前窗口的内容尺寸：一上来先报一次，之后跟着 `windowSizeChange` 走。
 * 拿不到窗口（还没挂上、权限不足）就不报——调用方保留自己的兜底值。
 */
export class WindowSizeWatcher {
  private win: window.Window | null = null;
  private listener: (size: window.Size) => void = () => {
  };

  start(context: common.UIAbilityContext, onSize: (viewport: WindowViewport) => void): void {
    let density: number = 1;
    try {
      density = display.getDefaultDisplaySync().densityPixels;
    } catch (e) {
      density = 1;
    }
    const emit = (size: window.Size): void => {
      onSize({ width: size.width / density, height: size.height / density });
    };
    this.listener = emit;
    window.getLastWindow(context).then((win: window.Window) => {
      this.win = win;
      try {
        const rect: window.Rect = win.getWindowProperties().windowRect;
        emit({ width: rect.width, height: rect.height });
      } catch (e) {
        // 拿不到属性就用调用方的兜底值，不在这里中断订阅
      }
      win.on('windowSizeChange', emit);
    }).catch(() => {
    });
  }

  stop(): void {
    if (this.win !== null) {
      this.win.off('windowSizeChange', this.listener);
      this.win = null;
    }
  }
}
