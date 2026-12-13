/**
 * 全部消息里的搜索页（`sessions.search`）：输入框（自动聚焦、清除、64 字上限）+ 按会话分组的结果。
 *
 * 结果里的 `snippet` 是电脑给的**单行纯文本、没有偏移**：高亮只能自己找。这里用与电脑侧同一套
 * 归一化（trim + 连续空白压单空格）在片段里找查询词，找到就把命中的那一段单独染色，找不到就整段
 * 普通色（大小写 / 空白折叠造成的对不上不算错）。
 *
 * 五态都照真状态画：没输入 / 不到 2 字 / 搜索中 / 没有结果 / 失败（断线、旧电脑各一句），
 * 另有「结果可能已过时」与「只搜了最近的消息」「更早的任务不在搜索范围」两句如实标注。
 * 空输入时若本地有「最近搜索」（preferences 里 LRU 5），列出来：点词即搜，右侧「清空」清历史；
 * 没有历史就还是那句范围说明。历史只在搜索真跑出结果（ready）时记，不在每次敲字时记。
 *
 * 分页：`cursor !== null` 才有「载入更多」；一页 0 条命中但仍有游标是正常的（那一页扫的会话都没命中），
 * 不能据此说「没有更多」。
 *
 * 键盘：Enter 打开选中的那条（没选就第一条），Esc 先清输入、再按一次关页，↑ / ↓ 移动选中。
 * 输入框有焦点时 ↑ / ↓ 归光标，不抢；Esc 由输入框自己的 `onKeyPreIme` 拦下来（页面层的
 * `onKeyEvent` 收不到焦点在文本框里的按键，否则第一次 Esc 会被吞掉）。
 *
 * 数据与动作全在 `pages/Index.ets` / `Controller`（本页只读 props、只回调）；字号、间距、颜色全部
 * 取设计 token，图标只用 lucide。
 */
import {
  Copy,
  MONO,
  Metrics,
  SearchHit,
  SearchMatch,
  TOUCH,
  ageLabel,
  lineHeight,
  paletteOf,
} from 'common';
import { isDown, isEnter, isEscape, isUp, nextIndex } from '../shell/Keys';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/** 输入框的焦点 id（首帧自动聚焦） */
const INPUT_ID: string = 'search-input';
/** 查询词上限（契约 `MOBILE_LIMITS.searchQuery`） */
const MAX_QUERY: number = 64;

/** 键盘可移动的一行：一条命中片段（没有正文命中时就是那条会话本身） */
interface HitRow {
  sessionId: string;
  /** '' = 只标题命中，打开会话即可（不传锚点） */
  entryId: string;
  hitIndex: number;
}

/** 片段高亮切成三段：命中前 / 命中 / 命中后 */
interface SnippetParts {
  before: string;
  match: string;
  after: string;
  /** 能不能找到查询词（找不到就整段普通色） */
  found: boolean;
}

/**
 * 与电脑侧同口径的归一化：控制字符当空白，连续空白压成一个空格，两端 trim。
 * 只用于「在片段里找查询词」，不改片段本身（显示的是电脑给的原样文本）。
 */
export function normalizeSpace(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const blank = code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d ||
      code === 0x0b || code === 0x0c || code === 0xa0 || code === 0x3000;
    if (blank || code < 0x20) {
      pendingSpace = out !== '';
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    out += text.charAt(i);
  }
  return out;
}

/** 码点数（不按 UTF-16 单元数：emoji 算一个） */
function codePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

export function splitSnippet(snippet: string, query: string): SnippetParts {
  const text = normalizeSpace(snippet);
  const needle = normalizeSpace(query).toLowerCase();
  const plain: SnippetParts = { before: text, match: '', after: '', found: false };
  if (needle === '') {
    return plain;
  }
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) {
    return plain;
  }
  return {
    before: text.slice(0, at),
    match: text.slice(at, at + needle.length),
    after: text.slice(at + needle.length),
    found: true,
  };
}

