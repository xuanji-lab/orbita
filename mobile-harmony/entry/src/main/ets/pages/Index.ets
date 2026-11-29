/**
 * 根页面：Navigation + NavPathStack 路由，三处内容——配对页（未配对）/ 清单（已配对）/ 对话 / 探针。
 *
 * 为什么用 Navigation 而不是 router：下一步平板要做「清单 + 对话」双栏，Navigation 的
 * `NavigationMode` 与 NavPathStack 是唯一的升级路径；router.pushUrl 只能在页面间换，立不起双栏，
 * 两套路由并存还会争系统返回。这一版固定 `NavigationMode.Stack`（单栏），双栏等平板阶段再开。
 *
 * 多端：窗口内容尺寸（vp）由 `shell/Breakpoint.ets` 的 `WindowSizeWatcher` 盯住——
 * 2in1 自由窗口与平板分屏下不能拿整屏高度当窗口高度。宽窗口（lg/xl）里把单栏内容限到 720vp 并居中，
 * 手机与平板竖屏不受影响。
 *
 * 数据：`store/Boot.ets` 组装出的 `Controller` 是唯一真源，这里只做两件事——
 * 1. `aboutToAppear` 调 `boot.start()`：有凭据直接进 main 并起常驻连接，没有就停在配对页；
 * 2. `subscribe` 把 `AppState` 镜像成本页的 `@State`（可观察的字符串 / 数组 / 数字），
 *    再按 props 送给四屏。界面不自己存业务状态，动作一律回调 `Controller`。
 *
 * 开发入口只剩两颗：「主题」与「协议探针」——探针排障要用，主题用来核对深浅色。
 * 数据集 / 链接状态那两颗演示键随真数据一起来掉了（`model/` 下的假数据不再被界面引用）。
 */
import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { KeyboardAvoidMode } from '@kit.ArkUI';
import { TailEntry } from '../protocol/Wire';
import { SessionSummary } from '../protocol/Wire';
import { AppState, ChatSlot, Controller, PendingReply } from '../store/Controller';
import { Boot } from '../store/Boot';
import {
  BreakpointName,
  breakpointOf,
  SMALL_HEIGHT,
  WindowSizeWatcher,
  WindowViewport,
} from '../shell/Breakpoint';
import { paletteOf } from '../theme/Tokens';
import { ChatScreen, QueueView } from '../ui/ChatScreen';
import { ListScreen } from '../ui/ListScreen';
import { PairScreen } from '../ui/PairScreen';
import { Probe } from './Probe';

/** 宽窗口里单栏内容的最大宽度（vp）：再宽也不拉满，读起来不散 */
const CONTENT_MAX_WIDTH: number = 720;

@Entry
@Component
struct Index {
  /** boot | pair | main（照 Controller 的 AppState.phase） */
  @State phase: string = 'boot';
  /** 深色 = 玄 */
  @State dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @State linkKind: string = 'stopped';
  /** 电脑名（连接状态里报的；没连上时用凭据里的） */
  @State hostName: string = '';
  /** 配对时的地址，主机条用它判「经 Tailscale / 经局域网」 */
  @State address: string = '';
  /** 断线时「最后同步」的时刻；0 = 还没断过 */
  @State lastSyncAt: number = 0;
  /** loading | ready | failed */
  @State listState: string = 'loading';
  /** 电脑上的清单比这份多（tail 只放得下最近的一批） */
  @State truncated: boolean = false;
  /** 清单，已按 `AppState.order` 排好 */
  @State sessions: SessionSummary[] = [];
  /** 这次打开过的「跑完 / 出错」（返回清单后离组） */
  @State viewed: string[] = [];
  /** 配对页：正在配对 / 失败分型 / 上次输的地址 */
  @State pairingBusy: boolean = false;
  @State pairingProblem: string = '';
  @State pairingAddress: string = '';
  /** 打开着的会话 id（'' = 没开） */
  @State openId: string = '';
  /** 打开着的那条：标题、工作区、状态（已把「打开那一刻」的跑完 / 出错算进去） */
  @State chatTitle: string = '';
  @State chatWorkspace: string = '';
  @State chatState: string = '';
  @State chatRunning: boolean = false;
  /** 尾部（停在最后一条；往上翻会接在头里） */
  @State chatEntries: TailEntry[] = [];
  @State chatHasMore: boolean = false;
  @State chatLoading: boolean = false;
  @State chatLoadingOlder: boolean = false;
  @State chatFailed: boolean = false;
  /** 这条会话的排队条（sending | queued | failed；sent 的由界面自己收起来） */
  @State chatReplies: QueueView[] = [];
  @State chatStopFailed: boolean = false;
  /** 窗口内容尺寸（vp）；拿不到窗口时按大屏兜底（900 高 = 不收紧组上限） */
  @State windowWidth: number = 360;
  @State windowHeight: number = 900;
  private stack: NavPathStack = new NavPathStack();
  private watcher: WindowSizeWatcher = new WindowSizeWatcher();
  private controller: Controller | null = null;
  private unsubscribe: (() => void) | null = null;

