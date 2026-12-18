/**
 * 离电省电档的判定（纯计算，可被 node --test 直接加载）：App 拿主进程的电源状态（shared/power.ts）与设置 › 外观「离电时省电」算出要不要省电，
 * 往下发给星系（停转、碎石带隐藏）与眼睛（不跟指针）。
 */
export interface PowerSaveInput {
  onBattery: boolean;
  /** 设置 › 外观 › 离电时省电（缺席 = 开） */
  enabled: boolean;
}

export function powerSaveOf(input: PowerSaveInput): boolean {
  return input.enabled && input.onBattery;
}

/** 「已切到省电」那条轻提示：第一次进省电档时出一次，之后不再出（seen 存进设置） */
export function powerNoticeDue(saving: boolean, seen: boolean): boolean {
  return saving && !seen;
}

/** 「已切到省电」提示出多久 */
export const POWER_NOTICE_MS = 6000;

/**
 * 提示的显隐、落设置、计时的出口：App 传 setState / changeSettings / window.setTimeout，测试传假的——
 * 什么时候开、什么时候收只在 createPowerNotice 里写一遍。
 */
export interface PowerNoticeIo {
  show(): void;
  hide(): void;
  /** 把「看过了」写进设置（galaxyBatteryNoticeSeen） */
  markSeen(): void;
  setTimer(ms: number, fire: () => void): unknown;
  clearTimer(handle: unknown): void;
}

export interface PowerNotice {
  /** 电源 / 设置 / 当前看得到星系与否每变一次调一次（App 放在 effect 里） */
  update(input: { loaded: boolean; saving: boolean; seen: boolean; visible: boolean }): void;
  /** 点了提示里的「在设置里改」 */
  dismiss(): void;
}

/**
 * 「已切到省电」提示的一次生命周期：
 * - 第一次进省电档（设置读回之后）且看得到星系（visible）→ 开，同时记「看过了」、起六秒的计时；
 * - 省电档结束（插上电 / 关掉开关）→ 当场收——留着就是一句已经不是事实的「已切到省电」；
 * - 出着的时候不再看得到星系（离开首页 / 被设置页、看板盖住）→ 当场收、清计时；「看过了」已记下，不再出；
 * - 六秒到点、点了「在设置里改」→ 收。
 *
 * 提示只说首页上的事（星系停转、碎石带隐藏、眼睛不跟），在会话页里纯属打扰、还盖住标题行：
 * 会话页里进省电档不开也不记「看过了」，之后回到首页仍在省电档才出这一次。
 *
 * 计时不能挂在「开」的那一步所在的 effect 里（2026-12-17 测试版：提示一直挂在会话区，关掉开关也不收）：
 * 开的同时就去写设置，回包一到 seen 就变了，那个 effect 重跑前会先跑清理函数，
 * 刚起六秒的计时当场被取消；之后省电档结束也没有任何一步去收它。
 */
export function createPowerNotice(io: PowerNoticeIo): PowerNotice {
  let open = false;
  let timer: unknown = null;
  let armed = false;
  const hide = (): void => {
    if (armed) {
      io.clearTimer(timer);
      armed = false;
    }
    if (!open) return;
    open = false;
    io.hide();
  };
  return {
    update(input) {
      if (input.loaded && input.visible && powerNoticeDue(input.saving, input.seen)) {
        open = true;
        io.show();
        io.markSeen();
        if (armed) io.clearTimer(timer);
        timer = io.setTimer(POWER_NOTICE_MS, hide);
        armed = true;
        return;
      }
      if (!input.saving || !input.visible) hide();
    },
    dismiss: hide,
  };
}

/** 省电档下碎石带画多少：不显示（只删碎石带里的普通会话，在跑 / 等你 / 最近的碎石块照旧） */
export function dustKeepUnderPower(keep: number, saving: boolean): number {
  return saving ? 0 : keep;
}
