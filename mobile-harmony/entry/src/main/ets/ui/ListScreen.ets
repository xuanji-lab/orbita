/**
 * 任务清单（照安卓端 `ui/ListScreen.tsx` / 设计稿 android-list-*）：壳上的主机条，下面是四组
 * （等你 / 在跑 / 跑完没看 / 出错），再下面是「工作区」（默认收起）与并列的「任务」组。
 * 行不套框、不加分隔线；组名、记号、饼在同一条左缘上（x = 16），行尾钉在右内边距。断线时所有饼退灰。
 *
 * 组上限：等你 4 / 在跑 3 / 跑完没看 3 / 出错 3；屏高 < 800 收紧成 3 / 2 / 2 / 2。
 * 超出的折成一行「还有 N 件」，点了就地展开（不换页）。
 *
 * 底部的「开发」抽屉不是设计稿的一部分：四屏的加载 / 出错 / 空 / 满载 / 断线 / 深色这些状态
 * 没有真协议时在真机上没法触发，留着这几颗键才能在装机验的时候逐条看过去。接上协议后删掉。
 */
import { display } from '@kit.ArkUI';
import { Fixture, SessionState, SessionSummary } from '../model/Fixture';
import { Copy } from '../model/Copy';
import { ageLabel } from '../model/Time';
import { Metrics, Palette, paletteOf, TOUCH, lineHeight, MONO } from '../theme/Tokens';
import { HostBar, isStale } from './HostBar';
import { PanelEmpty } from './PanelEmpty';
import { StatusPie } from './StatusPie';

/** 注意力组：id 就是会话状态；cap 是首屏最多露几条 */
interface GroupView {
  id: string;
  rows: SessionSummary[];
  cap: number;
}

/** 工作区：按最近一次活动排（不按名字） */
interface WorkspaceView {
  id: string;
  name: string;
  latest: number;
  sessions: SessionSummary[];
}

const GROUP_ORDER: string[] = ['waiting', 'running', 'done', 'failed'];
const SMALL_SCREEN_HEIGHT: number = 800;
/** 工作区展开后、「任务」组一页露几条空闲任务 */
const TASK_PAGE: number = 6;

@Component
export struct ListScreen {
  @Prop dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  /** typical | dense | empty | loading | failed */
  @Prop scene: string = 'typical';
  @Prop hostName: string = Fixture.hostName;
  @Prop address: string = Fixture.address;
  @Prop lastSyncAt: number = 0;
  onOpenSession: (id: string) => void = () => {
  };
  onRetry: () => void = () => {
  };
  onToggleDark: () => void = () => {
  };
  onCycleScene: () => void = () => {
  };
  onCycleLink: () => void = () => {
  };
  onProbe: () => void = () => {
  };

  /** 展开过的注意力组 id */
  @State expandedGroups: string[] = [];
  /** 展开过的工作区 id */
  @State openWorkspaces: string[] = [];
  /** 工作区 / 任务组翻了几页（共用一档，够看） */
  @State pages: number = 1;
  /** 屏高是否 < 800（小屏收紧组上限） */
  @State small: boolean = false;
  /** 底部「开发」抽屉 */
  @State devOpen: boolean = false;

  aboutToAppear(): void {
    // 屏高按 vp 算：display 给的是 px，除以密度就是 vp（不用已废弃的 px2vp）
    try {
      const d: display.Display = display.getDefaultDisplaySync();
      this.small = d.height / d.densityPixels < SMALL_SCREEN_HEIGHT;
    } catch (e) {
      this.small = false;
    }
  }

  private now(): number {
    return Date.now();
  }

