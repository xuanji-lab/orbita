/**
 * 会话产物面板（能力位 `session.artifacts`）：沿用输入台上方就地展开的 `panel`，
 * 不新造弹窗、不压坏正文与输入台。
 *
 * 行怎么用：
 * - 文本 / 图片可点开预览（文本 ≤ 2 MB，图片 ≤ 10 MB 由 viewer 侧把住）；
 * - 文件、以及超过 2 MB 的文本：点行或行尾「保存」都走保存到手机（分片拉、分片写，不整份进内存）；
 * - 行尾动作一律钉在行右内缘；预览行只放一枚 `chevron-right` 作提示，不是另一颗按钮。
 *
 * 加载 / 空态 / 失败重试 / `truncated` 各一句，与附件面板同一套口径。
 * 保存进度与结果只在本面板里显示：取消（关面板 / 换会话）不报错，失败保留可重试。
 */
import {
  ArtifactInfo,
  Copy,
  Metrics,
  MONO,
  TOUCH,
  lineHeight,
  paletteOf,
} from 'common';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/** 文本能就地预览的上限；超过就只给保存（与 Controller 的 `ARTIFACT_TEXT_MAX` 同值） */
const TEXT_PREVIEW_MAX: number = 2 * 1024 * 1024;
/** 面板里列表最多占多高（vp）：与附件面板同一上限，不把正文压没 */
const LIST_MAX: number = 240;

@Component
export struct ArtifactPanel {
  @Prop dark: boolean = false;
  @Prop artifacts: ArtifactInfo[] = [];
  @Prop loading: boolean = false;
  @Prop truncated: boolean = false;
  /** '' = 没有；其余是 `offline | busy | failed` */
  @Prop problem: string = '';

  /** 点开预览（只有文本 / 图片会走到这里） */
  onOpen: (item: ArtifactInfo) => void = (item: ArtifactInfo): void => {
  };
  /** 保存到手机；回 '' = 成功，`cancelled` = 用户取消，其余是原因词 */
  onSave: (item: ArtifactInfo, onProgress: (done: number, total: number) => void) => Promise<string> =
    (item: ArtifactInfo): Promise<string> => {
      return Promise.resolve('failed');
    };
  onRetry: () => void = (): void => {
  };
  onClose: () => void = (): void => {
  };
  /** 关面板时叫停在跑的保存 */
  onCancelSave: () => void = (): void => {
  };

  /** 正在保存的那个（相对路径；'' = 没有） */
  @State savingName: string = '';
  @State saveDone: number = 0;
  @State saveTotal: number = 0;
  /** 保存结果一句话（'' = 不说） */
  @State saveNote: string = '';
  /** 这句话是失败（红）还是成功 */
  @State saveFailed: boolean = false;

  private alive: boolean = true;

  aboutToDisappear(): void {
    this.alive = false;
    if (this.savingName !== '') {
      this.onCancelSave();
    }
  }

  /** 这一行点下去是预览还是保存 */
  private previewable(item: ArtifactInfo): boolean {
    if (item.kind === 'file') {
      return false;
    }
    if (item.kind === 'text' && item.size > TEXT_PREVIEW_MAX) {
      return false;
    }
    return true;
  }

  private async save(item: ArtifactInfo): Promise<void> {
    if (this.savingName !== '') {
      return;
    }
    this.savingName = item.name;
    this.saveDone = 0;
    this.saveTotal = 0;
    this.saveNote = '';
    this.saveFailed = false;
    const target = item.name;
    let result = '';
    try {
      result = await this.onSave(item, (done: number, total: number): void => {
        if (!this.alive || this.savingName !== target) {
          return;
        }
        this.saveDone = done;
        this.saveTotal = total;
      });
    } catch (e) {
      result = 'failed';
    }
    if (!this.alive || this.savingName !== target) {
      return;
    }
    this.savingName = '';
    if (result === '') {
      this.saveNote = Copy.artifactSaved;
      this.saveFailed = false;
    } else if (result === 'cancelled') {
      // 用户取消：不报错、不留一句话
    } else {
      this.saveNote = Copy.artifactSaveProblem(result);
      this.saveFailed = true;
    }
  }

  private kindIcon(item: ArtifactInfo): string {
    if (item.kind === 'image') {
      return 'image';
    }
    return 'file';
  }

