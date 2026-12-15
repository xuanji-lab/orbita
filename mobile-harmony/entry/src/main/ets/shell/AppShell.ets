/**
 * 应用外壳：一个 `Navigation` 按窗口宽窄在「单栏」与「双栏」之间切换，返回栈也只在文件里管。
 *
 * - 手机与窄窗口（xs / sm / md，< 840vp）：`NavigationMode.Stack`，与这一版之前完全一致——
 *   Navigation 的子组件是清单（未配对时是配对页），点一条会话 `pushPath('chat')` 推出对话页，
 *   返回退回清单。
 * - 平板宽窗口（lg ≥ 840vp / xl）：`NavigationMode.Split`，子组件成为左栏（清单，宽 320vp；
 *   xl 360vp），右栏是 NavDestination：开着会话时是对话，没开时是一句空态。
 *
 * 为什么用 Navigation 的分栏、不自己写 Row 两栏：分栏自带栏宽约束、分隔线、系统返回与手势语义；
 * 手写两栏会把这些都丢掉（`pages/Index.ets` 顶部有同一段理由）。
 *
 * 为什么内容由这里画、而不是父页面传 @Builder 进来：父页面的 @Builder 被当 `@BuilderParam` 调用时，
 * 里面的 `this` 绑定与父页面的状态订阅都依赖框架的实现细节；而三屏（清单 / 配对 / 对话）本来就是
 * props 进、回调出的纯展示组件。这里照原样把 props 转给它们，跨组件边界只有数据，没有隐式绑定。
 *
 * 栈里只有两页：`chat`（右栏 / 推出来的对话页）与 `probe`（协议探针，两种模式都叠在最上层）。
 * 「右栏空态」不是单独一页——`chat` 页在没有打开会话时画空态，所以双栏里关掉会话只换内容、
 * 不动返回栈：返回键只清右栏，不退出清单。
 *
 * 断点变化（拖窗口 / 分屏 / 旋转）只调 `sync`，它把返回栈收敛到目标状态，反复调结果一样：
 * 宽 → 窄时栈顶的 `chat` 自然成为「push 到对话」的等价状态；窄 → 宽时栈顶的 `chat` 落到右栏。
 */
import { common } from '@kit.AbilityKit';
import { Copy, Metrics, SendProblem, SessionSummary, TailEntry, paletteOf } from 'common';
import { BreakpointName, isSplitBreakpoint, readWidthOf } from './Breakpoint';
import { isEscape } from './Keys';
import { ChatScreen, QueueView } from '../ui/ChatScreen';
import { ListScreen } from '../ui/ListScreen';
import { PairScreen } from '../ui/PairScreen';
import { PanelEmpty } from '../ui/PanelEmpty';
import { Probe } from '../pages/Probe';

/** 路由名：只在 shell 里用，不写进别处 */
class ShellRoute {
  static readonly Chat: string = 'chat';
  static readonly Probe: string = 'probe';
}

/** 左栏宽度（vp）：lg 320，xl 360 */
const NAV_BAR_LG: number = 320;
const NAV_BAR_XL: number = 360;

@Component
export struct AppShell {
  // —————————————————— 窗口与配对 ——————————————————
  /** 断点（父页面按窗口内容宽度算好送进来） */
  @Prop @Watch('onLayoutChanged') breakpoint: string = BreakpointName.Sm;
  /** boot | pair | main（照 `Controller` 的 `AppState.phase`）：main 才分栏 */
  @Prop @Watch('onLayoutChanged') phase: string = 'boot';
  /** 窗口内容高度 < 800vp：清单的组上限收紧（只与高度有关，宽度不变它） */
  @Prop small: boolean = false;
  /** 深色 = 玄 */
  @Prop dark: boolean = false;

  // —————————————————— 连接 ——————————————————
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  @Prop hostName: string = '';
  @Prop address: string = '';
  @Prop lastSyncAt: number = 0;

  // —————————————————— 清单 ——————————————————
  /** loading | ready | failed */
  @Prop listState: string = 'loading';
  @Prop truncated: boolean = false;
  @Prop sessions: SessionSummary[] = [];
  /** 这次打开过的「跑完 / 出错」 */
  @Prop viewed: string[] = [];
  /** 未读（本地「读到哪儿」派生的会话 id）：清单在标题前画一枚小圆点 */
  @Prop unread: string[] = [];
  /** 通知确定没开：清单底部一句安静提示 + 「开启通知」 */
  @Prop notifyBlocked: boolean = false;
  /** 回前台的一句补报（'' = 不显示） */
  @Prop recap: string = '';

  // —————————————————— 配对页 ——————————————————
  @Prop pairingBusy: boolean = false;
  @Prop pairingProblem: string = '';
  @Prop pairingAddress: string = '';

