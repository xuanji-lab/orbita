/**
 * 手表端根页面（独立 wearable HAP）：233×233vp 圆屏上的两屏——任务清单与一条任务。
 *
 * 数据只有一条线：`common` 的 `Boot` → `Controller`（与手机 / 平板同一套协议、同一套限速）。
 * 本页不碰连接、不解协议，只做 `AppState` → 可观察字段的镜像，动作一律回调 `Controller`。
 *
 * 两屏不用路由：圆屏一屏只放得下一样东西，`openId` 就是「现在在哪一屏」
 * （'' = 清单，非空 = 详情），返回只调 `Controller.closeSession()`，不额外维护返回栈。
 *
 * 圆屏安全区（几何）：内容盒 = 233 − 2×40（左右） × 233 − 2×30（上下）= 153×173vp，
 * 四个角到圆心 115.5vp < 半径 116.5vp，整块内容都在圆内，不会被圆角裁掉。
 *
 * 这一版只做「看 + 停止」：清单最多 5 行（断线时让出横幅那一行），详情显示最近一句与停止键；
 * 回一句 / 语音输入留到下一版（`Copy` 里已有手机端的文案，不在这里另编）。
 */
import { common, ConfigurationConstant } from '@kit.AbilityKit';
import {
  AppState,
  Boot,
  Controller,
  Copy,
  Metrics,
  Palette,
  SessionSummary,
  TailEntry,
  paletteOf
} from 'common';

// ————————————————————————————————————————————————————————————————
// 圆屏尺寸（vp）
// ————————————————————————————————————————————————————————————————

/** 左右留边：内容盒宽 153vp */
const PAD_H: number = 40;
/** 上下留边：内容盒高 173vp */
const PAD_V: number = 30;
/** 清单标题行高 */
const HEAD_HEIGHT: number = 18;
/** 断线横幅行高（「电脑没开 · 重试」） */
const BANNER_HEIGHT: number = 18;
/** 一行会话 */
const ROW_HEIGHT: number = 30;
/** 状态点直径 */
const DOT_SIZE: number = 8;
/** 详情正文行高（fp 12 × 1.35） */
const DETAIL_LINE: number = 16;
/** 停止键高度 */
const STOP_HEIGHT: number = 34;
/** 清单最多露几行：联网 5 行；断线多一条横幅，收紧到 4 行 */
const ROWS_ONLINE: number = 5;
const ROWS_OFFLINE: number = 4;

/** 表盘上放得下的短词（手机端的整句在 `Copy` 里，这里只取「电脑没开」这一小段） */
const TEXT_OFFLINE: string = '电脑没开';
const TEXT_REJECTED: string = '电脑认不出这台设备';
const TEXT_UNPAIRED: string = '还没配对';
const TEXT_PAIR_HINT: string = '手表端这一版不做配对，先在手机或平板上用。';
const TEXT_TASKS: string = '任务';
const TEXT_REPLY_HINT: string = '回一句请在手机上。';

/** 这一行在表盘上算哪一档：这次打开过的跑完 / 出错按空闲算（与手机清单同一口径） */
function shownStateOf(row: SessionSummary, viewed: string[]): string {
  if ((row.state === 'done' || row.state === 'failed') && viewed.includes(row.id)) {
    return 'idle';
  }
  return row.state;
}

/** 表盘排序：在跑 → 等你 → 跑完 → 出错 → 空闲 */
function rankOf(row: SessionSummary, viewed: string[]): number {
  const state: string = shownStateOf(row, viewed);
  if (state === 'running') {
    return 0;
  }
  if (state === 'waiting') {
    return 1;
  }
  if (state === 'done') {
    return 2;
  }
  if (state === 'failed') {
    return 3;
  }
  return 4;
}

/** 最近一句：优先 agent 说过的话，其次任意带字的一条，最后退回清单里的 `lastLine` */
function sentenceOf(entries: TailEntry[], fallback: string | null): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry: TailEntry = entries[i];
    if (entry.kind === 'assistant' && entry.text !== null && entry.text.trim() !== '') {
      return entry.text.trim();
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry: TailEntry = entries[i];
    if (entry.text !== null && entry.text.trim() !== '') {
      return entry.text.trim();
    }
  }
  return fallback === null ? '' : fallback.trim();
}

