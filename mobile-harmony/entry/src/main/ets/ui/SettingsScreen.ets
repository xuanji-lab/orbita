/**
 * 设置页（手机 / 平板共用）：从清单主机条右端的齿轮进入，叠在对话页或空态之上。
 *
 * 这一版只放五件事，不做成设置中心（按这一版规划：通知设置与缓存清理只做最小一块）：
 * 1. 电脑：主机名 + 地址（连的是哪台、走哪条路）；
 * 2. 通知：权限状态 + 「开启通知」（系统不再弹时由 `Attend` 打开通知设置页）；
 * 3. 对话缓存：几条会话 / 几条消息 + 清理（只甩内存里的尾部，不动凭据、已读记录、草稿）；
 * 4. 应用版本：`bundleManager` 的真实 `versionName`；拿不到写「未知」，不编；
 * 5. 解除配对：只清这台手机上的配对凭据并回配对页，**不假装已经把电脑端的设备记录撤销了**
 *    （那段记录在电脑的 设置 › 手机 里，得由人在那边撤）。
 *
 * 版式照 design-system 的设置页口径：分节标题不小于行名（`base`→ 这里用 `lg`，窄页单列时标题在行上方），
 * 行名 `base`/500、说明 `sm` 三级墨、行不套框不加分隔线；动作是文字键（主墨 / 危险墨、半粗、下划线，
 * 与 `PanelEmpty` 的出口同一配方），钉在行尾右内缘。不引新色、不引 emoji。
 */
import { Copy, MONO, Metrics, TOUCH, lineHeight, paletteOf } from 'common';
import { Icon } from './Icon';

/** 「已清理」提示留多久（ms） */
const CLEARED_HINT_MS: number = 2000;

@Component
export struct SettingsScreen {
  @Prop dark: boolean = false;
  @Prop hostName: string = '';
  @Prop address: string = '';
  /** open | connecting | waiting | stopped | rejected（与主机条同一口径） */
  @Prop linkKind: string = 'open';
  /** 通知权限查到了没有（没查到 ≠ 没开） */
  @Prop notifyKnown: boolean = false;
  @Prop notifyOn: boolean = false;
  /** 缓存统计：有尾部的会话数 / 尾部的消息条数 */
  @Prop cacheSessions: number = 0;
  @Prop cacheEntries: number = 0;
  /** 真实 `versionName`；'' = 拿不到（界面写「未知」） */
  @Prop appVersion: string = '';
  /** 正文宽上限（vp；0 = 不限）：双栏右栏很宽时居中 */
  @Prop contentMaxWidth: number = 0;
  onBack: () => void = () => {
  };
  /** 开通知：返回查完之后「通知开着吗」（本页据此就地刷新通知行，不等 props 重算） */
  onEnableNotify: () => Promise<boolean> = (): Promise<boolean> => {
    return Promise.resolve(false);
  };
  onClearCache: () => void = () => {
  };
  onUnpair: () => void = () => {
  };

  /** 解除配对的二次确认（行就地换成确认块，不用弹窗） */
  @State confirming: boolean = false;
  /** 刚清完缓存：行尾写「已清理」，两秒后收起 */
  @State cleared: boolean = false;
  private clearedTimer: number = -1;
  /**
   * 本页自己的镜像。`@Prop` 经 NavDestination 的内容闭包传进来，页面留在栈里时不重算
   * （验收 phone-20/21：清完缓存统计还是旧值）；清缓存 / 开通知后由本页就地改镜像。
   */
  @State notifyKnownLocal: boolean = false;
  @State notifyOnLocal: boolean = false;
  @State cacheSessionsLocal: number = 0;
  @State cacheEntriesLocal: number = 0;

  aboutToAppear(): void {
    // 每次进页面按父页面的 props 重新对齐一次（父页面在别处改过权限 / 缓存时，这里取最新值）
    this.notifyKnownLocal = this.notifyKnown;
    this.notifyOnLocal = this.notifyOn;
    this.cacheSessionsLocal = this.cacheSessions;
    this.cacheEntriesLocal = this.cacheEntries;
  }