  // —————————————————— 对话 ——————————————————
  /** 打开着的会话 id（'' = 没开）：切栏与返回栈都看它 */
  @Prop @Watch('onSelectionChanged') openId: string = '';
  @Prop chatTitle: string = '';
  @Prop chatWorkspace: string = '';
  @Prop chatState: string = '';
  @Prop chatRunning: boolean = false;
  @Prop chatEntries: TailEntry[] = [];
  @Prop chatHasMore: boolean = false;
  @Prop chatLoading: boolean = false;
  @Prop chatLoadingOlder: boolean = false;
  @Prop chatFailed: boolean = false;
  @Prop chatReplies: QueueView[] = [];
  @Prop chatStopFailed: boolean = false;

  // —————————————————— 动作（数据仍在父页面的 Controller） ——————————————————
  /** 选一条会话：父页面只开数据（`Controller.openSession`） */
  onSelect: (id: string) => void = () => {
  };
  /** 关掉打开着的会话：父页面只关数据（`Controller.closeSession`） */
  onClose: () => void = () => {
  };
  onRetry: () => void = () => {
  };
  onRePair: () => void = () => {
  };
  onPair: (address: string, code: string) => void = () => {
  };
  /** 发一句：'' = 交给电脑了；其余是没交出去的原因（断线 / 队列满 …），对话页据此提示并留草稿 */
  onSend: (text: string) => Promise<string> = (): Promise<string> => {
    return Promise.resolve(SendProblem.Offline);
  };
  onStop: () => void = () => {
  };
  onLoadEarlier: () => void = () => {
  };
  onDismiss: (requestId: string) => void = () => {
  };
  /** 用户主动点「开启通知」 */
  onEnableNotify: () => void = () => {
  };
  /** 收起回前台的补报 */
  onDismissRecap: () => void = () => {
  };

  private stack: NavPathStack = new NavPathStack();

  aboutToAppear(): void {
    // 首帧就可能是宽窗口（父页面在自己的 aboutToAppear 里已经拿到窗口尺寸），
    // 这时不会有 @Watch：右栏要在这里自己立起来
    this.sync();
  }

  /** 已配对（main）：只有它会分栏 */
  private isPaired(): boolean {
    return this.phase === 'main';
  }

  /** 双栏：已配对 + lg / xl */
  private split(): boolean {
    return this.isPaired() && isSplitBreakpoint(this.breakpoint);
  }

  /** 左栏宽度：xl 放宽到 360，其余 320 */
  private navBarWidth(): number {
    return this.breakpoint === BreakpointName.Xl ? NAV_BAR_XL : NAV_BAR_LG;
  }

  /** 对话正文 / 输入台的宽上限：双栏里右栏可能很宽（xl 800，其余 720），单栏交给整窗（0 = 不限） */
  private chatMaxWidth(): number {
    return this.split() ? readWidthOf(this.breakpoint) : 0;
  }

  /**
   * Esc：对话页（栈顶是对话且开着一条）返回清单。
   * 为什么放在外壳：焦点可能在左栏清单上（键盘从清单里用回车开的会话），也可能在对话页里，
   * 两处的「返回」是同一件事；清单页（没开会话）上 Esc 不动作。
   */
  private onKey(event: KeyEvent): boolean {
    if (isEscape(event) && this.isPaired() && this.openId !== '' && this.topName() === ShellRoute.Chat) {
      this.backFromChat();
      return true;
    }
    return false;
  }

  private topName(): string {
    const names: string[] = this.stack.getAllPathName();
    return names.length === 0 ? '' : names[names.length - 1];
  }

  /** 双栏：右栏换成对话页（栈里始终只有一条，探针除外） */
  private showChat(): void {
    if (this.topName() === ShellRoute.Chat) {
      return;
    }
    if (this.stack.size() === 0) {
      this.stack.pushPath({ name: ShellRoute.Chat }, false);
    } else {
      this.stack.replacePath({ name: ShellRoute.Chat }, false);
    }
  }

  /** 单栏：把对话页推上去（已经在上面的不动） */
  private pushChat(): void {
    if (this.topName() !== ShellRoute.Chat) {
      this.stack.pushPath({ name: ShellRoute.Chat });
    }
  }

  /** 单栏：对话页收起来，退回清单 */
  private dropChat(): void {
    if (this.topName() === ShellRoute.Chat) {
      this.stack.pop();
    }
  }

  /** 收敛到目标状态；所有入口（选中、关掉、断点变化、配对状态变化）都调它 */
  private sync(): void {
    if (!this.isPaired()) {
      // 没配对：清单之外的东西都不该留着（重新配对时 phase 会退回 pair）
      if (this.stack.size() > 0) {
        this.stack.clear(false);
      }
      return;
    }
    if (this.split()) {
      if (this.topName() === ShellRoute.Probe) {
        return; // 探针叠在最上层，不动它
      }
      this.showChat();
      return;
    }
    if (this.openId === '') {
      this.dropChat();
    } else {
      this.pushChat();
    }
  }

  /** @Watch 可能落在父组件的渲染过程里：挪到下一拍再动返回栈 */
  private later(): void {
    setTimeout((): void => {
      this.sync();
    }, 0);
  }

  private onLayoutChanged(): void {
    this.later();
  }

  private onSelectionChanged(): void {
    this.later();
  }