@Entry
@Component
struct Index {
  /** boot | pair | main（照 `AppState.phase`） */
  @State phase: string = 'boot';
  /** 深色 = 玄 */
  @State dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected（照 `AppState.link.kind`） */
  @State linkKind: string = 'stopped';
  /** 电脑名（连上后以电脑自报的为准） */
  @State hostName: string = '';
  /** loading | ready | failed */
  @State listState: string = 'loading';
  /** 清单（已按表盘优先级排好，最多 4–5 行） */
  @State rows: SessionSummary[] = [];
  /** 排在这几行之外的还有几件 */
  @State more: number = 0;
  /** '' = 清单；非空 = 详情（`AppState.openId`） */
  @State openId: string = '';
  /** 详情：标题 / 状态（含「打开那一刻」的跑完与出错）/ 在跑 / 最近一句 */
  @State detailTitle: string = '';
  @State detailState: string = '';
  @State detailRunning: boolean = false;
  @State detailLast: string = '';
  @State detailLoading: boolean = false;
  @State detailFailed: boolean = false;
  /** 点过停止但没停下来 */
  @State stopFailed: boolean = false;

  /** 这次打开过的「跑完 / 出错」：排序与状态词要看，不直接渲染 */
  private viewed: string[] = [];
  private controller: Controller | null = null;
  private unsubscribe: (() => void) | null = null;

  aboutToAppear(): void {
    // 一上来跟随系统深浅色（`EntryAbility` 已把 colorMode 设成 NOT_SET）
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.dark = ctx.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    } catch (e) {
      this.dark = true;
    }
    // 与手机端同一个装配入口：有凭据 → 起常驻连接；没有 → 停在未配对态
    const boot = new Boot((): number => Date.now());
    const controller: Controller = boot.value;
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
    if (this.unsubscribe !== null) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /** 抬起手腕回到前台：等待中的连接立刻再试（`Controller.resume`） */
  onPageShow(): void {
    if (this.controller !== null) {
      this.controller.resume();
    }
  }

  // ————————————————————————————————————————————————————————————
  // 状态镜像
  // ————————————————————————————————————————————————————————————

  private applyState(state: AppState): void {
    this.phase = state.phase;
    this.linkKind = state.link.kind;
    this.listState = state.listState;
    if (state.link.kind === 'open') {
      this.hostName = state.link.hostName;
    } else if (state.credentials !== null) {
      this.hostName = state.credentials.hostName;
    } else {
      this.hostName = state.hostName;
    }

    const viewed: string[] = [];
    state.viewed.forEach((id: string): void => {
      viewed.push(id);
    });
    this.viewed = viewed;

    const all: SessionSummary[] = [];
    for (let i = 0; i < state.order.length; i += 1) {
      const row: SessionSummary | undefined = state.sessions.get(state.order[i]);
      if (row !== undefined) {
        all.push(row);
      }
    }
    const sorted: SessionSummary[] = all.slice();
    sorted.sort((left: SessionSummary, right: SessionSummary): number => {
      const byRank: number = rankOf(left, viewed) - rankOf(right, viewed);
      if (byRank !== 0) {
        return byRank;
      }
      return right.updatedAt - left.updatedAt;
    });
    const cap: number = state.link.kind === 'open' ? ROWS_ONLINE : ROWS_OFFLINE;
    this.rows = sorted.slice(0, cap);
    this.more = sorted.length - this.rows.length;

    this.stopFailed = state.stopFailed;
    this.applyDetail(state);
  }

  private applyDetail(state: AppState): void {
    this.openId = state.openId;
    if (state.openId === '') {
      this.detailTitle = '';
      this.detailState = '';
      this.detailRunning = false;
      this.detailLast = '';
      this.detailLoading = false;
      this.detailFailed = false;
      return;
    }
    const row: SessionSummary | undefined = state.sessions.get(state.openId);
    if (row === undefined) {
      this.detailTitle = TEXT_TASKS;
      this.detailState = '';
      this.detailRunning = false;
    } else {
      this.detailTitle = row.title;
      // 打开那一刻是跑完 / 出错、未读清掉后电脑推成 idle：顶栏仍写原来那个词（与手机端一致）
      this.detailState = row.state === 'idle' && state.openedState !== '' ? state.openedState : row.state;
      this.detailRunning = row.state === 'running';
    }
    let entries: TailEntry[] = [];
    let loading: boolean = false;
    let failed: boolean = false;
    const slot = state.chats.get(state.openId);
    if (slot !== undefined) {
      if (slot.tail !== null) {
        entries = slot.tail.entries;
      }
      loading = slot.loading;
      failed = slot.failed;
    }
    this.detailLoading = loading;
    this.detailFailed = failed;
    this.detailLast = sentenceOf(entries, row === undefined ? null : row.lastLine);
  }

  // ————————————————————————————————————————————————————————————
  // 小计算（只读状态，不改数据）
  // ————————————————————————————————————————————————————————————

  private pal(): Palette {
    return paletteOf(this.dark);
  }

  private online(): boolean {
    return this.linkKind === 'open';
  }

