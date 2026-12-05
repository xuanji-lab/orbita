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
 * 这一页只存草稿。动作全部回调：发送 → `Controller.sendReply`（在跑时由电脑那头排队，回执
 * `reply.sent` / `reply.failed` 驱动「正在发… → 这一轮跑完后发出 → 失败变红」）、停止 → `Controller.stop`、
 * 「载入更早的」→ `Controller.loadEarlier`（`tail.load(before)`）。
 * 断线（`linkKind !== 'open'`）时保留已有内容，顶上加一条「和电脑断开了」+ 重试。
 *
 * 发送没交出去**不静默丢**：输入台上方一条红字（断线写「未连接，先重连」，其余写「发送失败」）
 * + 重试——重试用同一段原文（`deliver`），成功再收起来；那句草稿同时也还回输入框。
 * 排队条里 `failed` 的那条也带「重试」：它也代表电脑没收下 / 这一轮没跑成的句子。
 *
 * 外接键盘：输入框里 Ctrl / ⌘ + Enter 发送（走 `onKeyPreIme`，不让它变成换行；草稿为空时不发），
 * Esc 返回。提示只在输入框里有字时露一行小字（`Ctrl + Enter 发送`），不铺满界面。
 */
import {
  Copy,
  MONO,
  Metrics,
  Palette,
  SendProblem,
  TOUCH,
  TailEntry,
  clockOf,
  lineHeight,
  paletteOf,
} from 'common';
import { isStale } from './HostBar';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { PanelEmpty } from './PanelEmpty';
import { StatusPie } from './StatusPie';
import { isEscape, isSendCombo } from '../shell/Keys';

/** 排队条的一条（`AppState.replies` 里属于这条会话的那几条，错误只留一句字） */
export interface QueueView {
  requestId: string;
  text: string;
  /** sending | queued | sent | failed */
  status: string;
  /** failed 时的原因（'' = 没有） */
  error: string;
}