@Component
export struct SearchScreen {
  @Prop dark: boolean = false;
  /** 平板断点（lg / xl）：用来收紧正文宽与内边距 */
  @Prop wide: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  /** 当前查询词（Controller 里 trim 过的那份） */
  @Prop @Watch('onQueryChanged') query: string = '';
  @Prop hits: SearchHit[] = [];
  /** idle | loading | more | ready | failed */
  @Prop state: string = 'idle';
  /** 还有下一页（cursor !== null） */
  @Prop hasMore: boolean = false;
  /** '' | offline | busy | failed | oldHost */
  @Prop error: string = '';
  /** 结果可能已过时（清单 / 尾部变过）：只标，不自动重搜 */
  @Prop stale: boolean = false;
  /** 清单窗口被截断（30 天 / 200 条外没搜） */
  @Prop truncated: boolean = false;
  /** 有几条会话只扫了最近约 2MB */
  @Prop partialSessions: number = 0;
  /** 最近搜过的词（最近在前，最多 5 个）：空输入时列出来，点词即搜 */
  @Prop recent: string[] = [];
  /** 输入变化（防抖在 Controller 里做） */
  onQuery: (text: string) => void = () => {
  };
  /** 点「最近搜索」里的词：把词交上去并就地刷新输入框 */
  onPickRecent: (query: string) => void = () => {
  };
  /** 清空最近搜索（只清本地 preferences） */
  onClearRecent: () => void = () => {
  };
  onMore: () => void = () => {
  };
  onRefresh: () => void = () => {
  };
  onClose: () => void = () => {
  };
  /** 打开命中：`entryId` 为空 = 只开会话（只标题命中） */
  onOpen: (sessionId: string, entryId: string) => void = () => {
  };

  /** 输入框里的字（与 `query` 单向对齐：输入自己管，重连重搜时跟着 Controller 走） */
  @State text: string = '';
  /** 键盘选中的那一条（-1 = 没选） */
  @State selected: number = -1;
  /** 输入框有没有焦点（有焦点时 ↑ / ↓ 归光标） */
  @State focused: boolean = false;

  aboutToAppear(): void {
    this.text = this.query;
    // 首帧可能还没挂上节点：两次尝试（第二次给慢一点的设备留余量）
    setTimeout((): void => {
      this.focusInput();
    }, 60);
    setTimeout((): void => {
      if (!this.focused) {
        this.focusInput();
      }
    }, 260);
  }

  private focusInput(): void {
    try {
      this.getUIContext().getFocusController().requestFocus(INPUT_ID);
    } catch (e) {
      // 拿不到焦点就让用户自己点一下输入框，不影响其余功能
    }
  }

  /** Controller 那边把词改掉了（重连重搜 / 点别处进来）：输入框跟上，但不回写 */
  private onQueryChanged(): void {
    if (this.text !== this.query) {
      this.text = this.query;
    }
    this.selected = -1;
  }

  private short(): boolean {
    return codePoints(this.query.trim()) < 2;
  }

  /** 连接断了（搜索是电脑侧的能力，断了只能看已有结果） */
  private linkDown(): boolean {
    return this.linkKind !== 'open';
  }

  /** 陈旧标记只在有结果且确实过时时露（空态那一句够了） */
  private showStale(): boolean {
    return this.stale && this.hits.length > 0 && this.state === 'ready';
  }

  /** 键盘可移动的行：每条会话按它的命中片段展开；只标题命中的用一条占位行 */
  private rows(): HitRow[] {
    const out: HitRow[] = [];
    for (let i = 0; i < this.hits.length; i += 1) {
      const hit: SearchHit = this.hits[i];
      if (hit.matches.length === 0) {
        out.push({ sessionId: hit.sessionId, entryId: '', hitIndex: i });
        continue;
      }
      for (let j = 0; j < hit.matches.length; j += 1) {
        out.push({ sessionId: hit.sessionId, entryId: hit.matches[j].entryId, hitIndex: i });
      }
    }
    return out;
  }

  /** 某条会话的第一条命中在扁平行里的下标（上行会话的命中数累加） */
  private rowStart(hitIndex: number): number {
    let start = 0;
    for (let i = 0; i < hitIndex && i < this.hits.length; i += 1) {
      start += this.hits[i].matches.length === 0 ? 1 : this.hits[i].matches.length;
    }
    return start;
  }

