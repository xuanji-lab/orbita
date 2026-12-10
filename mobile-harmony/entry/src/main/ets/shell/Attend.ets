/**
 * 任务提醒的平台层：把 `attend/Policy.ets` 的纯策略接到 HarmonyOS 本地通知。
 *
 * 一条会话一个通知槽：同一会话的新提醒先 cancel 再 publish，保证仍会亮一下，而不是被同 id
 * 静默替换。通知只负责「打开这条会话」，绝不在通知里批准 / 回复 / 停止任何东西。
 *
 * 权限：首次进入主界面时问一次，答案记在 preferences（`orbita.notify`）。用户拒绝后不再自动弹；
 * 清单底部那条「通知没开」的提示由页面按 `needsAttention()` / `isAvailable()` 决定露不露，用户主动点
 * 「开启通知」走 `requestPermissionNow()`——不受 `asked` 阻止，系统不再弹就打开通知设置页。
 * 通知发送失败只记日志，不影响会话本身。
 *
 * 后台限制：HarmonyOS 可能冻结后台进程。这里只做「进程还活着时尽力发」；回前台的补报由页面调
 * `markLeave()` / `returnSummary()`——两边的会话状态一比，说一句「离开期间跑完几件」，不逐条弹。
 */
import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppState, AttendKind, AttendNotice, AttendSnapshot, Copy, diffAttend, SessionSummary } from 'common';

const DOMAIN: number = 0x0003;
const TAG: string = 'OrbitaAttend';
const STORE_NAME: string = 'orbita.notify';
const KEY_ASKED: string = 'asked.v1';
const BUNDLE_NAME: string = 'com.orbita.harmony';
const ABILITY_NAME: string = 'EntryAbility';

function describe(cause: Object): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/** 一条会话的稳定通知 id：同一会话永远落在同一个槽 */
function notificationId(sessionId: string): number {
  let hash: number = 7;
  for (let i = 0; i < sessionId.length; i += 1) {
    hash = (hash * 31 + sessionId.charCodeAt(i)) | 0;
  }
  return 100000 + Math.abs(hash % 800000);
}

/** AppState → 策略层快照 */
function snapshotOf(state: AppState, visible: boolean): AttendSnapshot {
  const snapshot: AttendSnapshot = {
    sessions: state.sessions,
    order: state.order,
    openId: state.openId,
    visible: visible,
    connected: state.link.kind === 'open',
  };
  return snapshot;
}

export class Attend {
  private previous: AttendSnapshot | null = null;
  private context: common.UIAbilityContext | null = null;
  private store: preferences.Preferences | null = null;
  private started: boolean = false;
  private asked: boolean = false;
  private ready: boolean = false;
  /** 权限只查一次；用户后来在系统设置里改了，回前台由 `refreshPermission()` 重查 */
  private checked: boolean = false;
  /** 成功查过一次权限（= `ready` 可信）；没查到时不当成「没开」，免得一启动就闪一条假提示 */
  private known: boolean = false;
  /** 当前真的发出去过的通知（按 sessionId）；没有它就不要盲目 cancel */
  private posted: Set<string> = new Set<string>();
  /** 进后台那一刻每条会话的状态（id → state）；回前台做补报用 */
  private leaveStates: Map<string, string> | null = null;

  /** 读权限询问记录；失败只降级成「这次还没问过」 */
  async start(context: common.UIAbilityContext): Promise<void> {
    this.context = context;
    try {
      const options: preferences.Options = { name: STORE_NAME };
      const store = await preferences.getPreferences(context, options);
      this.store = store;
      const saved: preferences.ValueType = await store.get(KEY_ASKED, false);
      this.asked = typeof saved === 'boolean' ? saved as boolean : false;
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知设置没读到：%{public}s', describe(cause));
    }
    this.started = true;
  }

