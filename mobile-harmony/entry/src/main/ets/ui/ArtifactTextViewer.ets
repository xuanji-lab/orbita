/**
 * 产物文本预览：盖住整页的大图层，与 `AttachmentViewer` 同一套构图（顶栏 + 关闭 + Esc / 返回）。
 *
 * 数据由 `Controller.readArtifact` 按 64 KiB 分片拼好交进来（这里不做网络、不缓存）：
 * - 读文期间转圈 + 「正在读取 3/12 片」；
 * - **超过 2 MB 不预览**：一进来就只给一句提示 + 「保存到手机」，不白发分片请求；
 * - 解不出 UTF-8（二进制 / 非文本）也只给一句提示 + 保存，不拿乱码顶着；
 * - 失败只给一句原因 + 「重试」；关闭 / 卸载时叫停 Controller 里还在跑的读取。
 *
 * 设计系统：lucide 图标、字号按 `Metrics.fontSize*` 取档、颜色走 palette、关闭键触控 ≥ `TOUCH`。
 */
import {
  ArtifactBlob,
  Copy,
  Metrics,
  MONO,
  TOUCH,
  lineHeight,
  paletteOf,
} from 'common';
import { isEscape } from '../shell/Keys';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/** 文本能就地预览的上限（与 Controller / 面板同一口径） */
const TEXT_PREVIEW_MAX: number = 2 * 1024 * 1024;

@Component
export struct ArtifactTextViewer {
  @Prop dark: boolean = false;
  /** 产物相对路径（请求分片时原样回给 Controller） */
  @Prop name: string = '';
  @Prop displayName: string = '';
  /** 列表上的大小；> 2 MB 直接不预览 */
  @Prop byteSize: number = 0;
  /** 读文本；`onProgress` 报「已完成片数 / 总片数」。回 null = 被取消 */
  loadText: (name: string, onProgress: (done: number, total: number) => void) => Promise<ArtifactBlob | null> =
    (name: string): Promise<ArtifactBlob | null> => {
      return Promise.resolve(ArtifactBlob.failed('failed'));
    };
  /** 保存到手机；回 '' = 成功，`cancelled` = 取消，其余是原因词 */
  onSave: (onProgress: (done: number, total: number) => void) => Promise<string> =
    (): Promise<string> => {
      return Promise.resolve('failed');
    };
  /** 叫停 Controller 里还在跑的读取（关闭 / 卸载时调） */
  onCancel: () => void = (): void => {
  };
  /** 叫停还在跑的保存 */
  onCancelSave: () => void = (): void => {
  };
  onClose: () => void = (): void => {
  };

  /** loading | ready | failed | tooLarge | binary */
  @State state: string = 'loading';
  @State text: string = '';
  /** 失败原因词（'' | offline | busy | tooLarge | notFound | failed | oldHost） */
  @State problem: string = '';
  @State done: number = 0;
  @State total: number = 0;

  @State saving: boolean = false;
  @State saveDone: number = 0;
  @State saveTotal: number = 0;
  @State saveNote: string = '';
  @State saveFailed: boolean = false;

  private alive: boolean = true;
  /** 这一次加载的序号：重试 / 关闭之后旧回调一律丢掉 */
  private token: number = 0;

  aboutToAppear(): void {
    this.alive = true;
    if (this.byteSize > TEXT_PREVIEW_MAX) {
      this.state = 'tooLarge';
      return;
    }
    this.start();
  }

  aboutToDisappear(): void {
    this.alive = false;
    this.token += 1;
    this.onCancel();
    if (this.saving) {
      this.onCancelSave();
    }
  }

