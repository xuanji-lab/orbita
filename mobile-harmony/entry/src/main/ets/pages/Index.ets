/**
 * 根页面：只做两件事——把 `Controller` 的状态镜像成本页的可观察字段，再把内容按 props 交给
 * `shell/AppShell.ets`。路由（单栏 / 双栏、返回栈）全在外壳里，这里不自己碰 Navigation。
 *
 * 为什么路由不在本页：平板要「清单 + 对话」双栏，而手机上仍是单栏 push。两套形态共用同一个
 * `Navigation` 与 `NavPathStack`，模式随窗口宽窄切换（`NavigationMode.Stack` / `.Split`）。
 * 一旦拆成两个页面或两套路由，切换断点时当前打开的那条会话就会丢，返回语义也会分裂。
 *
 * 多端：窗口内容尺寸（vp）由 `shell/Breakpoint.ets` 的 `WindowSizeWatcher` 盯住——
 * 2in1 自由窗口与平板分屏下不能拿整屏高度当窗口高度。
 *
 * 数据：`store/Boot.ets` 组装出的 `Controller` 是唯一真源，这里只做两件事——
 * 1. `aboutToAppear` 调 `boot.start()`：有凭据直接进 main 并起常驻连接，没有就停在配对页；
 * 2. `subscribe` 把 `AppState` 镜像成本页的 `@State`（可观察的字符串 / 数组 / 数字），
 *    再按 props 送给四屏。界面不自己存业务状态，动作一律回调 `Controller`。
 *
 * 两件附加的事也在这里接线（详情在各自模块）：回前台 → `EntryAbility` 发事件（`shell/AppEvents.ets`）
 * → `Controller.resume()`；未读点 → `store/ReadMarks.ets`（preferences 里的「读到哪儿」）
 * 按清单派生出 `unreadIds`，再交给清单画那一枚小圆点。
 *
 * 草稿与阅读位置（`store/SessionMemory.ets`）同样在这里读盘：启动时 `sessionMemory.load(ctx)`，
 * 回后台时 `sessionMemory.save()` 立刻落一次；设置页展示的缓存统计也从 `AppState.chats` 派生。
 *
 * 开发入口只剩两颗：「主题」与「协议探针」——探针排障要用，主题用来核对深浅色。
 * 数据集 / 链接状态那两颗演示键随真数据一起来掉了（`model/` 下的假数据不再被界面引用）。
 */
import { bundleManager, common, ConfigurationConstant } from '@kit.AbilityKit';
import { KeyboardAvoidMode } from '@kit.ArkUI';
import { fileIo, picker } from '@kit.CoreFileKit';
import {
  AppState,
  ArtifactBlob,
  ArtifactInfo,
  AttachmentImage,
  AttachmentInfo,
  Boot,
  CancelOutcome,
  ChatSlot,
  Controller,
  Copy,
  CreatedUpload,
  Feature,
  PendingReply,
  SearchHit,
  SendProblem,
  SessionSummary,
  StartResult,
  TailEntry,
  UploadedChunk,
  WorkspaceOption,
  modelLabel,
  paletteOf,
  usageLabel,
} from 'common';
import {
  breakpointOf,
  isSplitBreakpoint,
  readWidthOf,
  SMALL_HEIGHT,
  WindowSizeWatcher,
  WindowViewport,
  WINDOW_WIDTH_KEY,
} from '../shell/Breakpoint';
import { AppShell } from '../shell/AppShell';
import { AppEvent } from '../shell/AppEvents';
import { Attend } from '../shell/Attend';
import { ReadMarks } from '../store/ReadMarks';
import { recentSearch } from '../store/RecentSearch';
import { sessionMemory } from '../store/SessionMemory';
import { QueueView } from '../ui/ChatScreen';

