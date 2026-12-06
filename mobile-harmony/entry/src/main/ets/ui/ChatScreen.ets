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
 * 每条会话各记各的（`store/SessionMemory.ets`，首版只在内存里）：输入草稿与阅读位置。换会话时这个
 * 组件不一定重建（双栏里是同一个实例换 props），所以「存回旧会话」不能等卸载再做——滚动一停就记；
 * 回来时按「尾部长度 + 最后一条 id」对得上才恢复位置，对不上（新消息到了 / 尾部换过窗口）就回到底部：
 * 宁可回底，也不要停在一段接不上的旧段落上。往上翻之后右下角浮一颗「回到底部」，它和「已复制」
 * 都画在正文区里，不压在输入台、排队条、错误条上（那几条在正文下面，不在这个 Stack 里）。
 *
 * 长按助手的一整条回答复制原文（`priorityGesture`：长按优先给复制，不让正文的选词菜单先吃掉这一下），
 * 只在正文右下角露一枚「已复制」小药丸 1.6 秒，不弹提示、不加卡片。用户自己说的话不参与。
 *
 * 外接键盘：输入框里 Ctrl / ⌘ + Enter 发送（走 `onKeyPreIme`，不让它变成换行；草稿为空时不发），
 * Esc 返回。提示只在输入框里有字时露一行小字（`Ctrl + Enter 发送`），不铺满界面。
 */
import { pasteboard } from '@kit.BasicServicesKit';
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
import { ReadPos, sessionMemory } from '../store/SessionMemory';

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
/** 「已复制」药丸显示多久（ms） */
const COPY_HINT_MS: number = 1600;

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
  @Prop @Watch('onLoadingChanged') loading: boolean = false;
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
  /** 长按复制之后的那枚「已复制」（只显示一下，不是常驻状态） */
  @State copyHint: boolean = false;
  /** 往上翻了、不在底部：正文右下角露一枚「回到底部」 */
  @State jumpVisible: boolean = false;
  private scroller: Scroller = new Scroller();
  /** 现在这一屏的草稿 / 阅读位置记在哪条会话名下（'' = 没有会话） */
  private boundSession: string = '';
  /** 刚换到一条会话：等尾部到了再恢复阅读位置，这期间不抢位置、也不把用户手里的滚动当「翻旧记录」 */
  private pendingRestore: boolean = false;
  /** 恢复已经排上定时器（置位后不重复排，也拦住 `onAppear` 的补滚反射到底堵掉恢复） */
  private restoreScheduled: boolean = false;
  /** 「已复制」药丸的收起定时器（-1 = 没有） */
  private copyTimer: number = -1;

  aboutToAppear(): void {
    this.bindSession(this.sessionId);
  }

  aboutToDisappear(): void {
    if (this.copyTimer >= 0) {
      clearTimeout(this.copyTimer);
      this.copyTimer = -1;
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
    this.bindSession(this.sessionId);
  }

  /**
   * 换到一条会话（首帧与 `@Watch` 都走这里）：收掉上一条的失败条，换上这条的草稿，
   * 并把「等尾部到了再恢复阅读位置」标上。
   * **旧会话的阅读位置不在这里存**：这一刻 `entries` 可能已经换成新会话的了，拿它存下去就是错的；
   * 位置是一路滚一路记的（`rememberPos`），这里只负责换。
   */
  private bindSession(next: string): void {
    this.boundSession = next;
    this.sendProblem = '';
    this.retryText = '';
    this.copyHint = false;
    this.jumpVisible = false;
    this.draft = sessionMemory.draftOf(next);
    this.pendingRestore = next !== '';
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

  /**
   * 长按助手的一整条回答：原文写进剪贴板，正文右下角露一枚「已复制」1.6 秒。
   * 写失败只留一条日志（同 `Markdown` 的代码块复制）：这一下没有别的能做的事，不弹提示。
   */
  private async copyReply(item: TailEntry): Promise<void> {
    const text: string = this.textOf(item);
    if (text === '') {
      return;
    }
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copyHint = true;
      if (this.copyTimer >= 0) {
        clearTimeout(this.copyTimer);
      }
      this.copyTimer = setTimeout((): void => {
        this.copyHint = false;
        this.copyTimer = -1;
      }, COPY_HINT_MS);
    } catch (err) {
      console.warn(`chat: 复制整条回答失败 ${err}`);
    }
  }

  /** 滚了一下 / 滚完了：更新「回到底部」显不显，并把位置记到当前会话名下 */
  private onScrolled(): void {
    if (this.pendingRestore) {
      return;
    }
    const y: number = this.scroller.currentOffset().yOffset;
    this.jumpVisible = y > Metrics.s1 && !this.scroller.isAtEnd();
    this.rememberPos();
  }

  /** 记下这一刻的阅读位置（-1 = 在底部）；没有打开会话、或尾部正在换（空表 / 已切走）时不动 */
  private rememberPos(): void {
    if (this.boundSession === '' || this.boundSession !== this.sessionId || this.entries.length === 0) {
      return;
    }
    const y: number = this.scroller.currentOffset().yOffset;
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

  /** 尾部读完了：刚换会话时压着的恢复在这里做 */
  private onLoadingChanged(): void {
    if (!this.loading && this.pendingRestore) {
      this.applyRestore();
    }
  }

  private onEntriesChanged(): void {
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
          Markdown({ text: this.textOf(item), dark: this.dark })
          if (item.images > 0) {
            Text(Copy.images(item.images))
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
        Text(Copy.replyCopied)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textSecondary)
          .padding({ left: Metrics.s2_5, right: Metrics.s2_5, top: Metrics.s1_5, bottom: Metrics.s1_5 })
          .backgroundColor(paletteOf(this.dark).bgMuted)
          .borderRadius(Metrics.radiusPill)
      }
      if (this.jumpVisible) {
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
              }
              .width('100%')
              .alignItems(HorizontalAlign.Start)
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6, bottom: Metrics.s4 })
            }
            .width('100%')
            .height('100%')
            .align(Alignment.Top)
            .scrollBar(BarState.Off)
            .onAppear(() => {
              if (this.pendingRestore) {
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
                // 每一笔都记在该会话名下：返回清单 / 切会话 / 旋转之后回来还在
                if (this.boundSession !== '') {
                  sessionMemory.setDraft(this.boundSession, value);
                }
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
    .focusable(true)
    .onKeyEvent((event: KeyEvent): boolean => this.onChatKey(event))
  }
}