  private start(): void {
    this.state = 'loading';
    this.text = '';
    this.problem = '';
    this.done = 0;
    this.total = 0;
    this.token += 1;
    const token = this.token;
    this.loadText(this.name, (done: number, total: number): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      this.done = done;
      this.total = total;
    }).then((result: ArtifactBlob | null): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      if (result === null) {
        // 取消：不报错、不留半段字
        return;
      }
      if (result.problem !== '') {
        this.state = 'failed';
        this.problem = result.problem;
        return;
      }
      if (result.size > 0 && result.text === '') {
        // 不是 UTF-8 文本（二进制）：不拿乱码顶着，只给保存
        this.state = 'binary';
        return;
      }
      this.text = result.text;
      this.state = 'ready';
    }, (): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      this.state = 'failed';
      this.problem = 'failed';
    });
  }

  /** 保存 / 重试用：同一次预览里只跑一个保存 */
  private async save(): Promise<void> {
    if (this.saving) {
      return;
    }
    this.saving = true;
    this.saveDone = 0;
    this.saveTotal = 0;
    this.saveNote = '';
    this.saveFailed = false;
    let result = '';
    try {
      result = await this.onSave((done: number, total: number): void => {
        if (!this.alive || !this.saving) {
          return;
        }
        this.saveDone = done;
        this.saveTotal = total;
      });
    } catch (e) {
      result = 'failed';
    }
    if (!this.alive) {
      return;
    }
    this.saving = false;
    if (result === '') {
      this.saveNote = Copy.artifactSaved;
      this.saveFailed = false;
    } else if (result === 'cancelled') {
      // 用户取消：不报错
    } else {
      this.saveNote = Copy.artifactSaveProblem(result);
      this.saveFailed = true;
    }
  }

  private close(): void {
    this.onClose();
  }

  @Builder
  saveLine() {
    if (this.saving) {
      Row({ space: Metrics.s1_5 }) {
        LoadingProgress()
          .width(Metrics.iconSm)
          .height(Metrics.iconSm)
          .color(paletteOf(this.dark).textTertiary)
        Text(this.saveTotal > 0
          ? Copy.artifactSaving(this.saveDone, this.saveTotal)
          : Copy.artifactSavingStart)
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .padding({ left: Metrics.s4, right: Metrics.s4 })
      .alignItems(VerticalAlign.Center)
    } else if (this.saveNote !== '') {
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
      .padding({ left: Metrics.s4, right: Metrics.s4 })
      .alignItems(VerticalAlign.Center)
    }
  }

  build() {
    Column({ space: Metrics.s2 }) {
      // 顶栏：文件名 + 关闭（只有名字与一颗键，不抢正文）
      Row({ space: Metrics.s2 }) {
        Text(this.displayName !== '' ? this.displayName : this.name)
          .fontSize(Metrics.fontSizeLg)
          .lineHeight(lineHeight(Metrics.fontSizeLg, 'tight'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textPrimary)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
          .textAlign(TextAlign.Start)

        Row() {
          Icon({ name: 'x', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .borderRadius(Metrics.radiusPill)
        .onClick(() => {
          this.close();
        })
        .accessibilityText(Copy.attachmentViewerClose)
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH + Metrics.s2 })
      .padding({ left: Metrics.s4, right: Metrics.s1 })
      .alignItems(VerticalAlign.Center)

      this.saveLine()

      if (this.state === 'ready') {
        Scroll() {
          Text(this.text)
            .fontFamily(MONO)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textPrimary)
            .width('100%')
            .textAlign(TextAlign.Start)
            .copyOption(CopyOptions.LocalDevice)
        }
        .layoutWeight(1)
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s4 })
        .scrollBar(BarState.Auto)
        .align(Alignment.TopStart)
      } else if (this.state === 'tooLarge') {
        Column() {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactViewerTooLarge,
            icon: 'file',
            iconSize: Metrics.iconBase,
            exitLabel: Copy.artifactSave,
            onExit: () => {
              this.save();
            },
          })
        }
        .layoutWeight(1)
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s4 })
        .alignItems(HorizontalAlign.Start)
      } else if (this.state === 'binary') {
        Column() {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactViewerBinary,
            icon: 'file',
            iconSize: Metrics.iconBase,
            exitLabel: Copy.artifactSave,
            onExit: () => {
              this.save();
            },
          })
        }
        .layoutWeight(1)
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s4 })
        .alignItems(HorizontalAlign.Start)
      } else if (this.state === 'failed') {
        Column() {
          PanelEmpty({
            dark: this.dark,
            text: Copy.artifactViewerProblem(this.problem),
            tone: this.problem === 'tooLarge' ? 'normal' : 'danger',
            icon: this.problem === 'tooLarge' ? 'file' : 'triangle-alert',
            iconSize: Metrics.iconBase,
            exitLabel: this.problem === 'tooLarge' ? Copy.artifactSave : Copy.attachmentsRetry,
            onExit: () => {
              if (this.problem === 'tooLarge') {
                this.save();
              } else {
                this.start();
              }
            },
          })
        }
        .layoutWeight(1)
        .width('100%')
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s4 })
        .alignItems(HorizontalAlign.Start)
      } else {
        Column({ space: Metrics.s2 }) {
          LoadingProgress()
            .width(28)
            .height(28)
            .color(paletteOf(this.dark).textTertiary)
          Text(this.total > 0
            ? Copy.attachmentProgress(this.done, this.total)
            : Copy.artifactViewerLoading)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .textAlign(TextAlign.Center)
        }
        .layoutWeight(1)
        .width('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
    .padding({ top: Metrics.s1, bottom: Metrics.s4 })
    .alignItems(HorizontalAlign.Start)
    .backgroundColor(paletteOf(this.dark).bgApp)
    .focusable(true)
    .defaultFocus(true)
    .onKeyEvent((event: KeyEvent): boolean => {
      if (isEscape(event)) {
        this.close();
        return true;
      }
      return false;
    })
  }
}