  /** 清单里点了一条：先开数据，再按模式导航（不等 @Watch，同一拍里就完成） */
  private select(id: string): void {
    this.onSelect(id);
    if (this.split()) {
      this.showChat();
    } else {
      this.pushChat();
    }
  }

  /** 对话页返回：双栏只清右栏（不退出清单），单栏退回清单 */
  private backFromChat(): void {
    this.onClose();
    if (this.split()) {
      this.showChat(); // 栈不动：chat 页在没有 openId 时画空态
      return;
    }
    this.dropChat();
  }

  /** 探针返回：退回下面那一层（双栏里是对话页 / 空态，单栏里是清单） */
  private backFromProbe(): void {
    this.stack.pop();
    if (this.split() && this.stack.size() === 0) {
      this.showChat();
    }
  }

  /** 双栏里清单已经是根：再按返回就退到后台（与单栏在清单上按返回同义） */
  private toBackground(): void {
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      ctx.moveAbilityToBackground().then((): void => {
      }, (): void => {
      });
    } catch (e) {
      // 拿不到上下文就算了：返回被吞掉，总比把清单也退掉好
    }
  }

  /** 左栏 / 单栏内容：已配对是清单，未配对是配对页，boot 只画底色 */
  @Builder
  homePane() {
    if (this.isPaired()) {
      ListScreen({
        dark: this.dark,
        wide: isSplitBreakpoint(this.breakpoint),
        linkKind: this.linkKind,
        listState: this.listState,
        truncated: this.truncated,
        sessions: this.sessions,
        viewed: this.viewed,
        unread: this.unread,
        notifyBlocked: this.notifyBlocked,
        recap: this.recap,
        small: this.small,
        hostName: this.hostName,
        address: this.address,
        lastSyncAt: this.lastSyncAt,
        onOpenSession: (id: string) => {
          this.select(id);
        },
        onRetry: () => {
          this.onRetry();
        },
        onRePair: () => {
          this.onRePair();
        },
        onEnableNotify: () => {
          this.onEnableNotify();
        },
        onDismissRecap: () => {
          this.onDismissRecap();
        },
      })
    } else if (this.phase === 'pair') {
      PairScreen({
        dark: this.dark,
        busy: this.pairingBusy,
        problem: this.pairingProblem,
        initialAddress: this.pairingAddress,
        onSubmit: (address: string, code: string) => {
          this.onPair(address, code);
        },
      })
    } else {
      // boot：读凭据是几毫秒的事，只画底色，不闪一下配对页
      Column()
        .width('100%')
        .height('100%')
    }
  }

  /** 右栏 / 推出来的对话页 */
  @Builder
  chatPane() {
    ChatScreen({
      dark: this.dark,
      linkKind: this.linkKind,
      sessionId: this.openId,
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
      contentMaxWidth: this.chatMaxWidth(),
      onBack: () => {
        this.backFromChat();
      },
      onRetry: () => {
        this.onRetry();
      },
      onSend: (text: string): Promise<string> => this.onSend(text),
      onStop: () => {
        this.onStop();
      },
      onLoadEarlier: () => {
        this.onLoadEarlier();
      },
      onDismiss: (requestId: string) => {
        this.onDismiss(requestId);
      },
    })
  }

  /** 右栏空态：没选中会话时的一句话（文案在 `model/Copy.ets`） */
  @Builder
  emptyPane() {
    Column() {
      PanelEmpty({ dark: this.dark, text: Copy.splitEmpty, icon: 'list' })
    }
    .width('100%')
    .height('100%')
    .constraintSize({ maxWidth: 320 })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6 })
    .justifyContent(FlexAlign.Start)
    .alignItems(HorizontalAlign.Start)
    .backgroundColor(paletteOf(this.dark).bgApp)
  }

  /** NavPathStack 的目的地：对话（含右栏空态）与协议探针 */
  @Builder
  pageMap(name: string) {
    if (name === ShellRoute.Chat) {
      NavDestination() {
        if (this.openId === '') {
          this.emptyPane()
        } else {
          this.chatPane()
        }
      }
      .hideTitleBar(true)
      .onBackPressed((): boolean => {
        if (this.split() && this.openId === '') {
          this.toBackground();
        } else {
          this.backFromChat();
        }
        return true;
      })
    } else if (name === ShellRoute.Probe) {
      NavDestination() {
        Probe({
          dark: this.dark,
          onBack: () => {
            this.backFromProbe();
          },
        })
      }
      .hideTitleBar(true)
      .onBackPressed((): boolean => {
        this.backFromProbe();
        return true;
      })
    }
  }

  build() {
    Navigation(this.stack) {
      this.homePane()
    }
    .navDestination(this.pageMap)
    .mode(this.split() ? NavigationMode.Split : NavigationMode.Stack)
    .navBarWidth(this.navBarWidth())
    .hideTitleBar(true)
    .hideToolBar(true)
    .width('100%')
    .height('100%')
    // 键盘事件从获焦的组件往上冒泡，外壳兜底；自身也可获焦，这样清单 / 对话都没焦点时也收得到
    .focusable(true)
    .onKeyEvent((event: KeyEvent): boolean => this.onKey(event))
  }
}