  private shownState(row: SessionSummary): string {
    return shownStateOf(row, this.viewed);
  }

  /** 状态点的颜色：颜色是第二信号，行尾永远有状态词 */
  private stateTone(state: string): string {
    if (!this.online()) {
      return this.pal().textTertiary;
    }
    if (state === 'running') {
      return this.pal().info;
    }
    if (state === 'waiting') {
      return this.pal().warning;
    }
    if (state === 'done') {
      return this.pal().success;
    }
    if (state === 'failed') {
      return this.pal().danger;
    }
    return this.pal().textTertiary;
  }

  private toneOf(row: SessionSummary): string {
    return this.stateTone(this.shownState(row));
  }

  /** 行尾状态词：表盘上取短词（手机端的 `Copy.stateWord` 是整句） */
  private wordOf(row: SessionSummary): string {
    const state: string = this.shownState(row);
    if (state === 'done') {
      return '跑完';
    }
    if (state === 'failed') {
      return '出错';
    }
    return Copy.stateWord(state);
  }

  private headWord(): string {
    if (this.linkKind === 'open' && this.hostName !== '') {
      return this.hostName;
    }
    return TEXT_TASKS;
  }

  private linkWord(): string {
    if (this.linkKind === 'connecting') {
      return Copy.reconnecting;
    }
    if (this.linkKind === 'rejected') {
      return TEXT_REJECTED;
    }
    return TEXT_OFFLINE;
  }

  private emptyWord(): string {
    if (!this.online()) {
      return TEXT_OFFLINE;
    }
    if (this.listState === 'loading') {
      return Copy.listLoading;
    }
    if (this.listState === 'failed') {
      return Copy.listFailed;
    }
    return Copy.listEmpty;
  }

  private emptyNeedsRetry(): boolean {
    return !this.online() || this.listState === 'failed';
  }

  private bodyText(): string {
    if (this.detailLast !== '') {
      return this.detailLast;
    }
    if (this.detailLoading) {
      return Copy.chatLoading;
    }
    if (this.detailFailed) {
      return Copy.chatLoadFailed;
    }
    return Copy.chatEmpty;
  }

  // ————————————————————————————————————————————————————————————
  // 动作（全部交给 Controller）
  // ————————————————————————————————————————————————————————————

  private open(id: string): void {
    if (this.controller !== null) {
      this.controller.openSession(id);
    }
  }

  private back(): void {
    if (this.controller !== null) {
      this.controller.closeSession();
    }
  }

  private stop(): void {
    if (this.controller !== null) {
      this.controller.stop();
    }
  }

  private retry(): void {
    if (this.controller !== null) {
      this.controller.retry();
    }
  }

  // ————————————————————————————————————————————————————————————
  // 界面
  // ————————————————————————————————————————————————————————————

  /** 断线横幅：「电脑没开」+ 重试；认不出这台设备时不摆重试（重连解决不了） */
  @Builder
  linkBanner() {
    Row({ space: Metrics.s1 }) {
      Text(this.linkWord())
        .fontSize(Metrics.fontSizeXs)
        .fontColor(this.linkKind === 'rejected' ? this.pal().danger : this.pal().textSecondary)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      if (this.linkKind !== 'rejected') {
        Text(Copy.retry)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(this.pal().accent)
          .constraintSize({ minHeight: BANNER_HEIGHT })
          .onClick(() => {
            this.retry();
          })
      }
    }
    .width('100%')
    .height(BANNER_HEIGHT)
    .alignItems(VerticalAlign.Center)
  }