/** 尾部一条的种类（契约值，见 `protocol/Wire.ets` 的 `TailEntry.kind`） */
const KIND_USER: string = 'user';
const KIND_PROCESS: string = 'process';
/** 会话状态：等你 */
const STATE_WAITING: string = 'waiting';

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
  /** 会话状态（已把「打开那一刻的跑完 / 出错」算进去） */
  @Prop sessionState: string = '';
  /** 这一轮在不在跑（顶栏的停止键只看它） */
  @Prop running: boolean = false;
  /** 尾部（从旧到新）；本来停在底部时，新消息到了跟着下滑，翻旧记录时不抢位置 */
  @Prop @Watch('onEntriesChanged') entries: TailEntry[] = [];
  /** 电脑那头还有更早的 */
  @Prop hasMore: boolean = false;
  /** 首屏还在读（尾部还没到） */
  @Prop loading: boolean = false;
  /** 正在往上翻一页 */
  @Prop loadingOlder: boolean = false;
  /** 尾部没读到（且手上一条都没有） */
  @Prop failed: boolean = false;
  /** 这条会话的排队条（sent 的不画，由这里过滤） */
  @Prop replies: QueueView[] = [];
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

  @State draft: string = '';
  /** 输入台上方那条「发送失败 · 重试」的文字（'' = 没有） */
  @State sendProblem: string = '';
  /** 这条红字要重发的原文（重试用同一段字，不再从输入框里取） */
  @State retryText: string = '';
  /** 这一条「没停下来」看过、先收起（下一次停止失败时重新露出来） */
  @State stopAcknowledged: boolean = false;
  private scroller: Scroller = new Scroller();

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
   * - 连着：交给 `Controller.sendReply`，按它回来的原因决定是否把草稿还回去并露一条「发送失败 · 重试」。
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
    this.deliver(text);
  }

  /**
   * 把一段字交给电脑；没交出去就把它放回草稿，并在输入台上方留一条可重试的红字。
   * **不动草稿的旧内容**：重试一条旧红条时不把用户刚写的新草稿冲掉。
   */
  private deliver(text: string): void {
    this.sendProblem = '';
    this.retryText = '';
    this.scrollToBottom();
    this.onSend(text).then((problem: string): void => {
      if (problem !== SendProblem.None) {
        this.showProblem(problem, text);
        if (this.draft === '') {
          // 没交出去（断线恰好发生 / 排满了）：草稿还回去，别让人白打一遍
          this.draft = text;
        }
      }
      this.scrollToBottom();
    }, (): void => {
      if (this.draft === '') {
        this.draft = text;
      }
      this.sendProblem = Copy.sendFailed;
      this.retryText = text;
      this.scrollToBottom();
    });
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

  /** 换了会话：上一条的失败 / 重试不再属于这里 */
  private onSessionChanged(): void {
    this.sendProblem = '';
    this.retryText = '';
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

  /** 已经发出去的（sent）不画：那句话已经进了转录，条子收起 */
  private queued(): QueueView[] {
    return this.replies.filter((item: QueueView) => item.status !== 'sent');
  }

  /**
   * 输入框里的按键（`onKeyPreIme`：在输入法 / 换行处理之前拦一道）：
   * Ctrl / ⌘ + Enter 发送（草稿为空也吃掉，不让它落成换行），Esc 返回。
   */
  private onComposerKey(event: KeyEvent): boolean {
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

  /** 对话页上的按键：焦点不在输入框（比如刚点过正文）时 Esc 也能返回 */
  private onChatKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      this.onBack();
      return true;
    }
    return false;
  }

  private textOf(item: TailEntry): string {
    return item.text === null ? '' : item.text;
  }

  private onEntriesChanged(): void {
    if (this.scroller.isAtEnd()) {
      this.scrollToBottom();
    }
  }

  private scrollToBottom(): void {
    // 首帧有时还没排完版，补一次
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 60);
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 320);
  }

  @Builder
  entryItem(item: TailEntry) {
    if (item.kind === KIND_USER) {
      Column({ space: Metrics.s1 }) {
        Column({ space: Metrics.s0_5 }) {
          Markdown({ text: this.textOf(item), dark: this.dark })
          if (item.images > 0) {
            Text(Copy.images(item.images))
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .textAlign(TextAlign.Start)
          }
        }
        .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2 + 1, bottom: Metrics.s2 + 1 })
        .backgroundColor(paletteOf(this.dark).chatCardBg)
        .border({ width: 1, color: paletteOf(this.dark).borderSubtle })
        .borderRadius(Metrics.radiusBubble)
        .constraintSize({ maxWidth: '85%' })
        .alignItems(HorizontalAlign.Start)
        Text(clockOf(item.at))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
      .width('100%')
      .alignItems(HorizontalAlign.End)
    } else if (item.kind === KIND_PROCESS) {
      Row() {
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
        .textAlign(TextAlign.Start)
      }
      .width('100%')
      .constraintSize({ minHeight: 28 })
      .alignItems(VerticalAlign.Center)
    } else {
      Column() {
        Markdown({ text: this.textOf(item), dark: this.dark })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
    }
  }

  /** 排队条：在跑时回的那句「这一轮跑完后发出」；正在发时转圈；没发出去变红，点「知道了」收起 */
  @Builder
  queueBar(item: QueueView) {
    Row({ space: Metrics.s2 }) {
      if (item.status === 'sending') {
        LoadingProgress()
          .width(14)
          .height(14)
          .color(paletteOf(this.dark).textTertiary)
      } else {
        Icon({
          name: item.status === 'failed' ? 'triangle-alert' : 'clock',
          side: Metrics.iconSm,
          color: item.status === 'failed' ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary,
        })
      }
      Text(item.status === 'failed' ? Copy.replyFailed(item.error) : item.text)
        .fontSize(Metrics.fontSizeSm)
        .fontColor(item.status === 'failed' ? paletteOf(this.dark).danger : paletteOf(this.dark).textSecondary)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      if (item.status === 'failed') {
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
        Text(Copy.dismiss)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).danger)
          .height(TOUCH)
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.onDismiss(item.requestId);
          })
      } else {
        Text(item.status === 'sending' ? Copy.sending : Copy.queued)
          .fontSize(Metrics.fontSizeSm)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
    }
    .width('100%')
    .constraintSize({ minHeight: 32 })
    .padding({ left: Metrics.s3, right: Metrics.s3 })
    .backgroundColor(item.status === 'failed' ? paletteOf(this.dark).dangerSoft : paletteOf(this.dark).bgMuted)
    .borderRadius(Metrics.radiusMd)
    .alignItems(VerticalAlign.Center)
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

  build() {
    Column() {
      // 顶栏
      Row({ space: Metrics.s2 }) {
        Row() {
          Icon({ name: 'chevron-left', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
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
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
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
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
        .justifyContent(FlexAlign.Center)

        // 在跑时才有的停止键：只有记号是红的，不铺底；断线时退灰、不能点
        if (this.running) {
          Row() {
            Icon({
              name: 'circle-stop',
              side: Metrics.iconLg,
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
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6, bottom: Metrics.s4 })
          }
          .layoutWeight(1)
          .width('100%')
          .constraintSize({ maxWidth: this.capWidth() })
          .align(Alignment.Top)
          .scrollBar(BarState.Off)
          .onAppear(() => {
            this.scrollToBottom();
          })
        }

        // 输入台
        Column({ space: Metrics.s2 }) {
          if (this.sessionState === STATE_WAITING) {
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

          ForEach(this.queued(), (item: QueueView) => {
            this.queueBar(item)
          }, (item: QueueView) => item.requestId)

          // 外接键盘的发送提示：只在有草稿时露一行极小字，不铺底
          if (this.draft !== '') {
            Text(Copy.sendShortcut)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.End)
              .padding({ right: Metrics.s1 })
          }

          Row({ space: Metrics.s2 }) {
            TextArea({ text: this.draft, placeholder: this.placeholder() })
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
              })
              .onKeyPreIme((event: KeyEvent): boolean => this.onComposerKey(event))
            Row() {
              Icon({
                name: 'arrow-up',
                side: Metrics.iconLg,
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
          .padding({ left: Metrics.s3, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
          .backgroundColor(paletteOf(this.dark).glassBg)
          .border({ width: 1, color: paletteOf(this.dark).glassBorder })
          .borderRadius(Metrics.radiusXl)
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
    .focusable(true)
    .onKeyEvent((event: KeyEvent): boolean => this.onChatKey(event))
  }
}
