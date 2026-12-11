/**
 * 新建任务（手机整屏 / 平板右栏）：一句话 + 可选工作区，交给 `Controller.startTask`。
 *
 * 入口只在电脑支持 `sessions.start` 能力位时出现（清单顶部的「新建任务」）。
 * 工作区选择器只在电脑支持 `workspaces.list` 时出现；没有能力位就只走默认
 * （不传 `workspaceId`，电脑按最近一条根会话 / Home 开）。
 *
 * 提交口径：
 * - 正文 trim 后为空 → 「开始」禁用（不在界面上假装点了）；
 * - 提交中 → 开始键变成转圈并禁用，不重复发；
 * - 成功（新会话已到）→ 关掉本页，`Controller` 已经 `openSession`，外壳跟着 openId 换成对话；
 * - 超时（电脑建好了、清单还没推到）→ 交给父页面关页并在清单上留一句提示；**不在这里重发**
 *   `sessions.start`，也不伪造一条会话；
 * - 失败 → 本页就地显示原因码对应的文案（`Copy.newTaskError`），输入的字留着。
 *
 * 返回 / Esc 只关页、不提交（外壳负责）。
 */
import { Copy, MONO, Metrics, StartResult, TOUCH, WorkspaceOption, lineHeight, paletteOf } from 'common';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/** 正文上限（码点，与契约 `MOBILE_LIMITS.replyText` 一致） */
const TEXT_MAX: number = 4000;
/** 输入框的焦点 id（进页时把焦点交过去） */
const TEXT_ID: string = 'new-task-text';

/** 码点数（代理对算一个，与 Controller 的 trimToChars 同一口径） */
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

@Component
export struct NewTaskScreen {
  @Prop dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected（断线时开始键禁用并说明） */
  @Prop linkKind: string = 'open';
  /** 电脑支持 `workspaces.list`：不支持就不画选择器，只走默认 */
  @Prop canPickWorkspace: boolean = false;
  @Prop workspaces: WorkspaceOption[] = [];
  /** idle | loading | ready | failed */
  @Prop workspacesState: string = 'idle';
  /** '' = 没有；其余是 `offline | busy | failed | oldHost` */
  @Prop workspacesError: string = '';
  /** 正文宽上限（vp；0 = 不限）：双栏右栏很宽时居中 */
  @Prop contentMaxWidth: number = 0;
  /** 提交：返回 `StartResult`（started / pending / error），不在这里拼文案 */
  onSubmit: (text: string, workspaceId: string) => Promise<StartResult> = (text: string,
    workspaceId: string): Promise<StartResult> => {
    return Promise.resolve(StartResult.fail('failed'));
  };
  /** 关页（不提交） */
  onClose: () => void = () => {
  };
  /** 超时（已建好）：父页面回清单并留一句提示 */
  onPending: () => void = () => {
  };
  /** 重读工作区清单 */
  onRetryWorkspaces: () => void = () => {
  };

  @State text: string = '';
  /** 选中的工作区 id；'' = 默认（最近使用 / Home，不传 workspaceId） */
  @State picked: string = '';
  @State busy: boolean = false;
  /** '' = 没有；其余是 `StartResult.error` 的码 */
  @State error: string = '';

  aboutToAppear(): void {
    // 打开时读一次工作区（缓存新鲜就不发；晚一拍交给父页面，避免在首帧构建里改状态）
    setTimeout((): void => {
      if (this.canPickWorkspace) {
        this.onRetryWorkspaces();
      }
    }, 0);
    // 首帧可能还没挂上节点：两次尝试（第二次给慢一点的设备留余量）
    setTimeout((): void => {
      this.focusText();
    }, 60);
    setTimeout((): void => {
      this.focusText();
    }, 260);
  }

  private focusText(): void {
    try {
      this.getUIContext().getFocusController().requestFocus(TEXT_ID);
    } catch (e) {
      // 拿不到焦点就让用户自己点一下输入框，不影响其余功能
    }
  }

  private capWidth(): string {
    return this.contentMaxWidth > 0 ? `${this.contentMaxWidth}vp` : '100%';
  }

  private canStart(): boolean {
    return this.linkKind === 'open' && !this.busy && this.text.trim() !== '';
  }

  private async submit(): Promise<void> {
    if (!this.canStart()) {
      return;
    }
    this.busy = true;
    this.error = '';
    let result: StartResult = StartResult.fail('failed');
    try {
      result = await this.onSubmit(this.text, this.picked);
    } catch (e) {
      result = StartResult.fail('failed');
    }
    if (result.status === 'started') {
      this.busy = false;
      this.onClose();
      return;
    }
    if (result.status === 'pending') {
      this.busy = false;
      this.onPending();
      return;
    }
    this.busy = false;
    this.error = result.error === '' ? 'failed' : result.error;
  }

