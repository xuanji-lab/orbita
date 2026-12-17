/**
 * 任务清单（照安卓端 `ui/ListScreen.tsx` / 设计稿 android-list-*）：壳上的主机条，下面是四组
 * （等你 / 在跑 / 跑完没看 / 出错），再下面是「工作区」（默认收起）与并列的「任务」组。
 * 行不套框、不加分隔线；组名、记号、饼在同一条左缘上（x = 16），行尾钉在右内边距。断线时所有饼退灰。
 *
 * 组上限：等你 4 / 在跑 3 / 跑完没看 3 / 出错 3；屏高 < 800 收紧成 3 / 2 / 2 / 2。
 * 超出的折成一行「还有 N 件」，点了就地展开（不换页）。
 *
 * 数据：清单来自 `AppState`（`pages/Index.ets` 镜像好，按 `order` 排过的数组），四组按每条会话的
 * `state` 分——那是电脑侧推过来的 `MobileSessionState`，手机不再自己推一遍。
 * `viewed` 里的是「这次打开过」的跑完 / 出错：回到清单时它已经不算未读，离组落到下面的工作区 /「任务」里
 * （与 `Controller.openSession` 的口径一致：选中时只清饼、行不动，返回清单后才离组）。
 * 加载 / 读失败 / 空 / 断线 / truncated 全部看真状态，`stale` 时所有饼退灰。
 *

 * 本地搜索（外接键盘 / 触控都可用）：顶部一条搜索框，输入即过滤——只比任务标题、最后一句、
 * 工作区名，不区分大小写，不请求服务端。有搜索词时四组 / 工作区 / 任务收起，改画一条平铺的结果列；
 * 没搜到写「没有匹配的任务」。窄屏（手机）默认只露一颗放大镜，点开才展开；平板（lg / xl）常驻。
 *
 * 全局搜索入口：电脑支持 `sessions.search` 时，清单顶部常驻一行「搜索全部消息」（不要求先有本地
 * 查询词，空输入也能进搜索页）；本地搜索有词时那一行带上当前词。
 *
 * 新建任务入口：电脑支持 `sessions.start` 时，清单顶部（本地搜索收起）有一行 lucide plus +
 * 「新建任务」；旧电脑不出现。超时（电脑建好了、清单还没推到）的一句话由父页面传进来，可收起。
 *
 * 下拉刷新：清单顶部下拉触发一次 `Controller.refreshSessions`（同一套 2.1s 限速，不另发请求）；
 * 断线 / 失败 / 已有一次在跑各给一行轻提示，不假装成功。
 *
 * 未读点：`unread`（父页面按本地「读到哪儿」派生好的 id 表）里的行在标题前画一枚 6vp 中性点——
 * 行首记号，不占行尾血线；一眼看过去仍先读状态词 / 饼，点是第二信号。
 *
 * 外接键盘：↑ / ↓ 移动选中行（选中行铺一层 `bgHover`，不额外加框），回车打开选中的那条；
 * Esc 先清搜索词。焦点在搜索框里时 ↑ / ↓ 归光标，不动选中行。
 */
import { componentUtils } from '@kit.ArkUI';
import {
  Copy,
  MONO,
  Metrics,
  Palette,
  RefreshOutcome,
  SessionSummary,
  TOUCH,
  ageLabel,
  lineHeight,
  paletteOf,
} from 'common';
import { isDown, isEnter, isEscape, isUp, nextIndex } from '../shell/Keys';
import { HostBar, isStale } from './HostBar';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';
import { StatusPie } from './StatusPie';

/** 状态词（契约值，见 `protocol/Wire.ets` 的 `MobileSessionState`） */
const STATE_WAITING: string = 'waiting';
const STATE_RUNNING: string = 'running';
const STATE_IDLE: string = 'idle';

/** 注意力组：id 就是会话状态；cap 是首屏最多露几条 */
interface GroupView {
  id: string;
  rows: SessionSummary[];
  cap: number;
  /** ForEach 的容器键：组 id + 条数 + 成员状态摘要（见 `groupKeyOf`） */
  key: string;
}

/** 工作区：按最近一次活动排（不按名字） */
interface WorkspaceView {
  id: string;
  name: string;
  latest: number;
  sessions: SessionSummary[];
  /** ForEach 的容器键：工作区 id + 条数 + 成员状态摘要（见 `workspaceKeyOf`） */
  key: string;
}

const GROUP_ORDER: string[] = ['waiting', 'running', 'done', 'failed'];
/** 工作区展开后、「任务」组一页露几条空闲任务 */
const TASK_PAGE: number = 6;
/** 搜索框的焦点 id（窄屏点开时要用它把焦点交过去） */
const SEARCH_ID: string = 'list-search';
/** 行 id 前缀：键盘选中时按它查这一行的位置，把行滚进视野 */
const ROW_ID_PREFIX: string = 'list-row-';
/** 滚动容器 id：同上，比上下边用 */
const SCROLL_ID: string = 'list-scroll';

/** 刷新提示显示多久（ms） */
const REFRESH_HINT_MS: number = 3200;