  private openRow(row: HitRow): void {
    this.onOpen(row.sessionId, row.entryId);
  }

  /** Enter：打开选中的，没选就第一条 */
  private openSelected(): void {
    const rows: HitRow[] = this.rows();
    if (rows.length === 0) {
      return;
    }
    const at = this.selected >= 0 && this.selected < rows.length ? this.selected : 0;
    this.openRow(rows[at]);
  }

  /** Esc：先清输入，再按一次关页（与清单的 Esc 语义一致） */
  private escape(): void {
    if (this.text !== '') {
      this.text = '';
      this.selected = -1;
      this.onQuery('');
      return;
    }
    this.onClose();
  }

  /** ↑ / ↓：移动选中（到头停住，不绕回） */
  private move(delta: number): void {
    const count: number = this.rows().length;
    if (count === 0) {
      return;
    }
    this.selected = nextIndex(this.selected, count, delta);
  }

  /**
   * 输入框里的按键（`onKeyPreIme`：在输入法处理之前拦一道）：
   * Esc 走与页面层同一套 `escape()`；其余键（Enter / ↑ / ↓）一律返回 false，交回输入框自己处理，
   * 免得改掉回车提交与上下键移光标。
   */
  private onInputKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      this.escape();
      return true;
    }
    return false;
  }

  private onSearchKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      this.escape();
      return true;
    }
    if (isEnter(event)) {
      this.openSelected();
      return true;
    }
    if (this.focused) {
      // 焦点在输入框里：↑ / ↓ 归光标
      return false;
    }
    if (isUp(event)) {
      this.move(-1);
      return true;
    }
    if (isDown(event)) {
      this.move(1);
      return true;
    }
    return false;
  }

  /** 清输入不关页 */
  private clearInput(): void {
    this.text = '';
    this.selected = -1;
    this.onQuery('');
  }

  /** 片段：找到查询词就三段染色，找不到整段普通色 */
  @Builder
  snippetText(snippet: string) {
    // 找不到查询词时 `before` 就是整段、后两段是空串（空 Span 不画东西），所以不用分支
    Text() {
      Span(splitSnippet(snippet, this.query).before)
        .fontColor(paletteOf(this.dark).textSecondary)
      Span(splitSnippet(snippet, this.query).match)
        .fontColor(paletteOf(this.dark).info)
        .fontWeight(Metrics.weightSemibold)
      Span(splitSnippet(snippet, this.query).after)
        .fontColor(paletteOf(this.dark).textSecondary)
    }
    .fontSize(Metrics.fontSizeSm)
    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
    .maxLines(3)
    .textOverflow({ overflow: TextOverflow.Ellipsis })
    .width('100%')
    .textAlign(TextAlign.Start)
  }

  /** 一条会话命中：标题 + 工作区 / 时间 · 命中片段 · partial / moreMatches */
  @Builder
  hitGroup(hit: SearchHit, hitIndex: number) {
    Column({ space: Metrics.s1 }) {
      Row({ space: Metrics.s2 }) {
        Text(hit.title.trim() === '' ? Copy.exportUntitled : hit.title)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontWeight(Metrics.weightMedium)
          .fontColor(paletteOf(this.dark).textPrimary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        Text(ageLabel(hit.updatedAt, Date.now()))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      if (hit.workspaceName !== null && hit.workspaceName !== '') {
        Text(hit.workspaceName)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .textAlign(TextAlign.Start)
      }

      if (hit.matches.length === 0) {
        // 只标题命中：点整行打开会话（不传锚点）
        Row() {
          this.snippetText(Copy.searchAllHint)
        }
        .width('100%')
        .constraintSize({ minHeight: TOUCH })
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.selected === this.rowStart(hitIndex) ? paletteOf(this.dark).bgHover : Color.Transparent)
        .onClick(() => {
          this.onOpen(hit.sessionId, '');
        })
      } else {
        ForEach(hit.matches, (match: SearchMatch, index: number) => {
          Column() {
            this.snippetText(match.snippet)
          }
          .width('100%')
          .constraintSize({ minHeight: TOUCH })
          .padding({ top: Metrics.s1, bottom: Metrics.s1, left: Metrics.s2, right: Metrics.s2 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.selected === this.rowStart(hitIndex) + index
            ? paletteOf(this.dark).bgHover
            : Color.Transparent)
          .onClick(() => {
            this.onOpen(hit.sessionId, match.entryId);
          })
        }, (match: SearchMatch) => match.entryId)
      }

      if (hit.partial) {
        Text(Copy.searchPartial)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
      if (hit.moreMatches > 0) {
        Text(Copy.searchMoreMatches(hit.moreMatches))
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
    .alignItems(HorizontalAlign.Start)
  }

  /** 结果底部：载入更多 / 如实标注（partial 汇总、窗口截断） */
  @Builder
  resultFooter() {
    Column({ space: Metrics.s2 }) {
      if (this.hasMore) {
        Row({ space: Metrics.s2 }) {
          if (this.state === 'more') {
            LoadingProgress()
              .width(14)
              .height(14)
              .color(paletteOf(this.dark).textTertiary)
          } else {
            Icon({ name: 'chevron-down', side: Metrics.iconSm, color: paletteOf(this.dark).textSecondary })
          }
          Text(Copy.searchMore)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textPrimary)
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .constraintSize({ minHeight: TOUCH })
        .padding({ left: Metrics.s4, right: Metrics.s4 })
        .alignItems(VerticalAlign.Center)
        .enabled(this.state !== 'more')
        .onClick(() => {
          this.onMore();
        })
        .accessibilityText(Copy.searchMore)
      }
      if (this.partialSessions > 0) {
        Text(Copy.searchPartialSummary(this.partialSessions))
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .padding({ left: Metrics.s4, right: Metrics.s4 })
      }
      if (this.truncated) {
        Text(Copy.searchTruncated)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .padding({ left: Metrics.s4, right: Metrics.s4, bottom: Metrics.s4 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  /** 空 / 加载 / 失败 / 太短：一句话 + 一个出口（文案全在 `Copy`） */
  @Builder
  statusPane() {
    Column() {
      if (this.error === 'oldHost') {
        PanelEmpty({ dark: this.dark, text: Copy.searchOldHost, icon: 'search', iconSize: Metrics.iconBase })
      } else if (this.state === 'failed') {
        PanelEmpty({
          dark: this.dark,
          text: this.error === 'offline' ? Copy.searchOffline : Copy.searchFailed,
          tone: 'danger',
          icon: this.error === 'offline' ? 'wifi-off' : 'triangle-alert',
          iconSize: Metrics.iconBase,
          exitLabel: this.linkDown() ? '' : Copy.retry,
          onExit: () => {
            this.onRefresh();
          },
        })
      } else if (this.state === 'loading') {
        PanelEmpty({ dark: this.dark, text: Copy.searchLoading, busy: true })
      } else if (this.query === '') {
        PanelEmpty({ dark: this.dark, text: Copy.searchAllHint, icon: 'search', iconSize: Metrics.iconBase })
      } else if (this.short()) {
        PanelEmpty({ dark: this.dark, text: Copy.searchNeedMore, icon: 'search', iconSize: Metrics.iconSm })
      } else {
        PanelEmpty({ dark: this.dark, text: Copy.searchNoResult(this.query), icon: 'search', iconSize: Metrics.iconBase })
      }
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
    .alignItems(HorizontalAlign.Start)
  }

  /** 空输入时的最近搜索：标题行（右侧「清空」）+ 每个词一行；点词即搜 */
  @Builder
  recentPane() {
    Column() {
      Row() {
        Text(Copy.recentSearches)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        Text(Copy.recentClear)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontColor(paletteOf(this.dark).textSecondary)
          .height(TOUCH)
          .padding({ left: Metrics.s2, right: Metrics.s1 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.onClearRecent();
          })
          .accessibilityText(Copy.recentClear)
      }
      .width('100%')
      .padding({ left: Metrics.s4, right: Metrics.s3, top: Metrics.s3 })
      .alignItems(VerticalAlign.Center)

      ForEach(this.recent, (term: string) => {
        Row({ space: Metrics.s2 }) {
          Icon({ name: 'clock', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
          Text(term)
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontColor(paletteOf(this.dark).textPrimary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
          Icon({ name: 'chevron-right', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        }
        .width('100%')
        .constraintSize({ minHeight: TOUCH })
        .padding({ left: Metrics.s4, right: Metrics.s4 })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.selected = -1;
          this.text = term;
          this.onPickRecent(term);
        })
        .accessibilityText(term)
      }, (term: string) => term)

      Text(Copy.searchAllHint)
        .fontSize(Metrics.fontSizeXs)
        .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
        .fontColor(paletteOf(this.dark).textTertiary)
        .width('100%')
        .textAlign(TextAlign.Start)
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s3 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  build() {
    Column() {
      // 顶栏：返回 · 输入框 · 清除
      Row({ space: Metrics.s2 }) {
        Row() {
          Icon({ name: 'chevron-left', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.onClose();
        })
        .accessibilityText(Copy.back)

        Row({ space: Metrics.s2 }) {
          Icon({ name: 'search', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
          TextInput({ text: this.text, placeholder: Copy.searchAllHint })
            .id(INPUT_ID)
            .maxLength(MAX_QUERY)
            .fontSize(Metrics.fontSizeBase)
            .fontColor(paletteOf(this.dark).textPrimary)
            .placeholderColor(paletteOf(this.dark).textTertiary)
            .backgroundColor(Color.Transparent)
            .border({ width: 0 })
            .padding({ left: 0, right: 0 })
            .layoutWeight(1)
            .constraintSize({ minHeight: TOUCH })
            .onChange((value: string) => {
              this.text = value;
              this.selected = -1;
              this.onQuery(value);
            })
            .onSubmit(() => {
              this.openSelected();
            })
            .onKeyPreIme((event: KeyEvent): boolean => this.onInputKey(event))
            .onFocus(() => {
              this.focused = true;
            })
            .onBlur(() => {
              this.focused = false;
            })
          if (this.text !== '') {
            Row() {
              Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            }
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .borderRadius(Metrics.radiusPill)
            .onClick(() => {
              this.clearInput();
            })
            .accessibilityText(Copy.searchClear)
          }
        }
        .layoutWeight(1)
        .constraintSize({ minHeight: TOUCH })
        .padding({ left: Metrics.s3, right: Metrics.s2 })
        .backgroundColor(paletteOf(this.dark).bgMuted)
        .borderRadius(Metrics.radiusXl)
        .alignItems(VerticalAlign.Center)
      }
      .width('100%')
      .padding({ left: Metrics.s1, right: Metrics.s3, top: Metrics.s2, bottom: Metrics.s2 })
      .alignItems(VerticalAlign.Center)
      .backgroundColor(paletteOf(this.dark).bgApp)

      // 断线：一句安静提示（本地搜索仍可用，但这里是服务端搜索）
      if (this.linkDown()) {
        Row({ space: Metrics.s2 }) {
          Icon({ name: 'wifi-off', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
          Text(Copy.searchOffline)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
        .alignItems(VerticalAlign.Center)
      }

      // 结果可能过时：点「刷新」用当前词重搜第一页
      if (this.showStale()) {
        Row({ space: Metrics.s2 }) {
          Icon({ name: 'clock', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
          Text(Copy.searchStale)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
          Text(Copy.searchRefresh)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textPrimary)
            .height(TOUCH)
            .padding({ left: Metrics.s1_5, right: Metrics.s1 })
            .textAlign(TextAlign.Center)
            .onClick(() => {
              this.onRefresh();
            })
        }
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
        .alignItems(VerticalAlign.Center)
      }

      Scroll() {
        Column() {
          if (this.query === '' && this.recent.length > 0) {
            this.recentPane()
          } else if (this.query === '' || this.short() ||
            this.state === 'loading' || this.state === 'failed' || this.hits.length === 0) {
            this.statusPane()
          } else {
            ForEach(this.hits, (hit: SearchHit, index: number) => {
              this.hitGroup(hit, index)
            }, (hit: SearchHit) => hit.sessionId)
            this.resultFooter()
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
    .focusable(true)
    .defaultFocus(false)
    .onKeyEvent((event: KeyEvent): boolean => this.onSearchKey(event))
  }

}