  /** 首次进入主界面时问一次；用户已拒绝过就不再弹（返回的 promise 只用于「查完 / 弹完」这件事） */
  async ensurePermission(): Promise<void> {
    if (!this.started || this.checked) {
      return;
    }
    await this.firstCheck();
  }

  /** 通知开着吗（最近一次查询的结果；没查过 = false，界面配合 `needsAttention()` 用） */
  isAvailable(): boolean {
    return this.ready;
  }

  /** 查过了、而且确定没开：清单底部那条安静提示按它决定露不露 */
  needsAttention(): boolean {
    return this.known && !this.ready;
  }

  /** 权限查到了没有（设置页的「未知」靠它区分：没查到不等于没开） */
  statusKnown(): boolean {
    return this.known;
  }

  /**
   * 用户主动点了「开启通知」：不受 `asked` 阻止——再请求一次系统弹窗（用户可能在系统设置里改过、
   * 也可能想重新授权）；系统不再弹（拒绝过）就直接打开本应用的通知设置页，最终仍由用户自己定。
   * 返回查完之后「通知开着吗」。
   */
  async requestPermissionNow(): Promise<boolean> {
    if (!this.started) {
      return false;
    }
    const context = this.context;
    await this.query();
    if (this.ready) {
      return true;
    }
    if (context === null) {
      return false;
    }
    this.checked = true;
    if (!this.asked) {
      this.asked = true;
      this.rememberAsked();
    }
    try {
      await notificationManager.requestEnableNotification(context);
    } catch (cause) {
      // 1600004：用户在系统弹窗里拒绝了；这时系统不再重复弹，下面改走设置页
      hilog.warn(DOMAIN, TAG, '通知权限没打开：%{public}s', describe(cause));
    }
    await this.query();
    if (this.ready) {
      return true;
    }
    try {
      await notificationManager.openNotificationSettings(context);
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知设置页没打开：%{public}s', describe(cause));
    }
    return false;
  }

  /** 回前台时安静重查一次：用户在系统设置里开了 / 关了，回到 app 就跟上（不弹窗） */
  async refreshPermission(): Promise<void> {
    if (!this.started) {
      return;
    }
    if (!this.checked) {
      await this.ensurePermission();
      return;
    }
    await this.query();
  }

  /** 进后台：记下此刻每条会话的状态，回前台的补报拿它比 */
  markLeave(state: AppState): void {
    const states: Map<string, string> = new Map<string, string>();
    state.sessions.forEach((row: SessionSummary, id: string): void => {
      states.set(id, row.state);
    });
    this.leaveStates = states;
  }

  /**
   * 回前台的一句补报：离开期间变成「跑完 / 出错 / 等你」的有几件（不算正打开的那条）。
   * 只在第一次调用时算（基准用完就丢）：进程被冻结时逐条通知发不出去，这句是补给人看的汇总。
   * 返回 '' = 没有基准或没有可说的。
   */
  returnSummary(state: AppState): string {
    const before = this.leaveStates;
    this.leaveStates = null;
    if (before === null) {
      return '';
    }
    let done: number = 0;
    let failed: number = 0;
    let waiting: number = 0;
    for (let i = 0; i < state.order.length; i += 1) {
      const id: string = state.order[i];
      const row = state.sessions.get(id);
      if (row === undefined || id === state.openId) {
        continue;
      }
      const was = before.get(id);
      const previous: string = was === undefined ? 'idle' : was;
      if (row.state === 'done' && previous !== 'done') {
        done += 1;
      } else if (row.state === 'failed' && previous !== 'failed') {
        failed += 1;
      } else if (row.state === 'waiting' && previous !== 'waiting') {
        waiting += 1;
      }
    }
    return Copy.returnSummary(done, failed, waiting);
  }