@Component
export struct ListScreen {
  @Prop dark: boolean = false;
  /** 平板断点（lg / xl）：搜索框常驻；手机上折叠成一颗放大镜 */
  @Prop wide: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  /** loading | ready | failed（`AppState.listState`） */
  @Prop listState: string = 'loading';
  /** 电脑上的清单比这份多（`sessions.list` 的 truncated） */
  @Prop truncated: boolean = false;
  /** 清单（按最近活动排好的顺序数组） */
  @Prop sessions: SessionSummary[] = [];
  /** 这次打开过的「跑完 / 出错」 */
  @Prop viewed: string[] = [];
  /** 未读（本地「读到哪儿」派生的会话 id）：标题前一枚 6vp 中性点，不占行尾 */
  @Prop unread: string[] = [];
  /** 通知确定没开：清单一头露一句安静提示 + 「开启通知」出口（同一条行内提示配方） */
  @Prop notifyBlocked: boolean = false;
  /** 回前台的一句补报（'' = 不显示）：离开期间跑完 / 出错 / 等你各有几件 */
  @Prop recap: string = '';
  @Prop hostName: string = '';
  @Prop address: string = '';
  @Prop lastSyncAt: number = 0;
  /** 电脑支持 `sessions.search`：本地查询≥ 2 字时在结果末尾给一个「在全部消息里搜」 */
  @Prop canSearchAll: boolean = false;
  /** 电脑支持 `sessions.start`：清单顶部给「新建任务」入口（旧电脑不出现） */
  @Prop canStartTask: boolean = false;
  /** 新建任务超时后的一句提示（'' = 不显示）：已建好、清单刷新后出现 */
  @Prop newTaskPending: string = '';
  onOpenSession: (id: string) => void = () => {
  };
  /** 点「新建任务」：父页面打开新建页 */
  onNewTask: () => void = () => {
  };
  /** 收起新建任务的超时提示 */
  onDismissNewTaskPending: () => void = () => {
  };
  /** 进搜索页，用当前本地查询词去搜电脑上的全部消息 */
  onSearchAll: (query: string) => void = () => {
  };
  onRetry: () => void = () => {
  };
  /** 主机条右端齿轮：进设置页 */
  onOpenSettings: () => void = () => {
  };
  /** 电脑认不出这台手机了：重新配对 */
  onRePair: () => void = () => {
  };
  /** 用户主动点「开启通知」：重新申请权限 / 打开系统设置 */
  onEnableNotify: () => void = () => {
  };
  /** 收起回前台的补报 */
  onDismissRecap: () => void = () => {
  };
  /** 下拉刷新：父页面交给 `Controller.refreshSessions`（同一套限速），回结果码 */
  onRefreshSessions: () => Promise<string> = (): Promise<string> => {
    return Promise.resolve(RefreshOutcome.Offline);
  };

  /** 展开过的注意力组 id */
  @State expandedGroups: string[] = [];
  /** 展开过的工作区 id */
  @State openWorkspaces: string[] = [];
  /** 工作区 / 任务组翻了几页（共用一档，够看） */
  @State pages: number = 1;
  /** 窗口内容高度（vp）是否 < 800：由根页面按窗口尺寸算好送进来（不是整屏高度） */
  @Prop small: boolean = false;
  /** 本地搜索词（'' = 不搜） */
  @State query: string = '';
  /** 窄屏：搜索框展开了没有（宽屏不看它） */
  @State searchOpen: boolean = false;
  /** 搜索框有没有焦点（有焦点时 ↑ / ↓ 归光标） */
  @State searchFocused: boolean = false;
  /** 键盘 / 触控选中的那一行（'' = 没选） */
  @State selectedId: string = '';
  /** 下拉刷新转圈（Refresh 组件的双向绑定） */
  @State refreshing: boolean = false;
  /** 刷新结果的轻提示（'' = 不显示；断线 / 失败 / 刚刷过各一句，几秒后自己收） */
  @State refreshHint: string = '';
  private refreshHintTimer: number = -1;
  private scroller: Scroller = new Scroller();

  private now(): number {
    return Date.now();
  }

  aboutToDisappear(): void {
    if (this.refreshHintTimer >= 0) {
      clearTimeout(this.refreshHintTimer);
      this.refreshHintTimer = -1;
    }
  }

  // —————————————————— 下拉刷新 ——————————————————

  /**
   * 用户在清单顶部下拉：交给父页面（Controller）刷一次 `sessions.list`。
   * 断线直接给提示、不发请求；结果码决定这一行轻提示；`busy` 说明已经有一次在路上，不重复发。
   */
  private async pullRefresh(): Promise<void> {
    if (this.linkKind !== 'open') {
      this.refreshing = false;
      this.showRefreshHint(Copy.listRefreshOffline);
      return;
    }
    this.refreshing = true;
    let outcome: string = RefreshOutcome.Failed;
    try {
      outcome = await this.onRefreshSessions();
    } catch (e) {
      outcome = RefreshOutcome.Failed;
    }
    this.refreshing = false;
    if (outcome === RefreshOutcome.Offline) {
      this.showRefreshHint(Copy.listRefreshOffline);
    } else if (outcome === RefreshOutcome.Busy) {
      this.showRefreshHint(Copy.listRefreshBusy);
    } else if (outcome === RefreshOutcome.Failed) {
      this.showRefreshHint(Copy.listRefreshFailed);
    }
  }