  aboutToAppear(): void {
    // 键盘弹起时压缩页面高度，而不是把整页往上推——默认 OFFSET 会把对话页顶栏
    // （返回 / 标题 / 停止键）推出屏幕外（2026-11-29 真机联调发现）
    this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
    // 一上来跟随系统深浅色；底部「开发」抽屉里的主题键可以手动覆盖它
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.dark = ctx.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    } catch (e) {
      this.dark = false;
    }
    // 窗口内容尺寸（不是整屏）：断点与小屏判断都跟着它走
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.watcher.start(ctx, (viewport: WindowViewport) => {
        this.windowWidth = viewport.width;
        this.windowHeight = viewport.height;
      });
    } catch (e) {
      // 拿不到窗口就按大屏处理：宁可不收紧，也不要在能放下的屏幕上少露两行
      this.windowWidth = 360;
      this.windowHeight = 900;
    }
    // 组装 + 启动：有凭据 → 进 main 并起连接；没有 → 停在配对页（都由 state 推过来）
    const boot = new Boot((): number => Date.now());
    const controller = boot.value;
    this.controller = controller;
    this.unsubscribe = controller.subscribe((state: AppState): void => {
      this.applyState(state);
    });
    this.applyState(controller.getState());
    boot.start().then((): void => {
    }, (): void => {
    });
  }

  aboutToDisappear(): void {
    this.watcher.stop();
    if (this.unsubscribe !== null) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /** `AppState` → 本页的可观察字段（每次都整份覆盖；旧快照不改） */
  private applyState(state: AppState): void {
    this.phase = state.phase;
    this.linkKind = state.link.kind;
    this.listState = state.listState;
    this.truncated = state.truncated;
    this.lastSyncAt = state.link.kind === 'open' ? 0 : state.link.since;

    // 电脑名：连上后以电脑自报的为准，没连上时用凭据里的
    if (state.link.kind === 'open') {
      this.hostName = state.link.hostName;
    } else if (state.credentials !== null) {
      this.hostName = state.credentials.hostName;
    } else {
      this.hostName = state.hostName;
    }
    if (state.credentials !== null) {
      this.address = state.credentials.address;
    } else {
      this.address = state.pairing.address;
    }

    this.pairingBusy = state.pairing.busy;
    this.pairingProblem = state.pairing.problem;
    this.pairingAddress = state.pairing.address;

    // 清单：顺序真源是 order，Map 只按 id 取
    const list: SessionSummary[] = [];
    for (let i = 0; i < state.order.length; i += 1) {
      const row = state.sessions.get(state.order[i]);
      if (row !== undefined) {
        list.push(row);
      }
    }
    this.sessions = list;

    const viewed: string[] = [];
    state.viewed.forEach((id: string): void => {
      viewed.push(id);
    });
    this.viewed = viewed;

    this.openId = state.openId;
    this.chatStopFailed = state.stopFailed;
    this.applyOpenSession(state);
  }

  /** 打开着的那条会话：摘要、槽（loading / 尾部）、排队条 */
  private applyOpenSession(state: AppState): void {
    if (state.openId === '') {
      this.chatTitle = '';
      this.chatWorkspace = '';
      this.chatState = '';
      this.chatRunning = false;
      this.chatEntries = [];
      this.chatHasMore = false;
      this.chatLoading = false;
      this.chatLoadingOlder = false;
      this.chatFailed = false;
      this.chatReplies = [];
      return;
    }

    const row = state.sessions.get(state.openId);
    if (row === undefined) {
      this.chatTitle = '';
      this.chatWorkspace = '';
      this.chatState = '';
      this.chatRunning = false;
    } else {
      this.chatTitle = row.title;
      this.chatWorkspace = row.workspaceName === null ? '' : row.workspaceName;
      // 打开那一刻是跑完 / 出错、未读清掉后电脑推成 idle：顶栏仍写原来那个词
      if (row.state === 'idle' && state.openedState !== '') {
        this.chatState = state.openedState;
      } else {
        this.chatState = row.state;
      }
      this.chatRunning = row.state === 'running';
    }

    const slot: ChatSlot | undefined = state.chats.get(state.openId);
    if (slot === undefined) {
      this.chatEntries = [];
      this.chatHasMore = false;
      this.chatLoading = false;
      this.chatLoadingOlder = false;
      this.chatFailed = false;
    } else {
      if (slot.tail === null) {
        this.chatEntries = [];
        this.chatHasMore = false;
      } else {
        this.chatEntries = slot.tail.entries;
        this.chatHasMore = slot.tail.hasMore;
      }
      this.chatLoading = slot.loading;
      this.chatLoadingOlder = slot.loadingOlder;
      this.chatFailed = slot.failed;
    }

    // 只取这条会话的排队条：别的会话留在后台，切回来还在
    const queue: QueueView[] = [];
    for (let i = 0; i < state.replies.length; i += 1) {
      const item: PendingReply = state.replies[i];
      if (item.sessionId === state.openId) {
        const view: QueueView = {
          requestId: item.requestId,
          text: item.text,
          status: item.status,
          error: item.error === null ? '' : item.error.message,
        };
        queue.push(view);
      }
    }
    this.chatReplies = queue;
  }

  private breakpoint(): string {
    return breakpointOf(this.windowWidth);
  }

  /** lg / xl：宽窗口（平板横屏、2in1 拉大），单栏内容限宽居中 */
  private wide(): boolean {
    const bp: string = this.breakpoint();
    return bp === BreakpointName.Lg || bp === BreakpointName.Xl;
  }

  /** 配对：交给 Controller（地址解析、凭据落盘、进 main 都在那边） */
  private pair(address: string, code: string): void {
    if (this.controller !== null) {
      this.controller.pair(address, code);
    }
  }

  /** 断线里的重试 / 宽限窗用完后重开一个窗 */
  private retry(): void {
    if (this.controller !== null) {
      this.controller.retry();
    }
  }

  /** 电脑认不出这台手机了：丢凭据、回配对页 */
  private rePair(): void {
    if (this.controller !== null) {
      this.controller.rePair();
    }
  }

  private open(id: string): void {
    if (this.controller !== null) {
      this.controller.openSession(id);
    }
    this.stack.pushPath({ name: 'chat' });
  }

  private close(): void {
    if (this.controller !== null) {
      this.controller.closeSession();
    }
    this.stack.pop();
  }

  /** 发一句：false = 前提不成立（断线 / 队列满），界面据此把草稿还回去 */
  private send(text: string): Promise<boolean> {
    if (this.controller === null) {
      return Promise.resolve(false);
    }
    return this.controller.sendReply(text);
  }

  private stop(): void {
    if (this.controller !== null) {
      this.controller.stop();
    }
  }

  private loadEarlier(): void {
    if (this.controller !== null) {
      this.controller.loadEarlier();
    }
  }

  private dismissReply(requestId: string): void {
    if (this.controller !== null) {
      this.controller.dismissReply(requestId);
    }
  }

  /** NavPathStack 的目的地：对话与协议探针（名字不带参数，会话 id 从 openId 取） */
  @Builder
  destination(name: string) {
    if (name === 'chat') {
      NavDestination() {
        ChatScreen({
          dark: this.dark,
          linkKind: this.linkKind,
          title: this.chatTitle,
          workspace: this.chatWorkspace,
          sessionState: this.chatState,
          running: this.chatRunning,
          entries: this.chatEntries,
          hasMore: this.chatHasMore,
          loading: this.chatLoading,
          loadingOlder: this.chatLoadingOlder,
          failed: this.chatFailed,
          replies: this.chatReplies,
          stopFailed: this.chatStopFailed,
          onBack: () => {
            this.close();
          },
          onRetry: () => {
            this.retry();
          },
          onSend: (text: string): Promise<boolean> => this.send(text),
          onStop: () => {
            this.stop();
          },
          onLoadEarlier: () => {
            this.loadEarlier();
          },
          onDismiss: (requestId: string) => {
            this.dismissReply(requestId);
          },
        })
      }
      .hideTitleBar(true)
    } else if (name === 'probe') {
      NavDestination() {
        Probe({
          dark: this.dark,
          onBack: () => {
            this.stack.pop();
          },
        })
      }
      .hideTitleBar(true)
    }
  }

  build() {
    Stack() {
      Column() {
        Navigation(this.stack) {
          if (this.phase === 'main') {
            ListScreen({
              dark: this.dark,
              linkKind: this.linkKind,
              listState: this.listState,
              truncated: this.truncated,
              sessions: this.sessions,
              viewed: this.viewed,
              small: this.windowHeight < SMALL_HEIGHT,
              hostName: this.hostName,
              address: this.address,
              lastSyncAt: this.lastSyncAt,
              onOpenSession: (id: string) => {
                this.open(id);
              },
              onRetry: () => {
                this.retry();
              },
              onRePair: () => {
                this.rePair();
              },
              onToggleDark: () => {
                this.dark = !this.dark;
              },
              onProbe: () => {
                this.stack.pushPath({ name: 'probe' });
              },
            })
          } else if (this.phase === 'pair') {
            PairScreen({
              dark: this.dark,
              busy: this.pairingBusy,
              problem: this.pairingProblem,
              initialAddress: this.pairingAddress,
              onSubmit: (address: string, code: string) => {
                this.pair(address, code);
              },
            })
          } else {
            // boot：读凭据是几毫秒的事，只画底色，不闪一下配对页
            Column()
              .width('100%')
              .height('100%')
          }
        }
        .navDestination(this.destination)
        .mode(NavigationMode.Stack)
        .hideTitleBar(true)
        .hideToolBar(true)
        .width('100%')
        .height('100%')
      }
      .width('100%')
      .height('100%')
      // 宽窗口（lg/xl）限到 720vp 并居中；窄窗口里 maxWidth 等于窗宽，等于不限
      .constraintSize({ maxWidth: this.wide() ? CONTENT_MAX_WIDTH : this.windowWidth })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
