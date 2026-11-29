/**
 * 对话页（照安卓端 `ui/ChatScreen.tsx` / 设计稿 android-chat-*）：壳上的顶栏（返回 · 标题 / 状态 ·
 * 工作区 · 在跑时右侧一颗独立的停止键），下面是顶部圆角的纸面井：尾部若干条（打开就停在最后一条，
 * 往上翻有「载入更早的」），井底是输入台——等你时一句提示、排队的那句灰条、输入框和发送键。
 *
 * 停止键放顶栏、不放输入框旁边（用户拍板「单独放一颗停止键」）：停止和发送是两件相反的事，
 * 离开拇指常落的发送键就不会误停。只有记号是红的，不铺底；断线时退灰、不能点。
 * 发送键只管发送，有字才亮（accent）。正文一律按纯文本画，不渲染 Markdown。
 *
 * 这一版的动作都是假的：发送只往本地尾巴上补一条并起一条排队条（先「正在发…」，1 秒后「这一轮跑完后发出」），
 * 停止只翻出那句「没停下来，再按一次试试。」——真发送 / 真停止由协议层接。
 */
import { EntryKind, Fixture, SessionState, SessionSummary, TailEntry } from '../model/Fixture';
import { Copy } from '../model/Copy';
import { clockOf } from '../model/Time';
import { Metrics, Palette, paletteOf, TOUCH, lineHeight, MONO } from '../theme/Tokens';
import { isStale } from './HostBar';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';
import { StatusPie } from './StatusPie';

/** 手机上发出去的那句话（照安卓端 model/chat.ts 的 PendingReply，去掉错误对象只留一句） */
interface PendingReply {
  requestId: string;
  text: string;
  /** sending | queued | sent | failed */
  status: string;
  error: string;
}

const MAX_REPLY: number = 4000;

@Component
export struct ChatScreen {
  @Prop dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  @Prop sessionId: string = '';
  /** typical | dense | empty | loading | failed（与清单同一档，用来演示加载 / 读失败） */
  @Prop scene: string = 'typical';
  onBack: () => void = () => {
  };
  onRetry: () => void = () => {
  };
  onToggleDark: () => void = () => {
  };

  @State draft: string = '';
  @State replies: PendingReply[] = [];
  /** 本地回声：这一版发出去的话只补在手机上，电脑那头的转录不动 */
  @State local: TailEntry[] = [];
  /** 停止没成功的那句红字 */
  @State stopFailed: boolean = false;
  /** 「载入更早的」按过了（这一版只是把那行提示收起来） */
  @State earlierLoaded: boolean = false;
  private scroller: Scroller = new Scroller();
  private timer: number = -1;

  aboutToDisappear(): void {
    if (this.timer !== -1) {
      clearTimeout(this.timer);
      this.timer = -1;
    }
  }

  private now(): number {
    return Date.now();
  }

  /** 找这条会话（清单里点进来的，一定在；找不到就退回典型数据的第一条，免得画不出） */
  private current(): SessionSummary {
    const now: number = this.now();
    const id: string = this.sessionId;
    const all: SessionSummary[] = Fixture.typical(now).concat(Fixture.dense(now));
    for (let i = 0; i < all.length; i++) {
      if (all[i].id === id) {
        return all[i];
      }
    }
    return Fixture.typical(now)[0];
  }

  private entries(): TailEntry[] {
    if (this.scene === 'empty') {
      return [];
    }
    const tail: TailEntry[] = Fixture.tail(this.sessionId, this.now());
    return tail.concat(this.local);
  }

  private running(): boolean {
    return this.current().state === SessionState.Running;
  }

  private shownState(): string {
    return this.current().state;
  }

  private pieState(): string {
    return this.current().state === SessionState.Idle ? '' : this.current().state;
  }

  private subText(): string {
    const word: string = Copy.stateWord(this.shownState());
    const prefix: string = isStale(this.linkKind) ? `${word} · ${Copy.beforeDisconnect}` : word;
    const ws: string = this.current().workspaceName;
    return ws !== '' ? `${prefix} · ${ws}` : prefix;
  }