  private sessions(): SessionSummary[] {
    const now: number = this.now();
    if (this.scene === 'empty') {
      return Fixture.empty();
    }
    if (this.scene === 'dense') {
      return Fixture.dense(now);
    }
    return Fixture.typical(now);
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
    const all: SessionSummary[] = this.sessions();
    const list: GroupView[] = [];
    for (let i = 0; i < GROUP_ORDER.length; i++) {
      const id: string = GROUP_ORDER[i];
      const rows: SessionSummary[] = all
        .filter((row: SessionSummary) => row.state === id)
        .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
      if (rows.length > 0) {
        list.push({ id: id, rows: rows, cap: this.capFor(id) });
      }
    }
    return list;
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

  /** 工作区：按最近活动排；名字取这一组里第一个看到的（空串 = 工作区没了，用 id 兜底） */
  private workspaces(): WorkspaceView[] {
    const all: SessionSummary[] = this.sessions();
    const result: WorkspaceView[] = [];
    for (let i = 0; i < all.length; i++) {
      const row: SessionSummary = all[i];
      if (row.workspaceId === '') {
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
        const name: string = row.workspaceName !== '' ? row.workspaceName : row.workspaceId;
        result.push({ id: row.workspaceId, name: name, latest: row.updatedAt, sessions: [row] });
      }
    }
    result.sort((a: WorkspaceView, b: WorkspaceView) => b.latest - a.latest);
    return result;
  }

  /** 不属于任何工作区的任务 */
  private loose(): SessionSummary[] {
    return this.sessions()
      .filter((row: SessionSummary) => row.workspaceId === '')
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
    return sessions.filter((row: SessionSummary) => row.state !== SessionState.Idle).length;
  }

  /** 空闲任务，按最近活动排，露 pages 页 */
  private taskRows(sessions: SessionSummary[]): SessionSummary[] {
    const idle: SessionSummary[] = sessions
      .filter((row: SessionSummary) => row.state === SessionState.Idle)
      .sort((a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt);
    return idle.slice(0, TASK_PAGE * this.pages);
  }

  private olderCount(sessions: SessionSummary[]): number {
    const idle: number = sessions.filter((row: SessionSummary) => row.state === SessionState.Idle).length;
    return idle - this.taskRows(sessions).length;
  }

  private pieOf(row: SessionSummary): string {
    return row.state === SessionState.Idle ? '' : row.state;
  }

  private scanPaused(): boolean {
    return isStale(this.linkKind);
  }

  private sceneName(): string {
    if (this.scene === 'dense') {
      return '满载';
    }
    if (this.scene === 'empty') {
      return '空';
    }
    if (this.scene === 'loading') {
      return '加载中';
    }
    if (this.scene === 'failed') {
      return '读失败';
    }
    return '典型';
  }

  private linkName(): string {
    if (this.linkKind === 'connecting') {
      return '正在重连';
    }
    if (this.linkKind === 'waiting') {
      return '等重试';
    }
    if (this.linkKind === 'stopped') {
      return '电脑没开';
    }
    if (this.linkKind === 'rejected') {
      return '被电脑忘掉';
    }
    return '在线';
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
      .width(Metrics.s5)
      .justifyContent(FlexAlign.Start)

      Column() {
        Text(row.title)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontWeight(Metrics.weightMedium)
          .fontColor(paletteOf(this.dark).textPrimary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .textAlign(TextAlign.Start)
        if (row.workspaceName !== '' || row.lastLine !== '') {
          Text() {
            if (row.workspaceName !== '') {
              Span(`${row.workspaceName}${row.lastLine !== '' ? ' · ' : ''}`)
                .fontColor(paletteOf(this.dark).textTertiary)
            }
            Span(row.lastLine)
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
          Text('◇')
            .fontSize(Metrics.fontSizeXs)
            .fontColor(paletteOf(this.dark).textTertiary)
          Text(String(row.childrenRunning))
            .fontFamily(MONO)
            .fontSize(Metrics.fontSizeXs)
            .fontColor(paletteOf(this.dark).textTertiary)
        }
        .accessibilityText(Copy.subRunning(row.childrenRunning))
      } else if (row.state !== SessionState.Running && row.state !== SessionState.Waiting) {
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
    .onClick(() => {
      this.onOpenSession(row.id);
    })
    .accessibilityText(row.state === SessionState.Idle ? row.title : `${row.title}，${Copy.stateWord(row.state)}`)
  }

  /** 简单一行（工作区里的空闲任务、更早的 N 条） */
  @Builder
  plainRow(row: SessionSummary) {
    Row() {
      Row() {
        Text('')
      }
      .width(Metrics.s5)
      Column() {
        Text(row.title)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontColor(paletteOf(this.dark).textPrimary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .textAlign(TextAlign.Start)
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
    .onClick(() => {
      this.onOpenSession(row.id);
    })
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
  foldRow(glyph: string, label: string, onTap: () => void) {
    Row({ space: Metrics.s2 }) {
      Row() {
        Text(glyph)
          .fontSize(Metrics.fontSizeSm)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
      .width(Metrics.s5)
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

  /** 底部「开发」抽屉：真机上逐条看状态用 */
  @Builder
  devStrip() {
    Column({ space: Metrics.s2 }) {
      Row({ space: Metrics.s1_5 }) {
        Text(this.devOpen ? '▾' : '▸')
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
        Text('开发（真机验证用）')
          .fontSize(Metrics.fontSizeXs)
          .fontColor(paletteOf(this.dark).textTertiary)
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH })
      .onClick(() => {
        this.devOpen = !this.devOpen;
      })

      if (this.devOpen) {
        Column({ space: Metrics.s1 }) {
          Row({ space: Metrics.s4 }) {
            Text(`数据：${this.sceneName()}`)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textSecondary)
              .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textSecondary })
              .constraintSize({ minHeight: TOUCH })
              .onClick(() => {
                this.onCycleScene();
              })
            Text(`链接：${this.linkName()}`)
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textSecondary)
              .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textSecondary })
              .constraintSize({ minHeight: TOUCH })
              .onClick(() => {
                this.onCycleLink();
              })
          }
          .width('100%')
          .justifyContent(FlexAlign.Start)

          Row({ space: Metrics.s4 }) {
            Text(this.dark ? '主题：玄' : '主题：浅色')
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textSecondary)
              .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textSecondary })
              .constraintSize({ minHeight: TOUCH })
              .onClick(() => {
                this.onToggleDark();
              })
            Text('协议探针')
              .fontSize(Metrics.fontSizeXs)
              .fontColor(paletteOf(this.dark).textSecondary)
              .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textSecondary })
              .constraintSize({ minHeight: TOUCH })
              .onClick(() => {
                this.onProbe();
              })
          }
          .width('100%')
          .justifyContent(FlexAlign.Start)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
      }
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s6, bottom: Metrics.s8 })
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
      })

      Scroll() {
        Column() {
          // 电脑把这台手机忘了：清单上面一条红字 +「重新配对」
          if (this.linkKind === 'rejected') {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: Copy.rejected,
                hint: Copy.rejectedHint,
                tone: 'danger',
                glyph: '△',
                exitLabel: Copy.rePair,
                onExit: () => {
                  this.onRetry();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          }

          if (this.scene === 'loading') {
            Column() {
              PanelEmpty({ dark: this.dark, text: Copy.listLoading, busy: true })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else if (this.scene === 'failed') {
            Column() {
              PanelEmpty({
                dark: this.dark,
                text: Copy.listFailed,
                tone: 'danger',
                glyph: '△',
                exitLabel: Copy.retry,
                onExit: () => {
                  this.onRetry();
                },
              })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else if (this.sessions().length === 0) {
            Column() {
              PanelEmpty({ dark: this.dark, text: Copy.listEmpty, hint: Copy.listEmptyHint, glyph: '▤' })
            }
            .width('100%')
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
          } else {
            // 四组
            ForEach(this.groupViews(), (group: GroupView) => {
              Column() {
                this.sectionHead(Copy.groupLabel(group.id))
                ForEach(this.visibleRows(group), (row: SessionSummary) => {
                  this.rowItem(row)
                }, (row: SessionSummary) => row.id)
                if (group.rows.length > group.cap) {
                  this.foldRow(
                    this.expandedGroups.includes(group.id) ? '▴' : '▾',
                    this.expandedGroups.includes(group.id) ? Copy.less : Copy.more(group.rows.length - group.cap),
                    () => {
                      this.toggleGroup(group.id);
                    },
                  )
                }
              }
              .width('100%')
            }, (group: GroupView) => group.id)

            // 工作区（默认收起）
            if (this.workspaces().length > 0) {
              Column() {
                this.sectionHead(Copy.workspaces)
                ForEach(this.workspaces(), (ws: WorkspaceView) => {
                  Column() {
                    Row({ space: Metrics.s2 }) {
                      Row() {
                        Text(this.isWorkspaceOpen(ws.id) ? '▾▤' : '▸▤')
                          .fontSize(Metrics.fontSizeSm)
                          .fontColor(paletteOf(this.dark).textTertiary)
                      }
                      .width(Metrics.s5 + Metrics.s2)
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
                        this.foldRow('▴', Copy.above(this.aboveCount(ws.sessions)), () => {
                        })
                      }
                      ForEach(this.taskRows(ws.sessions), (row: SessionSummary) => {
                        this.plainRow(row)
                      }, (row: SessionSummary) => row.id)
                      if (this.olderCount(ws.sessions) > 0) {
                        this.foldRow('◷', Copy.older(this.olderCount(ws.sessions)), () => {
                          this.pages = this.pages + 1;
                        })
                      }
                    }
                  }
                  .width('100%')
                }, (ws: WorkspaceView) => ws.id)
              }
              .width('100%')
            }

            // 「任务」组：与工作区并列
            if (this.loose().length > 0) {
              Column() {
                this.sectionHead(Copy.tasks)
                if (this.aboveCount(this.loose()) > 0) {
                  this.foldRow('▴', Copy.above(this.aboveCount(this.loose())), () => {
                  })
                }
                ForEach(this.taskRows(this.loose()), (row: SessionSummary) => {
                  this.plainRow(row)
                }, (row: SessionSummary) => row.id)
                if (this.olderCount(this.loose()) > 0) {
                  this.foldRow('◷', Copy.older(this.olderCount(this.loose())), () => {
                    this.pages = this.pages + 1;
                  })
                }
              }
              .width('100%')
            }

            if (this.scene === 'dense') {
              Column() {
                PanelEmpty({ dark: this.dark, text: Copy.olderOnHost, glyph: '◷' })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s3 })
            }
          }

          this.devStrip()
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
  }
}