  /** 观察一次状态；只在前台 / 后台切换与状态推送时调用 */
  observe(state: AppState, visible: boolean): void {
    const next: AttendSnapshot = snapshotOf(state, visible);
    const notices: AttendNotice[] = diffAttend(this.previous, next);
    this.previous = next;
    if (!this.ready) {
      return;
    }
    for (let i = 0; i < notices.length; i += 1) {
      this.show(notices[i]);
    }
  }

  /** 打开 / 回到前台 / 这一轮重新开始时，把这条会话的提醒收起来 */
  clear(sessionId: string): void {
    if (sessionId === '' || !this.posted.has(sessionId)) {
      return;
    }
    this.posted.delete(sessionId);
    notificationManager.cancel(notificationId(sessionId)).catch((cause: Object): void => {
      hilog.debug(DOMAIN, TAG, '取消通知跳过：%{public}s', describe(cause));
    });
  }

  /** 读一次权限状态；第一次进入主界面时问一次，用户拒绝后不再重复弹 */
  private async firstCheck(): Promise<void> {
    this.checked = true;
    await this.query();
    if (this.ready || this.asked) {
      return;
    }
    this.asked = true;
    this.rememberAsked();
    const context = this.context;
    if (context === null) {
      return;
    }
    try {
      await notificationManager.requestEnableNotification(context);
      this.ready = await notificationManager.isNotificationEnabled();
      this.known = true;
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知权限没打开：%{public}s', describe(cause));
    }
  }

  /** 查一次「通知开着吗」；读不到就维持上一次的结论（不把清单那条提示点亮） */
  private async query(): Promise<void> {
    try {
      this.ready = await notificationManager.isNotificationEnabled();
      this.known = true;
      this.checked = true;
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知可用性没读到：%{public}s', describe(cause));
    }
  }

  private rememberAsked(): void {
    const store = this.store;
    if (store === null) {
      return;
    }
    store.put(KEY_ASKED, true).then((): void => {
      store.flush().catch((): void => {
      });
    }).catch((cause: Object): void => {
      hilog.warn(DOMAIN, TAG, '通知设置没写下去：%{public}s', describe(cause));
    });
  }

  private async show(notice: AttendNotice): Promise<void> {
    const id: number = notificationId(notice.sessionId);
    const title: string = notice.title !== '' ? notice.title : Copy.tasks;
    const text: string = this.textOf(notice);
    const agent: WantAgent | null = await this.wantAgentOf(notice.sessionId, id);
    const request: notificationManager.NotificationRequest = {
      id: id,
      content: {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: { title: title, text: text },
      },
      notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION,
      tapDismissed: true,
    };
    if (agent !== null) {
      request.wantAgent = agent;
    }
    try {
      // 同一会话有新提醒：先取消再发，保证仍会亮一下，而不是被同 id 静默替换
      await notificationManager.cancel(id);
    } catch (cause) {
      // 没有旧通知是正常情况
    }
    try {
      await notificationManager.publish(request);
      this.posted.add(notice.sessionId);
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知没发出去：%{public}s', describe(cause));
    }
  }

  private textOf(notice: AttendNotice): string {
    let lead: string = Copy.notifyDone;
    if (notice.kind === AttendKind.Failed) {
      lead = Copy.notifyFailed;
    } else if (notice.kind === AttendKind.Waiting) {
      lead = Copy.notifyWaiting;
    }
    return notice.line === '' ? `${lead} · ${Copy.notifyNoLine}` : `${lead} · ${notice.line}`;
  }

  private async wantAgentOf(sessionId: string, requestCode: number): Promise<WantAgent | null> {
    const info: wantAgent.WantAgentInfo = {
      wants: [{
        bundleName: BUNDLE_NAME,
        abilityName: ABILITY_NAME,
        parameters: { sessionId: sessionId },
      }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: requestCode,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
    };
    try {
      return await wantAgent.getWantAgent(info);
    } catch (cause) {
      hilog.warn(DOMAIN, TAG, '通知点击目标没建出来：%{public}s', describe(cause));
      return null;
    }
  }
}