  private placeholder(): string {
    if (isStale(this.linkKind)) {
      return Copy.placeholderOffline;
    }
    if (this.running()) {
      return Copy.placeholderRunning;
    }
    return Copy.placeholder;
  }

  private sendable(): boolean {
    return this.draft.trim() !== '' && !isStale(this.linkKind) && this.scene !== 'loading' && this.scene !== 'failed';
  }

  private send(): void {
    if (!this.sendable()) {
      return;
    }
    const text: string = this.draft.trim();
    const at: number = this.now();
    const requestId: string = `r${at}`;
    const reply: PendingReply = { requestId: requestId, text: text, status: 'sending', error: '' };
    this.replies = this.replies.concat([reply]);
    this.local = this.local.concat([
      { id: `local-${at}`, at: at, kind: EntryKind.User, text: text, images: 0, steps: 0, failed: 0 },
    ]);
    this.draft = '';
    this.scrollToBottom();
    // 这一版给「正在发…」一秒，再落到排队条上，两个状态都在真机上看得到
    this.timer = setTimeout(() => {
      this.timer = -1;
      const next: PendingReply[] = [];
      for (let i = 0; i < this.replies.length; i++) {
        const item: PendingReply = this.replies[i];
        if (item.requestId === requestId) {
          next.push({ requestId: item.requestId, text: item.text, status: this.running() ? 'queued' : 'sent', error: '' });
        } else {
          next.push(item);
        }
      }
      this.replies = next;
    }, 900);
  }

  private stop(): void {
    // 这一版：翻出那句「没停下来，再按一次试试。」；排队中的那句跟着变成没发出去（设计稿里失败的那条红条）
    this.stopFailed = true;
    const next: PendingReply[] = [];
    for (let i = 0; i < this.replies.length; i++) {
      const item: PendingReply = this.replies[i];
      if (item.status === 'queued') {
        next.push({ requestId: item.requestId, text: item.text, status: 'failed', error: '这一轮已经停下了' });
      } else {
        next.push(item);
      }
    }
    this.replies = next;
  }

  private queued(): PendingReply[] {
    // 已经发出去的（sent）不画：那句话已经进了转录，条子收起
    return this.replies.filter((item: PendingReply) => item.status !== 'sent');
  }

