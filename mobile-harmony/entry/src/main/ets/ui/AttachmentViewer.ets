/**
 * 附件查看器（只读图片）：盖住整页的大图层，右上角一颗关闭键，Esc / 返回也能关。
 *
 * 数据由 `Controller.loadAttachmentImage` 按 64 KiB 分片拼好交进来（这里不做网络、不缓存）：
 * - 读图期间转圈 + 「正在读取 3/12 片」（片数按 64 KiB 估，不伪造完成）；
 * - 解码用 `@kit.ImageKit` 的 `createImageSource(ArrayBuffer)` + `createPixelMap()`，等比 contain；
 * - 失败只给一句原因 + 「重试」，不放占位图、不假装成功；
 * - 关闭 / 卸载时释放 PixelMap，并叫停 Controller 里还在跑的拼图（`onCancel`）。
 *
 * 构图与设计系统一致：只用 lucide 图标、字号按 `Metrics.fontSize*` 取档、颜色走 palette、
 * 关闭键触控 ≥ `TOUCH`。背景用 `bgApp`（不写裸 hex / 不用纯黑，深浅主题都对）。
 */
import { image } from '@kit.ImageKit';
import {
  AttachmentImage,
  Copy,
  Metrics,
  TOUCH,
  lineHeight,
  paletteOf,
} from 'common';
import { isEscape } from '../shell/Keys';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/**
 * 查看器的开关桥：外壳的返回键（系统返回 / Esc）要先知道现在盖着的是一张图，
 * 这样「返回」只关图、不退出会话。`close` 由对话页在出现时接上。
 */
export class AttachmentViewerGate {
  open: boolean = false;
  close: () => void = () => {
  };
}

@Component
export struct AttachmentViewer {
  @Prop dark: boolean = false;
  /** 附件相对路径（请求分片时原样回给 Controller） */
  @Prop name: string = '';
  /** 给人看的文件名（顶栏标题） */
  @Prop displayName: string = '';
  /** 加载一张图；`onProgress` 报「已完成片数 / 总片数」。回 null = 被取消 */
  loadImage: (name: string, onProgress: (done: number, total: number) => void) => Promise<AttachmentImage | null> =
    (): Promise<AttachmentImage | null> => {
      return Promise.resolve(AttachmentImage.failed('failed'));
    };
  /** 叫停 Controller 里还在跑的拼图（关闭 / 卸载时调） */
  onCancel: () => void = () => {
  };
  onClose: () => void = () => {
  };

  /** loading | ready | failed */
  @State state: string = 'loading';
  /** 失败原因词（'' | offline | busy | tooLarge | unavailable | notFound | failed） */
  @State problem: string = '';
  /** 已经读完的片数 / 总片数（总片数 0 = 还不知道） */
  @State done: number = 0;
  @State total: number = 0;
  /** 解码好的图；null = 还没好 */
  @State pixel: image.PixelMap | null = null;

  /** 页面还在不在：异步回来时页面可能已经关了，不再写 @State */
  private alive: boolean = true;
  /** 这一次加载的序号：重试 / 关闭之后旧回调一律丢掉 */
  private token: number = 0;

  aboutToAppear(): void {
    this.alive = true;
    this.start();
  }

  aboutToDisappear(): void {
    this.alive = false;
    this.token += 1;
    this.releasePixel();
    this.onCancel();
  }

  /** 释放手上的 PixelMap（换图 / 关闭时；失败只记日志，界面上没别的事可做） */
  private releasePixel(): void {
    const old = this.pixel;
    this.pixel = null;
    if (old !== null) {
      old.release().then((): void => {
      }, (): void => {
      });
    }
  }

  /** 从头读一次（首帧与「重试」都走这里） */
  private start(): void {
    this.releasePixel();
    this.state = 'loading';
    this.problem = '';
    this.done = 0;
    this.total = 0;
    this.token += 1;
    const token = this.token;
    this.loadImage(this.name, (done: number, total: number): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      this.done = done;
      this.total = total;
    }).then((result: AttachmentImage | null): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      if (result === null) {
        // 取消：不报错、不留半张图
        return;
      }
      if (result.problem !== '') {
        this.state = 'failed';
        this.problem = result.problem;
        return;
      }
      this.decode(result, token).then((): void => {
      }, (): void => {
      });
    }, (): void => {
      if (!this.alive || token !== this.token) {
        return;
      }
      this.state = 'failed';
      this.problem = 'failed';
    });
  }

  /** 字节 → PixelMap；解码失败只报一句，不拿假图顶着 */
  private async decode(result: AttachmentImage, token: number): Promise<void> {
    let source: image.ImageSource | null = null;
    try {
      // 复制一份紧贴的 ArrayBuffer：分片拼出来的 Uint8Array 不一定从 buffer 的 0 位开始
      const copy = new Uint8Array(result.bytes.length);
      copy.set(result.bytes);
      const buffer: ArrayBuffer = copy.buffer as ArrayBuffer;
      source = image.createImageSource(buffer);
      const pixel: image.PixelMap = await source.createPixelMap();
      if (!this.alive || token !== this.token) {
        pixel.release().then((): void => {
        }, (): void => {
        });
        return;
      }
      this.releasePixel();
      this.pixel = pixel;
      this.state = 'ready';
    } catch (e) {
      if (this.alive && token === this.token) {
        this.state = 'failed';
        this.problem = 'failed';
      }
    } finally {
      if (source !== null) {
        try {
          await source.release();
        } catch (e) {
          // 释放失败不影响已经画出来的图；下一次解码会重新建一个 source
        }
      }
    }
  }

  private retry(): void {
    this.start();
  }

  private close(): void {
    this.onClose();
  }

  build() {
    Column() {
      // 顶栏：文件名 + 关闭（只有名字与一颗键，不抢图）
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

      // 图 / 读图中 / 失败
      Stack() {
        if (this.pixel !== null && this.state === 'ready') {
          Image(this.pixel)
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .interpolation(ImageInterpolation.High)
            .accessibilityText(this.displayName)
        } else if (this.state === 'failed') {
          Column({ space: Metrics.s2 }) {
            PanelEmpty({
              dark: this.dark,
              text: Copy.attachmentViewerProblem(this.problem),
              tone: 'danger',
              icon: 'triangle-alert',
              iconSize: Metrics.iconBase,
              exitLabel: Copy.attachmentsRetry,
              onExit: () => {
                this.retry();
              },
            })
          }
          .width('100%')
          .padding({ left: Metrics.s4, right: Metrics.s4 })
          .alignItems(HorizontalAlign.Start)
        } else {
          Column({ space: Metrics.s2 }) {
            LoadingProgress()
              .width(28)
              .height(28)
              .color(paletteOf(this.dark).textTertiary)
            Text(this.total > 0 ? Copy.attachmentProgress(this.done, this.total) : Copy.attachmentViewerLoading)
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .textAlign(TextAlign.Center)
          }
          .alignItems(HorizontalAlign.Center)
        }
      }
      .layoutWeight(1)
      .width('100%')
      .alignContent(Alignment.Center)
    }
    .width('100%')
    .height('100%')
    .padding({ bottom: Metrics.s4 })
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