  @Builder
  saveNoteLine() {
    if (this.saveNote !== '') {
      Row({ space: Metrics.s1_5 }) {
        Icon({
          name: this.saveFailed ? 'triangle-alert' : 'check',
          side: Metrics.iconSm,
          color: this.saveFailed ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary,
        })
        Text(this.saveNote)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(this.saveFailed ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .padding({ left: Metrics.s1, right: Metrics.s1 })
      .alignItems(VerticalAlign.Center)
    }
  }

  build() {
    Column({ space: Metrics.s1_5 }) {
      Row({ space: Metrics.s1_5 }) {
        Icon({ name: 'folder', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
        Text(Copy.artifactsTitle)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textSecondary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
        if (this.artifacts.length > 0) {
          Text(String(this.artifacts.length))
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
          this.onClose();
        })
        .accessibilityText(Copy.attachmentViewerClose)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      this.saveNoteLine()

      if (this.loading && this.artifacts.length === 0) {
        PanelEmpty({ dark: this.dark, text: Copy.artifactsLoading, busy: true })
      } else if (this.artifacts.length === 0) {
        if (this.problem !== '') {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactsProblem(this.problem),
            tone: 'danger',
            icon: 'triangle-alert',
            iconSize: Metrics.iconSm,
            exitLabel: Copy.attachmentsRetry,
            onExit: () => {
              this.onRetry();
            },
          })
        } else {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactsEmpty,
            hint: Copy.artifactsEmptyHint,
            icon: 'folder',
            iconSize: Metrics.iconSm,
          })
        }
      } else {
        Scroll() {
          Column({ space: Metrics.s1 }) {
            ForEach(this.artifacts, (item: ArtifactInfo) => {
              Row({ space: Metrics.s2 }) {
                Row() {
                  Icon({
                    name: this.kindIcon(item),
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
                    .fontColor(this.previewable(item)
                      ? paletteOf(this.dark).textPrimary
                      : paletteOf(this.dark).textSecondary)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                    .textAlign(TextAlign.Start)
                  Text(`${Copy.artifactKind(item.kind)} · ${Copy.attachmentSize(item.size)}`)
                    .fontFamily(MONO)
                    .fontSize(Metrics.fontSizeXs)
                    .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                // 行尾血线：动作钉在行右内缘。保存中这一行写进度，其余保存键不占位
                if (this.savingName === item.name) {
                  Text(this.saveTotal > 0
                    ? Copy.artifactSaving(this.saveDone, this.saveTotal)
                    : Copy.artifactSavingStart)
                    .fontFamily(MONO)
                    .fontSize(Metrics.fontSizeXs)
                    .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                    .fontColor(paletteOf(this.dark).textTertiary)
                    .maxLines(1)
                    .padding({ left: Metrics.s1 })
                    .textAlign(TextAlign.End)
                } else if (!this.previewable(item)) {
                  Row({ space: Metrics.s1 }) {
                    Text(Copy.artifactSave)
                      .fontSize(Metrics.fontSizeSm)
                      .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                      .fontWeight(Metrics.weightMedium)
                      .fontColor(this.savingName === ''
                        ? paletteOf(this.dark).textSecondary
                        : paletteOf(this.dark).textTertiary)
                  }
                  .height(TOUCH)
                  .padding({ left: Metrics.s2, right: Metrics.s2 })
                  .justifyContent(FlexAlign.End)
                  .alignItems(VerticalAlign.Center)
                  .enabled(this.savingName === '')
                  .onClick(() => {
                    this.save(item);
                  })
                  .accessibilityText(`${Copy.artifactSave} ${item.displayName}`)
                } else {
                  Row() {
                    Icon({
                      name: 'chevron-right',
                      side: Metrics.iconSm,
                      color: paletteOf(this.dark).textTertiary,
                    })
                  }
                  .width(Metrics.iconBase)
                  .height(TOUCH)
                  .justifyContent(FlexAlign.End)
                  .alignItems(VerticalAlign.Center)
                }
              }
              .width('100%')
              .constraintSize({ minHeight: TOUCH })
              .padding({ left: Metrics.s2, right: Metrics.s2 })
              .backgroundColor(paletteOf(this.dark).bgPanel)
              .borderRadius(Metrics.radiusMd)
              .alignItems(VerticalAlign.Center)
              .enabled(this.savingName === '' || this.savingName === item.name)
              .onClick(() => {
                if (this.previewable(item)) {
                  this.onOpen(item);
                } else {
                  this.save(item);
                }
              })
              .accessibilityText(this.previewable(item)
                ? Copy.artifactOpen(item.displayName)
                : `${Copy.artifactSave} ${item.displayName}`)
            }, (item: ArtifactInfo) => item.name)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .constraintSize({ maxHeight: LIST_MAX })
        .scrollBar(BarState.Off)

        if (this.problem !== '') {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactsProblem(this.problem),
            tone: 'danger',
            icon: 'triangle-alert',
            iconSize: Metrics.iconSm,
            exitLabel: Copy.attachmentsRetry,
            onExit: () => {
              this.onRetry();
            },
          })
        }

        if (this.truncated) {
          Text(Copy.artifactsTruncated)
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
}
