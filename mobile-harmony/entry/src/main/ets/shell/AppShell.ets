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
 * 栈里只有两页：`chat`（右栏 / 推出来的对话页）与 `probe`（协议探针，两种模式都叠在最上层），
 * 外加一页 `settings`（从清单主机条右端的齿轮进入）与一页 `new-task`（清单顶部的「新建任务」，
 * 只在电脑支持 `sessions.start` 时出现）。这两页都叠在对话页 / 空态之上；开着时不清算返回栈。
 * 「右栏空态」不是单独一页——`chat` 页在没有打开会话时画空态，所以双栏里关掉会话只换内容、
 * 不动返回栈：返回键只清右栏，不退出清单。
 *
 * 断点变化（拖窗口 / 分屏 / 旋转）只调 `sync`，它把返回栈收敛到目标状态，反复调结果一样：
 * 宽 → 窄时栈顶的 `chat` 自然成为「push 到对话」的等价状态；窄 → 宽时栈顶的 `chat` 落到右栏。
 */
import { common } from '@kit.AbilityKit';
import {
  ArtifactBlob,
  ArtifactInfo,
  AttachmentImage,
  AttachmentInfo,
  CancelOutcome,
  Copy,
  CreatedUpload,
  Metrics,
  SearchHit,
  SendProblem,
  SessionSummary,
  StartResult,
  TailEntry,
  UploadedChunk,
  WorkspaceOption,
  paletteOf
} from 'common';
import { BreakpointName, isSplitBreakpoint, readWidthOf } from './Breakpoint';
import { isEscape } from './Keys';
import { ChatScreen, QueueView } from '../ui/ChatScreen';
import { AttachmentViewerGate } from '../ui/AttachmentViewer';
import { ListScreen } from '../ui/ListScreen';
import { NewTaskScreen } from '../ui/NewTaskScreen';
import { PairScreen } from '../ui/PairScreen';
import { PanelEmpty } from '../ui/PanelEmpty';
import { SearchScreen } from '../ui/SearchScreen';
import { SettingsScreen } from '../ui/SettingsScreen';
import { Probe } from '../pages/Probe';

/** 路由名：只在 shell 里用，不写进别处 */
class ShellRoute {
  static readonly Chat: string = 'chat';
  static readonly Search: string = 'search';
  static readonly Settings: string = 'settings';
  static readonly NewTask: string = 'new-task';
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
  /** 电脑支持 `sessions.search`（清单末尾的「在全部消息里搜」入口） */
  @Prop canSearchAll: boolean = false;
  /** 电脑支持 `sessions.start`（清单顶部的「新建任务」入口；旧电脑不出现） */
  @Prop canStartTask: boolean = false;
  /** 新建任务超时后留的一句提示（'' = 不显示） */
  @Prop newTaskPending: string = '';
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
  /** 顶栏小行的型号 / 上下文用量（'' = 不知道）与流式回答（'' = 没有） */
  @Prop chatModel: string = '';
  /** 纯型号（不含 provider）：窄屏顶栏用 */
  @Prop chatModelName: string = '';
  @Prop chatUsage: string = '';
  @Prop chatLive: string = '';
  /** 电脑支持 `tail.plan` / `process.tools`（旧电脑不画这两块） */
  @Prop canPlan: boolean = false;
  @Prop canTools: boolean = false;
  /** 电脑支持 `session.attachments`（旧电脑不画附件入口） */
  @Prop canAttachments: boolean = false;
  @Prop attachments: AttachmentInfo[] = [];
  @Prop attachmentsLoading: boolean = false;
  @Prop attachmentsTruncated: boolean = false;
  @Prop attachmentsProblem: string = '';
  /** 电脑支持 `session.artifacts`（旧电脑不画产物入口） */
  @Prop canArtifacts: boolean = false;
  @Prop artifacts: ArtifactInfo[] = [];
  @Prop artifactsLoading: boolean = false;
  @Prop artifactsTruncated: boolean = false;
  @Prop artifactsProblem: string = '';
  @Prop chatHasMore: boolean = false;
  @Prop chatLoading: boolean = false;
  @Prop chatLoadingOlder: boolean = false;
  @Prop chatFailed: boolean = false;
  @Prop chatReplies: QueueView[] = [];
  @Prop chatStopFailed: boolean = false;
  /** 电脑支持 `reply.cancel`（旧电脑不画撤回入口） */
  @Prop canCancel: boolean = false;
  /** 从搜索结果打开的那条消息（'' = 不是） */
  @Prop chatAnchorId: string = '';
  /** 正停在一页旧消息上（`tail.changed` 只提示，不自动重拉） */
  @Prop chatAnchored: boolean = false;
  /** 锚点不在最近可读范围（已回到底部） */
  @Prop chatAnchorMiss: boolean = false;
  /** 锚点模式下下面有新消息到了 */
  @Prop chatNewBelow: boolean = false;

