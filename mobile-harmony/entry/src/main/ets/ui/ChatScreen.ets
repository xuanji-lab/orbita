/**
 * 对话页（照安卓端 `ui/ChatScreen.tsx` / 设计稿 android-chat-*）：壳上的顶栏（返回 · 标题 / 状态 ·
 * 工作区 · 在跑时右侧一颗独立的停止键），下面是顶部圆角的纸面井：尾部若干条（打开就停在最后一条，
 * 往上翻有「载入更早的」），井底是输入台——等你时一句提示、排队的那句灰条、输入框和发送键。
 *
 * 停止键放顶栏、不放输入框旁边（用户拍板「单独放一颗停止键」）：停止和发送是两件相反的事，
 * 离开拇指常落的发送键就不会误停。只有记号是红的，不铺底；断线时退灰、不能点。
 * 发送键只管发送，有字才亮（accent）。正文走 `Markdown` 组件的轻量渲染（标题、列表、代码块、
 * 行内代码、粗体 / 斜体、链接、水平线；解析在 `parseMarkdown`，那一层是纯函数）；字号、颜色、
 * 间距、气泡宽度与限宽都还是这里原来的那一套，只把「纯文本」换成「Markdown」。
 *
 * 数据全部由 `pages/Index.ets` 从 `AppState` 镜像过来（尾部、loading / failed、排队条、停止失败），
 * 这一页只存草稿与阅读位置（都在 `store/SessionMemory.ets` 里）。动作全部回调：发送 → `Controller.sendReply`（在跑时由电脑那头排队，回执
 * `reply.sent` / `reply.failed` 驱动「正在发… → 这一轮跑完后发出 → 失败变红」）、停止 → `Controller.stop`、
 * 「载入更早的」→ `Controller.loadEarlier`（`tail.load(before)`）。
 * 断线（`linkKind !== 'open'`）时保留已有内容，顶上加一条「和电脑断开了」+ 重试。
 *
 * 发送没交出去**不静默丢**：输入台上方一条红字（断线写「未连接，先重连」，其余写「发送失败」）
 * + 重试——重试用同一段原文（`deliver`），成功再收起来；那句草稿同时也还回输入框。
 * 排队条里 `failed` 的那条也带「重试」：它也代表电脑没收下 / 这一轮没跑成的句子。
 *
 * 每条会话各记各的（`store/SessionMemory.ets`，落 preferences，进程退出后还在）：输入草稿与阅读位置。换会话时这个
 * 组件不一定重建（双栏里是同一个实例换 props），所以「存回旧会话」不能等卸载再做——滚动一停就记；
 * 回来时按「尾部长度 + 最后一条 id」对得上才恢复位置，对不上（新消息到了 / 尾部换过窗口）就回到底部：
 * 宁可回底，也不要停在一段接不上的旧段落上。往上翻之后右下角浮一颗「回到底部」，它和「已复制」
 * 都画在正文区里，不压在输入台、排队条、错误条上（那几条在正文下面，不在这个 Stack 里）。
 *
 * 长按助手的一整条回答复制原文（`priorityGesture`：长按优先给复制，不让正文的选词菜单先吃掉这一下），
 * 只在正文右下角露一枚小药丸，几秒后自己收，不弹提示、不加卡片。用户自己说的话不参与。
 * 药丸上带第二个动作「引用」：把这条原文（超过 800 字截断加省略号）做成 `> ` 开头的引用块**插进草稿**，
 * 由用户改完自己按发送；复制本身仍然是长按就发生，不因为多了这一步而变成两下。
 *
 * 提示词收藏（输入框左侧那颗书签）：常用的句子存在本地（`store/PromptBook.ets`，preferences），
 * 面板就地在输入台上方展开（不是弹窗）：收藏当前草稿（空草稿不存、重复内容只挪到最前）、点一条插进草稿、
 * 单条删除、清空（两下，第二下才真清）。插入不自动发送。
 *
 * 计划等你时（`waiting`）在那句提示下面多两个文字动作「开工」「要改」：只是把 `开工` / `要改：` 放进草稿，
 * 不引入审批语义，发不发还是用户按发送键。
 *
 * 导出 / 分享（顶栏那颗分享键）：把**当前已加载的 entries** 拼成 Markdown（`model/ChatExport.ets`，纯函数），
 * 开头写明「仅已加载范围」；优先拉起 HarmonyOS 系统分享（ShareKit 的 `systemShare`），拉不起来就退化成
 * 复制 Markdown 并明说退化——不假装分享成功，也不引第三方分享库。不导出未加载的历史、不碰 host。
 *
 * 会话内查找（顶栏放大镜）：在**当前已载入的 entries** 的纯文本里不区分大小写地找，
 * 显示「第几条 / 共几处」，上一个 / 下一个跳到对应条目（条目级滚动，不是行内精确偏移）——
 * 所有命中都在正文里染色（当前那条用警示色，其余用信息色）；关掉查找回到打开前的阅读位置。
 * 没命中的空态写明确一句；代码块里的文字不高亮（Markdown 那层不做代码内染色）。
 *
 * 外接键盘：输入框里 Ctrl / ⌘ + Enter 发送（走 `onKeyPreIme`，不让它变成换行；草稿为空时不发），
 * Esc 返回（查找开着时 Esc 先关查找）。提示只在输入框里有字时露一行小字（`Ctrl + Enter 发送`），不铺满界面。
 *
 * 只读可观测（能力位把关，旧电脑一概不显示）：顶栏小行的型号与上下文用量（`Observe.ets` 的纯函数
 * 派生，不知道的项不写）；「等你」提示下的计划清单（只读，不新增审批按钮）；过程条目点开后的
 * 工具名 / 状态 / 安全摘要（默认收起）；以及 `assistant.delta` 攒出来的流式回答——它只是临时演示，
 * 最终 tail 一到就由 Controller 清掉，不把它当事实。
 */
import { componentUtils } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { uniformTypeDescriptor } from '@kit.ArkData';
import { pasteboard } from '@kit.BasicServicesKit';
import { systemShare } from '@kit.ShareKit';
import {
  ArtifactBlob,
  ArtifactInfo,
  AttachmentImage,
  AttachmentInfo,
  CancelOutcome,
  Copy,
  MONO,
  Metrics,
  Palette,
  SendProblem,
  TOUCH,
  TailEntry,
  TailPlan,
  TailPlanItem,
  TailToolSummary,
  clockOf,
  latestPlan,
  lineHeight,
  paletteOf,
} from 'common';
import { AttachmentViewer, AttachmentViewerGate } from './AttachmentViewer';
import { ArtifactPanel } from './ArtifactPanel';
import { ArtifactTextViewer } from './ArtifactTextViewer';
import { isStale } from './HostBar';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { PanelEmpty } from './PanelEmpty';
import { StatusPie } from './StatusPie';
import { chatMarkdown, quoteOf } from '../model/ChatExport';
import { isEscape, isEnter, isSendCombo } from '../shell/Keys';
import { PROMPT_DUPLICATE, PROMPT_SAVED, promptBook } from '../store/PromptBook';
import { ReadPos, sessionMemory } from '../store/SessionMemory';

/** 排队条的一条（`AppState.replies` 里属于这条会话的那几条，错误只留一句字） */
export interface QueueView {
  requestId: string;
  text: string;
  /** sending | queued | cancelling | cancelled | sent | failed */
  status: string;
  /** failed 时的原因（'' = 没有） */
  error: string;
  /** failed 时还能不能重发（`conflict` = 已经交给 agent，撤不回也不该重发，终态） */
  retryable: boolean;
}

/** 一处查找命中：在哪条 entry、第几个 UTF-16 偏移（偏移只用于计数，不用于精确定位） */
interface FindHit {
  entryId: string;
  entryIndex: number;
  offset: number;
}

/** 尾部一条的种类（契约值，见 `protocol/Wire.ets` 的 `TailEntry.kind`） */
const KIND_USER: string = 'user';
const KIND_PROCESS: string = 'process';
/** 会话状态：等你 */
const STATE_WAITING: string = 'waiting';
/** 「已复制」药丸显示多久（ms）：比原先的 1.6 秒长一点，够拇指移到旁边的「引用」 */
const COPY_HINT_MS: number = 3000;
/** 清空收藏的两下之间的宽限（ms）：没再点就收回「再点一次」 */
const CLEAR_ARM_MS: number = 3000;
/** 提示词面板里列表最多占多高（vp）：再多的行在里面滚，不把正文压没 */
const PROMPT_LIST_MAX: number = 200;
/** 输入框的 id：插入草稿后把焦点交回去 */
const COMPOSER_ID: string = 'chat-composer';
/** 输入台上就地展开的面板（'' = 没有） */
const PANEL_PROMPTS: string = 'prompts';
const PANEL_SHARE: string = 'share';
const PANEL_ATTACHMENTS: string = 'attachments';
const PANEL_ARTIFACTS: string = 'artifacts';
/** 附件面板里列表最多占多高（vp）：与提示词面板同一上限，不把正文压没 */
const ATTACHMENT_LIST_MAX: number = 200;
/** 产物预览上限：文本 2 MB / 图片 10 MB（与 Controller 同一口径） */
const ARTIFACT_TEXT_MAX: number = 2 * 1024 * 1024;
const ARTIFACT_IMAGE_MAX: number = 10 * 1024 * 1024;
/** 会话内查找：输入框焦点 id / 条目 id 前缀 / 滚动容器 id / 最多记多少处命中 */
const FIND_INPUT_ID: string = 'chat-find-input';
const ENTRY_ID_PREFIX: string = 'chat-entry-';
const CHAT_SCROLL_ID: string = 'chat-scroll';
const FIND_MAX_HITS: number = 500;

/** 顶栏小行在这个宽度以下只留用量百分数（把宽度让给型号；与 Icon.ets 同一个窗口宽度键，0 = 还没量到也按窄屏） */
const NARROW_META_VP: number = 600;

const MAX_REPLY: number = 4000;