  aboutToDisappear(): void {
    if (this.clearedTimer >= 0) {
      clearTimeout(this.clearedTimer);
      this.clearedTimer = -1;
    }
  }

  private capWidth(): string {
    return this.contentMaxWidth > 0 ? `${this.contentMaxWidth}vp` : '100%';
  }

  private hostTitle(): string {
    if (this.hostName !== '') {
      return this.hostName;
    }
    // 电脑没自报名字（凭据里允许 hostName 为空）时退回地址，别把「已配对」写成「未配对」
    return this.address !== '' ? this.address : Copy.settingsNoHost;
  }

  /** 连接落在哪个词上（短句，给行说明用；不重复主机条的整句「点一下再连」） */
  private linkWord(): string {
    if (this.linkKind === 'open') {
      return Copy.online;
    }
    if (this.linkKind === 'stopped') {
      return Copy.settingsLinkOff;
    }
    if (this.linkKind === 'rejected') {
      return Copy.settingsLinkRejected;
    }
    return Copy.reconnecting;
  }

  /** 地址（空 = 不知道）。不在设置页里判断「经 Tailscale / 局域网」：那条结论由主机条负责，
   *  wss 这类远程地址在这里按字面写就够 */
  private hostLine(): string {
    const where: string = this.address !== '' ? this.address : Copy.settingsAddressUnknown;
    return `${where} · ${this.linkWord()}`;
  }

  private versionLine(): string {
    return this.appVersion !== '' ? this.appVersion : Copy.settingsVersionUnknown;
  }

  private clearCache(): void {
    this.onClearCache();
    // 不等父 props 重算：本页当场把统计归零（验收要求停留本页就变「没有缓存的对话」）
    this.cacheSessionsLocal = 0;
    this.cacheEntriesLocal = 0;
    this.cleared = true;
    if (this.clearedTimer >= 0) {
      clearTimeout(this.clearedTimer);
    }
    this.clearedTimer = setTimeout((): void => {
      this.cleared = false;
      this.clearedTimer = -1;
    }, CLEARED_HINT_MS);
  }

  private confirmUnpair(): void {
    this.confirming = false;
    this.onUnpair();
  }