  /** 刷新结果的轻提示：只露几秒，不占常驻位置，不摭住清单 */
  private showRefreshHint(text: string): void {
    this.refreshHint = text;
    if (this.refreshHintTimer >= 0) {
      clearTimeout(this.refreshHintTimer);
    }
    this.refreshHintTimer = setTimeout((): void => {
      this.refreshHint = '';
      this.refreshHintTimer = -1;
    }, REFRESH_HINT_MS);
  }

  // —————————————————— 本地搜索 ——————————————————

  /** 有搜索词：四组 / 工作区收起，只画平铺的结果 */
  private searching(): boolean {
    return this.query.trim() !== '';
  }

  /** 一条会话命不命中：标题 / 最后一句 / 工作区名，两边都转小写比 */
  private matches(row: SessionSummary): boolean {
    const needle: string = this.query.trim().toLowerCase();
    if (needle === '') {
      return true;
    }
    if (this.titleOf(row).toLowerCase().includes(needle)) {
      return true;
    }
    if (this.lineOf(row).toLowerCase().includes(needle)) {
      return true;
    }
    return this.workspaceOf(row).toLowerCase().includes(needle);
  }

  /** 命中的会话，按最近活动排（与清单同一口径） */
  private results(): SessionSummary[] {
    return this.sessions
      .filter((row: SessionSummary) => this.matches(row))
      .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
  }

  // —————————————————— 外接键盘 ——————————————————

  /** 键盘可移动的行（与屏幕上的顺序一致；被折起来的组不进去） */
  private navigableRows(): SessionSummary[] {
    if (this.searching()) {
      return this.results();
    }
    const rows: SessionSummary[] = [];
    const groups: GroupView[] = this.groupViews();
    for (let i = 0; i < groups.length; i += 1) {
      const list: SessionSummary[] = this.visibleRows(groups[i]);
      for (let j = 0; j < list.length; j += 1) {
        rows.push(list[j]);
      }
    }
    const workspaces: WorkspaceView[] = this.workspaces();
    for (let i = 0; i < workspaces.length; i += 1) {
      if (this.isWorkspaceOpen(workspaces[i].id)) {
        const list: SessionSummary[] = this.taskRows(workspaces[i].sessions);
        for (let j = 0; j < list.length; j += 1) {
          rows.push(list[j]);
        }
      }
    }
    const loose: SessionSummary[] = this.taskRows(this.loose());
    for (let i = 0; i < loose.length; i += 1) {
      rows.push(loose[i]);
    }
    return rows;
  }