  /** 工作区的一行（默认项与用户工作区同一配方；选中的行尾钉一枚 check） */
  @Builder
  workspaceRow(id: string, name: string, hint: string) {
    Row({ space: Metrics.s2 }) {
      Column({ space: Metrics.s0_5 }) {
        Text(name)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontWeight(this.picked === id ? Metrics.weightSemibold : Metrics.weightRegular)
          .fontColor(paletteOf(this.dark).textPrimary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (hint !== '') {
          Text(hint)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .width('100%')
            .textAlign(TextAlign.Start)
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      if (this.picked === id) {
        Icon({ name: 'check', side: Metrics.iconBase, color: paletteOf(this.dark).accent })
      }
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.picked === id ? paletteOf(this.dark).bgHover : Color.Transparent)
    .onClick(() => {
      this.picked = id;
    })
    .accessibilityText(name)
  }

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

  /** 工作区读失败时的一行：一句原因 + 行尾「重试」 */
  @Builder
  workspacesFailedRow() {
    Row({ space: Metrics.s2 }) {
      Icon({ name: 'triangle-alert', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
      Text(this.workspacesError === 'offline' ? Copy.newTaskWorkspacesOffline : Copy.newTaskWorkspacesFailed)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textSecondary)
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      Text(Copy.newTaskWorkspacesRetry)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontWeight(Metrics.weightSemibold)
        .fontColor(paletteOf(this.dark).textPrimary)
        .height(TOUCH)
        .padding({ left: Metrics.s1_5, right: Metrics.s1 })
        .textAlign(TextAlign.Center)
        .onClick(() => {
          this.onRetryWorkspaces();
        })
        .accessibilityText(Copy.newTaskWorkspacesRetry)
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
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
          this.onClose();
        })
        .accessibilityText(Copy.back)

        Text(Copy.newTask)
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

      // 纸面井（顶部圆角），与设置 / 对话页同一层
      Column() {
        Scroll() {
          Column() {
            // ———————— 正文 ————————
            Row() {
              TextArea({ text: this.text, placeholder: Copy.newTaskPlaceholder })
                .id(TEXT_ID)
                .maxLength(TEXT_MAX)
                .fontSize(Metrics.fontSizeBase)
                .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                .fontColor(paletteOf(this.dark).textPrimary)
                .placeholderColor(paletteOf(this.dark).textTertiary)
                .backgroundColor(Color.Transparent)
                .border({ width: 0 })
                .padding({ left: 0, right: 0, top: 0, bottom: 0 })
                .layoutWeight(1)
                .constraintSize({ minHeight: 7 * lineHeight(Metrics.fontSizeBase, 'ui') })
                .onChange((value: string) => {
                  this.text = value;
                  if (this.error !== '') {
                    this.error = '';
                  }
                })
            }
            .width('100%')
            .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2, bottom: Metrics.s2 })
            .backgroundColor(paletteOf(this.dark).bgMuted)
            .borderRadius(Metrics.radiusXl)
            .alignItems(VerticalAlign.Top)
            .margin({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3 })

            // 字数钉右内缘（只显示，不拦输入）
            Text(Copy.newTaskCount(codePoints(this.text)))
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeXs)
              .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.End)
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1 })

            // ———————— 工作区（只在电脑支持 `workspaces.list` 时出现） ————————
            if (this.canPickWorkspace) {
              this.sectionHead(Copy.newTaskWorkspace)
              this.workspaceRow('', Copy.newTaskDefaultWorkspace, Copy.newTaskDefaultHint)
              if (this.workspacesState === 'loading' && this.workspaces.length === 0) {
                Column() {
                  PanelEmpty({ dark: this.dark, text: Copy.newTaskWorkspacesLoading, busy: true })
                }
                .width('100%')
                .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
              } else if (this.workspacesState === 'failed' && this.workspaces.length === 0) {
                this.workspacesFailedRow()
              } else {
                ForEach(this.workspaces, (ws: WorkspaceOption) => {
                  this.workspaceRow(ws.id, ws.name, '')
                }, (ws: WorkspaceOption) => ws.id)
                if (this.workspacesState === 'failed') {
                  this.workspacesFailedRow()
                }
              }
            }

            // ———————— 失败原因（就地显示，输入的字留着） ————————
            if (this.error !== '') {
              Column() {
                PanelEmpty({
                  dark: this.dark,
                  text: Copy.newTaskError(this.error),
                  tone: 'danger',
                  icon: 'triangle-alert',
                  iconSize: Metrics.iconBase,
                })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s2 })
            }

            // 断线：说清现在建不了（开始键同时禁用）
            if (this.linkKind !== 'open' && this.error === '') {
              Column() {
                PanelEmpty({
                  dark: this.dark,
                  text: Copy.newTaskError('offline'),
                  icon: 'wifi-off',
                  iconSize: Metrics.iconBase,
                })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s2 })
            }
          }
          .width('100%')
          .constraintSize({ maxWidth: this.capWidth() })
          .alignItems(HorizontalAlign.Start)
          .padding({ bottom: Metrics.s6 })
        }
        .width('100%')
        .layoutWeight(1)
        .align(Alignment.Top)
        .scrollBar(BarState.Off)

        // ———————— 底部：「开始」钉右内缘（accent 只给这一个主操作） ————————
        Row() {
          Blank()
          Row({ space: Metrics.s2 }) {
            if (this.busy) {
              LoadingProgress()
                .width(14)
                .height(14)
                .color(paletteOf(this.dark).accentFg)
            }
            Text(Copy.newTaskStart)
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
              .fontWeight(Metrics.weightSemibold)
              .fontColor(this.canStart() ? paletteOf(this.dark).accentFg : paletteOf(this.dark).textTertiary)
          }
          .height(TOUCH)
          .padding({ left: Metrics.s5, right: Metrics.s5 })
          .borderRadius(Metrics.radiusPill)
          .backgroundColor(this.canStart() ? paletteOf(this.dark).accent : paletteOf(this.dark).bgMuted)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .enabled(this.canStart())
          .onClick(() => {
            this.submit();
          })
          .accessibilityText(Copy.newTaskStart)
        }
        .width('100%')
        .constraintSize({ maxWidth: this.capWidth() })
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s3 })
        .alignItems(VerticalAlign.Center)
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .border({ width: { top: 1 }, color: paletteOf(this.dark).borderSubtle })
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