  /** 分节标题：设置页的标题不小于它领着的行（`lg`、半粗、一级墨） */
  @Builder
  section(label: string) {
    Text(label)
      .fontSize(Metrics.fontSizeLg)
      .lineHeight(lineHeight(Metrics.fontSizeLg, 'ui'))
      .fontWeight(Metrics.weightSemibold)
      .fontColor(paletteOf(this.dark).textPrimary)
      .width('100%')
      .textAlign(TextAlign.Start)
      .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s5, bottom: Metrics.s1 })
  }

  /** 行尾文字动作（与 `PanelEmpty` 的出口同一配方）；`danger` = 破坏性动作 */
  @Builder
  action(label: string, danger: boolean, onTap: () => void) {
    Text(label)
      .fontSize(Metrics.fontSizeSm)
      .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
      .fontWeight(Metrics.weightSemibold)
      .fontColor(danger ? paletteOf(this.dark).danger : paletteOf(this.dark).textPrimary)
      .decoration({
        type: TextDecorationType.Underline,
        color: danger ? paletteOf(this.dark).danger : paletteOf(this.dark).textPrimary,
      })
      .height(TOUCH)
      .padding({ left: Metrics.s1_5, right: Metrics.s1 })
      .textAlign(TextAlign.Center)
      .onClick(() => {
        onTap();
      })
      .accessibilityText(label)
  }

  /** 行内说明（`mono` = 机器事实：地址 / 计数，按设计系统走等宽） */
  @Builder
  lineText(line: string, mono: boolean) {
    if (mono) {
      Text(line)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textTertiary)
        .fontFamily(MONO)
        .width('100%')
        .textAlign(TextAlign.Start)
    } else {
      Text(line)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textTertiary)
        .width('100%')
        .textAlign(TextAlign.Start)
    }
  }

  /** 行骨架：左列（行名 + 说明），行尾由调用处补（钉右内缘） */
  @Builder
  rowHead(title: string, line: string, mono: boolean) {
    Column({ space: Metrics.s0_5 }) {
      Text(title)
        .fontSize(Metrics.fontSizeBase)
        .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
        .fontWeight(Metrics.weightMedium)
        .fontColor(paletteOf(this.dark).textPrimary)
        .width('100%')
        .textAlign(TextAlign.Start)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
      if (line !== '') {
        this.lineText(line, mono)
      }
    }
    .layoutWeight(1)
    .alignItems(HorizontalAlign.Start)
  }

  build() {
    Column() {
      // 顶栏：返回 · 标题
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

        Text(Copy.settings)
          .fontSize(Metrics.fontSizeXl)
          .lineHeight(lineHeight(Metrics.fontSizeXl, 'tight'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textPrimary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH + Metrics.s3 })
      .padding({ left: Metrics.s1, right: Metrics.s2 })
      .alignItems(VerticalAlign.Center)
      .backgroundColor(paletteOf(this.dark).bgApp)

      // 纸面井（顶部圆角），与对话页同一层
      Column() {
        Scroll() {
          Column() {
            // ———————— 电脑 ————————
            this.section(Copy.settingsComputer)
            Row() {
              this.rowHead(this.hostTitle(), this.hostLine(), this.address !== '')
            }
            .width('100%')
            .constraintSize({ minHeight: TOUCH })
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
            .alignItems(VerticalAlign.Center)

            // ———————— 通知 ————————
            // 行内直接读本地 state：不走带参 @Builder（实参会在 build 时被冻结，状态变了不重算）
            this.section(Copy.settingsNotify)
            Row() {
              Column({ space: Metrics.s0_5 }) {
                Text(Copy.settingsNotifyPermission)
                  .fontSize(Metrics.fontSizeBase)
                  .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                  .fontWeight(Metrics.weightMedium)
                  .fontColor(paletteOf(this.dark).textPrimary)
                  .width('100%')
                  .textAlign(TextAlign.Start)
                Text(`${this.notifyKnownLocal
                  ? (this.notifyOnLocal ? Copy.settingsNotifyOn : Copy.settingsNotifyOff)
                  : Copy.settingsNotifyUnknown} · ${Copy.settingsNotifyDesc}`)
                  .fontSize(Metrics.fontSizeSm)
                  .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .width('100%')
                  .textAlign(TextAlign.Start)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              if (!this.notifyOnLocal) {
                this.action(Copy.notifyEnable, false, () => {
                  this.onEnableNotify().then((on: boolean): void => {
                    // 本页就地刷新状态：系统可能弹窗 / 跳设置页，回来时父 props 不一定重算
                    this.notifyKnownLocal = true;
                    this.notifyOnLocal = on;
                  }, (): void => {
                  });
                })
              }
            }
            .width('100%')
            .constraintSize({ minHeight: TOUCH })
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
            .alignItems(VerticalAlign.Center)

            // ———————— 对话缓存 ————————
            // 同上：统计行直接读本地 state，不用带参 @Builder（否则清完缓存 Text 仍拿旧实参）
            this.section(Copy.settingsStorage)
            Row() {
              Column({ space: Metrics.s0_5 }) {
                Text(Copy.settingsCache)
                  .fontSize(Metrics.fontSizeBase)
                  .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                  .fontWeight(Metrics.weightMedium)
                  .fontColor(paletteOf(this.dark).textPrimary)
                  .width('100%')
                  .textAlign(TextAlign.Start)
                if (this.cacheSessionsLocal === 0) {
                  Text(Copy.settingsCacheEmpty)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                } else {
                  Text(Copy.settingsCacheStats(this.cacheSessionsLocal, this.cacheEntriesLocal))
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontFamily(MONO)
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                }
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              if (this.cleared && this.cacheSessionsLocal === 0) {
                Text(Copy.settingsCleared)
                  .fontSize(Metrics.fontSizeSm)
                  .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .height(TOUCH)
                  .padding({ left: Metrics.s1_5, right: Metrics.s1 })
                  .textAlign(TextAlign.Center)
              } else if (this.cacheSessionsLocal > 0) {
                this.action(Copy.settingsClear, false, () => {
                  this.clearCache();
                })
              }
            }
            .width('100%')
            .constraintSize({ minHeight: TOUCH })
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
            .alignItems(VerticalAlign.Center)
            Text(Copy.settingsCacheDesc)
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.Start)
              .padding({ left: Metrics.s4, right: Metrics.s4, bottom: Metrics.s2 })

            // ———————— 应用版本 ————————
            Row() {
              Text(Copy.settingsVersion)
                .fontSize(Metrics.fontSizeBase)
                .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                .fontWeight(Metrics.weightMedium)
                .fontColor(paletteOf(this.dark).textPrimary)
                .layoutWeight(1)
                .textAlign(TextAlign.Start)
              Text(this.versionLine())
                .fontSize(Metrics.fontSizeSm)
                .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                .fontFamily(MONO)
                .fontColor(paletteOf(this.dark).textSecondary)
                .textAlign(TextAlign.End)
                .accessibilityText(`${Copy.settingsVersion}，${this.versionLine()}`)
            }
            .width('100%')
            .constraintSize({ minHeight: TOUCH })
            .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
            .alignItems(VerticalAlign.Center)

            // ———————— 配对 ————————
            this.section(Copy.settingsPairing)
            if (this.confirming) {
              // 二次确认就地展开：说清后果，再给两个出口（不弹系统对话框）。
              // 外层只给左右内边距，红块自己 width('100%')——不要再叠 margin，否则总宽超出屏幕
              Column() {
                Column({ space: Metrics.s2 }) {
                  Text(Copy.settingsUnpairConfirm)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontColor(paletteOf(this.dark).danger)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                  Text(Copy.settingsUnpairDesc)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontColor(paletteOf(this.dark).textSecondary)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                  Row({ space: Metrics.s1 }) {
                    Blank()
                    this.action(Copy.settingsUnpairKeep, false, () => {
                      this.confirming = false;
                    })
                    this.action(Copy.settingsUnpair, true, () => {
                      this.confirmUnpair();
                    })
                  }
                  .width('100%')
                  .alignItems(VerticalAlign.Center)
                }
                .width('100%')
                .padding({ left: Metrics.s3, right: Metrics.s1, top: Metrics.s2, bottom: Metrics.s2 })
                .backgroundColor(paletteOf(this.dark).dangerSoft)
                .borderRadius(Metrics.radiusMd)
                .alignItems(HorizontalAlign.Start)
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
            } else {
              Row() {
                this.rowHead(Copy.settingsUnpair, Copy.settingsUnpairDesc, false)
                Icon({ name: 'chevron-right', side: Metrics.iconBase, color: paletteOf(this.dark).textTertiary })
              }
              .width('100%')
              .constraintSize({ minHeight: TOUCH })
              .padding({ left: Metrics.s4, right: Metrics.s2, top: Metrics.s2, bottom: Metrics.s2 })
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.confirming = true;
              })
              .accessibilityText(`${Copy.settingsUnpair}，${Copy.settingsUnpairDesc}`)
            }

          }
          .width('100%')
          .constraintSize({ maxWidth: this.capWidth() })
          .alignItems(HorizontalAlign.Start)
          .padding({ bottom: Metrics.s8 })
        }
        .width('100%')
        .layoutWeight(1)
        .align(Alignment.Top)
        .scrollBar(BarState.Off)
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