/** 真实的 `versionName`；拿不到就回空串（设置页写「未知」，不编版本号） */
function appVersionOf(): string {
  try {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    return info.versionName;
  } catch (e) {
    return '';
  }
}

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
  /** 未读（本地「读到哪儿」派生的会话 id）：清单在标题前画一枚小圆点 */
  @State unreadIds: string[] = [];
  /** 通知权限确定没开：清单底部一条安静提示（点了重新申请 / 打开系统设置） */
  @State notifyBlocked: boolean = false;
  /** 回前台的一句补报（'' = 不显示）：离开期间跑完 / 出错 / 等你各有几件 */
  @State recap: string = '';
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
  /** 顶栏小行的型号与上下文用量（'' = 不知道 / 旧电脑不带） */
  @State chatModel: string = '';
  /** 纯型号（不含 provider）：窄屏顶栏优先它，别把宽度花在 provider 上 */
  @State chatModelName: string = '';
  @State chatUsage: string = '';
  /** 正在流式输出的回答（'' = 没有 / 旧电脑）/ 旧电脑不支持时 Controller 不会攒 */
  @State chatLive: string = '';
  @State chatHasMore: boolean = false;
  @State chatLoading: boolean = false;
  @State chatLoadingOlder: boolean = false;
  @State chatFailed: boolean = false;
  /** 这条会话的排队条（sending | queued | cancelling | cancelled | failed；sent 的由界面自己收起来） */
  @State chatReplies: QueueView[] = [];
  @State chatStopFailed: boolean = false;
  /** 电脑支持 `reply.cancel`（旧电脑不画撤回入口） */
  @State canCancel: boolean = false;
  /** 从搜索结果打开的那条消息 / 正停在旧消息上 / 锚点没找到 / 下面有新消息 */
  @State chatAnchorId: string = '';
  @State chatAnchored: boolean = false;
  @State chatAnchorMiss: boolean = false;
  @State chatNewBelow: boolean = false;
  /** 能力位：能搜全部消息 / 能按锚点定位 / 计划与工具摘要 */
  @State canSearchAll: boolean = false;
  @State canTailAnchor: boolean = false;
  @State canModel: boolean = false;
  @State canUsage: boolean = false;
  @State canPlan: boolean = false;
  @State canTools: boolean = false;
  /** 电脑支持 `session.attachments`；这条会话的附件列表（只读） */
  @State canAttachments: boolean = false;
  @State chatAttachments: AttachmentInfo[] = [];
  @State chatAttachmentsLoading: boolean = false;
  @State chatAttachmentsTruncated: boolean = false;
  @State chatAttachmentsProblem: string = '';
  /** 电脑支持 `session.artifacts`；这条会话工作台的产物列表（只读） */
  @State canArtifacts: boolean = false;
  @State chatArtifacts: ArtifactInfo[] = [];
  @State chatArtifactsLoading: boolean = false;
  @State chatArtifactsTruncated: boolean = false;
  @State chatArtifactsProblem: string = '';
  /** 搜索页：开关、词、结果、状态、游标、失败、陈旧、窗口截断 */
  @State searchOpen: boolean = false;
  @State searchQuery: string = '';
  @State searchHits: SearchHit[] = [];
  @State searchState: string = 'idle';
  @State searchHasMore: boolean = false;
  @State searchError: string = '';
  @State searchStale: boolean = false;
  @State searchTruncated: boolean = false;
  @State searchPartialSessions: number = 0;
  /** 最近搜过的词（最近在前，最多 5 个）：搜索页空输入时列出来，点词即搜 */
  @State recentSearches: string[] = [];
  /** 设置页开着没有（导航在 AppShell 里收敛） */
  @State settingsOpen: boolean = false;
  /** 新建任务页开着没有（导航在 AppShell 里收敛） */
  @State newTaskOpen: boolean = false;
  /** 新建任务超时后清单上的一句提示（'' = 不显示） */
  @State newTaskNotice: string = '';
  /** 电脑支持 `sessions.start` / `workspaces.list`（旧电脑两个入口都隐藏） */
  @State canStartTask: boolean = false;
  @State canPickWorkspace: boolean = false;
  /** 电脑支持 `attachments.upload`：新建页才画添加附件入口 */
  @State canAttach: boolean = false;
  @State newTaskWorkspaces: WorkspaceOption[] = [];
  @State newTaskWorkspacesState: string = 'idle';
  @State newTaskWorkspacesError: string = '';
  /** 通知权限：查到了没有 / 开着没有（设置页展示状态） */
  @State notifyKnown: boolean = false;
  @State notifyOn: boolean = false;
  /** 对话缓存：有尾部的会话数 / 消息条数（设置页统计） */
  @State cacheSessions: number = 0;
  @State cacheEntries: number = 0;
  /** 应用版本：真实 `versionName`（'' = 拿不到） */
  @State appVersion: string = '';
  /** 窗口内容尺寸（vp）；拿不到窗口时按大屏兜底（900 高 = 不收紧组上限） */
  @State windowWidth: number = 360;
  @State windowHeight: number = 900;
  private watcher: WindowSizeWatcher = new WindowSizeWatcher();
  private controller: Controller | null = null;
  private unsubscribe: (() => void) | null = null;
  /** 宿主 Ability 的上下文：前台事件与已读记录都要它（拿不到就是 null，功能各自退化成不做） */
  private hostContext: common.UIAbilityContext | null = null;
  /** 前台事件的处理函数（存住引用，`eventHub.off` 要同一个） */
  private foregroundHandler: (() => void) | null = null;
  /** 后台事件的处理函数 */
  private backgroundHandler: (() => void) | null = null;
  /** 点通知进来的处理函数；参数是 sessionId */
  private openSessionHandler: ((sessionId: string) => void) | null = null;
  /** 「读到哪儿」（preferences）：未读点由它派生 */
  private read: ReadMarks | null = null;
  /** 本地通知：策略 + 平台发布 */
  private attend: Attend = new Attend();
  /** 本页是否在前台：后台到达的完成才允许提醒，已读位置也不在后台推进 */
  private visible: boolean = true;
  /** 通知冷启动 / 热启动带进来的会话，等清单里出现后再打开 */
  private pendingNotifySession: string = '';
  /** 回前台等清单刷新：记下离开时的 `listSeq`，前进后才做补报（-1 = 不在等） */
  private recapFromSeq: number = -1;
  /** 新建任务超时提示在一个 `listSeq` 之前设下：清单真刷过就把提示收起（-1 = 没有提示） */
  private newTaskNoticeSeq: number = -1;
  /** 已经记进「最近搜索」的查询词（同一份结果不重复插） */
  private lastRecentQuery: string = '';
  /** 等清单刷新的截止时刻：过了就不再补报（免得几分钟后才到的一次推送被当成「离开期间」） */
  private recapUntil: number = 0;

  aboutToAppear(): void {
    // 键盘弹起时压缩页面高度，而不是把整页往上推——默认 OFFSET 会把对话页顶栏
    // （返回 / 标题 / 停止键）推出屏幕外（2026-11-29 真机联调发现）
    this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
    // 设置页的版本行：读一次真实的 bundle 信息（拿不到就留空，界面写「未知」）
    this.appVersion = appVersionOf();
    // 一上来跟随系统深浅色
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
        // 发布给深组件（`ui/Icon.ets` 按它决定平板 / 分屏上要不要降档）：窗口变宽变窄、
        // 旋转、分屏都在这一条回调上，不另开监听。拿不到窗口就不会写，Icon 按窄屏走。
        AppStorage.setOrCreate(WINDOW_WIDTH_KEY, viewport.width);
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

    // 回到前台：`EntryAbility` 只发事件（`shell/AppEvents.ets`），恢复由本页按真状态决定。
    // 已读记录同样挂在这个上下文上：读盘是异步的，读完再按最新状态刷一遍未读点。
    this.bindHostContext();
  }

  /** 拿宿主上下文 → 订阅前台事件 → 读已读记录（任何一步拿不到就退化成「不做」，不影响四屏） */
  private bindHostContext(): void {
    try {
      this.hostContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    } catch (e) {
      this.hostContext = null;
    }
    const ctx = this.hostContext;
    if (ctx === null) {
      return;
    }
    const handler = (): void => {
      this.onAppForeground();
    };
    this.foregroundHandler = handler;
    try {
      ctx.eventHub.on(AppEvent.Foreground, handler);
    } catch (e) {
      this.foregroundHandler = null;
    }
    const background = (): void => {
      this.onAppBackground();
    };
    this.backgroundHandler = background;
    try {
      ctx.eventHub.on(AppEvent.Background, background);
    } catch (e) {
      this.backgroundHandler = null;
    }
    const openSession = (sessionId: string): void => {
      this.pendingNotifySession = sessionId;
      this.reapplyState();
    };
    this.openSessionHandler = openSession;
    try {
      ctx.eventHub.on(AppEvent.OpenSession, openSession);
    } catch (e) {
      this.openSessionHandler = null;
    }
    // 通知：冷启动从 AppStorage 取一次 sessionId；没有就让页面正常起来
    const pending: string = AppStorage.get<string>('orbita.notify.session') ?? '';
    if (pending !== '') {
      this.pendingNotifySession = pending;
      AppStorage.setOrCreate('orbita.notify.session', '');
    }
    this.attend.start(ctx).then((): void => {
      if (this.phase === 'main' && this.visible) {
        this.checkNotifyPermission();
      }
    }, (): void => {
    });
    const read = new ReadMarks();
    read.load(ctx).then((): void => {
      // 读到盘之后才把 read 交给 applyState：否则第一帧会拿空表 `seed` 出错的基线，
      // 再被盘上的记录盖回去（老记录被新基线盖掉，未读点就没了）
      this.read = read;
      this.reapplyState();
    }, (): void => {
      // 理论上走不到（`ReadMarks.load` 自己吞了异常、只会 resolve）；留着不让人以为漏了分支
    });
    // 草稿与阅读位置：读盘是异步的（读接口保持同步，读到之前返回空），读完由对话页自己补那一次的绑定
    sessionMemory.load(ctx).then((): void => {
      // 读完不需要重放界面：对话页订阅了 `onLoaded`，没绑上的那次草稿由它自己补
    }, (): void => {
      // `load` 自己吞了异常、只会 resolve；留着不让人以为漏了分支
    });
    // 最近搜索：读盘完成后把历史铺进搜索页（读盘前搜索页照常可用，只是没有历史）
    recentSearch.load(ctx).then((): void => {
      this.recentSearches = recentSearch.list();
    }, (): void => {
      // `load` 自己吞了异常、只会 resolve；留着不让人以为漏了分支
    });
  }

  /** 重放一次当前状态（读盘完成 / 异步补充后刷界面） */
  private reapplyState(): void {
    const controller = this.controller;
    if (controller !== null) {
      this.applyState(controller.getState());
    }
  }

  /**
   * 前台恢复：已配对就交给 `Controller.resume()`——
   * 断着时立刻重连（连上后自己重放清单与订阅），还开着时只轻量重拉一次清单。
   * 补报等清单真刷新过（`listSeq` 前进）再算，否则拿的是离开前的旧快照。
   */
  private onAppForeground(): void {
    this.visible = true;
    const controller = this.controller;
    if (controller === null || this.phase !== 'main') {
      return;
    }
    // 回到前台：正在看的那条已经算「看到」，把它的提醒收起；再让已读位置跟上
    this.attend.clear(this.openId);
    this.recap = '';
    this.recapFromSeq = -1;
    this.reapplyState();
    this.recapFromSeq = controller.getState().listSeq;
    this.recapUntil = Date.now() + 10000;
    this.refreshNotifyPermission();
    controller.resume();
  }

  private onAppBackground(): void {
    this.visible = false;
    const controller = this.controller;
    if (controller !== null && this.phase === 'main') {
      // 记下离开时的会话状态：回来时拿它算一句「离开期间…」
      this.attend.markLeave(controller.getState());
    }
    // 草稿 / 阅读位置：回到后台立刻落一次盘（进程被系统回收也不丢最后几笔）
    sessionMemory.save();
  }

  aboutToDisappear(): void {
    this.watcher.stop();
    if (this.unsubscribe !== null) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    const ctx = this.hostContext;
    const foreground = this.foregroundHandler;
    if (ctx !== null && foreground !== null) {
      try {
        ctx.eventHub.off(AppEvent.Foreground, foreground);
      } catch (e) {
        // 退订失败只意味着将来多收一条前台事件（幂等：resume 自己看状态），不报错
      }
    }
    const background = this.backgroundHandler;
    if (ctx !== null && background !== null) {
      try {
        ctx.eventHub.off(AppEvent.Background, background);
      } catch (e) {
      }
    }
    const openSession = this.openSessionHandler;
    if (ctx !== null && openSession !== null) {
      try {
        ctx.eventHub.off(AppEvent.OpenSession, openSession);
      } catch (e) {
      }
    }
    this.foregroundHandler = null;
    this.backgroundHandler = null;
    this.openSessionHandler = null;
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

    // 清单：顺序真源是 order，Map 只按 id 取。order 若意外重复（客户端合并残留），
    // 这里按 id 去重——同一条会话不能生成两行（验收：同一条同时出现在「跑完没看」与工作区）
    const list: SessionSummary[] = [];
    const seen: Set<string> = new Set<string>();
    for (let i = 0; i < state.order.length; i += 1) {
      const id: string = state.order[i];
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const row = state.sessions.get(id);
      if (row !== undefined) {
        list.push(row);
      }
    }
    this.sessions = list;
    this.applyUnread(list, state.openId);

    const viewed: string[] = [];
    state.viewed.forEach((id: string): void => {
      viewed.push(id);
    });
    this.viewed = viewed;

    this.openId = state.openId;
    this.chatStopFailed = state.stopFailed;
    this.canCancel = state.features.includes(Feature.ReplyCancel);
    this.canSearchAll = state.features.includes(Feature.SessionsSearch);
    this.canTailAnchor = state.features.includes(Feature.TailAnchor);
    this.canModel = state.features.includes(Feature.SummaryModel);
    this.canUsage = state.features.includes(Feature.SummaryUsage);
    this.canPlan = state.features.includes(Feature.TailPlan);
    this.canTools = state.features.includes(Feature.ProcessTools);
    this.canAttachments = state.features.includes(Feature.SessionAttachments);
    // 附件只属于当前打开的那条；换会话的空档里宁可先空，别把上一条的列表贴到新会话下
    const attachmentIsCurrent = state.attachments.sessionId === state.openId && state.openId !== '';
    this.chatAttachments = attachmentIsCurrent ? state.attachments.items : [];
    this.chatAttachmentsLoading = attachmentIsCurrent ? state.attachments.loading : false;
    this.chatAttachmentsTruncated = attachmentIsCurrent ? state.attachments.truncated : false;
    this.chatAttachmentsProblem = attachmentIsCurrent ? state.attachments.problem : '';
    this.canArtifacts = state.features.includes(Feature.SessionArtifacts);
    // 产物同理：只属于当前打开的那条
    const artifactIsCurrent = state.artifacts.sessionId === state.openId && state.openId !== '';
    this.chatArtifacts = artifactIsCurrent ? state.artifacts.items : [];
    this.chatArtifactsLoading = artifactIsCurrent ? state.artifacts.loading : false;
    this.chatArtifactsTruncated = artifactIsCurrent ? state.artifacts.truncated : false;
    this.chatArtifactsProblem = artifactIsCurrent ? state.artifacts.problem : '';
    this.canStartTask = state.features.includes(Feature.SessionsStart);
    this.canPickWorkspace = state.features.includes(Feature.WorkspacesList);
    this.canAttach = state.features.includes(Feature.AttachmentsUpload);
    this.newTaskWorkspaces = state.workspaces;
    this.newTaskWorkspacesState = state.workspacesState;
    this.newTaskWorkspacesError = state.workspacesError;
    // 新建任务超时提示：清单真刷过一次（新会话已经进来）就收起，不再挂着旧话
    if (this.newTaskNotice !== '' && this.newTaskNoticeSeq >= 0 && state.listSeq > this.newTaskNoticeSeq) {
      this.newTaskNotice = '';
      this.newTaskNoticeSeq = -1;
    }
    // 搜索页：只读 Controller 的那一份（防抖 / 分页 / 陈旧都在那边）
    this.searchOpen = state.search.open;
    this.searchQuery = state.search.query;
    this.searchHits = state.search.hits;
    this.searchState = state.search.state;
    this.searchHasMore = state.search.cursor !== null;
    this.searchError = state.search.error;
    this.searchStale = state.search.stale;
    this.searchTruncated = state.search.truncated;
    this.searchPartialSessions = state.search.partialSessions;
    this.recordSearchTerm(state);
    this.applyOpenSession(state);
    // 设置页的缓存统计：从当前状态派生（没有后台任务，随便数）
    this.countCache(state);
    // 没配对（解除配对 / 电脑踢掉）：设置页不该留在屏幕上
    if (state.phase !== 'main') {
      this.settingsOpen = false;
      this.newTaskOpen = false;
    }

    // 通知：先观察这次状态（后台完成 / 等你 / 出错），再把已经不再需要的槽收掉
    this.attend.observe(state, this.visible);
    this.clearRunningNotices(state);
    if (this.visible && state.openId !== '') {
      this.attend.clear(state.openId);
    }
    this.consumePendingNotify(state);
    this.notifyBlocked = this.attend.needsAttention();
    // 回前台后第一份刷新过的清单到了：和离开时的状态比一比，说一句「离开期间…」
    if (this.recapFromSeq >= 0) {
      if (state.listSeq > this.recapFromSeq) {
        this.recapFromSeq = -1;
        const summary: string = this.attend.returnSummary(state);
        if (summary !== '') {
          this.recap = summary;
        }
      } else if (state.link.kind === 'open' && Date.now() > this.recapUntil) {
        // 连着却迟迟没刷新（比如被限速挡回去）：不再把之后才到的推送当成「离开期间」
        this.recapFromSeq = -1;
      }
    }
    if (this.phase === 'main' && this.visible) {
      this.checkNotifyPermission();
    }
  }

  /** 首次查 / 弹出通知权限（页面只需在首帧与前台各推一次；查过之后自己不再弹） */
  private checkNotifyPermission(): void {
    this.attend.ensurePermission().then((): void => {
      this.applyNotifyHint();
    }, (): void => {
    });
  }

  /** 前台安静重查（用户在系统设置里改过，回来就跟上），不弹窗 */
  private refreshNotifyPermission(): void {
    this.attend.refreshPermission().then((): void => {
      this.applyNotifyHint();
    }, (): void => {
    });
  }

  /** 通知开着 → 清单底部那条提示自己收起；没开 → 露出来 */
  private applyNotifyHint(): void {
    this.notifyBlocked = this.attend.needsAttention();
    // 设置页的两行状态：查到了没有（unknown 不等于没开）/ 开着没有
    this.notifyKnown = this.attend.statusKnown();
    this.notifyOn = this.attend.isAvailable();
  }

  /** 这一轮又开始跑了：上一轮的完成 / 等你提醒已经过时 */
  private clearRunningNotices(state: AppState): void {
    for (let i = 0; i < state.order.length; i += 1) {
      const row = state.sessions.get(state.order[i]);
      if (row !== undefined && row.state === 'running') {
        this.attend.clear(row.id);
      }
    }
  }

  /** 点通知进来时清单可能还没到：等这条会话出现再打开 */
  private consumePendingNotify(state: AppState): void {
    if (this.pendingNotifySession === '') {
      return;
    }
    if (state.sessions.has(this.pendingNotifySession)) {
      const id: string = this.pendingNotifySession;
      this.pendingNotifySession = '';
      this.openSession(id);
    }
  }

  /**
   * 未读点：`ReadMarks`（preferences 里的「读到哪儿」）按这份清单派生。
   * - 第一次见到的会话先定基线（不把历史任务都点成未读）；
   * - 正在看的那条把已读位置推到现在的 `updatedAt`（关掉时不会反手冒出一枚点）。
   * 纯本地派生，不碰服务端协议。
   */
  private applyUnread(list: SessionSummary[], openId: string): void {
    const read = this.read;
    if (read === null) {
      // 还没读到盘（或上下文拿不到）：这一帧不画点，读到后会重放一次 applyState
      this.unreadIds = [];
      return;
    }
    read.seed(list);
    // 只在 App 真在前台时推进已读位置：后台完成的任务回前台后仍应有一枚未读点
    if (this.visible) {
      read.trackOpen(list, openId);
    }
    const ids: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      if (read.isUnread(list[i])) {
        ids.push(list[i].id);
      }
    }
    this.unreadIds = ids;
  }

  /** 打开着的那条会话：摘要、槽（loading / 尾部）、排队条 */
  private applyOpenSession(state: AppState): void {
    if (state.openId === '') {
      this.chatTitle = '';
      this.chatWorkspace = '';
      this.chatState = '';
      this.chatRunning = false;
      this.chatEntries = [];
      this.chatModel = '';
      this.chatModelName = '';
      this.chatUsage = '';
      this.chatLive = '';
      this.chatHasMore = false;
      this.chatLoading = false;
      this.chatLoadingOlder = false;
      this.chatFailed = false;
      this.chatReplies = [];
      this.chatAnchorId = '';
      this.chatAnchored = false;
      this.chatAnchorMiss = false;
      this.chatNewBelow = false;
      return;
    }

    const row = state.sessions.get(state.openId);
    if (row === undefined) {
      this.chatTitle = '';
      this.chatWorkspace = '';
      this.chatState = '';
      this.chatRunning = false;
      this.chatModel = '';
      this.chatModelName = '';
      this.chatUsage = '';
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
      // 只读可观测字段：能力位在、字段非空才显示；未知不编
      this.chatModel = this.canModel ? modelLabel(row) : '';
      this.chatModelName = this.canModel ? row.model : '';
      this.chatUsage = this.canUsage ? usageLabel(row.usage) : '';
    }

    const slot: ChatSlot | undefined = state.chats.get(state.openId);
    if (slot === undefined) {
      this.chatEntries = [];
      this.chatHasMore = false;
      this.chatLoading = false;
      this.chatLoadingOlder = false;
      this.chatFailed = false;
      this.chatAnchorId = '';
      this.chatAnchored = false;
      this.chatAnchorMiss = false;
      this.chatNewBelow = false;
      this.chatLive = '';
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
      this.chatAnchorId = slot.anchorId;
      this.chatAnchored = slot.anchored;
      this.chatAnchorMiss = slot.anchorMiss;
      this.chatNewBelow = slot.newBelow;
      this.chatLive = slot.live === null ? '' : slot.live.text;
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
          retryable: item.error === null || item.error.code !== 'conflict',
        };
        queue.push(view);
      }
    }
    this.chatReplies = queue;
  }

  private breakpoint(): string {
    return breakpointOf(this.windowWidth);
  }

  /** lg / xl 且已配对：清单与对话并排（与 `shell/AppShell.ets` 同一套判据） */
  private split(): boolean {
    return this.phase === 'main' && isSplitBreakpoint(this.breakpoint());
  }

  /** 外壳的最大宽度：双栏要把整窗让给两栏；单栏超过 720 / 800vp（xl）就限宽居中（手机不受影响） */
  private shellMaxWidth(): number {
    if (this.split()) {
      return this.windowWidth;
    }
    const cap: number = readWidthOf(this.breakpoint());
    return this.windowWidth > cap ? cap : this.windowWidth;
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

  /** 清单里点了一条：只开数据；导航（单栏 push / 双栏进右栏）由 AppShell 决定 */
  private openSession(id: string): void {
    this.openAt(id, '');
  }

  /** 打开一条会话；`anchor` 非空 = 从搜索结果定位到那条消息 */
  private openAt(id: string, anchor: string): void {
    this.attend.clear(id);
    if (this.controller !== null) {
      this.controller.openSession(id, anchor);
    }
  }

  /** 关掉打开着的会话：只关数据；返回栈由 AppShell 跟着 openId 收敛 */
  private closeSession(): void {
    if (this.controller !== null) {
      this.controller.closeSession();
    }
  }

  /** 发一句：'' = 交给电脑了；其余是 `SendProblem` 的原因（断线 / 队列满 …），界面据此提示并留草稿 */
  private send(text: string): Promise<string> {
    if (this.controller === null) {
      return Promise.resolve(SendProblem.Offline);
    }
    return this.controller.sendReply(text);
  }

  /** 用户主动点「开启通知」：重新拉起系统弹窗；系统不再弹就打开通知设置页 */
  /** 用户主动点「开启通知」：返回查完之后「通知开着吗」（设置页拿它就地刷新那一行） */
  private enableNotify(): Promise<boolean> {
    return this.attend.requestPermissionNow().then((on: boolean): boolean => {
      this.applyNotifyHint();
      return on;
    }, (): boolean => {
      this.applyNotifyHint();
      return false;
    });
  }

  private dismissRecap(): void {
    this.recap = '';
  }

  /** 数一下对话缓存：有尾部的会话数 + 尾部里的消息条数（设置页「存储 › 对话缓存」） */
  private countCache(state: AppState): void {
    let sessions: number = 0;
    let entries: number = 0;
    state.chats.forEach((slot: ChatSlot): void => {
      if (slot.tail !== null) {
        sessions += 1;
        entries += slot.tail.entries.length;
      }
    });
    this.cacheSessions = sessions;
    this.cacheEntries = entries;
  }

  /** 清单主机条右端的齿轮：打开设置页 */
  private openSettings(): void {
    this.settingsOpen = true;
  }

  /** 设置页返回 */
  private closeSettings(): void {
    this.settingsOpen = false;
  }

  /** 清单顶部「新建任务」：打开新建页（设置开着时先收起，别让两页抢右栏） */
  private openNewTask(): void {
    this.settingsOpen = false;
    this.newTaskOpen = true;
  }

  /** 新建页返回 / 成功 / 超时后关页 */
  private closeNewTask(): void {
    this.newTaskOpen = false;
  }

  /** 新建任务：交给 Controller（trim、requestId、等新会话、超时刷新都在那边） */
  private startTask(text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> {
    if (this.controller === null) {
      return Promise.resolve(StartResult.fail('offline'));
    }
    // 上一轮的超时提示不再挂着（这次要么进新会话，要么会换一句新的）
    this.newTaskNotice = '';
    this.newTaskNoticeSeq = -1;
    return this.controller.startTask(text, workspaceId, uploadIds);
  }

  /** 占一块上传暂存：Controller 负责能力位 / 断线 / busy 重试 */
  private createUpload(name: string, mime: string, size: number): Promise<CreatedUpload> {
    if (this.controller === null) {
      return Promise.resolve(CreatedUpload.fail('offline'));
    }
    return this.controller.createUpload(name, mime, size);
  }

  /** 追加一片：Controller 负责 base64 校验、received 核对与 busy 重试 */
  private uploadChunk(uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> {
    if (this.controller === null) {
      return Promise.resolve(UploadedChunk.fail('offline'));
    }
    return this.controller.uploadChunk(uploadId, offset, bytes);
  }

  /** 新建任务超时（电脑建了、清单还没推到）：回清单并留一句提示（刷新由 Controller 触发） */
  private newTaskPending(): void {
    this.newTaskOpen = false;
    this.newTaskNotice = Copy.newTaskPending;
    this.newTaskNoticeSeq = this.controller === null ? -1 : this.controller.getState().listSeq;
  }

  private dismissNewTaskNotice(): void {
    this.newTaskNotice = '';
    this.newTaskNoticeSeq = -1;
  }

  /** 重读工作区清单（新建页里的「重试」） */
  private retryWorkspaces(): void {
    if (this.controller !== null) {
      this.controller.listWorkspaces();
    }
  }

  /** 只清手机内存里的对话缓存（凭据 / 已读记录 / 草稿都不动，由 Controller 保证） */
  private clearCache(): void {
    if (this.controller !== null) {
      this.controller.clearChatCache();
    }
  }

  /** 解除配对：只清这台手机上的凭据并回配对页；电脑端设备记录不在这里撤销 */
  private unpair(): void {
    this.settingsOpen = false;
    if (this.controller !== null) {
      this.controller.rePair();
    }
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

  /** 撤回一条排队回复：结果码交给对话页挑提示（断线 / 限速 / 已交给 agent） */
  private cancelQueued(requestId: string): Promise<string> {
    if (this.controller === null) {
      return Promise.resolve(CancelOutcome.Offline);
    }
    return this.controller.cancelQueued(requestId);
  }

  /** 锚点模式下「回到底部」：拉最新一页、恢复 tail.changed 的自动重拉 */
  private backToBottom(): void {
    if (this.controller !== null) {
      this.controller.backToBottom();
    }
  }

  /** 附件面板打开 / 重试：重拉当前会话的附件列表 */
  private refreshAttachments(): void {
    if (this.controller !== null) {
      this.controller.refreshAttachments();
    }
  }

  /** 读一张附件图片：分片拼在 Controller 里，查看器只拿结果 */
  private loadAttachmentImage(name: string,
    onProgress: (done: number, total: number) => void): Promise<AttachmentImage | null> {
    if (this.controller === null) {
      return Promise.resolve(null);
    }
    const id: string = this.controller.getState().openId;
    if (id === '') {
      return Promise.resolve(null);
    }
    return this.controller.loadAttachmentImage(id, name, onProgress);
  }

  /** 关查看器 / 换会话：叫停 Controller 里还在跑的拼图 */
  private cancelAttachmentLoad(): void {
    if (this.controller !== null) {
      this.controller.cancelAttachmentLoad();
    }
  }

  /** 产物面板打开 / 重试：重拉当前会话的产物列表 */
  private refreshArtifacts(): void {
    if (this.controller !== null) {
      this.controller.refreshArtifacts();
    }
  }

  /** 读一个产物的预览（文本 / 图片）：分片拼在 Controller 里，查看器只拿结果 */
  private loadArtifact(name: string, maxBytes: number,
    onProgress: (done: number, total: number) => void): Promise<ArtifactBlob | null> {
    if (this.controller === null) {
      return Promise.resolve(null);
    }
    const id: string = this.controller.getState().openId;
    if (id === '') {
      return Promise.resolve(null);
    }
    return this.controller.readArtifact(id, name, maxBytes, onProgress);
  }

  /** 关预览 / 换会话：叫停在跑的产物读取 */
  private cancelArtifactLoad(): void {
    if (this.controller !== null) {
      this.controller.cancelArtifactLoad();
    }
  }

  /** 关面板 / 换会话：叫停在跑的保存 */
  private cancelArtifactSave(): void {
    if (this.controller !== null) {
      this.controller.cancelArtifactSave();
    }
  }

  /**
   * 保存一个产物到手机：先选位置（用户取消不报错），再按 64 KiB 分片拉、分片写。
   * 全程只留当前这一片，**不把 50 MB 一次读进内存**；写失败保留可重试（回 `writeFailed`）。
   */
  private async saveArtifact(item: ArtifactInfo,
    onProgress: (done: number, total: number) => void): Promise<string> {
    if (this.controller === null) {
      return 'offline';
    }
    const sessionId: string = this.controller.getState().openId;
    if (sessionId === '') {
      return 'offline';
    }
    // 超过 50 MB 不去选位置、也不建一个空文件：直接如实说不能保存
    if (item.size > 50 * 1024 * 1024) {
      return 'tooLarge';
    }
    let uris: string[] = [];
    try {
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [item.displayName];
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      uris = await new picker.DocumentViewPicker(context).save(options);
    } catch (e) {
      // 选择器没起来（或设备把取消当成异常）：「没选成保存位置」，不伪造成功
      return 'noPicker';
    }
    if (uris.length === 0 || uris[0] === '') {
      return 'cancelled';
    }
    let file: fileIo.File | null = null;
    try {
      file = fileIo.openSync(uris[0], fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    } catch (e) {
      return 'writeFailed';
    }
    const fd: number = file.fd;
    try {
      return await this.controller.downloadArtifact(sessionId, item.name, item.size,
        (bytes: Uint8Array): boolean => {
          try {
            // writeSync 要一段紧贴的 ArrayBuffer：分片拼出来的 Uint8Array 不一定从 buffer 的 0 位开始
            const copy = new Uint8Array(bytes.length);
            copy.set(bytes);
            const written: number = fileIo.writeSync(fd, copy.buffer as ArrayBuffer);
            return written === bytes.length;
          } catch (e) {
            return false;
          }
        }, onProgress);
    } finally {
      try {
        fileIo.closeSync(fd);
      } catch (e) {
        // 关不上不影响已写进去的部分；下一次保存会重新开一个
      }
    }
  }

  /**
   * 一次搜索真跑出了结果（ready）就把词记进「最近搜索」。
   * 不在输入时记：防抖期间打得半截的词没有真正发出去，不该占名额；失败（断线 / 旧电脑）也不记。
   */
  private recordSearchTerm(state: AppState): void {
    const query: string = state.search.query;
    if (!state.search.open || query === '' || state.search.state !== 'ready') {
      return;
    }
    if (query === this.lastRecentQuery) {
      return;
    }
    this.lastRecentQuery = query;
    recentSearch.record(query);
    this.recentSearches = recentSearch.list();
  }

  /** 点「最近搜索」里的词：带进搜索页直接搜（与列表里「在全部消息里搜」同一条路） */
  private pickRecent(query: string): void {
    this.beginSearch(query);
  }

  /** 清空最近搜索（只动本地 preferences，不动电脑上的任何东西） */
  private clearRecents(): void {
    recentSearch.clear();
    this.recentSearches = [];
    this.lastRecentQuery = '';
  }

  /** 清单下拉刷新：交给 Controller（同一套 2.1s 限速，不在这里另发请求） */
  private refreshSessions(): Promise<string> {
    if (this.controller === null) {
      return Promise.resolve('offline');
    }
    return this.controller.refreshSessions();
  }

  /** 搜索页输入（防抖在 Controller：350ms） */
  private beginSearch(text: string): void {
    if (this.controller !== null) {
      this.controller.beginSearch(text);
    }
  }

  /** 清单里点「在全部消息里搜」：查询词带进搜索页 */
  private searchAll(query: string): void {
    if (this.controller !== null) {
      this.controller.beginSearch(query);
    }
  }

  private searchMore(): void {
    if (this.controller !== null) {
      this.controller.searchMore();
    }
  }

  private searchRefresh(): void {
    if (this.controller !== null) {
      this.controller.refreshSearch();
    }
  }

  private searchClose(): void {
    if (this.controller !== null) {
      this.controller.closeSearch();
    }
  }

  /**
   * 打开搜索结果：命中可能不在清单快照里（清单被 200 条截断 / 刚变），交给 Controller 用结果里的
   * 标题造临时条目；没有 `tail.anchor` 能力位就普通打开（不发旧 host 不认的字段）。
   */
  private searchOpenHit(sessionId: string, entryId: string): void {
    const anchor: string = entryId !== '' && this.canTailAnchor ? entryId : '';
    if (this.controller === null) {
      return;
    }
    for (let i = 0; i < this.searchHits.length; i += 1) {
      if (this.searchHits[i].sessionId === sessionId) {
        this.attend.clear(sessionId);
        this.controller.openSearchHit(this.searchHits[i], anchor);
        return;
      }
    }
    this.openAt(sessionId, anchor);
  }

  build() {
    Stack() {
      Column() {
        AppShell({
          dark: this.dark,
          breakpoint: this.breakpoint(),
          phase: this.phase,
          small: this.windowHeight < SMALL_HEIGHT,
          linkKind: this.linkKind,
          hostName: this.hostName,
          address: this.address,
          lastSyncAt: this.lastSyncAt,
          listState: this.listState,
          truncated: this.truncated,
          sessions: this.sessions,
          canSearchAll: this.canSearchAll,
          viewed: this.viewed,
          unread: this.unreadIds,
          notifyBlocked: this.notifyBlocked,
          recap: this.recap,
          pairingBusy: this.pairingBusy,
          pairingProblem: this.pairingProblem,
          pairingAddress: this.pairingAddress,
          openId: this.openId,
          chatTitle: this.chatTitle,
          chatWorkspace: this.chatWorkspace,
          chatState: this.chatState,
          chatRunning: this.chatRunning,
          chatEntries: this.chatEntries,
          chatModel: this.chatModel,
          chatModelName: this.chatModelName,
          chatUsage: this.chatUsage,
          chatLive: this.chatLive,
          canPlan: this.canPlan,
          canTools: this.canTools,
          canAttachments: this.canAttachments,
          attachments: this.chatAttachments,
          attachmentsLoading: this.chatAttachmentsLoading,
          attachmentsTruncated: this.chatAttachmentsTruncated,
          attachmentsProblem: this.chatAttachmentsProblem,
          canArtifacts: this.canArtifacts,
          artifacts: this.chatArtifacts,
          artifactsLoading: this.chatArtifactsLoading,
          artifactsTruncated: this.chatArtifactsTruncated,
          artifactsProblem: this.chatArtifactsProblem,
          canStartTask: this.canStartTask,
          newTaskPending: this.newTaskNotice,
          canPickWorkspace: this.canPickWorkspace,
          canAttach: this.canAttach,
          newTaskWorkspaces: this.newTaskWorkspaces,
          newTaskWorkspacesState: this.newTaskWorkspacesState,
          newTaskWorkspacesError: this.newTaskWorkspacesError,
          chatHasMore: this.chatHasMore,
          chatLoading: this.chatLoading,
          chatLoadingOlder: this.chatLoadingOlder,
          chatFailed: this.chatFailed,
          chatReplies: this.chatReplies,
          chatStopFailed: this.chatStopFailed,
          canCancel: this.canCancel,
          chatAnchorId: this.chatAnchorId,
          chatAnchored: this.chatAnchored,
          chatAnchorMiss: this.chatAnchorMiss,
          chatNewBelow: this.chatNewBelow,
          searchOpen: this.searchOpen,
          searchQuery: this.searchQuery,
          searchHits: this.searchHits,
          searchState: this.searchState,
          searchHasMore: this.searchHasMore,
          searchError: this.searchError,
          searchStale: this.searchStale,
          searchTruncated: this.searchTruncated,
          searchPartialSessions: this.searchPartialSessions,
          recentSearches: this.recentSearches,
          settingsOpen: this.settingsOpen,
          newTaskOpen: this.newTaskOpen,
          notifyKnown: this.notifyKnown,
          notifyOn: this.notifyOn,
          cacheSessions: this.cacheSessions,
          cacheEntries: this.cacheEntries,
          appVersion: this.appVersion,
          onSelect: (id: string): void => {
            this.openSession(id);
          },
          onClose: (): void => {
            this.closeSession();
          },
          onRetry: (): void => {
            this.retry();
          },
          onRePair: (): void => {
            this.rePair();
          },
          onPair: (address: string, code: string): void => {
            this.pair(address, code);
          },
          onSend: (text: string): Promise<string> => this.send(text),
          onStop: (): void => {
            this.stop();
          },
          onLoadEarlier: (): void => {
            this.loadEarlier();
          },
          onDismiss: (requestId: string): void => {
            this.dismissReply(requestId);
          },
          onCancel: (requestId: string): Promise<string> => this.cancelQueued(requestId),
          onBackToBottom: (): void => {
            this.backToBottom();
          },
          onRefreshAttachments: (): void => {
            this.refreshAttachments();
          },
          onLoadAttachmentImage: (name: string, onProgress: (done: number, total: number) => void):
            Promise<AttachmentImage | null> => this.loadAttachmentImage(name, onProgress),
          onCancelAttachmentLoad: (): void => {
            this.cancelAttachmentLoad();
          },
          onRefreshArtifacts: (): void => {
            this.refreshArtifacts();
          },
          onLoadArtifact: (name: string, maxBytes: number, onProgress: (done: number, total: number) => void):
            Promise<ArtifactBlob | null> => this.loadArtifact(name, maxBytes, onProgress),
          onSaveArtifact: (item: ArtifactInfo, onProgress: (done: number, total: number) => void):
            Promise<string> => this.saveArtifact(item, onProgress),
          onCancelArtifactLoad: (): void => {
            this.cancelArtifactLoad();
          },
          onCancelArtifactSave: (): void => {
            this.cancelArtifactSave();
          },
          onSearchAll: (query: string): void => {
            this.searchAll(query);
          },
          onSearchQuery: (text: string): void => {
            this.beginSearch(text);
          },
          onSearchMore: (): void => {
            this.searchMore();
          },
          onSearchRefresh: (): void => {
            this.searchRefresh();
          },
          onSearchClose: (): void => {
            this.searchClose();
          },
          onSearchOpen: (sessionId: string, entryId: string): void => {
            this.searchOpenHit(sessionId, entryId);
          },
          onPickRecent: (query: string): void => {
            this.pickRecent(query);
          },
          onClearRecents: (): void => {
            this.clearRecents();
          },
          onRefreshSessions: (): Promise<string> => this.refreshSessions(),
          onEnableNotify: (): Promise<boolean> => this.enableNotify(),
          onOpenSettings: (): void => {
            this.openSettings();
          },
          onCloseSettings: (): void => {
            this.closeSettings();
          },
          onClearCache: (): void => {
            this.clearCache();
          },
          onUnpair: (): void => {
            this.unpair();
          },
          onDismissRecap: (): void => {
            this.dismissRecap();
          },
          onNewTask: (): void => {
            this.openNewTask();
          },
          onNewTaskClose: (): void => {
            this.closeNewTask();
          },
          onStartTask: (text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> =>
            this.startTask(text, workspaceId, uploadIds),
          onCreateUpload: (name: string, mime: string, size: number): Promise<CreatedUpload> =>
            this.createUpload(name, mime, size),
          onUploadChunk: (uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> =>
            this.uploadChunk(uploadId, offset, bytes),
          onNewTaskPending: (): void => {
            this.newTaskPending();
          },
          onRetryWorkspaces: (): void => {
            this.retryWorkspaces();
          },
          onDismissNewTaskPending: (): void => {
            this.dismissNewTaskNotice();
          },
        })
        .width('100%')
        .height('100%')
      }
      .width('100%')
      .height('100%')
      // 单栏超过 720vp 限宽居中；双栏把整窗让给两栏（右栏正文自己限宽）
      .constraintSize({ maxWidth: this.shellMaxWidth() })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