  /** 一行：状态点 · 标题（截断） · 状态词 */
  @Builder
  rowItem(row: SessionSummary) {
    Row({ space: Metrics.s1_5 }) {
      // 极简状态点：不用 Canvas / lucide，一个几何圆就够（底下的文字是主信号）
      Circle({ width: DOT_SIZE, height: DOT_SIZE })
        .fill(this.toneOf(row))
      Text(row.title)
        .fontSize(Metrics.fontSizeSm)
        .fontColor(this.online() ? this.pal().textPrimary : this.pal().textSecondary)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      Text(this.wordOf(row))
        .fontSize(Metrics.fontSizeXs)
        .fontColor(this.pal().textTertiary)
        .maxLines(1)
    }
    .width('100%')
    .height(ROW_HEIGHT)
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      this.open(row.id);
    })
    .accessibilityText(row.title + '，' + Copy.stateWord(this.shownState(row)))
  }

  /** 清单空态 / 读失败 / 断线：一句 +（必要时）重试 */
  @Builder
  emptyPane() {
    Column({ space: Metrics.s1_5 }) {
      Text(this.emptyWord())
        .fontSize(Metrics.fontSizeSm)
        .fontColor(this.pal().textSecondary)
        .maxLines(3)
        .textAlign(TextAlign.Center)
      if (this.emptyNeedsRetry()) {
        Text(Copy.retry)
          .fontSize(Metrics.fontSizeSm)
          .fontColor(this.pal().accent)
          .constraintSize({ minHeight: 28 })
          .onClick(() => {
            this.retry();
          })
      }
    }
    .width('100%')
    .layoutWeight(1)
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
  }

  /** 清单屏：标题行（电脑名 / 任务 + 还有几件）· 断线横幅 · 最多 4–5 行 */
  @Builder
  listPane() {
    Column() {
      Row() {
        Text(this.headWord())
          .fontSize(Metrics.fontSizeXs)
          .fontColor(this.pal().textTertiary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        if (this.more > 0) {
          Text('+' + this.more.toString())
            .fontSize(Metrics.fontSizeXs)
            .fontColor(this.pal().textTertiary)
        }
      }
      .width('100%')
      .height(HEAD_HEIGHT)
      .alignItems(VerticalAlign.Center)

      if (this.rows.length > 0) {
        if (!this.online()) {
          this.linkBanner()
        }
        List() {
          ForEach(this.rows, (row: SessionSummary) => {
            ListItem() {
              this.rowItem(row)
            }
          }, (row: SessionSummary): string => row.id)
        }
        .width('100%')
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.None)
      } else {
        this.emptyPane()
      }
    }
    .width('100%')
    .height('100%')
  }

  /** 详情屏：返回 · 状态词 · 标题 · 最近一句（最多 3 行）· 在跑时给停止键 */
  @Builder
  detailPane() {
    Column() {
      Row() {
        Text('‹ ' + Copy.back)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(this.pal().textSecondary)
          .constraintSize({ minHeight: 20 })
          .onClick(() => {
            this.back();
          })
        Blank()
        Text(Copy.stateWord(this.detailState))
          .fontSize(Metrics.fontSizeXs)
          .fontColor(this.stateTone(this.detailState))
          .maxLines(1)
      }
      .width('100%')
      .height(HEAD_HEIGHT)
      .alignItems(VerticalAlign.Center)

      if (!this.online()) {
        this.linkBanner()
      }

      Text(this.detailTitle)
        .fontSize(Metrics.fontSizeSm)
        .fontWeight(Metrics.weightMedium)
        .fontColor(this.pal().textPrimary)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')
        .textAlign(TextAlign.Start)

      Text(this.bodyText())
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(DETAIL_LINE)
        .fontColor(this.pal().textSecondary)
        .maxLines(3)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')
        .textAlign(TextAlign.Start)
        .margin({ top: Metrics.s1, bottom: Metrics.s1 })
        .layoutWeight(1)

      if (this.detailRunning) {
        Button(Copy.stop)
          .width('100%')
          .height(STOP_HEIGHT)
          .fontSize(Metrics.fontSizeSm)
          .fontWeight(Metrics.weightSemibold)
          .fontColor(this.pal().dangerFg)
          .backgroundColor(this.pal().danger)
          .borderRadius(STOP_HEIGHT / 2)
          .onClick(() => {
            this.stop();
          })
        if (this.stopFailed) {
          Text(Copy.stopFailed)
            .fontSize(Metrics.fontSizeXs)
            .fontColor(this.pal().danger)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .margin({ top: Metrics.s0_5 })
        }
      } else {
        Text(TEXT_REPLY_HINT)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(this.pal().textTertiary)
          .maxLines(1)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
    }
    .width('100%')
    .height('100%')
  }

  /** 未配对：手表端这一版没有输入，配对要在手机 / 平板上做 */
  @Builder
  unpairedPane() {
    Column({ space: Metrics.s2 }) {
      Text(TEXT_UNPAIRED)
        .fontSize(Metrics.fontSizeSm)
        .fontWeight(Metrics.weightMedium)
        .fontColor(this.pal().textPrimary)
      Text(TEXT_PAIR_HINT)
        .fontSize(Metrics.fontSizeXs)
        .lineHeight(16)
        .fontColor(this.pal().textTertiary)
        .maxLines(4)
        .textAlign(TextAlign.Center)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
  }

  build() {
    Column() {
      if (this.phase === 'pair') {
        this.unpairedPane()
      } else if (this.phase === 'main') {
        if (this.openId === '') {
          this.listPane()
        } else {
          this.detailPane()
        }
      }
      // boot：读凭据是几毫秒的事，只画底色
    }
    .width('100%')
    .height('100%')
    .padding({ left: PAD_H, right: PAD_H, top: PAD_V, bottom: PAD_V })
    .backgroundColor(this.pal().bgApp)
  }
}
