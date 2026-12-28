/**
 * 唤醒（powerMonitor resume）时要立刻问：睡着时定时器不走。
 * 纯模块：定时器可注入，不 import electron。
 */
import { ALWAYS_ON, type InterconnectSwitch } from "../remote/interconnect-switch.ts";
import { HANDOFF_CHECK_MS, type HandoffService } from "./service.ts";

export class HandoffWatcher {
  private readonly service: Pick<HandoffService, "checkAll">;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private timer: unknown = null;
  private running = false;
  /** 正在问的那一轮里又来了 kick（唤醒 / 启动）：那一轮结束后立刻再问一轮；值 = 那一轮要不要无视退避 */
  private again: boolean | null = null;
  private stopped = false;
  private readonly interconnect: InterconnectSwitch;

  constructor(
    service: Pick<HandoffService, "checkAll">,
    timers: { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
      set: (run, ms) => {
        const handle = setTimeout(run, ms);
        handle.unref();
        return handle;
      },
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    /** 关着时不问、不排；开回来立刻问一轮（关着那段时间里交出去的活多半已经做完了） */
    interconnect: InterconnectSwitch = ALWAYS_ON,
  ) {
    this.service = service;
    this.interconnect = interconnect;
    this.setTimer = timers.set;
    this.clearTimer = timers.clear;
    interconnect.onChange((on) => {
      if (on) this.kick(true);
      else this.clearPending();
    });
  }

  private clearPending(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.again = null;
  }

  /** force 不管退避（启动 / 唤醒） */
  kick(force: boolean): void {
    if (this.stopped || !this.interconnect.on()) return;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.running) {
      // 正在问的那一轮可能是唤醒之前开始的（问到一半睡着了）：结束后立刻再问一轮，force 取几次 kick 的「或」——
      // 唤醒来的 kick 要无视退避，不能因为撞上了一轮就被吞掉
      this.again = (this.again ?? false) || force;
      return;
    }
    this.running = true;
    void this.service
      .checkAll(force)
      .catch((cause: unknown) => {
        console.error("[handoff] 看守这一轮出错", cause);
        return true;
      })
      .then((anyRunning) => {
        this.running = false;
        const again = this.again;
        this.again = null;
        if (again !== null) {
          this.kick(again);
          return;
        }
        if (anyRunning) this.schedule(HANDOFF_CHECK_MS);
      });
  }

  ensure(): void {
    if (this.stopped || this.timer !== null || this.running) return;
    this.schedule(HANDOFF_CHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped || !this.interconnect.on()) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.kick(false);
    }, ms);
  }
}