  /** ↑ / ↓：移动选中行（到头就停住），并把它滚进视野 */
  private moveSelection(delta: number): void {
    const rows: SessionSummary[] = this.navigableRows();
    if (rows.length === 0) {
      this.selectedId = '';
      return;
    }
    let current: number = -1;
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].id === this.selectedId) {
        current = i;
        break;
      }
    }
    const next: number = nextIndex(current, rows.length, delta);
    if (next < 0) {
      return;
    }
    this.selectedId = rows[next].id;
    this.ensureVisible(rows[next].id);
  }

  /** 回车：打开选中的那条（没选中就不动，免得空按一下回车开错会话） */
  private openSelected(): void {
    if (this.selectedId === '') {
      return;
    }
    this.onOpenSession(this.selectedId);
  }

  /** 搜索框里回车：打开第一条命中 */
  private openFirstResult(): void {
    const rows: SessionSummary[] = this.navigableRows();
    if (rows.length > 0) {
      this.selectedId = rows[0].id;
      this.onOpenSession(rows[0].id);
    }
  }

  /** 选中行滚进视野：拿两块的窗口矩形比上下边（单位都是 px，换成 vp 再和滚动偏移对） */
  private ensureVisible(id: string): void {
    try {
      const utils = this.getUIContext().getComponentUtils();
      const lineBox: componentUtils.ComponentInfo = utils.getRectangleById(`${ROW_ID_PREFIX}${id}`);
      const viewBox: componentUtils.ComponentInfo = utils.getRectangleById(SCROLL_ID);
      const top: number = this.getUIContext().px2vp(lineBox.windowOffset.y);
      const bottom: number = top + this.getUIContext().px2vp(lineBox.size.height);
      const viewTop: number = this.getUIContext().px2vp(viewBox.windowOffset.y);
      const viewBottom: number = viewTop + this.getUIContext().px2vp(viewBox.size.height);
      const current: number = this.scroller.currentOffset().yOffset;
      if (top < viewTop + Metrics.s2) {
        const back: number = current - (viewTop - top) - Metrics.s2;
        this.scroller.scrollTo({
          xOffset: 0,
          yOffset: back > 0 ? back : 0,
          animation: { duration: 120 },
        });
      } else if (bottom > viewBottom - Metrics.s2) {
        this.scroller.scrollTo({
          xOffset: 0,
          yOffset: current + (bottom - viewBottom) + Metrics.s2,
          animation: { duration: 120 },
        });
      }
    } catch (e) {
      // 抓不到矩形（刚渲染、已滚出树）：这一下不滚，选中本身还是对的
    }
  }

  /** 清单上的按键：Esc 清搜索，↑ / ↓ 选行，回车打开 */
  private onListKey(event: KeyEvent): boolean {
    if (isEscape(event)) {
      if (this.query !== '') {
        this.query = '';
        return true;
      }
      return false;
    }
    if (this.searchFocused) {
      // 焦点在搜索框里：↑ / ↓ / Enter 归输入框（光标移动、提交）
      return false;
    }
    if (isUp(event)) {
      this.moveSelection(-1);
      return true;
    }
    if (isDown(event)) {
      this.moveSelection(1);
      return true;
    }
    if (isEnter(event) && this.selectedId !== '') {
      this.openSelected();
      return true;
    }
    return false;
  }

  /** 窄屏点开搜索：把焦点交给输入框（下一拍，等框渲染出来） */
  private focusSearch(): void {
    setTimeout(() => {
      try {
        this.getUIContext().getFocusController().requestFocus(SEARCH_ID);
      } catch (e) {
        // 拿不到焦点就只展开，用户自己点一下输入框
      }
    }, 30);
  }

  /** 这一行在清单里算哪一档：看过的那条跑完 / 出错按空闲算（离组，落到工作区 /「任务」里） */
  private shownState(row: SessionSummary): string {
    if ((row.state === 'done' || row.state === 'failed') && this.viewed.includes(row.id)) {
      return STATE_IDLE;
    }
    return row.state;
  }

  private capFor(id: string): number {
    if (this.small) {
      if (id === 'waiting') {
        return 3;
      }
      return 2;
    }
    return id === 'waiting' ? 4 : 3;
  }

  /** 四个注意力组（空组不画） */
  private groupViews(): GroupView[] {
    const all: SessionSummary[] = this.sessions;
    const list: GroupView[] = [];
    for (let i = 0; i < GROUP_ORDER.length; i++) {
      const id: string = GROUP_ORDER[i];
      const rows: SessionSummary[] = all
        .filter((row: SessionSummary) => this.shownState(row) === id)
        .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
      if (rows.length > 0) {
        list.push({ id: id, rows: rows, cap: this.capFor(id), key: this.groupKeyOf(id, rows) });
      }
    }
    return list;
  }

  /**
   * 键的哈希（FNV 风格的小整数哈希，只用来区分内容，不做安全用途）。
   * 拼进 ForEach 的键里，让「同一批组件换了内容」时键也跟着变。
   */
  private mixKey(seed: number, text: string): number {
    let hash: number = seed;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) % 1000000007;
    }
    return hash;
  }

  /**
   * 组容器的键：带上这一组当前**数据**的状态摘要（id + 归类）与条数。
   *
   * 为什么不用 `viewed` 数组直接拼键：每打开一条会话它都会变，整页白重绘。
   * 为什么必须比「组 id」更细：ArkUI 的 ForEach 只按键对子节点做复用/移动，
   * 会话从「跑完没看」落到工作区任务后，两处的行键都是 `row.id`，复用会把旧节点搬到新段里，
   * 出现「同一行同时出现在两段」「新跑完的行不显示但计入工作区计数」这类残留
   * （验收复现：重启即自愈，host 侧 id 不重复）。这里让组内容一变整组重建，从根上断开复用。
   */
  private groupKeyOf(id: string, rows: SessionSummary[]): string {
    let hash: number = 7;
    for (let i = 0; i < rows.length; i += 1) {
      const row: SessionSummary = rows[i];
      hash = this.mixKey(hash, row.id + ':' + this.shownState(row));
    }
    return 'group|' + id + '|' + rows.length.toString() + '|' + hash.toString(16);
  }

  /** 工作区块的容器键：同上（块内「另有 N 件」与任务行都按它重算） */
  private workspaceKeyOf(id: string, sessions: SessionSummary[]): string {
    let hash: number = 7;
    for (let i = 0; i < sessions.length; i += 1) {
      const row: SessionSummary = sessions[i];
      hash = this.mixKey(hash, row.id + ':' + this.shownState(row));
    }
    return 'wsbox|' + id + '|' + sessions.length.toString() + '|' + hash.toString(16);
  }

  private visibleRows(group: GroupView): SessionSummary[] {
    if (this.expandedGroups.includes(group.id)) {
      return group.rows;
    }
    return group.rows.slice(0, group.cap);
  }

  private toggleGroup(id: string): void {
    if (this.expandedGroups.includes(id)) {
      this.expandedGroups = this.expandedGroups.filter((value: string) => value !== id);
    } else {
      this.expandedGroups = this.expandedGroups.concat([id]);
    }
  }

  /** 工作区：按最近活动排；名字取这一组里第一个看到的（null = 工作区没了，用 id 兜底） */
  private workspaces(): WorkspaceView[] {
    const all: SessionSummary[] = this.sessions;
    const result: WorkspaceView[] = [];
    for (let i = 0; i < all.length; i++) {
      const row: SessionSummary = all[i];
      if (row.workspaceId === null) {
        continue;
      }
      let found: boolean = false;
      for (let j = 0; j < result.length; j++) {
        if (result[j].id === row.workspaceId) {
          result[j].sessions.push(row);
          result[j].latest = Math.max(result[j].latest, row.updatedAt);
          found = true;
          break;
        }
      }
      if (!found) {
        const name: string = row.workspaceName !== null ? row.workspaceName : row.workspaceId;
        result.push({ id: row.workspaceId, name: name, latest: row.updatedAt, sessions: [row], key: '' });
      }
    }
    result.sort((a: WorkspaceView, b: WorkspaceView) => b.latest - a.latest);
    // 成员收齐后再算键（分组过程中数组还在长）
    for (let i = 0; i < result.length; i += 1) {
      result[i].key = this.workspaceKeyOf(result[i].id, result[i].sessions);
    }
    return result;
  }

  /** 不属于任何工作区的任务 */
  private loose(): SessionSummary[] {
    return this.sessions
      .filter((row: SessionSummary) => row.workspaceId === null)
      .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
  }

  private isWorkspaceOpen(id: string): boolean {
    return this.openWorkspaces.includes(id);
  }

  private toggleWorkspace(id: string): void {
    if (this.openWorkspaces.includes(id)) {
      this.openWorkspaces = this.openWorkspaces.filter((value: string) => value !== id);
    } else {
      this.openWorkspaces = this.openWorkspaces.concat([id]);
    }
  }

  /** 顶上已经露过的（数成「另有 N 件在上面」） */
  private aboveCount(sessions: SessionSummary[]): number {
    return sessions.filter((row: SessionSummary) => this.shownState(row) !== STATE_IDLE).length;
  }

  /** 空闲任务，按最近活动排，露 pages 页 */
  private taskRows(sessions: SessionSummary[]): SessionSummary[] {
    const idle: SessionSummary[] = sessions
      .filter((row: SessionSummary) => this.shownState(row) === STATE_IDLE)
      .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
    return idle.slice(0, TASK_PAGE * this.pages);
  }

  private olderCount(sessions: SessionSummary[]): number {
    const idle: number = sessions.filter((row: SessionSummary) => this.shownState(row) === STATE_IDLE).length;
    return idle - this.taskRows(sessions).length;
  }

  /** 标题为空（只发附件、首轮没有文字）时给一个可读名字，不留空白行 */
  private titleOf(row: SessionSummary): string {
    return row.title.trim() === '' ? Copy.exportUntitled : row.title;
  }

  /** 未读：本地记录说这条的改动晚于读到的地方（在跑的已在 Controller 侧排除） */
  private isUnread(row: SessionSummary): boolean {
    return this.unread.includes(row.id);
  }

  /** 读屏用：标题 + 状态词 + 未读（视觉上只是一枚小圆点） */
  private a11yOf(row: SessionSummary): string {
    const state: string = this.shownState(row);
    let text: string = state === STATE_IDLE ? this.titleOf(row) : `${this.titleOf(row)}，${Copy.stateWord(state)}`;
    if (this.isUnread(row)) {
      text = `${text}，${Copy.unread}`;
    }
    return text;
  }

  private pieOf(row: SessionSummary): string {
    const state: string = this.shownState(row);
    return state === STATE_IDLE ? '' : state;
  }

  private scanPaused(): boolean {
    return isStale(this.linkKind);
  }

  /** 行内二级文字：`工作区 · agent 最近一句`（null 都当空串） */
  private workspaceOf(row: SessionSummary): string {
    return row.workspaceName === null ? '' : row.workspaceName;
  }

  private lineOf(row: SessionSummary): string {
    return row.lastLine === null ? '' : row.lastLine;
  }

  /** 行尾写不写「多久前」：在跑的子会话只写个数；在跑 / 等你不写时间 */
  private showsTime(row: SessionSummary): boolean {
    const state: string = this.shownState(row);
    return state !== STATE_RUNNING && state !== STATE_WAITING;
  }

  /**
   * 搜索条：平板常驻，手机折叠成一颗放大镜（点开才展开、并把焦点交给输入框）。
   * 尾部那颗 x 一个位置两种意思：有字时清字，没字时收起（只在窄屏展开时有它）。
   */
  @Builder
  searchStrip() {
    Row({ space: Metrics.s2 }) {
      if (this.wide || this.searchOpen) {
        Row({ space: Metrics.s2 }) {
          Icon({ name: 'search', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
          TextInput({ text: this.query, placeholder: Copy.searchPlaceholder })
            .id(SEARCH_ID)
            .fontSize(Metrics.fontSizeBase)
            .fontColor(paletteOf(this.dark).textPrimary)
            .placeholderColor(paletteOf(this.dark).textTertiary)
            .backgroundColor(Color.Transparent)
            .border({ width: 0 })
            .padding({ left: 0, right: 0 })
            .layoutWeight(1)
            .constraintSize({ minHeight: TOUCH })
            .onChange((value: string) => {
              this.query = value;
            })
            .onSubmit(() => {
              this.openFirstResult();
            })
            .onFocus(() => {
              this.searchFocused = true;
            })
            .onBlur(() => {
              this.searchFocused = false;
            })
          if (this.query !== '' || !this.wide) {
            Row() {
              Icon({ name: 'x', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
            }
            // 触控目标按 44 算（图标只有 16，但点到就算）
            .width(TOUCH)
            .height(TOUCH)
            .justifyContent(FlexAlign.Center)
            .borderRadius(Metrics.radiusPill)
            .onClick(() => {
              if (this.query !== '') {
                this.query = '';
              } else {
                this.searchOpen = false;
              }
            })
            .accessibilityText(this.query !== '' ? Copy.searchClear : Copy.searchClose)
          }
        }
        .layoutWeight(1)
        .constraintSize({ minHeight: TOUCH })
        .padding({ left: Metrics.s3, right: Metrics.s2 })
        .backgroundColor(paletteOf(this.dark).bgMuted)
        .borderRadius(Metrics.radiusXl)
        .alignItems(VerticalAlign.Center)
      } else {
        Row() {
          Icon({ name: 'search', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.searchOpen = true;
          this.focusSearch();
        })
        .accessibilityText(Copy.search)
      }
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
    .justifyContent(this.wide || this.searchOpen ? FlexAlign.Start : FlexAlign.End)
  }

  /** 一行：饼 · 标题 /「工作区 · 那一句」· 行尾 */
  @Builder
  rowItem(row: SessionSummary) {
    Row() {
      Row() {
        if (this.pieOf(row) !== '') {
          StatusPie({
            state: this.pieOf(row),
            stale: this.scanPaused(),
            dark: this.dark,
            label: Copy.stateWord(row.state),
          })
        }
      }
      .width(Metrics.iconBase).justifyContent(FlexAlign.Center).alignItems(VerticalAlign.Center)
      .justifyContent(FlexAlign.Start)

      Column() {
        Row({ space: Metrics.s1_5 }) {
          // 未读：标题前一枚 6vp 中性点（行首记号，不占行尾血线；颜色是第二信号，读屏另有文字）
          if (this.isUnread(row)) {
            Circle({ width: 6, height: 6 })
              .fill(paletteOf(this.dark).textTertiary)
          }
          Text(this.titleOf(row))
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontWeight(Metrics.weightMedium)
            .fontColor(paletteOf(this.dark).textPrimary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        if (this.workspaceOf(row) !== '' || this.lineOf(row) !== '') {
          Text() {
            if (this.workspaceOf(row) !== '') {
              Span(`${this.workspaceOf(row)}${this.lineOf(row) !== '' ? ' · ' : ''}`)
                .fontColor(paletteOf(this.dark).textTertiary)
            }
            Span(this.lineOf(row))
              .fontColor(paletteOf(this.dark).textSecondary)
          }
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .textAlign(TextAlign.Start)
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      .justifyContent(FlexAlign.Center)

      // 行尾：在跑的子会话只写个数；在跑 / 等你不写时间；其余写多久前
      if (row.childrenRunning > 0) {
        Row({ space: Metrics.s0_5 }) {
          Icon({ name: 'bot', side: Metrics.iconBase, color: paletteOf(this.dark).textTertiary })
          Text(String(row.childrenRunning))
            .fontFamily(MONO)
            .fontSize(Metrics.fontSizeXs)
            .fontColor(paletteOf(this.dark).textTertiary)
        }
        .accessibilityText(Copy.subRunning(row.childrenRunning))
      } else if (this.showsTime(row)) {
        Text(ageLabel(row.updatedAt, this.now()))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH + Metrics.s3 })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
    .id(`${ROW_ID_PREFIX}${row.id}`)
    // 选中行（键盘 ↑↓ / 点过的那一条）只铺一层悬停底色，不加框、不占位
    .backgroundColor(this.selectedId === row.id ? paletteOf(this.dark).bgHover : Color.Transparent)
    .onClick(() => {
      this.selectedId = row.id;
      this.onOpenSession(row.id);
    })
    .accessibilityText(this.a11yOf(row))
  }

  /** 简单一行（工作区里的空闲任务、更早的 N 条） */
  @Builder
  plainRow(row: SessionSummary) {
    Row() {
      Row() {
        Text('')
      }
      .width(Metrics.iconBase).justifyContent(FlexAlign.Center).alignItems(VerticalAlign.Center)
      Column() {
        Row({ space: Metrics.s1_5 }) {
          if (this.isUnread(row)) {
            Circle({ width: 6, height: 6 })
              .fill(paletteOf(this.dark).textTertiary)
          }
          Text(this.titleOf(row))
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontColor(paletteOf(this.dark).textPrimary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      Text(ageLabel(row.updatedAt, this.now()))
        .fontFamily(MONO)
        .fontSize(Metrics.fontSizeXs)
        .fontColor(paletteOf(this.dark).textTertiary)
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
    .id(`${ROW_ID_PREFIX}${row.id}`)
    .backgroundColor(this.selectedId === row.id ? paletteOf(this.dark).bgHover : Color.Transparent)
    .onClick(() => {
      this.selectedId = row.id;
      this.onOpenSession(row.id);
    })
    .accessibilityText(this.a11yOf(row))
  }

  /** 组名 / 段名 */
  @Builder
  sectionHead(label: string) {
    Text(label)
      .fontSize(Metrics.fontSizeSm)
      .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
      .fontWeight(Metrics.weightSemibold)
      .fontColor(paletteOf(this.dark).textSecondary)
      .width('100%')
      .textAlign(TextAlign.Start)
      .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s4, bottom: Metrics.s1 })
  }

  /** 「还有 N 件」/「收起」/「另有 N 件在上面」/「更早的 N 条」 */
  @Builder
  foldRow(icon: string, label: string, onTap: () => void) {
    Row({ space: Metrics.s2 }) {
      Row() {
        Icon({ name: icon, side: Metrics.iconInline, color: paletteOf(this.dark).textTertiary })
      }
      .width(Metrics.iconBase).justifyContent(FlexAlign.Center).alignItems(VerticalAlign.Center)
      .justifyContent(FlexAlign.Start)
      Text(label)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textSecondary)
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s4 })
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      onTap();
    })
    .accessibilityText(label)
  }

  /** 刷新结果的一行轻提示（断线 / 失败 / 刚刷过） */
  @Builder
  refreshHintRow() {
    Row({ space: Metrics.s2 }) {
      Icon({
        name: this.linkKind === 'open' ? 'triangle-alert' : 'wifi-off',
        side: Metrics.iconSm,
        color: paletteOf(this.dark).textTertiary,
      })
      Text(this.refreshHint)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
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
        this.refreshHint = '';
      })
      .accessibilityText(Copy.dismiss)
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
  }

  /** 新建任务入口：lucide plus + 主墨文字（只在电脑支持 `sessions.start` 时出现） */
  @Builder
  newTaskRow() {
    Row({ space: Metrics.s2 }) {
      Row() {
        Icon({ name: 'plus', side: Metrics.iconBase, color: paletteOf(this.dark).textSecondary })
      }
      .width(Metrics.iconBase).justifyContent(FlexAlign.Start).alignItems(VerticalAlign.Center)
      Text(Copy.newTask)
        .fontSize(Metrics.fontSizeBase)
        .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
        .fontWeight(Metrics.weightMedium)
        .fontColor(paletteOf(this.dark).textPrimary)
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      this.onNewTask();
    })
    .accessibilityText(Copy.newTask)
  }

  /** 新建任务超时（电脑建了、清单还没推到）：回清单后留一句，可收起 */
  @Builder
  newTaskPendingRow() {
    Row({ space: Metrics.s2 }) {
      Icon({ name: 'clock', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
      Text(this.newTaskPending)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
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
        this.onDismissNewTaskPending();
      })
      .accessibilityText(Copy.dismiss)
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
  }

  build() {
    Column() {
      HostBar({
        dark: this.dark,
        hostName: this.hostName,
        linkKind: this.linkKind,
        address: this.address,
        lastSyncAt: this.lastSyncAt,
        onRetry: () => {
          this.onRetry();
        },
        onOpenSettings: () => {
          this.onOpenSettings();
        },
      })

      this.searchStrip()

      if (this.refreshHint !== '') {
        this.refreshHintRow()
      }

      Refresh({ refreshing: $$this.refreshing }) {
        Scroll(this.scroller) {
          Column() {
            // 新建任务的超时提示（一行；清单刷新过或点 x 收起）
            if (this.newTaskPending !== '') {
              this.newTaskPendingRow()
            }

            // 新建任务入口（能力位 `sessions.start`；本地搜索时收起，不抢结果）
            if (this.canStartTask && !this.searching()) {
              this.newTaskRow()
            }

            // 全局搜索常驻入口：不要求先有本地查询词，空输入也能进去
            if (this.canSearchAll && !this.searching()) {
              this.foldRow('search', Copy.searchAllEntry, () => {
                this.onSearchAll('');
              })
            }

            // 回前台的补报：离开期间跑完 / 出错 / 等你各有几件（一句汇总，不逐条）
          if (this.recap !== '') {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: this.recap,
                icon: 'clock',
                iconSize: Metrics.iconSm,
                exitLabel: Copy.dismiss,
                onExit: () => {
                  this.onDismissRecap();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s1 })
          }

          // 电脑把这台手机忘了：清单上面一条红字 +「重新配对」
          if (this.linkKind === 'rejected') {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: Copy.rejected,
                hint: Copy.rejectedHint,
                tone: 'danger',
                icon: 'triangle-alert',
                iconSize: Metrics.iconBase,
                exitLabel: Copy.rePair,
                onExit: () => {
                  this.onRePair();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          }

          if (this.listState === 'loading' && this.sessions.length === 0) {
            Column() {
              PanelEmpty({ dark: this.dark, text: Copy.listLoading, busy: true })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else if (this.listState === 'failed' && this.sessions.length === 0) {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: Copy.listFailed,
                tone: 'danger',
                icon: 'triangle-alert',
                iconSize: Metrics.iconBase,
                exitLabel: Copy.retry,
                onExit: () => {
                  this.onRetry();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else if (this.sessions.length === 0) {
            Column() {
              PanelEmpty({ dark: this.dark, text: Copy.listEmpty, hint: Copy.listEmptyHint, icon: 'list' })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else if (this.searching()) {
            // 搜索：四组 / 工作区都收起，只画命中的（按最近活动排）
            if (this.results().length === 0) {
              Column() {
                PanelEmpty({ dark: this.dark, text: Copy.listNoMatch, icon: 'search' })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
            } else {
              ForEach(this.results(), (row: SessionSummary) => {
                this.rowItem(row)
              }, (row: SessionSummary) => 'search|' + row.id)
            }
            // 本地只比标题 / 最后一句 / 工作区名；全局搜索入口不卡字数（空输入也进）
            if (this.canSearchAll) {
              this.foldRow('search', Copy.searchAll(this.query.trim()), () => {
                this.onSearchAll(this.query.trim());
              })
            }
          } else {
            // 四组
            ForEach(this.groupViews(), (group: GroupView) => {
              Column() {
                this.sectionHead(Copy.groupLabel(group.id))
                ForEach(this.visibleRows(group), (row: SessionSummary) => {
                  this.rowItem(row)
                }, (row: SessionSummary) => 'group|' + group.id + '|' + row.id)
                if (group.rows.length > group.cap) {
                  this.foldRow(
                    this.expandedGroups.includes(group.id) ? 'chevron-up' : 'chevron-down',
                    this.expandedGroups.includes(group.id) ? Copy.less : Copy.more(group.rows.length - group.cap),
                    () => {
                      this.toggleGroup(group.id);
                    },
                  )
                }
              }
              .width('100%')
            }, (group: GroupView) => group.key)

            // 工作区（默认收起）
            if (this.workspaces().length > 0) {
              Column() {
                this.sectionHead(Copy.workspaces)
                ForEach(this.workspaces(), (ws: WorkspaceView) => {
                  Column() {
                    Row({ space: Metrics.s2 }) {
                      Row() {
                        Icon({
                          name: this.isWorkspaceOpen(ws.id) ? 'folder-open' : 'folder',
                          side: Metrics.iconBase,
                          color: paletteOf(this.dark).textTertiary,
                        })
                      }
                      .width(Metrics.iconBase).justifyContent(FlexAlign.Center).alignItems(VerticalAlign.Center)
                      .justifyContent(FlexAlign.Start)
                      Text(ws.name)
                        .fontSize(Metrics.fontSizeBase)
                        .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                        .fontWeight(Metrics.weightSemibold)
                        .fontColor(paletteOf(this.dark).textPrimary)
                        .layoutWeight(1)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .textAlign(TextAlign.Start)
                    }
                    .width('100%')
                    .constraintSize({ minHeight: TOUCH + Metrics.s1 })
                    .padding({ left: Metrics.s4, right: Metrics.s4 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      this.toggleWorkspace(ws.id);
                    })

                    if (this.isWorkspaceOpen(ws.id)) {
                      if (this.aboveCount(ws.sessions) > 0) {
                        this.foldRow('chevron-up', Copy.above(this.aboveCount(ws.sessions)), () => {
                        })
                      }
                      ForEach(this.taskRows(ws.sessions), (row: SessionSummary) => {
                        this.plainRow(row)
                      }, (row: SessionSummary) => 'wsrow|' + ws.id + '|' + row.id)
                      if (this.olderCount(ws.sessions) > 0) {
                        this.foldRow('clock', Copy.older(this.olderCount(ws.sessions)), () => {
                          this.pages = this.pages + 1;
                        })
                      }
                    }
                  }
                  .width('100%')
                }, (ws: WorkspaceView) => ws.key)
              }
              .width('100%')
            }

            // 「任务」组：与工作区并列
            if (this.loose().length > 0) {
              Column() {
                this.sectionHead(Copy.tasks)
                if (this.aboveCount(this.loose()) > 0) {
                  this.foldRow('chevron-up', Copy.above(this.aboveCount(this.loose())), () => {
                  })
                }
                ForEach(this.taskRows(this.loose()), (row: SessionSummary) => {
                  this.plainRow(row)
                }, (row: SessionSummary) => 'task|' + row.id)
                if (this.olderCount(this.loose()) > 0) {
                  this.foldRow('clock', Copy.older(this.olderCount(this.loose())), () => {
                    this.pages = this.pages + 1;
                  })
                }
              }
              .width('100%')
            }

            // 清单被截断（电脑上的任务比这份多）
            if (this.truncated) {
              Column() {
                PanelEmpty({ dark: this.dark, text: Copy.olderOnHost, icon: 'clock', iconSize: Metrics.iconSm })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
            }
          }

          // 通知没开：清单底部一句安静提示 + 「开启通知」（不新增卡片、不新增色）
          if (this.notifyBlocked && !this.searching()) {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: Copy.notifyOff,
                icon: 'bell-off',
                iconSize: Metrics.iconSm,
                exitLabel: Copy.notifyEnable,
                onExit: () => {
                  this.onEnableNotify();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
      .id(SCROLL_ID)
      .width('100%')
      .height('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
      }
      .layoutWeight(1)
      .width('100%')
      .onRefreshing(() => {
        this.pullRefresh();
      })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
    // 清单页的键盘：↑ / ↓ / 回车 / Esc。自身可获焦（首帧拿默认焦点，键盘一上来就能用），
    // 点过搜索框 / 输入框后敲键盘也还是从获焦的组件往上冒泡到这里
    .focusable(true)
    .defaultFocus(true)
    .onKeyEvent((event: KeyEvent): boolean => this.onListKey(event))
  }
}