@Component
export struct ChatScreen {
  @Prop dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @Prop @Watch('onLinkChanged') linkKind: string = 'open';
  /** 打开着的会话 id：换会话时把上一条的「发送失败 · 重试」收起来（否则重试会把 A 的句子发进 B） */
  @Prop @Watch('onSessionChanged') sessionId: string = '';
  @Prop title: string = '';
  /** 工作区名（'' = 不属于任何工作区） */
  @Prop workspace: string = '';
  /** 当前模型（`provider/model` 或 `model`；'' = 不知道 / 旧电脑） */
  @Prop modelLabel: string = '';
  /** 纯型号（不含 provider）：窄屏顶栏优先它，'' = 没有 */
  @Prop modelName: string = '';
  /** 上下文用量（`42% · 12k/200k`；'' = 不知道） */
  @Prop usageLabel: string = '';
  /** 正在流式输出的那条回答（能力位 `tail.stream`；'' = 没有 / 旧电脑 / 最终页已到） */
  @Prop @Watch('onLiveChanged') liveText: string = '';
  /** 电脑支持 `tail.plan` / `process.tools`：旧电脑不画这两块（字段本身也不会有） */
  @Prop canPlan: boolean = false;
  @Prop canTools: boolean = false;
  /** 电脑支持 `session.attachments`：旧电脑不画顶栏纸夹、也不发新方法 */
  @Prop canAttachments: boolean = false;
  /** 这条会话的附件（只读；换会话 / 关闭时 Controller 清掉） */
  @Prop attachments: AttachmentInfo[] = [];
  @Prop attachmentsLoading: boolean = false;
  @Prop attachmentsTruncated: boolean = false;
  /** '' = 没有；其余是 `offline | busy | failed` */
  @Prop attachmentsProblem: string = '';
  /** 电脑支持 `session.artifacts`：旧电脑不画顶栏产物入口 */
  @Prop canArtifacts: boolean = false;
  /** 这条会话工作台的产物（只读；换会话 / 关闭时 Controller 清掉） */
  @Prop artifacts: ArtifactInfo[] = [];
  @Prop artifactsLoading: boolean = false;
  @Prop artifactsTruncated: boolean = false;
  /** '' = 没有；其余是 `offline | busy | failed` */
  @Prop artifactsProblem: string = '';
  /** 会话状态（已把「打开那一刻的跑完 / 出错」算进去） */
  @Prop sessionState: string = '';
  /** 这一轮在不在跑（顶栏的停止键只看它） */
  @Prop running: boolean = false;
  /** 尾部（从旧到新）；本来停在底部时，新消息到了跟着下滑，翻旧记录时不抢位置 */
  @Prop @Watch('onEntriesChanged') entries: TailEntry[] = [];
  /** 电脑那头还有更早的 */
  @Prop hasMore: boolean = false;
  /** 首屏还在读（尾部还没到） */
  @Prop @Watch('onLoadingChanged') loading: boolean = false;
  /** 正在往上翻一页 */
  @Prop loadingOlder: boolean = false;
  /** 尾部没读到（且手上一条都没有） */
  @Prop failed: boolean = false;
  /** 这条会话的排队条（sent 的不画，由这里过滤） */
  @Prop replies: QueueView[] = [];
  /** 电脑支持 `reply.cancel` 吗（父页面按能力位算好；旧电脑不画撤回入口） */
  @Prop canCancel: boolean = false;
  /** 从搜索结果打开的锚点那条消息（'' = 不是锚点模式；到货后由 Controller 清掉） */
  @Prop @Watch('onAnchorChanged') anchorId: string = '';
  /** 正停在一页旧消息上：`tail.changed` 只标「有新消息」，不自动重拉 */
  @Prop @Watch('onAnchoredChanged') anchored: boolean = false;
  /** 锚点不在最近可读范围（已回到底部）：顶部提示一句 */
  @Prop @Watch('onAnchorMissChanged') anchorMiss: boolean = false;
  /** 锚点模式下下面有新消息到了 */
  @Prop newBelow: boolean = false;
  /** 停止没成功的那句红字（Controller 里只在再停一次 / 换会话时清，这里点「知道了」先收起） */
  @Prop @Watch('onStopFailedChanged') stopFailed: boolean = false;
  /** 正文与输入台的宽上限（vp；0 = 不限，手机上就是窗宽）；平板双栏里右栏很宽时用它居中 */
  @Prop contentMaxWidth: number = 0;
  onBack: () => void = () => {
  };
  onRetry: () => void = () => {
  };
  /** 发一句：'' = 交给电脑了；其余是没交出去的原因（`SendProblem`），界面据此提示并留草稿 */
  onSend: (text: string) => Promise<string> = () => {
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
  /** 锚点模式下「回到底部」：拉最新一页、恢复自动重拉 */
  onBackToBottom: () => void = () => {
  };
  /** 重新拉一次附件列表（打开面板 / 面板里的重试）；旧 host 不发 */
  onRefreshAttachments: () => void = () => {
  };
  /** 读一张图（按 64 KiB 分片拼）；回 null = 被取消 */
  onLoadAttachmentImage: (name: string, onProgress: (done: number, total: number) => void) =>
    Promise<AttachmentImage | null> = (): Promise<AttachmentImage | null> => {
      return Promise.resolve(AttachmentImage.failed('failed'));
    };
  /** 关查看器 / 换会话时叫停在跑的拼图 */
  onCancelAttachmentLoad: () => void = () => {
  };
  /** 重新拉一次产物列表（打开面板 / 面板里的重试）；旧 host 不发 */
  onRefreshArtifacts: () => void = () => {
  };
  /** 读一个产物（文本 / 图片预览，分片拼在 Controller 里）；回 null = 被取消 */
  onLoadArtifact: (name: string, maxBytes: number, onProgress: (done: number, total: number) => void) =>
    Promise<ArtifactBlob | null> = (): Promise<ArtifactBlob | null> => {
      return Promise.resolve(ArtifactBlob.failed('failed'));
    };
  /** 保存一个产物到手机（选位置 + 分片写盘都在页面层）；回 '' = 成功，`cancelled` = 取消 */
  onSaveArtifact: (item: ArtifactInfo, onProgress: (done: number, total: number) => void) => Promise<string> =
    (): Promise<string> => {
      return Promise.resolve('failed');
    };
  /** 关预览 / 换会话时叫停在跑的读取 */
  onCancelArtifactLoad: () => void = () => {
  };
  /** 关面板 / 换会话时叫停在跑的保存 */
  onCancelArtifactSave: () => void = () => {
  };
  /** 外壳的返回键用：盖着图时先关图，不退出会话 */
  gate: AttachmentViewerGate = new AttachmentViewerGate();

  /**
   * 当前窗口内容宽度（vp），键与 `ui/Icon.ets` 的 `WINDOW_WIDTH_KEY` 一致（装饰器参数只能是字面量）；
   * 写入方只有 `pages/Index.ets` 一处。0 = 还没量到，顶栏小行按窄屏处理。
   */
  @StorageProp('windowWidthVp') windowWidthVp: number = 0;
  @State draft: string = '';
  /** 输入台上方那条「发送失败 · 重试」的文字（'' = 没有） */
  @State sendProblem: string = '';
  /** 这条红字要重发的原文（重试用同一段字，不再从输入框里取） */
  @State retryText: string = '';
  /** 这一条「没停下来」看过、先收起（下一次停止失败时重新露出来） */
  @State stopAcknowledged: boolean = false;
  /** 长按复制之后的那枚药丸（只显示一下，不是常驻状态） */
  @State copyHint: boolean = false;
  /** 刚刚长按那条的原文（药丸上「引用」用；'' = 没有）。
   * 不是 @State：整条回答可能有几千字，它一变整个页面就会重画，而屏幕上看不到它本身 */
  private quoteText: string = '';
  /** 输入台上就地面板：'' | 'prompts' | 'share' */
  @State panel: string = '';
  /** 收藏夹（`promptBook.list()` 的副本：面板铺列表用） */
  @State promptList: string[] = [];
  /** 收藏动作的结果一句话（'' = 不说） */
  @State promptHint: string = '';
  /** 清空已经点了第一下（按钮变红，等第二下） */
  @State clearArmed: boolean = false;
  /** 导出 / 分享的结果一句话（复制成功、退化成复制等） */
  @State shareHint: string = '';
  /** 打开着的图片查看器（附件相对路径；'' = 没开）与给人看的名字 */
  @State viewerName: string = '';
  @State viewerTitle: string = '';
  /** 这一张是产物图片（走 `artifacts.chunk`）还是会话附件（走 `attachments.chunk`） */
  @State viewerArtifact: boolean = false;
  /** 打开着的产物文本查看器（'' = 没开） */
  @State textViewerName: string = '';
  @State textViewerTitle: string = '';
  @State textViewerSize: number = 0;
  /** 往上翻了、不在底部：正文右下角露一枚「回到底部」 */
  @State jumpVisible: boolean = false;
  /** 一行轻提示的字（'' = 不显示；撤回没成 / 断线 / 已插入草稿各一句） */
  @State hintText: string = '';
  /** 这行轻提示前面的记号（跟文案一起给，不固定成断线） */
  @State hintIcon: string = 'wifi-off';
  /** 会话内查找：开着没有 / 查询词 / 当前第几处（0 起） */
  @State findOpen: boolean = false;
  @State findText: string = '';
  @State findPos: number = 0;
  /** 当前已载入 entries 的命中表（查询词或 entries 变时才重算，不在 build 里反复算） */
  @State findHitsList: FindHit[] = [];
  /** 展开着工具清单的 process 条目 id（默认全部收起，点条目展开 / 再点收起） */
  @State openToolsList: string[] = [];
  /** 打开查找前的阅读位置（关掉时回到这里） */
  private findSavedY: number = 0;
  private findSavedEnd: boolean = false;
  /** 轻提示的收起定时器（-1 = 没有） */
  private hintTimer: number = -1;
  /** 锚点页还没到：这期间不恢复上次阅读位置 */
  private anchorPending: boolean = false;
  /** 锚点页到了之后已经滚到顶部（只滚一次） */
  private anchorScrolled: boolean = false;
  /** 顶部「锚点没找到」提示的收起定时器（-1 = 没有） */
  private anchorMissTimer: number = -1;
  /** 顶部那句「这条消息不在最近可读范围」还显不显 */
  @State anchorMissHint: boolean = false;
  /** 刚刚离开锚点模式（点了「回到底部」）：拉完最新页要滚到末尾 */
  private wasAnchored: boolean = false;
  private scroller: Scroller = new Scroller();
  /** 现在这一屏的草稿 / 阅读位置记在哪条会话名下（'' = 没有会话） */
  private boundSession: string = '';
  /** 刚换到一条会话：等尾部到了再恢复阅读位置，这期间不抢位置、也不把用户手里的滚动当「翻旧记录」 */
  private pendingRestore: boolean = false;
  /** 恢复已经排上定时器（置位后不重复排，也拦住 `onAppear` 的补滚反射到底堵掉恢复） */
  private restoreScheduled: boolean = false;
  /** 「已复制」药丸的收起定时器（-1 = 没有） */
  private copyTimer: number = -1;
  /** 清空收藏的第二下宽限定时器（-1 = 没有） */
  private clearTimer: number = -1;
  /** 收藏夹读盘过没有（第一次打开面板才读） */
  private promptsLoaded: boolean = false;
  /** 页面还在不在：读盘回调可能晚于卸载，卸载后不再写 @State */
  private alive: boolean = true;
  /** 读盘回调只登记一次（同一实例被复用、再次 `aboutToAppear` 时不重复注册，避免一次读盘多次写 @State） */
  private memoryHookBound: boolean = false;

  aboutToAppear(): void {
    // 实例可能被复用（返回后重新进到同一页）：卸载时置 false 的活标记要在重新出现时复位
    this.alive = true;
    // 返回键的桥：出现时接上，外壳在系统返回里只调它（不会再退到清单）
    this.gate.close = (): void => {
      this.closeViewer();
    };
    this.gate.open = this.anyViewerOpen();
    this.bindSession(this.sessionId);
    // 读盘可能晚于这次绑定（冷启动很快点进一条会话）：补上这次没读到的那份草稿 / 阅读位置。
    // 只登记一次：回调里读的是当时的 `boundSession`，与哪一次出现无关
    if (this.memoryHookBound) {
      return;
    }
    this.memoryHookBound = true;
    sessionMemory.onLoaded((): void => {
      const id: string = this.boundSession;
      if (!this.alive || id === '') {
        return;
      }
      if (this.draft === '') {
        const saved: string = sessionMemory.draftOf(id);
        if (saved !== '') {
          this.draft = saved;
        }
      }
      if (this.pendingRestore) {
        this.applyRestore();
      }
    });
  }

  /**
   * 有图象 / 文本大图层盖在上面吗（外壳的系统返回只关它、不退出会话）。
   * 关闭之后要把 `gate.open` 改回 false，否则下一次返回会白白吃掉一下。
   */
  private anyViewerOpen(): boolean {
    return this.viewerName !== '' || this.textViewerName !== '';
  }

  private setGate(): void {
    this.gate.open = this.anyViewerOpen();
  }

  aboutToDisappear(): void {
    this.alive = false;
    this.gate.open = false;
    if (this.copyTimer >= 0) {
      clearTimeout(this.copyTimer);
      this.copyTimer = -1;
    }
    if (this.clearTimer >= 0) {
      clearTimeout(this.clearTimer);
      this.clearTimer = -1;
    }
    if (this.hintTimer >= 0) {
      clearTimeout(this.hintTimer);
      this.hintTimer = -1;
    }
    if (this.anchorMissTimer >= 0) {
      clearTimeout(this.anchorMissTimer);
      this.anchorMissTimer = -1;
    }
  }

  /** 锚点模式（还没到货 / 正停在旧消息上）：跳过阅读位置恢复，新消息不自动拉 */
  private anchorMode(): boolean {
    return this.anchorId !== '' || this.anchored;
  }

  /**
   * 锚点变了（从搜索结果打开）：压住阅读位置恢复（否则会被滚到上次读到的位置而不是命中那条），
   * 并把「还没滚过」的标记重新立起来。
   */
  private onAnchorChanged(): void {
    if (this.anchorId !== '') {
      this.anchorPending = true;
      this.anchorScrolled = false;
      this.pendingRestore = false;
      this.restoreScheduled = false;
      this.jumpVisible = false;
      this.scrollToAnchor();
    }
  }

  /**
   * 离开锚点模式（点「回到底部」或重新打开）：最新页到了以后滚到末尾。
   * 这里不直接判 `isAtEnd`——从旧页换到最新页时高度先变，这一拍还看不出到底。
   */
  private onAnchoredChanged(): void {
    if (this.anchored) {
      this.wasAnchored = true;
      return;
    }
    if (this.wasAnchored) {
      this.wasAnchored = false;
      this.scrollToBottom();
    }
  }

  /** 锚点没找到（已回到底部）：顶部提示几秒，并把视图带到最新 */
  private onAnchorMissChanged(): void {
    if (!this.anchorMiss) {
      return;
    }
    this.anchorMissHint = true;
    if (this.anchorMissTimer >= 0) {
      clearTimeout(this.anchorMissTimer);
    }
    this.anchorMissTimer = setTimeout((): void => {
      this.anchorMissHint = false;
      this.anchorMissTimer = -1;
    }, 4000);
    setTimeout((): void => {
      this.scrollToBottom();
    }, 80);
  }

  /** 一行轻提示（撤回没成 / 断线 / 已插入草稿）：只露几秒，不占常驻位置 */
  private showHint(text: string, icon: string = 'wifi-off'): void {
    this.hintText = text;
    this.hintIcon = icon;
    if (this.hintTimer >= 0) {
      clearTimeout(this.hintTimer);
    }
    this.hintTimer = setTimeout((): void => {
      this.hintText = '';
      this.hintTimer = -1;
    }, 2600);
  }

  /**
   * 点「撤回」：条子先由 Controller 变成 `cancelling`（转圈、不重复点），结果回来时按码提醒。
   * 已经切到别的会话时，把原文记回那句自己的会话名下（没草稿才写，不盖用户新写的字）。
   */
  private cancel(item: QueueView): void {
    const sessionId: string = this.sessionId;
    this.onCancel(item.requestId).then((outcome: string): void => {
      if (outcome === CancelOutcome.Offline) {
        this.showHint(Copy.cancelOffline);
      } else if (outcome === CancelOutcome.Busy) {
        this.showHint(Copy.cancelBusy);
      } else if (outcome === CancelOutcome.Failed) {
        this.showHint(Copy.cancelFailed);
      } else if (outcome === CancelOutcome.Done && this.boundSession !== sessionId) {
        // 已经切走了：原文回它自己那条会话的草稿（回来还能接着发）
        if (sessionId !== '' && sessionMemory.draftOf(sessionId) === '') {
          sessionMemory.setDraft(sessionId, item.text);
        }
      }
    }, (): void => {
      this.showHint(Copy.cancelFailed);
    });
  }

  /**
   * 「放回输入框」：输入框为空就整句放回；已经有字就追加到末尾（空一行），绝不覆盖用户刚写的。
   * 已经因为切走而被自动放回过的（草稿就是这句），再点不多加一份。
   */
  private restore(item: QueueView): void {
    const text: string = item.text;
    if (text === '' || this.draft === text) {
      return;
    }
    if (this.draft.trim() === '') {
      this.draft = text;
    } else {
      this.draft = `${this.draft.replace(/\s+$/, '')}\n\n${text}`;
      this.showHint(Copy.cancelAppended, 'check');
    }
    if (this.boundSession !== '') {
      sessionMemory.setDraft(this.boundSession, this.draft);
    }
  }

  private onStopFailedChanged(): void {
    if (this.stopFailed) {
      this.stopAcknowledged = false;
    }
  }

  private now(): number {
    return Date.now();
  }

  private stale(): boolean {
    return isStale(this.linkKind);
  }

  /** 顶栏副标题：状态词 ·（断线前）· 工作区 */
  private subText(): string {
    const word: string = Copy.stateWord(this.sessionState);
    const prefix: string = this.stale() ? `${word} · ${Copy.beforeDisconnect}` : word;
    return this.workspace !== '' ? `${prefix} · ${this.workspace}` : prefix;
  }

  private pieState(): string {
    return this.sessionState === 'idle' || this.sessionState === '' ? '' : this.sessionState;
  }

  /** 顶栏小行只写知道的东西：两样都没有时整行不出现 */
  private hasMeta(): boolean {
    return this.modelText() !== '' || this.usageLabel !== '';
  }

  /**
   * 顶栏上真的写出来的型号：窄屏（< 600vp，未量到按 0 算）优先纯 model——运行态多了停止键后
   * 标题列变窄，`provider/model` 会被截成只剩 provider；宽屏仍是 `provider/model`。
   * 纯 model 也没有时才用完整标签；只是展示取舍，`Observe.ets` 与 host 数据都不改。
   */
  private modelText(): string {
    if (this.windowWidthVp < NARROW_META_VP && this.modelName !== '') {
      return this.modelName;
    }
    return this.modelLabel;
  }

  /**
   * 顶栏上真的写出来的用量：宽屏是完整 `27% · 272k/1M`；窄屏（< 600vp，未量到按 0 算）
   * 只留百分数 `27%`，没有百分数（只有 token）时保留 token 部分。只是截短展示，
   * `Observe.ets` 的完整标签与 host 数据都不改。
   */
  private usageText(): string {
    if (this.windowWidthVp >= NARROW_META_VP || this.usageLabel === '') {
      return this.usageLabel;
    }
    // `usageLabel` 的段序固定是「百分数 · token」；段数 > 1 说明百分数在前
    const parts: string[] = this.usageLabel.split(' · ');
    return parts.length > 1 ? parts[0] : this.usageLabel;
  }

  /**
   * 输入台上方的计划清单（只读）：尾部最近一条带 plan 的 process。
   * 没有 / 旧电脑没有能力位 → 空数组，整块不出现。
   */
  private planItems(): TailPlanItem[] {
    if (!this.canPlan) {
      return [];
    }
    const plan: TailPlan | null = latestPlan(this.entries);
    return plan === null ? [] : plan.items;
  }

  /** 计划级的 waitingFor：host 只给第一个 waiting 项的那句；'' = 没有 */
  private planWaitingForText(): string {
    if (!this.canPlan) {
      return '';
    }
    const plan: TailPlan | null = latestPlan(this.entries);
    return plan === null ? '' : plan.waitingFor;
  }

  /** 计划项的状态记号：完成 / 进行中 / 等你 / 待办 */
  private planIcon(status: string): string {
    if (status === 'done') {
      return 'check';
    }
    if (status === 'in_progress') {
      return 'arrow-up';
    }
    if (status === 'waiting') {
      return 'clock';
    }
    return 'chevron-right';
  }

  /** 计划项状态的颜色：进行中是一级墨，其余退后 */
  private planColor(status: string): string {
    if (status === 'in_progress') {
      return paletteOf(this.dark).textPrimary;
    }
    if (status === 'waiting') {
      return paletteOf(this.dark).textSecondary;
    }
    return paletteOf(this.dark).textTertiary;
  }

  /** 工具清单展开着没有 */
  private toolsOpen(id: string): boolean {
    return this.openToolsList.includes(id);
  }

  /** 点 process 条目：展开 / 收起它的工具清单（不动其它条目） */
  private toggleTools(id: string): void {
    const next: string[] = [];
    let found: boolean = false;
    for (let i = 0; i < this.openToolsList.length; i += 1) {
      if (this.openToolsList[i] === id) {
        found = true;
      } else {
        next.push(this.openToolsList[i]);
      }
    }
    if (!found) {
      next.push(id);
    }
    this.openToolsList = next;
  }

  private toolIcon(status: string): string {
    if (status === 'failed') {
      return 'triangle-alert';
    }
    if (status === 'running') {
      return 'clock';
    }
    return 'check';
  }

  private toolColor(status: string): string {
    if (status === 'failed') {
      return paletteOf(this.dark).danger;
    }
    return status === 'running' ? paletteOf(this.dark).textSecondary : paletteOf(this.dark).textTertiary;
  }

  /** 流式回答什么时候出现在尾部：只有当前页就是最新页时才写（锚点页 / 旧消息上不插） */
  private liveVisible(): boolean {
    return this.liveText !== '' && !this.anchorMode() && !this.loading && !this.failed;
  }

  /** 流式文字长了一截：本来就停在底部时跟着下滑，往上翻时不抢位置 */
  private onLiveChanged(): void {
    if (!this.liveVisible()) {
      return;
    }
    if (this.scroller.isAtEnd()) {
      this.scrollToBottom();
    }
  }

  /** 正文 / 输入台的宽上限（0 = 不限，按窗宽）；平板双栏里右栏很宽时用它限宽居中 */
  private capWidth(): string {
    return this.contentMaxWidth > 0 ? `${this.contentMaxWidth}vp` : '100%';
  }

  private placeholder(): string {
    if (this.stale()) {
      return Copy.placeholderOffline;
    }
    if (this.running) {
      return Copy.placeholderRunning;
    }
    return Copy.placeholder;
  }

  private sendable(): boolean {
    return this.hasText() && !this.stale();
  }

  /** 有草稿、且不是还在读 / 读失败：发送键可以按（断线时按下给提示，不静默丢掉） */
  private hasText(): boolean {
    return this.draft.trim() !== '' && !this.loading && !this.failed;
  }

  /**
   * 发送键 / Ctrl + Enter：
   * - 断线：不清草稿、不白试，只在输入台上方给一句「未连接，先重连」（旧行为是把按钮置灰，按了没反应）；
   * - 连着：先把这条会话的草稿从记忆里收起来（这句已经交出去了，切走再回来不该又冒回输入框），
   *   再交给 `Controller.sendReply`；没交出去时 `deliver` 会把它连同输入框一起还回来。
   */
  private send(): void {
    const text: string = this.draft.trim();
    if (text === '' || this.loading || this.failed) {
      return;
    }
    if (this.stale()) {
      this.showProblem(SendProblem.Offline, text);
      return;
    }
    this.draft = '';
    if (this.boundSession !== '') {
      sessionMemory.clearDraft(this.boundSession);
    }
    this.deliver(text);
  }

  /**
   * 把一段字交给电脑；没交出去就把它放回草稿，并在输入台上方留一条可重试的红字。
   * **不动草稿的旧内容**：重试一条旧红条时不把用户刚写的新草稿冲掉。
   * 会话 id 在发出去的那一刻就存住：回执可能晚于切会话，失败不能算到新会话头上。
   */
  private deliver(text: string): void {
    const sessionId: string = this.sessionId;
    this.sendProblem = '';
    this.retryText = '';
    this.scrollToBottom();
    this.onSend(text).then((problem: string): void => {
      if (problem !== SendProblem.None) {
        // 还停在这条会话上：提示与输入框照旧；已经切走就只把草稿记回它自己名下
        if (this.boundSession === sessionId) {
          this.showProblem(problem, text);
          if (this.draft === '') {
            // 没交出去（断线恰好发生 / 排满了）：草稿还回去，别让人白打一遍
            this.draft = text;
          }
        }
        this.rememberDraft(sessionId, text);
      } else if (this.boundSession === sessionId) {
        // 真发出去了：输入框里如果还是这句（重试成功那条路），一并清掉
        if (this.draft.trim() === text) {
          this.draft = '';
        }
        if (sessionMemory.draftOf(sessionId) === text) {
          sessionMemory.clearDraft(sessionId);
        }
      } else if (sessionMemory.draftOf(sessionId) === text) {
        // 排队 / 重试发的是别的句子时，不碰现在这条
        sessionMemory.clearDraft(sessionId);
      }
      this.scrollToBottom();
    }, (): void => {
      if (this.boundSession === sessionId) {
        if (this.draft === '') {
          this.draft = text;
        }
        this.sendProblem = Copy.sendFailed;
        this.retryText = text;
      }
      this.rememberDraft(sessionId, text);
      this.scrollToBottom();
    });
  }

  /**
   * 失败后还回草稿：记在那条会话自己名下（哪怕已经切走，回来还能接着发）；
   * 它原来的草稿还在就别盖——那是用户刚写的、还没发的新话。
   */
  private rememberDraft(sessionId: string, text: string): void {
    if (sessionId !== '' && sessionMemory.draftOf(sessionId) === '') {
      sessionMemory.setDraft(sessionId, text);
    }
  }

  /**
   * 没交出去的原因 → 一条红字。'full' 不在这里叠一层：那条句子在排队条里已经画成红的
   * （「最多排 5 句」），同一个失败挂两处只会让人以为发了两遍。
   */
  private showProblem(problem: string, text: string): void {
    if (problem === SendProblem.Empty) {
      return;
    }
    if (problem === SendProblem.Full) {
      this.sendProblem = '';
      this.retryText = '';
      return;
    }
    this.sendProblem = problem === SendProblem.Offline || problem === SendProblem.NoSession
      ? Copy.sendOffline
      : Copy.sendFailed;
    this.retryText = text;
  }

  /** 「重试」：同一段字重发；还没连上就不白试（提示留着） */
  private retrySend(): void {
    const text: string = this.retryText;
    if (text === '') {
      this.sendProblem = '';
      return;
    }
    if (this.stale()) {
      this.sendProblem = Copy.sendOffline;
      return;
    }
    this.deliver(text);
  }

  /** 排队条里那条没发出去的：同一段文本重发，旧红条收起来（新的一条代表这次重试） */
  private retryQueued(item: QueueView): void {
    this.deliver(item.text);
    this.onDismiss(item.requestId);
  }

  /** 换了会话：上一条的失败 / 重试不再属于这里，草稿与阅读位置也换成这条的 */
  private onSessionChanged(): void {
    // 换会话只清查找状态，不执行「关查找回原位」：那个位置属于上一条会话，
    // 这里的滚动由 bindSession 的阅读位置恢复接管
    this.resetFind();
    // 工具清单的展开状态属于上一条会话的消息，不继承到这一条
    this.openToolsList = [];
    this.bindSession(this.sessionId);
  }

  // —————————————————— 会话内查找 ——————————————————

  /** 查找词（去掉两端空白）；'' = 不高亮 */
  private findNeedle(): string {
    return this.findText.trim();
  }

  /** 在当前已载入 entries 的纯文本里不区分大小写地扫一遍命中（上限 500 处，防止病态长文卡住） */
  private computeFindHits(): FindHit[] {
    const needle: string = this.findNeedle().toLowerCase();
    const hits: FindHit[] = [];
    if (needle === '') {
      return hits;
    }
    for (let i = 0; i < this.entries.length && hits.length < FIND_MAX_HITS; i += 1) {
      const item: TailEntry = this.entries[i];
      const text: string = this.textOf(item);
      if (text === '') {
        continue;
      }
      const lower: string = text.toLowerCase();
      let from: number = 0;
      let at: number = lower.indexOf(needle, from);
      while (at >= 0 && hits.length < FIND_MAX_HITS) {
        const hit: FindHit = { entryId: item.id, entryIndex: i, offset: at };
        hits.push(hit);
        from = at + needle.length;
        at = lower.indexOf(needle, from);
      }
    }
    return hits;
  }

  /** 重算命中表（查询词 / entries 变化时调）；挪回第一条 */
  private refreshFindHits(): void {
    this.findHitsList = this.computeFindHits();
    this.findPos = 0;
  }

  /** 当前那一条命中的 entry id（'' = 没有命中；只用于正文染色） */
  private strongHitId(): string {
    const hits: FindHit[] = this.findHitsList;
    if (hits.length === 0) {
      return '';
    }
    const at: number = this.findPos < 0 ? 0 : (this.findPos >= hits.length ? hits.length - 1 : this.findPos);
    return hits[at].entryId;
  }

  /** 屏幕上的「2 / 5」（读屏另有整句） */
  private findLabel(): string {
    const total: number = this.findHitsList.length;
    if (total === 0) {
      return '0 / 0';
    }
    const at: number = this.findPos < 0 ? 0 : (this.findPos >= total ? total - 1 : this.findPos);
    return `${at + 1} / ${total}`;
  }

  /** 打开查找：先记住现在的阅读位置（关掉时回去） */
  private openFind(): void {
    if (this.findOpen) {
      return;
    }
    this.findSavedY = Math.round(this.scroller.currentOffset().yOffset);
    this.findSavedEnd = this.scroller.isAtEnd();
    this.findOpen = true;
    this.findText = '';
    this.findHitsList = [];
    this.findPos = 0;
    setTimeout((): void => {
      try {
        this.getUIContext().getFocusController().requestFocus(FIND_INPUT_ID);
      } catch (e) {
        // 拿不到焦点就让用户自己点一下输入框
      }
    }, 60);
  }

  /** 关掉查找：清染色，回到打开前的阅读位置（本来在底部就回到底部） */
  private closeFind(): void {
    if (!this.findOpen) {
      return;
    }
    const savedY: number = this.findSavedY;
    const savedEnd: boolean = this.findSavedEnd;
    this.resetFind();
    if (savedEnd) {
      this.scrollToBottom();
    } else {
      this.scrollTo(savedY);
    }
  }

  /** 只清查找状态、不动滚动（换会话时用：新会话的阅读位置由 bindSession 恢复） */
  private resetFind(): void {
    this.findOpen = false;
    this.findText = '';
    this.findHitsList = [];
    this.findPos = 0;
  }

  /** 输入查找词：重算命中、回到第一处，并滚到那条 entry */
  private onFindChanged(value: string): void {
    this.findText = value;
    this.refreshFindHits();
    if (this.findHitsList.length > 0) {
      this.scrollToFind();
    }
  }

  /** 上一个 / 下一个：绕回；命中数为 0 时不动 */
  private stepFind(delta: number): void {
    const total: number = this.findHitsList.length;
    if (total === 0) {
      return;
    }
    const current: number = this.findPos < 0 ? 0 : (this.findPos >= total ? total - 1 : this.findPos);
    this.findPos = ((current + delta) % total + total) % total;
    this.scrollToFind();
  }

  /**
   * 把当前命中的 **条目** 滚进视野（拿两块的窗口矩形比上下边）。
   * 限制：只到条目级，不保证精确到命中那一行（条目内部可能是长段落 / 表格）——
   * 本条会话的所有命中都已在正文里染色，所以停到条目就能看见具体位置。
   */
  private scrollToFind(): void {
    const id: string = this.strongHitId();
    if (id === '') {
      return;
    }
    setTimeout((): void => {
      try {
        const utils = this.getUIContext().getComponentUtils();
        const box: componentUtils.ComponentInfo = utils.getRectangleById(`${ENTRY_ID_PREFIX}${id}`);
        const view: componentUtils.ComponentInfo = utils.getRectangleById(CHAT_SCROLL_ID);
        const top: number = this.getUIContext().px2vp(box.windowOffset.y);
        const viewTop: number = this.getUIContext().px2vp(view.windowOffset.y);
        const current: number = this.scroller.currentOffset().yOffset;
        const target: number = current + (top - viewTop) - Metrics.s3;
        this.scroller.scrollTo({
          xOffset: 0,
          yOffset: target > 0 ? target : 0,
          animation: { duration: 120 },
        });
      } catch (e) {
        // 抓不到矩形（刚渲染 / 条目已被回收）：这一下不滚，染色本身已经说明在哪
      }
    }, 40);
  }

  /** 查找框里的按键：Esc 关查找，Enter 找下一处；其余交回输入框 */
  private onFindKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      this.closeFind();
      return true;
    }
    if (isEnter(event)) {
      this.stepFind(1);
      return true;
    }
    return false;
  }

  /**
   * 换到一条会话（首帧与 `@Watch` 都走这里）：收掉上一条的失败条，换上这条的草稿，
   * 并把「等尾部到了再恢复阅读位置」标上。
   * **旧会话的阅读位置不在这里存**：这一刻 `entries` 可能已经换成新会话的了，拿它存下去就是错的；
   * 位置是一路滚一路记的（`rememberPos`），这里只负责换。
   */
  private bindSession(next: string): void {
    const changed = this.boundSession !== next;
    this.boundSession = next;
    if (changed) {
      // 换会话：上一张图 / 上一段文本 / 上一个面板都不再属于眼前这条；查看器卸载时释放 PixelMap、取消分片
      if (this.anyViewerOpen()) {
        this.closeViewer();
      }
      this.closePanel();
    }
    this.sendProblem = '';
    this.retryText = '';
    this.copyHint = false;
    this.quoteText = '';
    this.panel = '';
    this.jumpVisible = false;
    this.draft = sessionMemory.draftOf(next);
    // 锚点模式（从搜索结果打开）不恢复上次阅读位置：先停在命中那条
    this.anchorPending = this.anchorId !== '';
    this.anchorScrolled = false;
    this.pendingRestore = next !== '' && this.anchorId === '';
    this.restoreScheduled = false;
    if (next !== '') {
      this.applyRestore();
    }
  }

  /**
   * 重新连上了：「未连接，先重连」不再成立，收起来（那段字还在草稿里，不用重试条也能发）。
   * 「发送失败」留着——它可能还值得再试一次，不由连接状态替用户判断。
   */
  private onLinkChanged(): void {
    if (this.linkKind === 'open' && this.sendProblem === Copy.sendOffline) {
      this.sendProblem = '';
      this.retryText = '';
    }
  }

  /** 已发出去的（sent）不画：那句话已经进了转录，条子收起 */
  private queued(): QueueView[] {
    return this.replies.filter((item: QueueView) => item.status !== 'sent');
  }

  /**
   * 输入框里的按键（`onKeyPreIme`：在输入法 / 换行处理之前拦一道）：
   * Ctrl / ⌘ + Enter 发送（草稿为空也吃掉，不让它落成换行），Esc 返回。
   */
  private onComposerKey(event: KeyEvent): boolean {
    if (this.anyViewerOpen() && isEscape(event)) {
      this.closeViewer();
      return true;
    }
    if (this.findOpen && isEscape(event)) {
      this.closeFind();
      return true;
    }
    if (isSendCombo(event)) {
      this.send();
      return true;
    }
    if (isEscape(event)) {
      this.onBack();
      return true;
    }
    return false;
  }

  /** 对话页上的按键：焦点不在输入框（比如刚点过正文）时 Esc 也能返回；查找开着时先关查找 */
  private onChatKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      if (this.anyViewerOpen()) {
        this.closeViewer();
      } else if (this.findOpen) {
        this.closeFind();
      } else {
        this.onBack();
      }
      return true;
    }
    return false;
  }

  private textOf(item: TailEntry): string {
    return item.text === null ? '' : item.text;
  }

  /**
   * 长按助手的一整条回答：原文写进剪贴板，正文右下角露一枚药丸（「已复制」+「引用」）。
   * 写失败只留一条日志（同 `Markdown` 的代码块复制）：这一下没有别的能做的事，不弹提示。
   */
  private async copyReply(item: TailEntry): Promise<void> {
    const text: string = this.textOf(item);
    if (text === '') {
      return;
    }
    const ok: boolean = await this.writeClipboard(text);
    if (!ok) {
      return;
    }
    this.quoteText = text;
    this.copyHint = true;
    if (this.copyTimer >= 0) {
      clearTimeout(this.copyTimer);
    }
    this.copyTimer = setTimeout((): void => {
      this.copyHint = false;
      this.quoteText = '';
      this.copyTimer = -1;
    }, COPY_HINT_MS);
  }

  /** 写剪贴板：成功 true；失败只留日志（调用方决定要不要再给一句文案） */
  private async writeClipboard(text: string): Promise<boolean> {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await pasteboard.getSystemPasteboard().setData(data);
      return true;
    } catch (err) {
      console.warn(`chat: 写剪贴板失败 ${err}`);
      return false;
    }
  }

  // —————————————————— 提示词收藏 / 引用 / 导出分享 ——————————————————

  /** 有没有可导出的东西（顶栏那颗分享键据此可点） */
  private exportable(): boolean {
    return this.entries.length > 0 && !this.loading && !this.failed;
  }

  /** 草稿里有没有能收藏的字（空草稿不能收藏） */
  private canSavePrompt(): boolean {
    return this.draft.trim() !== '';
  }

  /**
   * 打开 / 收起输入台上的就地面板。同一颗键再点一次收起，换另一块直接换。
   * 面板不是弹窗：不挡正文、不抢滚动、键盘弹起时也留在原位。
   */
  private togglePanel(kind: string): void {
    if (this.panel === kind) {
      this.closePanel();
      return;
    }
    this.panel = kind;
    this.promptHint = '';
    this.clearArmed = false;
    this.shareHint = '';
    if (kind === PANEL_PROMPTS) {
      this.loadPrompts();
    } else if (kind === PANEL_ATTACHMENTS) {
      // 打开面板时补拉一次（进会话时已经拉过；空列表 / 上次失败才重发，不白耗 6 次/分 的限额）
      if (!this.attachmentsLoading && (this.attachments.length === 0 || this.attachmentsProblem !== '')) {
        this.onRefreshAttachments();
      }
    } else if (kind === PANEL_ARTIFACTS) {
      // 产物同理：进会话时已经拉过，只有空列表 / 上次失败才补拉
      if (!this.artifactsLoading && (this.artifacts.length === 0 || this.artifactsProblem !== '')) {
        this.onRefreshArtifacts();
      }
    }
  }

  /** 点图片行：打开大图查看器（文件行不可点，只标「下个版本」） */
  private openAttachment(item: AttachmentInfo): void {
    if (item.kind !== 'image') {
      return;
    }
    this.viewerArtifact = false;
    this.viewerName = item.name;
    this.viewerTitle = item.displayName;
    this.gate.open = true;
    this.gate.close = (): void => {
      this.closeViewer();
    };
    this.closePanel();
  }

  /** 点产物行：文本开文本查看器，图片复用附件大图查看器（数据换成 `artifacts.chunk`） */
  private openArtifact(item: ArtifactInfo): void {
    if (item.kind === 'text') {
      this.textViewerName = item.name;
      this.textViewerTitle = item.displayName;
      this.textViewerSize = item.size;
      this.setGate();
      this.gate.close = (): void => {
        this.closeViewer();
      };
      this.closePanel();
      return;
    }
    if (item.kind === 'image') {
      this.viewerArtifact = true;
      this.viewerName = item.name;
      this.viewerTitle = item.displayName;
      this.setGate();
      this.gate.close = (): void => {
        this.closeViewer();
      };
      this.closePanel();
    }
  }

  /** 关闭查看器（右上角 / Esc / 返回）；释放 PixelMap 与取消分片在子组件的 `aboutToDisappear` 里 */
  private closeViewer(): void {
    this.viewerName = '';
    this.viewerTitle = '';
    this.viewerArtifact = false;
    this.textViewerName = '';
    this.textViewerTitle = '';
    this.textViewerSize = 0;
    this.gate.open = false;
  }

  /** 文本查看器只给了名字 / 大小（不再持有列表条目）：拼回一条最小的 `ArtifactInfo` 交给页面层保存 */
  private saveArtifactByName(name: string, displayName: string, size: number,
    onProgress: (done: number, total: number) => void): Promise<string> {
    const item: ArtifactInfo = {
      name: name,
      displayName: displayName,
      kind: 'text',
      mime: null,
      size: size,
      modifiedAt: 0,
    };
    return this.onSaveArtifact(item, onProgress);
  }

  private closePanel(): void {
    this.panel = '';
    this.promptHint = '';
    this.clearArmed = false;
    this.shareHint = '';
  }

  /** 第一次打开面板才读盘（懒读：多数人一次也不开这张表），读完把列表铺进面板 */
  private loadPrompts(): void {
    if (this.promptsLoaded) {
      this.promptList = promptBook.list();
      return;
    }
    const ctx = this.getUIContext().getHostContext() as common.Context;
    promptBook.load(ctx).then((): void => {
      this.promptsLoaded = true;
      if (this.alive) {
        this.promptList = promptBook.list();
      }
    });
  }

  /** 收藏当前草稿：空草稿不存、重复内容只挪到最前，并给一句明确说法 */
  private savePrompt(): void {
    const outcome: string = promptBook.save(this.draft);
    if (outcome === PROMPT_SAVED) {
      this.promptHint = Copy.promptsSaved;
    } else if (outcome === PROMPT_DUPLICATE) {
      this.promptHint = Copy.promptsDuplicate;
    } else {
      this.promptHint = Copy.promptsEmptyDraft;
    }
    this.promptList = promptBook.list();
  }

  private removePrompt(text: string): void {
    promptBook.remove(text);
    this.promptList = promptBook.list();
  }

  /** 清空要两下：第一下变成红字「再点一次清空」，3 秒内不再点就收回 */
  private clearPrompts(): void {
    if (!this.clearArmed) {
      this.clearArmed = true;
      if (this.clearTimer >= 0) {
        clearTimeout(this.clearTimer);
      }
      this.clearTimer = setTimeout((): void => {
        this.clearArmed = false;
        this.clearTimer = -1;
      }, CLEAR_ARM_MS);
      return;
    }
    if (this.clearTimer >= 0) {
      clearTimeout(this.clearTimer);
      this.clearTimer = -1;
    }
    this.clearArmed = false;
    promptBook.clear();
    this.promptList = promptBook.list();
    this.promptHint = Copy.promptsCleared;
  }

  /**
   * 把一段字放进输入框（收藏的提示词、计划快回、引用都走这里）：**不替用户发送**。
   * 输入框是空的就整句放进；已经有字就空一行接在末尾（和「放回输入框」同一口径，绝不覆盖用户刚写的）。
   * 放完把焦点给输入框——用户还要改一两个字才能发。
   */
  private insertIntoDraft(text: string): void {
    if (text === '') {
      return;
    }
    if (this.draft.trim() === '') {
      this.draft = text;
    } else {
      this.draft = `${this.draft.replace(/\s+$/, '')}\n\n${text}`;
      this.showHint(Copy.cancelAppended, 'check');
    }
    if (this.boundSession !== '') {
      sessionMemory.setDraft(this.boundSession, this.draft);
    }
    this.closePanel();
    this.focusComposer();
  }

  private focusComposer(): void {
    setTimeout((): void => {
      try {
        this.getUIContext().getFocusController().requestFocus(COMPOSER_ID);
      } catch (e) {
        // 拿不到焦点就让用户自己点一下输入框
      }
    }, 60);
  }

  /** 药丸上的「引用」：长按那条的原文 → 引用块（超长 800 字截断），插进草稿由用户改 */
  private insertQuote(): void {
    const text: string = this.quoteText;
    this.copyHint = false;
    this.quoteText = '';
    if (text === '') {
      return;
    }
    this.insertIntoDraft(quoteOf(text));
    this.showHint(Copy.quoteInserted, 'quote');
  }

  /** 当前已加载的对谈 → Markdown（范围写在正文开头，两种出口共用这一段字） */
  private markdownOfChat(): string {
    return chatMarkdown(this.title, this.workspace, this.entries);
  }

  /** 「复制 Markdown」：成功 / 失败都给一句，不默默什么都不发生 */
  private async copyMarkdown(): Promise<void> {
    if (!this.exportable()) {
      this.shareHint = Copy.exportEmpty;
      return;
    }
    const ok: boolean = await this.writeClipboard(this.markdownOfChat());
    this.shareHint = ok ? Copy.exportCopied : Copy.exportCopyFailed;
  }

  /**
   * 「系统分享」：拉起 HarmonyOS 系统分享面板（ShareKit 的 `systemShare`，纯文本一条）。
   * 拉不起来（设备 / 模拟器不支持、IPC 过大等）就退化成「复制 Markdown」，并把降级说出来——
   * 不假装分享成功。这里不引入任何第三方分享库。
   */
  private async shareToSystem(): Promise<void> {
    if (!this.exportable()) {
      this.shareHint = Copy.exportEmpty;
      return;
    }
    const markdown: string = this.markdownOfChat();
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const record: systemShare.SharedRecord = {
        utd: uniformTypeDescriptor.UniformDataType.PLAIN_TEXT,
        content: markdown,
        title: this.title,
      };
      const data = new systemShare.SharedData(record);
      const controller = new systemShare.ShareController(data);
      await controller.show(ctx, {
        selectionMode: systemShare.SelectionMode.SINGLE,
        previewMode: systemShare.SharePreviewMode.DETAIL,
      });
      this.closePanel();
    } catch (err) {
      console.warn(`chat: 系统分享没拉起来 ${err}`);
      const ok: boolean = await this.writeClipboard(markdown);
      this.shareHint = ok ? Copy.exportFallbackCopied : Copy.exportFallbackFailed;
    }
  }

  /** 滚了一下 / 滚完了：更新「回到底部」显不显，并把位置记到当前会话名下 */
  private onScrolled(): void {
    if (this.pendingRestore) {
      return;
    }
    // 查找期间上下跳会大幅改位置：不拿它去覆盖真正的阅读位置，也不露「回到底部」
    if (this.findOpen) {
      return;
    }
    const y: number = Math.round(this.scroller.currentOffset().yOffset);
    this.jumpVisible = y > Metrics.s1 && !this.scroller.isAtEnd();
    this.rememberPos();
  }

  /** 记下这一刻的阅读位置（-1 = 在底部）；没有打开会话、或尾部正在换（空表 / 已切走）时不动 */
  private rememberPos(): void {
    if (this.boundSession === '' || this.boundSession !== this.sessionId || this.entries.length === 0) {
      return;
    }
    // 锚点页停在旧消息上：这里的位置与「最新一页」不是一套坐标，不拿它去覆盖下次的恢复
    if (this.anchorMode()) {
      return;
    }
    // 存整数：`yOffset` 是小数，盘上按整数存（读侧也再取整一次，旧盘上的小数照样能救回来）
    const y: number = Math.round(this.scroller.currentOffset().yOffset);
    sessionMemory.setPos(this.boundSession, this.scroller.isAtEnd() ? -1 : y, this.entries.length, this.lastId());
  }

  /** 紧跟新消息滚到底：记成「在底部」，下次回来直接到底 */
  private rememberBottom(): void {
    if (this.boundSession === '' || this.entries.length === 0) {
      return;
    }
    sessionMemory.setPos(this.boundSession, -1, this.entries.length, this.lastId());
  }

  private lastId(): string {
    return this.entries.length === 0 ? '' : this.entries[this.entries.length - 1].id;
  }

  /**
   * 回到一条会话时恢复阅读位置：
   * - 尾部还在路上（loading）就先等，`onLoadingChanged` / `onEntriesChanged` 会再来；
   * - 尾部长度与最后一条 id 都对得上才滚到记下的偏移；对不上（新消息到了、尾部窗口换过）就回到底部——
   *   宁可回底，也不要停在一段接不上的旧段落上。
   * `pendingRestore` 要等滚动真的做上才落：期间 `onAppear` 不补滚（否则那两个定时器会反过来
   * 把恢复的位置压到底）。
   */
  private applyRestore(): void {
    if (this.anchorMode()) {
      // 锚点模式：恢复阅读位置会把用户从命中那条带走，直接放弃
      this.pendingRestore = false;
      this.restoreScheduled = false;
      return;
    }
    if (!this.pendingRestore || this.restoreScheduled || this.loading || this.failed) {
      return;
    }
    this.restoreScheduled = true;
    const target: string = this.boundSession;
    // 60ms 先试一次（首帧排版完就能对上），320ms 再定案：中间这一拍的 props 可能还没落齐
    setTimeout((): void => {
      this.restoreNow(target, false);
    }, 60);
    setTimeout((): void => {
      if (this.boundSession !== target) {
        return;
      }
      if (this.loading) {
        // 尾部还在路上：不算失败，把标记放开等 `onLoadingChanged` / `onEntriesChanged` 再来
        this.restoreScheduled = false;
        return;
      }
      // 先让 restoreNow 看到 pendingRestore=true 做定案，再收标记
      this.restoreNow(target, true);
      this.pendingRestore = false;
      this.restoreScheduled = false;
    }, 320);
  }

  /**
   * 真要落地的那一下：尾部长度与最后一条 id 都对得上才滚到记下的偏移；对不上就等 `final`
   * （第一次尝试时 entries 可能还是空的，不能当场就判死）——定案时还是对不上，就回到底部。
   */
  private restoreNow(target: string, final: boolean): void {
    if (this.boundSession !== target || !this.pendingRestore || this.loading) {
      return;
    }
    const pos: ReadPos | null = sessionMemory.posOf(target);
    if (pos !== null && pos.y >= 0 && pos.count === this.entries.length && pos.lastId === this.lastId()) {
      this.scrollTo(pos.y);
      if (final) {
        this.jumpVisible = pos.y > Metrics.s1 && !this.scroller.isAtEnd();
      }
      return;
    }
    if (final) {
      this.scrollToBottom();
    }
  }

  /** 滚到记下的偏移（同样包一层：这一帧可能还没排版完） */
  private scrollTo(y: number): void {
    try {
      this.scroller.scrollTo({ xOffset: 0, yOffset: y });
    } catch (e) {
      // 没绑上滚动区就算了，下一次定时器或用户自己滚滚就到了
    }
  }

  /** 锚点页第一条就是命中那条：滚到顶部，只滚一次 */
  private scrollToAnchor(): void {
    if (this.anchorScrolled || this.entries.length === 0 || this.entries[0].id !== this.anchorId) {
      return;
    }
    this.anchorScrolled = true;
    this.anchorPending = false;
    this.jumpVisible = false;
    try {
      this.scroller.scrollTo({ xOffset: 0, yOffset: 0 });
    } catch (e) {
      // 还没排版完就算了：`onAppear` / 下一次 entries 变化会再来一次
    }
  }

  /** 尾部读完了：刚换会话时压着的恢复在这里做 */
  private onLoadingChanged(): void {
    if (!this.loading && this.pendingRestore) {
      this.applyRestore();
    }
  }

  private onEntriesChanged(): void {
    // 查找开着时尾部变了：命中表跟着重算（保持当前第几处，不强行跳）
    if (this.findOpen) {
      this.findHitsList = this.computeFindHits();
    }
    if (this.anchorId !== '') {
      // 锚点页到了：把命中那条（页首）滚到顶部
      this.scrollToAnchor();
      return;
    }
    if (this.anchored) {
      // 锚点页到了（`anchorId` 已由 Controller 清掉）：页首就是命中那条，滚到顶部（只滚一次）
      if (!this.anchorScrolled && this.entries.length > 0) {
        this.anchorScrolled = true;
        this.anchorPending = false;
        this.jumpVisible = false;
        try {
          this.scroller.scrollTo({ xOffset: 0, yOffset: 0 });
        } catch (e) {
          // 还没排版完：下一次 entries 变化或 onAppear 再来
        }
      }
      // 停在旧消息上：后面到了新消息也不自动拉、不抢位置
      return;
    }
    if (this.pendingRestore) {
      this.applyRestore();
      return;
    }
    if (this.scroller.isAtEnd()) {
      this.scrollToBottom();
    }
    // 不在底部就什么都不做：翻旧记录时新消息接在下面，位置没变、也没必要重记一遍
    // （换会话 / 关会话那一刻 entries 会被清空，这里写下去反而会把旧会话的位置记成空的）
  }

  /**
   * 滚到底（跳，不是动画）。包一层 try：滚动区还没建时（首帧 / 正在读 / 读失败）
   * `scrollEdge` 会报错，而这一下不滚并不影响任何事（`onAppear` 或内容到了会再来一次）。
   */
  private edgeBottom(): void {
    try {
      this.scroller.scrollEdge(Edge.Bottom);
    } catch (e) {
      // 这一帧没有可滚的区域，忽略
    }
  }

  private scrollToBottom(): void {
    // 锚点页停在旧消息上：不要因为新消息 / 发送成功就把人带离命中那条
    if (this.anchorMode()) {
      return;
    }
    // 定时器里再确认一次还停在同一条会话：输完字立刻切走时，这两个补滚不能把新会话的
    // 阅读位置撞掉（它可能正在恢复中途）
    const target: string = this.sessionId;
    // 首帧有时还没排完版，补一次
    setTimeout(() => {
      if (this.sessionId === target) {
        this.edgeBottom();
      }
    }, 60);
    setTimeout(() => {
      if (this.sessionId !== target) {
        return;
      }
      this.edgeBottom();
      this.jumpVisible = false;
      this.rememberBottom();
    }, 320);
  }

  @Builder
  entryItem(item: TailEntry) {
    if (item.kind === KIND_USER) {
      Column({ space: Metrics.s1 }) {
        Column({ space: Metrics.s0_5 }) {
          if (this.textOf(item) !== '') {
            Markdown({
              text: this.textOf(item),
              dark: this.dark,
              highlight: this.findOpen ? this.findNeedle() : '',
              hitStrong: this.findOpen && this.strongHitId() === item.id,
            })
          }
          if (item.images > 0) {
            Text(Copy.images(item.images))
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .textAlign(TextAlign.Start)
          } else if (this.textOf(item) === '') {
            // 只有文件附件：host 的 TailEntry 没有正文，也没有图片计数，给一行可读说明
            Text(Copy.attachmentOnly())
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .textAlign(TextAlign.Start)
          }
        }
        .width('100%')
        .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2 + 1, bottom: Metrics.s2 + 1 })
        .backgroundColor(paletteOf(this.dark).chatCardBg)
        .borderRadius(Metrics.radiusMd)
        .alignItems(HorizontalAlign.Start)
        Text(clockOf(item.at))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
          .padding({ left: Metrics.s3 })
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .id(`${ENTRY_ID_PREFIX}${item.id}`)
    } else if (item.kind === KIND_PROCESS) {
      Column({ space: Metrics.s1 }) {
        Row({ space: Metrics.s1 }) {
          Text() {
            Span(Copy.steps(item.steps))
              .fontColor(paletteOf(this.dark).textTertiary)
            if (item.failed > 0) {
              Span(` · ${Copy.stepsFailed(item.failed)}`)
                .fontColor(paletteOf(this.dark).danger)
            }
          }
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightMedium)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
          // 有工具摘要时才给展开入口（旧电脑没有这一位，条目跟原来一样不可点）
          if (this.canTools && item.tools.length > 0) {
            Icon({
              name: this.toolsOpen(item.id) ? 'chevron-up' : 'chevron-down',
              side: Metrics.iconSm,
              color: paletteOf(this.dark).textTertiary,
            })
          }
        }
        .width('100%')
        .constraintSize({ minHeight: this.canTools && item.tools.length > 0 ? TOUCH : 28 })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          if (this.canTools && item.tools.length > 0) {
            this.toggleTools(item.id);
          }
        })
        .accessibilityText(this.canTools && item.tools.length > 0
          ? `${Copy.steps(item.steps)}，${this.toolsOpen(item.id) ? Copy.toolsHide : Copy.toolsShow}`
          : Copy.steps(item.steps))

        // 展开后只列 host 给的 name / status / summary，不画原始参数与结果
        if (this.canTools && item.tools.length > 0 && this.toolsOpen(item.id)) {
          Column({ space: Metrics.s1 }) {
            ForEach(item.tools, (tool: TailToolSummary, index: number) => {
              Row({ space: Metrics.s1_5 }) {
                Icon({ name: this.toolIcon(tool.status), side: Metrics.iconSm, color: this.toolColor(tool.status) })
                Text(tool.name)
                  .fontFamily(MONO)
                  .fontSize(Metrics.fontSizeSm)
                  .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                  .fontColor(paletteOf(this.dark).textSecondary)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 160 })
                  .textAlign(TextAlign.Start)
                Text(tool.summary)
                  .fontSize(Metrics.fontSizeSm)
                  .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                  .textAlign(TextAlign.Start)
              }
              .width('100%')
              .padding({ left: Metrics.s3, right: Metrics.s1 })
              .alignItems(VerticalAlign.Center)
              .accessibilityText(`${tool.name}，${Copy.toolStatus(tool.status)}`)
            }, (tool: TailToolSummary, index: number) => `${item.id}|${index}|${tool.status}`)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
        }
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .id(`${ENTRY_ID_PREFIX}${item.id}`)
    } else {
      Column() {
        Markdown({
          text: this.textOf(item),
          dark: this.dark,
          highlight: this.findOpen ? this.findNeedle() : '',
          hitStrong: this.findOpen && this.strongHitId() === item.id,
        })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .id(`${ENTRY_ID_PREFIX}${item.id}`)
      // 长按整条回答 = 复制原文。用 `priorityGesture`：正文里的选词菜单也是长按，
      // 不把这一下抢过来，这条功能在真机上就会被选词吃掉（选了半句、整条没复制）。
      .priorityGesture(
        LongPressGesture()
          .onAction((): void => {
            this.copyReply(item);
          })
      )
    }
  }

  /**
   * 排队条：在跑时回的那句「这一轮跑完后发出」；正在发 / 正在撤回时转圈；
   * `queued` 行尾一颗「撤回」（电脑支持 `reply.cancel` 时才有）；
   * `cancelled` 写「已撤回」+「放回输入框」/「知道了」；`failed` 变红，能重发的才给「重试」
   * （`conflict` = 已经交给 agent，终态，只给「知道了」）。
   */
  @Builder
  queueBar(item: QueueView) {
    Row({ space: Metrics.s2 }) {
      if (item.status === 'sending' || item.status === 'cancelling') {
        LoadingProgress()
          .width(14)
          .height(14)
          .color(paletteOf(this.dark).textTertiary)
      } else if (item.status === 'cancelled') {
        Icon({ name: 'check', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
      } else {
        Icon({
          name: item.status === 'failed' ? 'triangle-alert' : 'clock',
          side: Metrics.iconSm,
          color: item.status === 'failed' ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary,
        })
      }
      Text(this.queueText(item))
        .fontSize(Metrics.fontSizeSm)
        .fontColor(item.status === 'failed' ? paletteOf(this.dark).danger : paletteOf(this.dark).textSecondary)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      if (item.status === 'failed') {
        if (item.retryable) {
          Text(Copy.retry)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).danger)
            .height(TOUCH)
            .padding({ left: Metrics.s2, right: Metrics.s2 })
            .textAlign(TextAlign.Center)
            .onClick(() => {
              this.retryQueued(item);
            })
            .accessibilityText(Copy.retry)
        }
        Text(Copy.dismiss)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).danger)
          .height(TOUCH)
          .padding({ left: Metrics.s1_5, right: Metrics.s1 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.onDismiss(item.requestId);
          })
      } else if (item.status === 'cancelled') {
        Text(Copy.restoreDraft)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textPrimary)
          .height(TOUCH)
          .padding({ left: Metrics.s2, right: Metrics.s2 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.restore(item);
          })
          .accessibilityText(Copy.restoreDraft)
        Text(Copy.dismiss)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .height(TOUCH)
          .padding({ left: Metrics.s1_5, right: Metrics.s1 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.onDismiss(item.requestId);
          })
      } else if (item.status === 'queued' && this.canCancel) {
        // 行尾血线：这是这一行的最后一个元素，右缘钉在行右内边距
        Row({ space: Metrics.s1_5 }) {
          Icon({ name: 'undo-2', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
          Text(Copy.cancelReply)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textSecondary)
        }
        .height(TOUCH)
        .padding({ left: Metrics.s2, right: Metrics.s2 })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.cancel(item);
        })
        .accessibilityText(Copy.cancelReply)
      } else if (item.status !== 'cancelling') {
        // 撤回中转圈已经说明在干什么，不再挂一句「这一轮跑完后发出」
        Text(this.queueStateWord(item.status))
          .fontSize(Metrics.fontSizeSm)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
    }
    .width('100%')
    .constraintSize({ minHeight: 32 })
    // 行尾动作自己带 44vp 热区，右边的内边距由它自己出（最后一项的 padding 就是血线）
    .padding({ left: Metrics.s3, right: Metrics.s3 })
    .backgroundColor(item.status === 'failed' ? paletteOf(this.dark).dangerSoft : paletteOf(this.dark).bgMuted)
    .borderRadius(Metrics.radiusMd)
    .alignItems(VerticalAlign.Center)
  }

  /** 排队条上那一句（`failed` 分「能重试」与 `conflict` 终态两种说法） */
  private queueText(item: QueueView): string {
    if (item.status === 'failed') {
      return item.retryable ? Copy.replyFailed(item.error) : Copy.cancelStarted;
    }
    if (item.status === 'cancelled') {
      return Copy.cancelledReply;
    }
    if (item.status === 'cancelling') {
      return Copy.cancellingReply;
    }
    return item.text;
  }

  /** 没有撤回动作时右侧的状态词（正在发 / 排队中） */
  private queueStateWord(status: string): string {
    return status === 'sending' ? Copy.sending : Copy.queued;
  }

  /** 输入台上方的「发送失败 · 重试」：没交出去的那段字还在，点重试用同一段原文再发一次 */
  @Builder
  problemBar() {
    Row({ space: Metrics.s2 }) {
      Icon({ name: 'triangle-alert', side: Metrics.iconBase, color: paletteOf(this.dark).danger })
      Text(this.sendProblem)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).danger)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      Text(Copy.retry)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontWeight(Metrics.weightSemibold)
        .fontColor(paletteOf(this.dark).danger)
        .height(TOUCH)
        .padding({ left: Metrics.s1_5, right: Metrics.s1 })
        .textAlign(TextAlign.Center)
        .onClick(() => {
          this.retrySend();
        })
        .accessibilityText(Copy.retry)
    }
    .width('100%')
    .constraintSize({ minHeight: 32 })
    .padding({ left: Metrics.s3, right: Metrics.s1 })
    .backgroundColor(paletteOf(this.dark).dangerSoft)
    .borderRadius(Metrics.radiusMd)
    .alignItems(VerticalAlign.Center)
  }

  /**
   * 正文右下角的浮层：「已复制」药丸与「回到底部」。
   * 画在 Scroll 之上的 Stack 里（不在 Scroll 的内容里），所以它们不跟着内容滚、也不会被内容顶走；
   * 外层 Column 设成全透明命中（`Transparent`）：空白处的手势照样落到下面的正文去，
   * 只有两颗真元素自己吃点击——不遮住正文的滚动。
   */
  @Builder
  floaters() {
    Column({ space: Metrics.s2 }) {
      if (this.copyHint) {
        // 一枚药丸两个动作：左边是结果（已复制），右边是「引用」——长按已经把原文复制走了，
        // 想引到草稿里再点这一下；两个都不占常驻位置，几秒后整枚一起收。
        Row({ space: Metrics.s2 }) {
          Text(Copy.replyCopied)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textSecondary)
          Row({ space: Metrics.s0_5 }) {
            Icon({ name: 'quote', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
            Text(Copy.quote)
              .fontSize(Metrics.fontSizeXs)
              .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
              .fontColor(paletteOf(this.dark).textSecondary)
          }
          .height(32)
          .padding({ left: Metrics.s1_5, right: Metrics.s1_5 })
          .borderRadius(Metrics.radiusPill)
          .backgroundColor(paletteOf(this.dark).bgHover)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.insertQuote();
          })
          .accessibilityText(Copy.quote)
        }
        .constraintSize({ minHeight: 36 })
        .padding({ left: Metrics.s2_5, right: Metrics.s1 })
        .backgroundColor(paletteOf(this.dark).bgMuted)
        .borderRadius(Metrics.radiusPill)
        .alignItems(VerticalAlign.Center)
      }
      if (this.anchored) {
        // 锚点模式的唯一出口：点它才拉最新并恢复自动重拉（新消息只在这里标一下）
        Row({ space: Metrics.s1_5 }) {
          Icon({ name: 'arrow-down', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
          Text(this.newBelow ? Copy.newMessages : Copy.backToBottom)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textSecondary)
        }
        .height(TOUCH)
        .padding({ left: Metrics.s3, right: Metrics.s3 })
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .border({ width: 1, color: paletteOf(this.dark).borderDefault })
        .borderRadius(Metrics.radiusPill)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.onBackToBottom();
        })
        .accessibilityText(this.newBelow ? `${Copy.newMessages}，${Copy.backToBottom}` : Copy.backToBottom)
      } else if (this.jumpVisible && !this.findOpen) {
        Row() {
          Icon({ name: 'arrow-down', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .border({ width: 1, color: paletteOf(this.dark).borderDefault })
        .borderRadius(Metrics.radiusPill)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.scrollToBottom();
        })
        .accessibilityText(Copy.backToBottom)
      }
    }
    .alignItems(HorizontalAlign.End)
    .padding({ right: Metrics.s4, bottom: Metrics.s4 })
    .hitTestBehavior(HitTestMode.Transparent)
  }

  /**
   * 提示词收藏面板（输入台上方就地展开，不是弹窗）：
   * 收藏当前草稿 / 点一条插进草稿 / 单条删除（行尾）/ 清空（两下）。
   */
  @Builder
  promptPanel() {
    Column({ space: Metrics.s1 }) {
      Row({ space: Metrics.s1_5 }) {
        Icon({ name: 'bookmark', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        Text(Copy.promptsTitle)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        Row() {
          Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.closePanel();
        })
        .accessibilityText(Copy.exportClose)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      // 收藏当前草稿：空草稿退灰（点了也只说一句），重复内容只挪到最前
      Row({ space: Metrics.s2 }) {
        Icon({
          name: 'bookmark',
          side: Metrics.iconSm,
          color: this.canSavePrompt() ? paletteOf(this.dark).textPrimary : paletteOf(this.dark).textTertiary,
        })
        Text(Copy.promptsSave)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontWeight(Metrics.weightMedium)
          .fontColor(this.canSavePrompt() ? paletteOf(this.dark).textPrimary : paletteOf(this.dark).textTertiary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        if (this.promptHint !== '') {
          Text(this.promptHint)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .padding({ left: Metrics.s1 })
        }
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH })
      .padding({ left: Metrics.s2, right: Metrics.s2 })
      .backgroundColor(paletteOf(this.dark).bgPanel)
      .borderRadius(Metrics.radiusMd)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.savePrompt();
      })
      .accessibilityText(Copy.promptsSave)

      if (this.promptList.length === 0) {
        Column({ space: Metrics.s0_5 }) {
          Text(Copy.promptsEmpty)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textSecondary)
            .width('100%')
            .textAlign(TextAlign.Start)
          Text(Copy.promptsEmptyHint)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .width('100%')
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: Metrics.s1, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
      } else {
        // 用 Scroll 包一列，不用 List：面板高度跟着内容走，超过上限才在里面滚——
        // List 在 Column 里没有明确高度时量不出自己的高度（会撑满 / 拿 0）
        Scroll() {
          Column({ space: Metrics.s1 }) {
            ForEach(this.promptList, (text: string) => {
              Row({ space: Metrics.s1 }) {
                Text(text)
                  .fontSize(Metrics.fontSizeBase)
                  .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                  .fontColor(paletteOf(this.dark).textPrimary)
                  .maxLines(2)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                  .textAlign(TextAlign.Start)
                // 行尾血线：删除是这一行的最后一个元素，右缘钉在行右内边距
                Row() {
                  Icon({ name: 'trash-2', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
                }
                .width(TOUCH)
                .height(TOUCH)
                .justifyContent(FlexAlign.Center)
                .onClick(() => {
                  this.removePrompt(text);
                })
                .accessibilityText(Copy.promptsDelete)
              }
              .width('100%')
              .constraintSize({ minHeight: TOUCH })
              .padding({ left: Metrics.s2, right: Metrics.s0_5 })
              .backgroundColor(paletteOf(this.dark).bgPanel)
              .borderRadius(Metrics.radiusMd)
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.insertIntoDraft(text);
              })
            }, (text: string) => text)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .constraintSize({ maxHeight: PROMPT_LIST_MAX })
        .scrollBar(BarState.Off)

        Row() {
          Text(this.clearArmed ? Copy.promptsClearConfirm : Copy.promptsClear)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontWeight(Metrics.weightSemibold)
            .fontColor(this.clearArmed ? paletteOf(this.dark).danger : paletteOf(this.dark).textSecondary)
            .height(TOUCH)
            .padding({ left: Metrics.s2, right: Metrics.s1 })
            .textAlign(TextAlign.Center)
            .onClick(() => {
              this.clearPrompts();
            })
            .accessibilityText(this.clearArmed ? Copy.promptsClearConfirm : Copy.promptsClear)
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
      }
    }
    .width('100%')
    .padding(Metrics.s2)
    .backgroundColor(paletteOf(this.dark).bgMuted)
    .borderRadius(Metrics.radiusLg)
    .alignItems(HorizontalAlign.Start)
  }

  /**
   * 附件面板（沿用输入台上方就地展开的那套 `panel`，不新造弹窗）：
   * 图片行可点开大图，文件行只标注「下个版本」不可点；加载 / 空态 / 失败 / 截断各一句话。
   */
  @Builder
  attachmentsPanel() {
    Column({ space: Metrics.s1_5 }) {
      Row({ space: Metrics.s1_5 }) {
        Icon({ name: 'paperclip', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        Text(Copy.attachmentsTitle)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        if (this.attachments.length > 0) {
          Text(String(this.attachments.length))
            .fontFamily(MONO)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
        }
        Row() {
          Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.closePanel();
        })
        .accessibilityText(Copy.exportClose)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      if (this.attachmentsLoading && this.attachments.length === 0) {
        PanelEmpty({ dark: this.dark, text: Copy.attachmentsLoading, busy: true })
      } else if (this.attachments.length === 0) {
        if (this.attachmentsProblem !== '') {
          PanelEmpty({
            dark: this.dark,
            text: Copy.attachmentsProblem(this.attachmentsProblem),
            tone: 'danger',
            icon: 'triangle-alert',
            iconSize: Metrics.iconSm,
            exitLabel: Copy.attachmentsRetry,
            onExit: () => {
              this.onRefreshAttachments();
            },
          })
        } else {
          PanelEmpty({
            dark: this.dark,
            text: Copy.attachmentsEmpty,
            hint: Copy.attachmentsEmptyHint,
            icon: 'paperclip',
            iconSize: Metrics.iconSm,
          })
        }
      } else {
        // 行多时在面板里滚（上限见 `ATTACHMENT_LIST_MAX`），不把正文压没
        Scroll() {
          Column({ space: Metrics.s1 }) {
            ForEach(this.attachments, (item: AttachmentInfo) => {
              Row({ space: Metrics.s2 }) {
                Row() {
                  Icon({
                    name: item.kind === 'image' ? 'image' : 'file',
                    side: Metrics.iconSm,
                    color: paletteOf(this.dark).textTertiary,
                  })
                }
                .width(Metrics.iconBase)
                .height(TOUCH)
                .justifyContent(FlexAlign.Center)
                .alignItems(VerticalAlign.Center)

                Column({ space: Metrics.s0_5 }) {
                  Text(item.displayName)
                    .fontSize(Metrics.fontSizeBase)
                    .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                    .fontColor(item.kind === 'image'
                      ? paletteOf(this.dark).textPrimary
                      : paletteOf(this.dark).textSecondary)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                    .textAlign(TextAlign.Start)
                  Text(Copy.attachmentSize(item.size))
                    .fontFamily(MONO)
                    .fontSize(Metrics.fontSizeXs)
                    .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                // 行尾血线：文件行的「下个版本」钉在行右内缘，不挤图片 / 文件名
                if (item.kind !== 'image') {
                  Text(Copy.attachmentFileSoon)
                    .fontSize(Metrics.fontSizeXs)
                    .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .maxLines(1)
                    .padding({ left: Metrics.s1 })
                    .textAlign(TextAlign.End)
                }
              }
              .width('100%')
              .constraintSize({ minHeight: TOUCH })
              .padding({ left: Metrics.s2, right: Metrics.s2 })
              .backgroundColor(paletteOf(this.dark).bgPanel)
              .borderRadius(Metrics.radiusMd)
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.openAttachment(item);
              })
              .accessibilityText(item.kind === 'image'
                ? Copy.attachmentOpen(item.displayName)
                : `${item.displayName}，${Copy.attachmentFileSoon}`)
            }, (item: AttachmentInfo) => item.name)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .constraintSize({ maxHeight: ATTACHMENT_LIST_MAX })
        .scrollBar(BarState.Off)

        if (this.attachmentsProblem !== '') {
          PanelEmpty({
            dark: this.dark,
            text: Copy.attachmentsProblem(this.attachmentsProblem),
            tone: 'danger',
            icon: 'triangle-alert',
            iconSize: Metrics.iconSm,
            exitLabel: Copy.attachmentsRetry,
            onExit: () => {
              this.onRefreshAttachments();
            },
          })
        }

        if (this.attachmentsTruncated) {
          Text(Copy.attachmentsTruncated)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .width('100%')
            .textAlign(TextAlign.Start)
            .padding({ left: Metrics.s1, right: Metrics.s1 })
        }
      }
    }
    .width('100%')
    .padding(Metrics.s2)
    .backgroundColor(paletteOf(this.dark).bgMuted)
    .borderRadius(Metrics.radiusLg)
    .alignItems(HorizontalAlign.Start)
  }

  /** 导出 / 分享面板：范围先写清楚，两个出口都只针对已加载的这一段 */
  @Builder
  sharePanel() {
    Column({ space: Metrics.s1_5 }) {
      Row({ space: Metrics.s1_5 }) {
        Icon({ name: 'share-2', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        Text(Copy.exportTitle)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        Row() {
          Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.closePanel();
        })
        .accessibilityText(Copy.exportClose)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(this.exportable() ? Copy.exportScope(this.entries.length) : Copy.exportEmpty)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textTertiary)
        .width('100%')
        .textAlign(TextAlign.Start)
        .padding({ left: Metrics.s1, right: Metrics.s1 })

      if (this.shareHint !== '') {
        Text(this.shareHint)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textSecondary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .padding({ left: Metrics.s1, right: Metrics.s1 })
      }

      // 行尾血线：两个动作钉在右内缘；不用 accent 铺底，发送键才是这一屏的主操作
      Row({ space: Metrics.s1_5 }) {
        Row({ space: Metrics.s1_5 }) {
          Icon({ name: 'share-2', side: Metrics.iconSm, color: paletteOf(this.dark).textPrimary })
          Text(Copy.exportSystem)
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textPrimary)
        }
        .height(TOUCH)
        .padding({ left: Metrics.s2_5, right: Metrics.s2_5 })
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .borderRadius(Metrics.radiusPill)
        .alignItems(VerticalAlign.Center)
        .enabled(this.exportable())
        .onClick(() => {
          this.shareToSystem();
        })
        .accessibilityText(Copy.exportSystem)

        Row({ space: Metrics.s1_5 }) {
          Icon({ name: 'copy', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
          Text(Copy.exportCopy)
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontWeight(Metrics.weightMedium)
            .fontColor(paletteOf(this.dark).textSecondary)
        }
        .height(TOUCH)
        .padding({ left: Metrics.s2_5, right: Metrics.s1 })
        .alignItems(VerticalAlign.Center)
        .enabled(this.exportable())
        .onClick(() => {
          this.copyMarkdown();
        })
        .accessibilityText(Copy.exportCopy)
      }
      .width('100%')
      .justifyContent(FlexAlign.End)
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding(Metrics.s2)
    .backgroundColor(paletteOf(this.dark).bgMuted)
    .borderRadius(Metrics.radiusLg)
    .alignItems(HorizontalAlign.Start)
  }

  /**
   * 方案 A 的输入台工具条：附件 / 产物 / 分享从顶栏下沉到这里。
   * 图标 24、标签 11px，整行 44 高；点击后仍在正文与输入台之间展开面板。
   */
  @Builder
  toolStrip() {
    Row({ space: Metrics.s1 }) {
      if (this.canAttachments) {
        Row({ space: Metrics.s1_5 }) {
          Icon({
            name: 'paperclip',
            side: Metrics.iconTool,
            color: this.panel === PANEL_ATTACHMENTS
              ? paletteOf(this.dark).textPrimary
              : paletteOf(this.dark).textSecondary,
          })
          Text(Copy.attachmentsTitle)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(this.panel === PANEL_ATTACHMENTS
              ? paletteOf(this.dark).textPrimary
              : paletteOf(this.dark).textSecondary)
          if (this.attachments.length > 0) {
            Text(String(this.attachments.length))
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textTertiary)
          }
        }
        .height(TOUCH)
        .padding({ left: Metrics.s2, right: Metrics.s2 })
        .borderRadius(Metrics.radiusPill)
        .backgroundColor(this.panel === PANEL_ATTACHMENTS
          ? paletteOf(this.dark).bgMuted
          : Color.Transparent)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.togglePanel(PANEL_ATTACHMENTS);
        })
        .accessibilityText(this.attachments.length > 0
          ? `${Copy.attachmentsTitle} ${this.attachments.length}`
          : Copy.attachmentsTitle)
      }

      if (this.canArtifacts) {
        Row({ space: Metrics.s1_5 }) {
          Icon({
            name: 'folder',
            side: Metrics.iconTool,
            color: this.panel === PANEL_ARTIFACTS
              ? paletteOf(this.dark).textPrimary
              : paletteOf(this.dark).textSecondary,
          })
          Text(Copy.artifactsTitle)
            .fontSize(Metrics.fontSizeXs)
            .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
            .fontColor(this.panel === PANEL_ARTIFACTS
              ? paletteOf(this.dark).textPrimary
              : paletteOf(this.dark).textSecondary)
          if (this.artifacts.length > 0) {
            Text(String(this.artifacts.length))
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textTertiary)
          }
        }
        .height(TOUCH)
        .padding({ left: Metrics.s2, right: Metrics.s2 })
        .borderRadius(Metrics.radiusPill)
        .backgroundColor(this.panel === PANEL_ARTIFACTS
          ? paletteOf(this.dark).bgMuted
          : Color.Transparent)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.togglePanel(PANEL_ARTIFACTS);
        })
        .accessibilityText(this.artifacts.length > 0
          ? `${Copy.artifactsTitle} ${this.artifacts.length}`
          : Copy.artifactsTitle)
      }

      Row({ space: Metrics.s1_5 }) {
        Icon({
          name: 'share-2',
          side: Metrics.iconTool,
          color: this.exportable()
            ? paletteOf(this.dark).textSecondary
            : paletteOf(this.dark).textTertiary,
        })
        Text(Copy.share)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(this.exportable()
            ? paletteOf(this.dark).textSecondary
            : paletteOf(this.dark).textTertiary)
      }
      .height(TOUCH)
      .padding({ left: Metrics.s2, right: Metrics.s2 })
      .borderRadius(Metrics.radiusPill)
      .backgroundColor(this.panel === PANEL_SHARE
        ? paletteOf(this.dark).bgMuted
        : Color.Transparent)
      .alignItems(VerticalAlign.Center)
      .enabled(this.exportable())
      .onClick(() => {
        this.togglePanel(PANEL_SHARE);
      })
      .accessibilityText(Copy.share)
    }
    .width('100%')
    .height(TOUCH)
    .padding({ left: Metrics.s1, right: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
  }

  build() {
    Stack() {
      Column() {
      // 顶栏
      Row({ space: Metrics.s2 }) {
        Row() {
          Icon({ name: 'chevron-left', side: Metrics.iconNav, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.onBack();
        })
        .accessibilityText(Copy.back)

        Column({ space: Metrics.s0_5 }) {
          Text(this.title)
            .fontSize(Metrics.fontSizeXl)
            .lineHeight(lineHeight(Metrics.fontSizeXl, 'tight'))
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textPrimary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .textAlign(TextAlign.Start)
          Row({ space: Metrics.s1_5 }) {
            if (this.pieState() !== '') {
              StatusPie({
                state: this.pieState(),
                stale: this.stale(),
                dark: this.dark,
                label: Copy.stateWord(this.sessionState),
              })
            }
            Text(this.subText())
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
              .textAlign(TextAlign.Start)
          }
          .width('100%')

          // 型号与上下文用量：只写知道的那几项；窄屏只写百分数（没百分数才写 token），
          // 把宽度让给型号；型号仍优先完整，挤不下才省略号；不挤返回 / 分享 / 查找 / 停止键
          if (this.hasMeta()) {
            Row({ space: Metrics.s1_5 }) {
              if (this.modelText() !== '') {
                Text(this.modelText())
                  .fontFamily(MONO)
                  .fontSize(Metrics.fontSizeXs)
                  .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                  .textAlign(TextAlign.Start)
              } else {
                // 只有用量时把它推到右缘（两段都在时型号占满左侧、用量自然在右）
                Blank()
              }
              if (this.usageText() !== '') {
                Text(this.usageText())
                  .fontFamily(MONO)
                  .fontSize(Metrics.fontSizeXs)
                  .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .flexShrink(0)
                  .textAlign(TextAlign.End)
              }
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
        .justifyContent(FlexAlign.Center)

        // 会话内查找：顶栏一颗放大镜（没载入消息 / 还在读时不可点）
        Row() {
          Icon({
            name: 'search',
            side: Metrics.iconNav,
            color: this.entries.length > 0 && !this.loading && !this.failed
              ? paletteOf(this.dark).textSecondary
              : paletteOf(this.dark).textTertiary,
          })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .borderRadius(Metrics.radiusPill)
        .enabled(this.entries.length > 0 && !this.loading && !this.failed)
        .onClick(() => {
          this.openFind();
        })
        .accessibilityText(Copy.findInChat)

        // 在跑时才有的停止键：只有记号是红的，不铺底；断线时退灰、不能点
        if (this.running) {
          Row() {
            Icon({
              name: 'circle-stop',
              side: Metrics.iconNav,
              color: this.stale() ? paletteOf(this.dark).textTertiary : paletteOf(this.dark).danger,
            })
          }
          .width(TOUCH)
          .height(TOUCH)
          .justifyContent(FlexAlign.Center)
          .borderRadius(Metrics.radiusPill)
          .enabled(!this.stale())
          .onClick(() => {
            this.onStop();
          })
          .accessibilityText(Copy.stop)
        }
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH + Metrics.s3 })
      .padding({ left: Metrics.s1, right: Metrics.s2 })
      .alignItems(VerticalAlign.Center)
      .backgroundColor(paletteOf(this.dark).bgApp)

      // 会话内查找条：搜索框 + 第几处 / 共几处 + 上一个 / 下一个 / 关闭。
      // 只在当前已载入的消息里找（不请求电脑）；滚到的是条目，不是行内精确偏移（见 `scrollToFind`）。
      if (this.findOpen) {
        Column({ space: Metrics.s1 }) {
          Row({ space: Metrics.s2 }) {
            Icon({ name: 'search', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            TextInput({ text: this.findText, placeholder: Copy.findPlaceholder })
              .id(FIND_INPUT_ID)
              .fontSize(Metrics.fontSizeBase)
              .fontColor(paletteOf(this.dark).textPrimary)
              .placeholderColor(paletteOf(this.dark).textTertiary)
              .backgroundColor(Color.Transparent)
              .border({ width: 0 })
              .padding({ left: 0, right: 0 })
              .layoutWeight(1)
              .constraintSize({ minHeight: TOUCH })
              .onChange((value: string) => {
                this.onFindChanged(value);
              })
              .onKeyPreIme((event: KeyEvent): boolean => this.onFindKey(event))

            Text(this.findLabel())
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textTertiary)
              .accessibilityText(Copy.findCount(
                this.findHitsList.length === 0 ? 0 : Math.min(this.findPos + 1, this.findHitsList.length),
                this.findHitsList.length))

            Row() {
              Icon({ name: 'chevron-up', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
            }
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .enabled(this.findHitsList.length > 0)
            .onClick(() => {
              this.stepFind(-1);
            })
            .accessibilityText(Copy.findPrev)

            Row() {
              Icon({ name: 'chevron-down', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
            }
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .enabled(this.findHitsList.length > 0)
            .onClick(() => {
              this.stepFind(1);
            })
            .accessibilityText(Copy.findNext)

            Row() {
              Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            }
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .onClick(() => {
              this.closeFind();
            })
            .accessibilityText(Copy.findClose)
          }
          .width('100%')
          .padding({ left: Metrics.s3, right: Metrics.s1 })
          .alignItems(VerticalAlign.Center)

          if (this.findNeedle() !== '' && this.findHitsList.length === 0) {
            Text(Copy.findNoHit(this.findNeedle()))
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.Start)
              .padding({ left: Metrics.s3, right: Metrics.s3, bottom: Metrics.s1 })
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(paletteOf(this.dark).bgApp)
        .border({ width: { bottom: 1 }, color: paletteOf(this.dark).borderSubtle })
      }

      // 纸面井（顶部圆角）
      Column() {
        if (this.stale()) {
          Column() {
            PanelEmpty({
              dark: this.dark,
              text: this.linkKind === 'stopped' ? Copy.hostStopped : Copy.chatReconnecting,
              hint: Copy.chatReconnectingHint,
              icon: 'wifi-off',
              iconSize: Metrics.iconBase,
              exitLabel: Copy.retry,
              onExit: () => {
                this.onRetry();
              },
            })
          }
          .width('100%')
          .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          .border({ width: { bottom: 1 }, color: paletteOf(this.dark).borderSubtle })
        }

        // 从搜索结果打开：命中那条就在顶部；与「只能点回到底部才走」的提示同一处
        if (this.anchorMode()) {
          Row({ space: Metrics.s2 }) {
            Icon({ name: 'search', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            Text(Copy.searchFromHit)
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .layoutWeight(1)
              .textAlign(TextAlign.Start)
          }
          .width('100%')
          .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          .border({ width: { bottom: 1 }, color: paletteOf(this.dark).borderSubtle })
        }

        if (this.anchorMissHint) {
          Row({ space: Metrics.s2 }) {
            Icon({ name: 'triangle-alert', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            Text(Copy.searchAnchorMiss)
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .layoutWeight(1)
              .textAlign(TextAlign.Start)
          }
          .width('100%')
          .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
          .border({ width: { bottom: 1 }, color: paletteOf(this.dark).borderSubtle })
        }

        if (this.loading) {
          Column() {
            PanelEmpty({ dark: this.dark, text: Copy.chatLoading, busy: true })
          }
          .layoutWeight(1)
          .width('100%')
          .padding(Metrics.s4)
          .alignItems(HorizontalAlign.Start)
        } else if (this.failed) {
          Column() {
            PanelEmpty({
              dark: this.dark,
              text: Copy.chatLoadFailed,
              tone: 'danger',
              icon: 'triangle-alert',
              iconSize: Metrics.iconBase,
              exitLabel: Copy.retry,
              onExit: () => {
                this.onRetry();
              },
            })
          }
          .layoutWeight(1)
          .width('100%')
          .padding(Metrics.s4)
          .alignItems(HorizontalAlign.Start)
        } else {
          // 倒序情况照设计稿：最新在底部，打开就停在最后一条
          Stack({ alignContent: Alignment.BottomEnd }) {
            Scroll(this.scroller) {
              Column({ space: Metrics.s5 }) {
                if (this.hasMore) {
                  PanelEmpty({
                    dark: this.dark,
                    text: Copy.tail(Copy.tailCount),
                    icon: 'clock',
                    iconSize: Metrics.iconSm,
                    busy: this.loadingOlder,
                    exitLabel: this.loadingOlder ? '' : Copy.loadEarlier,
                    onExit: () => {
                      this.onLoadEarlier();
                    },
                  })
                }
                if (this.entries.length === 0) {
                  PanelEmpty({ dark: this.dark, text: Copy.chatEmpty, icon: 'list' })
                }
                ForEach(this.entries, (item: TailEntry) => {
                  this.entryItem(item)
                }, (item: TailEntry) => item.id)

                // 流式回答：只在最新页上、且 host 真的在推时出现。它不是事实，
                // 最终 tail 一到就清槽（`Controller`），这里不会与正式条目重复。
                if (this.liveVisible()) {
                  Column({ space: Metrics.s1 }) {
                    Row({ space: Metrics.s1 }) {
                      Icon({ name: 'clock', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
                      Text(Copy.liveAnswer)
                        .fontSize(Metrics.fontSizeXs)
                        .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                        .fontColor(paletteOf(this.dark).textTertiary)
                        .textAlign(TextAlign.Start)
                    }
                    .width('100%')
                    .alignItems(VerticalAlign.Center)
                    Markdown({ text: this.liveText, dark: this.dark, highlight: '', hitStrong: false })
                  }
                  .width('100%')
                  .alignItems(HorizontalAlign.Start)
                }
              }
              .width('100%')
              .alignItems(HorizontalAlign.Start)
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6, bottom: Metrics.s4 })
            }
            .width('100%')
            .height('100%')
            .align(Alignment.Top)
            .scrollBar(BarState.Off)
            .id(CHAT_SCROLL_ID)
            .onAppear(() => {
              if (this.anchorId !== '' || this.anchored) {
                this.scrollToAnchor();
              } else if (this.pendingRestore) {
                this.applyRestore();
              } else {
                this.scrollToBottom();
              }
            })
            .onDidScroll(() => {
              this.onScrolled();
            })
            .onScrollStop(() => {
              this.onScrolled();
            })

            this.floaters()
          }
          .layoutWeight(1)
          .width('100%')
          .constraintSize({ maxWidth: this.capWidth() })
        }

        // 输入台
        Column({ space: Metrics.s2 }) {
          if (this.panel === PANEL_PROMPTS) {
            this.promptPanel()
          } else if (this.panel === PANEL_SHARE) {
            this.sharePanel()
          } else if (this.panel === PANEL_ATTACHMENTS) {
            this.attachmentsPanel()
          } else if (this.panel === PANEL_ARTIFACTS) {
            ArtifactPanel({
              dark: this.dark,
              artifacts: this.artifacts,
              loading: this.artifactsLoading,
              truncated: this.artifactsTruncated,
              problem: this.artifactsProblem,
              onOpen: (item: ArtifactInfo): void => {
                this.openArtifact(item);
              },
              onSave: (item: ArtifactInfo, onProgress: (done: number, total: number) => void):
                Promise<string> => this.onSaveArtifact(item, onProgress),
              onRetry: (): void => {
                this.onRefreshArtifacts();
              },
              onClose: (): void => {
                this.closePanel();
              },
              onCancelSave: (): void => {
                this.onCancelArtifactSave();
              },
            })
          }

          if (this.sessionState === STATE_WAITING) {
            Column({ space: Metrics.s1 }) {
              Row({ space: Metrics.s2 }) {
                Icon({ name: 'list', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
                Text(Copy.planWaiting)
                  .fontSize(Metrics.fontSizeSm)
                  .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                  .fontColor(paletteOf(this.dark).textSecondary)
                  .layoutWeight(1)
                  .textAlign(TextAlign.Start)
              }
              .width('100%')
              .padding({ left: Metrics.s1, right: Metrics.s1 })
              .alignItems(VerticalAlign.Top)

              // 计划清单（只读）：尾部最近一条带 plan 的 process。不新增审批按钮，
              // 「开工 / 要改」仍然只是往草稿里放一句话
              if (this.planWaitingForText() !== '') {
                Row({ space: Metrics.s1_5 }) {
                  Icon({ name: 'clock', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
                  Text(Copy.planWaitingFor(this.planWaitingForText()))
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .layoutWeight(1)
                    .maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .textAlign(TextAlign.Start)
                }
                .width('100%')
                .padding({ left: Metrics.s1, right: Metrics.s1 })
                .alignItems(VerticalAlign.Top)
              }

              if (this.planItems().length > 0) {
                Column({ space: Metrics.s1 }) {
                  ForEach(this.planItems(), (step: TailPlanItem, index: number) => {
                    Row({ space: Metrics.s1_5 }) {
                      Icon({ name: this.planIcon(step.status), side: Metrics.iconSm, color: this.planColor(step.status) })
                      Text(step.text)
                        .fontSize(Metrics.fontSizeSm)
                        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                        .fontColor(step.status === 'in_progress'
                          ? paletteOf(this.dark).textPrimary
                          : paletteOf(this.dark).textSecondary)
                        .maxLines(2)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .layoutWeight(1)
                        .textAlign(TextAlign.Start)
                      Text(Copy.planStatus(step.status))
                        .fontSize(Metrics.fontSizeXs)
                        .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                        .fontColor(this.planColor(step.status))
                        .padding({ left: Metrics.s1 })
                    }
                    .width('100%')
                    .alignItems(VerticalAlign.Top)
                    .accessibilityText(`${Copy.planStatus(step.status)}，${step.text}`)
                  }, (step: TailPlanItem, index: number) => `${index}|${step.status}|${step.text}`)
                }
                .width('100%')
                .padding({ left: Metrics.s1, right: Metrics.s1 })
                .alignItems(HorizontalAlign.Start)
              }

              // 两个文字动作：只把一句短话放进草稿，不自动发送、不是审批按钮
              Row({ space: Metrics.s1_5 }) {
                Row() {
                  Text(Copy.planGo)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontWeight(Metrics.weightSemibold)
                    .fontColor(paletteOf(this.dark).textPrimary)
                }
                .height(TOUCH)
                .padding({ left: Metrics.s3, right: Metrics.s3 })
                .backgroundColor(paletteOf(this.dark).bgMuted)
                .borderRadius(Metrics.radiusPill)
                .justifyContent(FlexAlign.Center)
                .onClick(() => {
                  this.insertIntoDraft(Copy.planGoText);
                })
                .accessibilityText(Copy.planGo)
                Row() {
                  Text(Copy.planRevise)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontWeight(Metrics.weightMedium)
                    .fontColor(paletteOf(this.dark).textSecondary)
                }
                .height(TOUCH)
                .padding({ left: Metrics.s3, right: Metrics.s3 })
                .backgroundColor(paletteOf(this.dark).bgMuted)
                .borderRadius(Metrics.radiusPill)
                .justifyContent(FlexAlign.Center)
                .onClick(() => {
                  this.insertIntoDraft(Copy.planReviseText);
                })
                .accessibilityText(Copy.planRevise)
              }
              .width('100%')
              .justifyContent(FlexAlign.End)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }

          if (this.stopFailed && !this.stopAcknowledged) {
            PanelEmpty({
              dark: this.dark,
              text: Copy.stopFailed,
              tone: 'danger',
              icon: 'circle-stop',
              iconSize: Metrics.iconBase,
              exitLabel: Copy.dismiss,
              onExit: () => {
                this.stopAcknowledged = true;
              },
            })
          }

          if (this.sendProblem !== '') {
            this.problemBar()
          }

          // 一行轻提示（撤回没成 / 断线 / 已插入草稿）：几秒后自己收
          if (this.hintText !== '') {
            Row({ space: Metrics.s2 }) {
              Icon({ name: this.hintIcon, side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
              Text(this.hintText)
                .fontSize(Metrics.fontSizeSm)
                .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                .fontColor(paletteOf(this.dark).textSecondary)
                .layoutWeight(1)
                .textAlign(TextAlign.Start)
            }
            .width('100%')
            .padding({ left: Metrics.s1, right: Metrics.s1 })
            .alignItems(VerticalAlign.Center)
          }

          // 键里必须带 status：ForEach 只按键判断要不要重建行，键没变就复用旧节点、不会用新数据
          // 重跑 itemBuilder。只用 requestId 时电脑回了 `{queued:true}` 条子仍停在「正在发…」、
          // 撤回入口永远不出来（`reply.sent` 到货把条子从数组里删掉时才会消失）。
          ForEach(this.queued(), (item: QueueView) => {
            this.queueBar(item)
          }, (item: QueueView) => `${item.requestId}|${item.status}`)

          // 外接键盘的发送提示：只在有草稿时露一行极小字，不铺底
          if (this.draft !== '') {
            Text(Copy.sendShortcut)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.End)
              .padding({ right: Metrics.s1 })
          }

          this.toolStrip()

          Row({ space: Metrics.s1 }) {
            // 输入框左侧的书签：打开提示词收藏（再点一次收起）
            Row() {
              Icon({
                name: 'bookmark',
                side: Metrics.iconTool,
                color: this.panel === PANEL_PROMPTS
                  ? paletteOf(this.dark).textPrimary
                  : paletteOf(this.dark).textTertiary,
              })
            }
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .borderRadius(Metrics.radiusPill)
            .onClick(() => {
              this.togglePanel(PANEL_PROMPTS);
            })
            .accessibilityText(Copy.promptsTitle)

            TextArea({ text: this.draft, placeholder: this.placeholder() })
              .id(COMPOSER_ID)
              .maxLength(MAX_REPLY)
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
              .fontColor(paletteOf(this.dark).textPrimary)
              .placeholderColor(paletteOf(this.dark).textTertiary)
              .backgroundColor(Color.Transparent)
              .border({ width: 0 })
              .padding({ left: 0, right: 0, top: Metrics.s2_5, bottom: Metrics.s2_5 })
              .layoutWeight(1)
              .constraintSize({ minHeight: TOUCH, maxHeight: 6 * lineHeight(Metrics.fontSizeBase, 'ui') })
              .onChange((value: string) => {
                this.draft = value;
                // 每一笔都记在该会话名下：返回清单 / 切会话 / 旋转之后回来还在
                if (this.boundSession !== '') {
                  sessionMemory.setDraft(this.boundSession, value);
                }
              })
              .onKeyPreIme((event: KeyEvent): boolean => this.onComposerKey(event))
            Row() {
              Icon({
                name: 'arrow-up',
                side: Metrics.iconSend,
                color: this.sendable() ? paletteOf(this.dark).accentFg : paletteOf(this.dark).textTertiary,
              })
            }
            .width(TOUCH)
            .height(TOUCH)
            .borderRadius(Metrics.radiusPill)
            .backgroundColor(this.sendable() ? paletteOf(this.dark).accent : Color.Transparent)
            .justifyContent(FlexAlign.Center)
            .enabled(this.hasText())
            .onClick(() => {
              this.send();
            })
            .accessibilityText(Copy.send)
          }
          .width('100%')
          .alignItems(VerticalAlign.Bottom)
          .padding({ left: Metrics.s1, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
          .backgroundColor(paletteOf(this.dark).bgPanel)
          .border({ width: { top: 1 }, color: paletteOf(this.dark).borderSubtle })
        }
        .width('100%')
        .constraintSize({ maxWidth: this.capWidth() })
        .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2, bottom: Metrics.s4 })
      }
      .layoutWeight(1)
      .width('100%')
      .backgroundColor(paletteOf(this.dark).bgPanel)
      .borderRadius({ topLeft: Metrics.radiusXl, topRight: Metrics.radiusXl })
      .clip(true)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)

      // 大图查看器：盖住整页；关闭 / 卸载时释放 PixelMap、取消还在跑的分片。
      // 产物图片与会话附件共用这一套显示能力，只把数据来源换成 `artifacts.chunk`。
      if (this.viewerName !== '') {
        AttachmentViewer({
          dark: this.dark,
          name: this.viewerName,
          displayName: this.viewerTitle,
          loadImage: (name: string, onProgress: (done: number, total: number) => void):
            Promise<AttachmentImage | null> => {
              if (this.viewerArtifact) {
                return this.onLoadArtifact(name, ARTIFACT_IMAGE_MAX, onProgress).then(
                  (blob: ArtifactBlob | null): AttachmentImage | null => {
                    if (blob === null) {
                      return null;
                    }
                    if (blob.problem !== '') {
                      return AttachmentImage.failed(blob.problem);
                    }
                    return AttachmentImage.ready(blob.mime, blob.bytes);
                  });
              }
              return this.onLoadAttachmentImage(name, onProgress);
            },
          onCancel: (): void => {
            // 两个序号各自独立：两边都叫停一次，不依赖卸载时机与 `viewerArtifact` 的先后
            this.onCancelArtifactLoad();
            this.onCancelAttachmentLoad();
          },
          onClose: (): void => {
            this.closeViewer();
          },
        })
      }

      // 产物文本查看器：超过 2 MB / 二进制只给保存；Esc / 返回只关预览
      if (this.textViewerName !== '') {
        ArtifactTextViewer({
          dark: this.dark,
          name: this.textViewerName,
          displayName: this.textViewerTitle,
          byteSize: this.textViewerSize,
          loadText: (name: string, onProgress: (done: number, total: number) => void):
            Promise<ArtifactBlob | null> => this.onLoadArtifact(name, ARTIFACT_TEXT_MAX, onProgress),
          onSave: (onProgress: (done: number, total: number) => void): Promise<string> =>
            this.saveArtifactByName(this.textViewerName, this.textViewerTitle, this.textViewerSize, onProgress),
          onCancel: (): void => {
            this.onCancelArtifactLoad();
          },
          onCancelSave: (): void => {
            this.onCancelArtifactSave();
          },
          onClose: (): void => {
            this.closeViewer();
          },
        })
      }
    }
    .width('100%')
    .height('100%')
    .focusable(true)
    .onKeyEvent((event: KeyEvent): boolean => this.onChatKey(event))
  }
}