  private dismiss(requestId: string): void {
    this.replies = this.replies.filter((item: PendingReply) => item.requestId !== requestId);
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
    if (item.kind === EntryKind.User) {
      Column({ space: Metrics.s1 }) {
        Text() {
          Span(item.text)
            .fontColor(paletteOf(this.dark).textPrimary)
          if (item.images > 0) {
            Span(`\n${Copy.images(item.images)}`)
              .fontColor(paletteOf(this.dark).textSecondary)
          }
        }
        .fontSize(Metrics.fontSizeBase)
        .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
        .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2 + 1, bottom: Metrics.s2 + 1 })
        .backgroundColor(paletteOf(this.dark).chatCardBg)
        .border({ width: 1, color: paletteOf(this.dark).borderSubtle })
        .borderRadius(Metrics.radiusBubble)
        .constraintSize({ maxWidth: '85%' })
        .textAlign(TextAlign.Start)
        Text(clockOf(item.at))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
      .width('100%')
      .alignItems(HorizontalAlign.End)
    } else if (item.kind === EntryKind.Process) {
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
      Text(item.text)
        .fontSize(Metrics.fontSizeBase)
        .lineHeight(lineHeight(Metrics.fontSizeBase, 'reading'))
        .fontColor(paletteOf(this.dark).textPrimary)
        .width('100%')
        .textAlign(TextAlign.Start)
        .copyOption(CopyOptions.LocalDevice)
    }
  }

  /** 排队条：在跑时回的那句「这一轮跑完后发出」；正在发时转圈；没发出去变红，点「知道了」收起 */
  @Builder
  queueBar(item: PendingReply) {
    Row({ space: Metrics.s2 }) {
      if (item.status === 'sending') {
        LoadingProgress()
          .width(14)
          .height(14)
          .color(paletteOf(this.dark).textTertiary)
      } else {
        Icon({
          name: item.status === 'failed' ? 'triangle-alert' : 'clock',
          side: 14,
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
        Text(Copy.dismiss)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).danger)
          .height(TOUCH)
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.dismiss(item.requestId);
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

  build() {
    Column() {
      // 顶栏
      Row({ space: Metrics.s2 }) {
        Row() {
          Icon({ name: 'chevron-left', side: 16, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.onBack();
        })
        .accessibilityText(Copy.back)

        Column({ space: Metrics.s0_5 }) {
          Text(this.current().title)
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
                stale: isStale(this.linkKind),
                dark: this.dark,
                label: Copy.stateWord(this.shownState()),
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
        if (this.running() && this.scene !== 'loading') {
          Row() {
            Icon({
              name: 'circle-stop',
              side: 16,
              color: isStale(this.linkKind) ? paletteOf(this.dark).textTertiary : paletteOf(this.dark).danger,
            })
          }
          .width(TOUCH)
          .height(TOUCH)
          .justifyContent(FlexAlign.Center)
          .borderRadius(Metrics.radiusPill)
          .enabled(!isStale(this.linkKind))
          .onClick(() => {
            this.stop();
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
        if (isStale(this.linkKind)) {
          Column() {
            PanelEmpty({
              dark: this.dark,
              text: this.linkKind === 'stopped' ? Copy.hostStopped : Copy.chatReconnecting,
              hint: Copy.chatReconnectingHint,
              icon: 'wifi-off',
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

        if (this.scene === 'loading') {
          Column() {
            PanelEmpty({ dark: this.dark, text: Copy.chatLoading, busy: true })
          }
          .layoutWeight(1)
          .width('100%')
          .padding(Metrics.s4)
          .alignItems(HorizontalAlign.Start)
        } else if (this.scene === 'failed') {
          Column() {
            PanelEmpty({
              dark: this.dark,
              text: Copy.chatLoadFailed,
              tone: 'danger',
              icon: 'triangle-alert',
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
              if (!this.earlierLoaded) {
                PanelEmpty({
                  dark: this.dark,
                  text: Copy.tail(this.entries().length),
                  icon: 'clock',
                  exitLabel: Copy.loadEarlier,
                  onExit: () => {
                    this.earlierLoaded = true;
                  },
                })
              }
              if (this.entries().length === 0) {
                PanelEmpty({ dark: this.dark, text: Copy.chatEmpty, icon: 'list' })
              }
              ForEach(this.entries(), (item: TailEntry) => {
                this.entryItem(item)
              }, (item: TailEntry) => item.id)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6, bottom: Metrics.s4 })
          }
          .layoutWeight(1)
          .width('100%')
          .align(Alignment.Top)
          .scrollBar(BarState.Off)
          .onAppear(() => {
            this.scrollToBottom();
          })
        }

        // 输入台
        Column({ space: Metrics.s2 }) {
          if (this.shownState() === SessionState.Waiting) {
            Row({ space: Metrics.s2 }) {
              Icon({ name: 'list', side: 14, color: paletteOf(this.dark).textTertiary })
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

          if (this.stopFailed) {
            PanelEmpty({
              dark: this.dark,
              text: Copy.stopFailed,
              tone: 'danger',
              icon: 'circle-stop',
              exitLabel: Copy.dismiss,
              onExit: () => {
                this.stopFailed = false;
              },
            })
          }

          ForEach(this.queued(), (item: PendingReply) => {
            this.queueBar(item)
          }, (item: PendingReply) => item.requestId)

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
            Row() {
              Icon({
                name: 'arrow-up',
                side: 16,
                color: this.sendable() ? paletteOf(this.dark).accentFg : paletteOf(this.dark).textTertiary,
              })
            }
            .width(TOUCH)
            .height(TOUCH)
            .borderRadius(Metrics.radiusPill)
            .backgroundColor(this.sendable() ? paletteOf(this.dark).accent : Color.Transparent)
            .justifyContent(FlexAlign.Center)
            .enabled(this.sendable())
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
  }
}