  // —————————————————— 搜索页 ——————————————————
  /** 搜索页开着没有（开着但输入为空也算） */
  @Prop @Watch('onLayoutChanged') searchOpen: boolean = false;
  @Prop searchQuery: string = '';
  @Prop searchHits: SearchHit[] = [];
  /** idle | loading | more | ready | failed */
  @Prop searchState: string = 'idle';
  @Prop searchHasMore: boolean = false;
  @Prop searchError: string = '';
  @Prop searchStale: boolean = false;
  @Prop searchTruncated: boolean = false;
  @Prop searchPartialSessions: number = 0;
  /** 最近搜索（最近在前，最多 5 个）：搜索页空输入时列出来 */
  @Prop recentSearches: string[] = [];

  // —————————————————— 设置页 ——————————————————
  /** 开着没有（导航在这里收敛：单栏叠加、双栏进右栏） */
  @Prop @Watch('onLayoutChanged') settingsOpen: boolean = false;

  // —————————————————— 新建任务 ——————————————————
  /** 新建任务页开着没有（同上：单栏叠加、双栏进右栏） */
  @Prop @Watch('onLayoutChanged') newTaskOpen: boolean = false;
  /** 电脑支持 `workspaces.list`：新建页才画工作区选择器 */
  @Prop canPickWorkspace: boolean = false;
  /** 电脑支持 `attachments.upload`：新建页才画添加附件入口 */
  @Prop canAttach: boolean = false;
  @Prop newTaskWorkspaces: WorkspaceOption[] = [];
  /** idle | loading | ready | failed */
  @Prop newTaskWorkspacesState: string = 'idle';
  /** '' = 没有；其余是 `offline | busy | failed | oldHost` */
  @Prop newTaskWorkspacesError: string = '';
  /** 通知权限查到了没有 / 开着没有 */
  @Prop notifyKnown: boolean = false;
  @Prop notifyOn: boolean = false;
  /** 对话缓存：有尾部的会话数 / 消息条数 */
  @Prop cacheSessions: number = 0;
  @Prop cacheEntries: number = 0;
  /** 应用版本（'' = 拿不到，界面写「未知」） */
  @Prop appVersion: string = '';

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
  /** 撤回一条排队回复；回 `CancelOutcome` 的码（'' = 已处理） */
  onCancel: (requestId: string) => Promise<string> = (): Promise<string> => {
    return Promise.resolve(CancelOutcome.Done);
  };
  /** 锚点模式下「回到底部」：拉最新一页并恢复自动重拉 */
  onBackToBottom: () => void = () => {
  };
  /** 重拉附件列表（面板打开 / 重试） */
  onRefreshAttachments: () => void = () => {
  };
  /** 读一张附件图片（分片拼好）；回 null = 被取消 */
  onLoadAttachmentImage: (name: string, onProgress: (done: number, total: number) => void) =>
    Promise<AttachmentImage | null> = (): Promise<AttachmentImage | null> => {
      return Promise.resolve(AttachmentImage.failed('failed'));
    };
  /** 叫停还在跑的拼图 */
  onCancelAttachmentLoad: () => void = () => {
  };
  /** 重拉产物列表（面板打开 / 重试） */
  onRefreshArtifacts: () => void = () => {
  };
  /** 读一个产物（文本 / 图片预览）；回 null = 被取消 */
  onLoadArtifact: (name: string, maxBytes: number, onProgress: (done: number, total: number) => void) =>
    Promise<ArtifactBlob | null> = (): Promise<ArtifactBlob | null> => {
      return Promise.resolve(ArtifactBlob.failed('failed'));
    };
  /** 保存一个产物到手机（选位置 + 分片写盘在页面层） */
  onSaveArtifact: (item: ArtifactInfo, onProgress: (done: number, total: number) => void) => Promise<string> =
    (): Promise<string> => {
      return Promise.resolve('failed');
    };
  /** 叫停还在跑的产物读取 / 保存 */
  onCancelArtifactLoad: () => void = () => {
  };
  onCancelArtifactSave: () => void = () => {
  };
  /** 清单里点「在全部消息里搜」 */
  onSearchAll: (query: string) => void = () => {
  };
  /** 搜索页输入变化（防抖在 Controller） */
  onSearchQuery: (text: string) => void = () => {
  };
  onSearchMore: () => void = () => {
  };
  onSearchRefresh: () => void = () => {
  };
  onSearchClose: () => void = () => {
  };
  /** 打开搜索结果（`entryId` 空 = 只开会话） */
  onSearchOpen: (sessionId: string, entryId: string) => void = () => {
  };
  /** 点「最近搜索」里的词：带进搜索页直接搜 */
  onPickRecent: (query: string) => void = () => {
  };
  /** 清空最近搜索 */
  onClearRecents: () => void = () => {
  };
  /** 清单下拉刷新：一次受 2.1s 限速的 `sessions.list`；回结果码 */
  onRefreshSessions: () => Promise<string> = (): Promise<string> => {
    return Promise.resolve('offline');
  };
  /** 用户主动点「开启通知」：返回查完之后「通知开着吗」（设置页据此就地刷状态） */
  onEnableNotify: () => Promise<boolean> = (): Promise<boolean> => {
    return Promise.resolve(false);
  };
  /** 清单主机条右端的齿轮：进设置页 */
  onOpenSettings: () => void = () => {
  };
  /** 设置页返回：关掉导航 */
  onCloseSettings: () => void = () => {
  };
  /** 设置页「清理对话缓存」（只动内存里的尾部） */
  onClearCache: () => void = () => {
  };
  /** 设置页「解除配对」（只清本地凭据，回配对页） */
  onUnpair: () => void = () => {
  };
  /** 收起回前台的补报 */
  onDismissRecap: () => void = () => {
  };
  /** 清单顶部「新建任务」：父页面打开新建页 */
  onNewTask: () => void = () => {
  };
  /** 新建页返回 / 超时后关页 */
  onNewTaskClose: () => void = () => {
  };
  /** 新建任务（`sessions.start`）：父页面交给 Controller，回结果 */
  onStartTask: (text: string, workspaceId: string, uploadIds: string[]) => Promise<StartResult> = (
    text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> => {
    return Promise.resolve(StartResult.fail('failed'));
  };
  /** 占一块上传暂存（`uploads.create`） */
  onCreateUpload: (name: string, mime: string, size: number) => Promise<CreatedUpload> =
    (name: string, mime: string, size: number): Promise<CreatedUpload> => {
      return Promise.resolve(CreatedUpload.fail('failed'));
    };
  /** 追加一片（`uploads.chunk`） */
  onUploadChunk: (uploadId: string, offset: number, bytes: string) => Promise<UploadedChunk> =
    (uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> => {
      return Promise.resolve(UploadedChunk.fail('failed'));
    };
  /** 新建任务超时（已建好）：父页面关页并在清单上留一句提示 */
  onNewTaskPending: () => void = () => {
  };
  /** 新建页重读工作区清单 */
  onRetryWorkspaces: () => void = () => {
  };
  /** 收起清单上的新建任务超时提示 */
  onDismissNewTaskPending: () => void = () => {
  };

  private stack: NavPathStack = new NavPathStack();
  /** 大图查看器的开关桥：系统返回 / Esc 先关图，不退出会话 */
  private readonly viewerGate: AttachmentViewerGate = new AttachmentViewerGate();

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
    if (isEscape(event) && this.topName() === ShellRoute.Settings) {
      this.onCloseSettings();
      return true;
    }
    if (isEscape(event) && this.isPaired() && this.topName() === ShellRoute.NewTask) {
      this.backFromNewTask();
      return true;
    }
    if (isEscape(event) && this.isPaired() && this.openId !== '' && this.topName() === ShellRoute.Chat) {
      if (this.viewerGate.open) {
        this.viewerGate.close();
      } else {
        this.backFromChat();
      }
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
    if (this.topName() === ShellRoute.Chat) {
      return; // 已经是右栏这一页：不重推，免得对话页重建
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

  /**
   * 收敛到目标状态；所有入口（选中、关掉、断点变化、配对状态变化、搜索 / 设置 / 新建任务开合）都调它。
   * 搜索页是**底座**：开着时单栏是「清单 → 搜索」，双栏是右栏；从搜索结果打开的对话叠在搜索之上，
   * 返回先回搜索结果，而不是直接回清单。
   */
  private sync(): void {
    if (!this.isPaired()) {
      // 没配对：清单之外的东西都不该留着（重新配对时 phase 会退回 pair）
      if (this.stack.size() > 0) {
        this.stack.clear(false);
      }
      return;
    }
    // 设置是叠在最上面的一页（单栏盖住清单 / 对话，双栏落在右栏）；开着时不让下面的收敛逻辑改返回栈
    if (this.settingsOpen) {
      if (this.topName() !== ShellRoute.Settings) {
        this.stack.pushPath({ name: ShellRoute.Settings });
      }
      return;
    }
    if (this.topName() === ShellRoute.Settings) {
      this.stack.pop();
    }
    // 新建任务与设置同一层：开着时不让下面的收敛逻辑改返回栈
    if (this.newTaskOpen) {
      if (this.topName() !== ShellRoute.NewTask) {
        this.stack.pushPath({ name: ShellRoute.NewTask });
      }
      return;
    }
    if (this.topName() === ShellRoute.NewTask) {
      this.stack.pop();
    }
    if (this.topName() === ShellRoute.Probe) {
      return; // 探针叠在最上层，不动它
    }
    if (this.split()) {
      this.syncSplitView();
    } else {
      this.syncStackView();
    }
  }

  /** 栈收敛成「[search] 或 [search, chat]」；不需要 search 的那一页去掉 */
  private settleSearchStack(): void {
    let names: string[] = this.stack.getAllPathName();
    if (names.length === 0 || names[0] !== ShellRoute.Search) {
      this.stack.clear(false);
      this.stack.pushPath({ name: ShellRoute.Search }, false);
      names = this.stack.getAllPathName();
    }
    // 已经是目标形态就别重推（重推会让对话页重建，草稿与阅读位置全丢）
    if (this.openId === '' && names.length === 1) {
      return;
    }
    if (this.openId !== '' && names.length === 2 && names[1] === ShellRoute.Chat) {
      return;
    }
    while (names.length > 1) {
      this.stack.pop(false);
      names = this.stack.getAllPathName();
    }
    if (this.openId !== '') {
      this.stack.pushPath({ name: ShellRoute.Chat }, false);
    }
  }

  /** 单栏：清单是 Navigation 的根；搜索开着时推搜索，对话再推在搜索上面 */
  private syncStackView(): void {
    if (this.searchOpen) {
      this.settleSearchStack();
      return;
    }
    if (this.openId === '') {
      const top: string = this.topName();
      if (top === ShellRoute.Chat || top === ShellRoute.Search) {
        this.stack.pop();
      }
      return;
    }
    if (this.topName() !== ShellRoute.Chat) {
      this.stack.pushPath({ name: ShellRoute.Chat });
    }
  }

  /** 双栏：右栏永远有一页（搜索 / 对话 / 空态）；搜索在底、对话叠在它上面 */
  private syncSplitView(): void {
    if (this.searchOpen) {
      this.settleSearchStack();
      return;
    }
    if (this.topName() === ShellRoute.Chat) {
      return; // 已经是右栏这一页：不重推，免得对话页重建
    }
    if (this.stack.size() === 0) {
      this.stack.pushPath({ name: ShellRoute.Chat }, false);
    } else {
      this.stack.replacePath({ name: ShellRoute.Chat }, false);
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
    if (this.settingsOpen) {
      // 双栏里清单还在左边：点一条会话就先收起设置，别让两页抢右栏
      this.onCloseSettings();
    }
    if (this.newTaskOpen) {
      // 同上：新建页开着时点清单里的一条，就放弃这次新建
      this.onNewTaskClose();
    }
    this.onSelect(id);
    if (this.searchOpen) {
      // 搜索占着底：等 @Watch 收敛成 [search, chat]，不能把搜索页 replace 掉
      this.later();
      return;
    }
    if (this.split()) {
      this.showChat();
    } else {
      this.pushChat();
    }
  }

  /** 对话页返回：搜索开着回搜索结果；双栏只清右栏（不退出清单）；单栏退回清单 */
  private backFromChat(): void {
    this.onClose();
    if (this.searchOpen) {
      this.later();
      return;
    }
    if (this.split()) {
      this.showChat(); // 栈不动：chat 页在没有 openId 时画空态
      return;
    }
    this.dropChat();
  }

  /** 搜索页返回：关搜索（双栏里开着的对话一并收起），回到清单 */
  private backFromSearch(): void {
    if (this.openId !== '') {
      this.onClose();
    }
    this.onSearchClose();
    this.later();
  }

  /** 新建任务页返回：只关页，不提交 */
  private backFromNewTask(): void {
    this.onNewTaskClose();
    this.later();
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
        canSearchAll: this.canSearchAll,
        canStartTask: this.canStartTask,
        newTaskPending: this.newTaskPending,
        onOpenSession: (id: string) => {
          this.select(id);
        },
        onSearchAll: (query: string) => {
          if (this.settingsOpen) {
            this.onCloseSettings();
          }
          this.onSearchAll(query);
          this.later();
        },
        onRetry: () => {
          this.onRetry();
        },
        onOpenSettings: () => {
          this.onOpenSettings();
        },
        onRePair: () => {
          this.onRePair();
        },
        onEnableNotify: () => {
          this.onEnableNotify().then((): void => {
          }, (): void => {
          });
        },
        onDismissRecap: () => {
          this.onDismissRecap();
        },
        onNewTask: () => {
          if (this.settingsOpen) {
            this.onCloseSettings();
          }
          this.onNewTask();
          this.later();
        },
        onDismissNewTaskPending: () => {
          this.onDismissNewTaskPending();
        },
        onRefreshSessions: (): Promise<string> => this.onRefreshSessions(),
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
      modelLabel: this.chatModel,
      modelName: this.chatModelName,
      usageLabel: this.chatUsage,
      liveText: this.chatLive,
      canPlan: this.canPlan,
      canTools: this.canTools,
      canAttachments: this.canAttachments,
      attachments: this.attachments,
      attachmentsLoading: this.attachmentsLoading,
      attachmentsTruncated: this.attachmentsTruncated,
      attachmentsProblem: this.attachmentsProblem,
      canArtifacts: this.canArtifacts,
      artifacts: this.artifacts,
      artifactsLoading: this.artifactsLoading,
      artifactsTruncated: this.artifactsTruncated,
      artifactsProblem: this.artifactsProblem,
      hasMore: this.chatHasMore,
      loading: this.chatLoading,
      loadingOlder: this.chatLoadingOlder,
      failed: this.chatFailed,
      replies: this.chatReplies,
      stopFailed: this.chatStopFailed,
      canCancel: this.canCancel,
      anchorId: this.chatAnchorId,
      anchored: this.chatAnchored,
      anchorMiss: this.chatAnchorMiss,
      newBelow: this.chatNewBelow,
      gate: this.viewerGate,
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
      onCancel: (requestId: string): Promise<string> => this.onCancel(requestId),
      onBackToBottom: () => {
        this.onBackToBottom();
      },
      onRefreshAttachments: () => {
        this.onRefreshAttachments();
      },
      onLoadAttachmentImage: (name: string, onProgress: (done: number, total: number) => void):
        Promise<AttachmentImage | null> => this.onLoadAttachmentImage(name, onProgress),
      onCancelAttachmentLoad: () => {
        this.onCancelAttachmentLoad();
      },
      onRefreshArtifacts: () => {
        this.onRefreshArtifacts();
      },
      onLoadArtifact: (name: string, maxBytes: number, onProgress: (done: number, total: number) => void):
        Promise<ArtifactBlob | null> => this.onLoadArtifact(name, maxBytes, onProgress),
      onSaveArtifact: (item: ArtifactInfo, onProgress: (done: number, total: number) => void): Promise<string> =>
        this.onSaveArtifact(item, onProgress),
      onCancelArtifactLoad: () => {
        this.onCancelArtifactLoad();
      },
      onCancelArtifactSave: () => {
        this.onCancelArtifactSave();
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
        if (this.viewerGate.open) {
          this.viewerGate.close();
        } else if (this.split() && this.openId === '') {
          this.toBackground();
        } else {
          this.backFromChat();
        }
        return true;
      })
    } else if (name === ShellRoute.Search) {
      NavDestination() {
        SearchScreen({
          dark: this.dark,
          wide: this.split(),
          linkKind: this.linkKind,
          query: this.searchQuery,
          hits: this.searchHits,
          state: this.searchState,
          hasMore: this.searchHasMore,
          error: this.searchError,
          stale: this.searchStale,
          truncated: this.searchTruncated,
          partialSessions: this.searchPartialSessions,
          recent: this.recentSearches,
          onQuery: (text: string) => {
            this.onSearchQuery(text);
          },
          onPickRecent: (query: string) => {
            this.onPickRecent(query);
          },
          onClearRecent: () => {
            this.onClearRecents();
          },
          onMore: () => {
            this.onSearchMore();
          },
          onRefresh: () => {
            this.onSearchRefresh();
          },
          onClose: () => {
            this.backFromSearch();
          },
          onOpen: (sessionId: string, entryId: string) => {
            this.onSearchOpen(sessionId, entryId);
            this.later();
          },
        })
      }
      .hideTitleBar(true)
      .onBackPressed((): boolean => {
        this.backFromSearch();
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
    } else if (name === ShellRoute.NewTask) {
      NavDestination() {
        NewTaskScreen({
          dark: this.dark,
          linkKind: this.linkKind,
          canPickWorkspace: this.canPickWorkspace,
          canAttach: this.canAttach,
          workspaces: this.newTaskWorkspaces,
          workspacesState: this.newTaskWorkspacesState,
          workspacesError: this.newTaskWorkspacesError,
          contentMaxWidth: this.chatMaxWidth(),
          onSubmit: (text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> => {
            return this.onStartTask(text, workspaceId, uploadIds);
          },
          onCreateUpload: (name: string, mime: string, size: number): Promise<CreatedUpload> => {
            return this.onCreateUpload(name, mime, size);
          },
          onUploadChunk: (uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> => {
            return this.onUploadChunk(uploadId, offset, bytes);
          },
          onClose: () => {
            this.backFromNewTask();
          },
          onPending: () => {
            this.onNewTaskPending();
            this.later();
          },
          onRetryWorkspaces: () => {
            this.onRetryWorkspaces();
          },
        })
      }
      .hideTitleBar(true)
      .onBackPressed((): boolean => {
        this.backFromNewTask();
        return true;
      })
    } else if (name === ShellRoute.Settings) {
      NavDestination() {
        SettingsScreen({
          dark: this.dark,
          hostName: this.hostName,
          address: this.address,
          linkKind: this.linkKind,
          notifyKnown: this.notifyKnown,
          notifyOn: this.notifyOn,
          cacheSessions: this.cacheSessions,
          cacheEntries: this.cacheEntries,
          appVersion: this.appVersion,
          contentMaxWidth: this.chatMaxWidth(),
          onBack: () => {
            this.onCloseSettings();
          },
          onEnableNotify: (): Promise<boolean> => this.onEnableNotify(),
          onClearCache: () => {
            this.onClearCache();
          },
          onUnpair: () => {
            this.onUnpair();
          },
        })
      }
      .hideTitleBar(true)
      .onBackPressed((): boolean => {
        this.onCloseSettings();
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
