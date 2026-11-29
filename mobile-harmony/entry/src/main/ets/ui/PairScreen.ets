/**
 * 配对页（照安卓端 `ui/PairScreen.tsx` / 设计稿 android-pair-*）：标题、导语（网络前提）、
 * 地址、配对码、提示、整宽的配对键；出错时键下面一句红字（空态配方），说清楚怎么办。
 * 配对码在电脑上 3 分钟内有效。accent 只给「配对」这一颗主操作键。
 *
 * 这一版**不真配对**：按「配对」走一遍「正在核对配对码… N% → 正在配对…」，然后进清单；
 * 七种失败文案用页脚那行「演示失败态」逐条换出来看（静态展示，点它循环）。
 */
import { Fixture } from '../model/Fixture';
import { Copy } from '../model/Copy';
import { Metrics, Palette, paletteOf, TOUCH, lineHeight, MONO } from '../theme/Tokens';
import { PanelEmpty } from './PanelEmpty';

@Component
export struct PairScreen {
  @Prop dark: boolean = false;
  /** 配对成功（这一版直接进清单） */
  onPaired: () => void = () => {
  };

  @State address: string = Fixture.address;
  @State code: string = Fixture.code;
  @State busy: boolean = false;
  /** -1 = 没在核对；0..100 = 落在 scrypt 上的进度 */
  @State progress: number = -1;
  /** '' = 没出错；其余是七种失败之一 */
  @State problem: string = '';
  private timer: number = -1;

  aboutToDisappear(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== -1) {
      clearTimeout(this.timer);
      this.timer = -1;
    }
  }

  private ready(): boolean {
    return this.address.trim() !== '' && this.code.length === 6 && !this.busy;
  }

  private label(): string {
    if (!this.busy) {
      return Copy.connect;
    }
    if (this.progress >= 0 && this.progress < 100) {
      return Copy.deriving(this.progress);
    }
    return Copy.connecting;
  }

  /** 这一版：走一遍进度，然后进清单 */
  private submit(): void {
    if (!this.ready()) {
      return;
    }
    this.problem = '';
    this.busy = true;
    this.progress = 0;
    this.tick();
  }

  private tick(): void {
    this.timer = setTimeout(() => {
      this.timer = -1;
      if (this.progress >= 0) {
        this.progress = this.progress + 20;
        if (this.progress >= 100) {
          // 核对完了，进主键的第三态「正在配对…」，再落到清单
          this.progress = -1;
          this.tick();
          return;
        }
        this.tick();
        return;
      }
      // 第三态：给 450ms 让人看到「正在配对…」
      this.timer = setTimeout(() => {
        this.timer = -1;
        this.busy = false;
        this.onPaired();
      }, 450);
    }, 160);
  }

  /** 页脚的演示：七种失败文案循环（真配对由下一步的协议层接） */
  private cycleProblem(): void {
    if (this.problem === '') {
      this.problem = 'expired';
    } else if (this.problem === 'expired') {
      this.problem = 'wrongCode';
    } else if (this.problem === 'wrongCode') {
      this.problem = 'offline';
    } else if (this.problem === 'offline') {
      this.problem = 'hijacked';
    } else if (this.problem === 'hijacked') {
      this.problem = 'busy';
    } else if (this.problem === 'busy') {
      this.problem = 'protocol';
    } else if (this.problem === 'protocol') {
      this.problem = 'badAddress';
    } else {
      this.problem = '';
    }
  }

  private problemName(): string {
    if (this.problem === 'expired') {
      return '配对码已过期';
    }
    if (this.problem === 'wrongCode') {
      return '配对码不对';
    }
    if (this.problem === 'offline') {
      return '连不上电脑';
    }
    if (this.problem === 'hijacked') {
      return '地址可能被劫持';
    }
    if (this.problem === 'busy') {
      return '试得太频繁';
    }
    if (this.problem === 'protocol') {
      return '对面不像璇玑';
    }
    if (this.problem === 'badAddress') {
      return '地址写法不对';
    }
    return '无';
  }

  private problemText(): string {
    if (this.problem === 'expired') {
      return Copy.expired;
    }
    if (this.problem === 'wrongCode') {
      return Copy.wrongCode;
    }
    if (this.problem === 'offline') {
      return Copy.offline(this.address.trim());
    }
    if (this.problem === 'hijacked') {
      return Copy.hijacked;
    }
    if (this.problem === 'busy') {
      return Copy.busy;
    }
    if (this.problem === 'protocol') {
      return Copy.protocol;
    }
    return Copy.badAddress;
  }

  private problemHint(): string {
    if (this.problem === 'expired') {
      return Copy.expiredHint;
    }
    if (this.problem === 'wrongCode') {
      return Copy.wrongCodeHint;
    }
    if (this.problem === 'offline') {
      return Copy.offlineHint;
    }
    if (this.problem === 'hijacked') {
      return Copy.hijackedHint;
    }
    if (this.problem === 'busy') {
      return Copy.busyHint;
    }
    if (this.problem === 'protocol') {
      return Copy.protocolHint;
    }
    return Copy.badAddressHint;
  }

  /** 失败那一行的行首图标（lucide 名） */
  private problemIcon(): string {
    if (this.problem === 'offline') {
      return 'wifi-off';
    }
    if (this.problem === 'busy') {
      return 'clock';
    }
    return 'triangle-alert';
  }

  /** 「418207」显示成「418 207」：好读好对，存的仍是 6 位数字 */
  private codeDisplay(): string {
    return this.code.length > 3 ? `${this.code.slice(0, 3)} ${this.code.slice(3)}` : this.code;
  }

  private addressBad(): boolean {
    return this.problem === 'offline' || this.problem === 'badAddress' || this.problem === 'hijacked';
  }

  private codeBad(): boolean {
    return this.problem === 'expired' || this.problem === 'wrongCode';
  }

  build() {
    Scroll() {
      Column({ space: Metrics.s5 }) {
        Text(Copy.pairTitle)
          .fontSize(Metrics.fontSizeXl)
          .lineHeight(lineHeight(Metrics.fontSizeXl, 'tight'))
          .fontWeight(Metrics.weightMedium)
          .fontColor(paletteOf(this.dark).textPrimary)
          .width('100%')
          .textAlign(TextAlign.Start)

        Text(Copy.pairLead)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontColor(paletteOf(this.dark).textSecondary)
          .width('100%')
          .textAlign(TextAlign.Start)

        // 主机地址
        Column({ space: Metrics.s1_5 }) {
          Text(Copy.hostLabel)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightMedium)
            .fontColor(paletteOf(this.dark).textSecondary)
            .width('100%')
            .textAlign(TextAlign.Start)
          TextInput({ text: this.address, placeholder: Copy.hostPlaceholder })
            .width('100%')
            .height(TOUCH)
            .fontSize(Metrics.fontSizeBase)
            .fontColor(paletteOf(this.dark).textPrimary)
            .placeholderColor(paletteOf(this.dark).textTertiary)
            .backgroundColor(paletteOf(this.dark).bgPanel)
            .border({ width: 1, color: this.addressBad() ? paletteOf(this.dark).danger : paletteOf(this.dark).borderSubtle })
            .borderRadius(Metrics.radiusMd)
            .padding({ left: Metrics.s3, right: Metrics.s3 })
            .enabled(!this.busy)
            .onChange((value: string) => {
              this.address = value;
            })
        }
        .width('100%')

        // 配对码
        Column({ space: Metrics.s1_5 }) {
          Text(Copy.codeLabel)
            .fontSize(Metrics.fontSizeSm)
            .fontWeight(Metrics.weightMedium)
            .fontColor(paletteOf(this.dark).textSecondary)
            .width('100%')
            .textAlign(TextAlign.Start)
          TextInput({ text: this.codeDisplay(), placeholder: Copy.codePlaceholder })
            .width('100%')
            .height(TOUCH)
            .fontSize(Metrics.fontSizeBase)
            .fontFamily(MONO)
            .letterSpacing(Metrics.fontSizeBase * 0.2)
            .maxLength(7)
            .type(InputType.Number)
            .fontColor(paletteOf(this.dark).textPrimary)
            .placeholderColor(paletteOf(this.dark).textTertiary)
            .backgroundColor(paletteOf(this.dark).bgPanel)
            .border({ width: 1, color: this.codeBad() ? paletteOf(this.dark).danger : paletteOf(this.dark).borderSubtle })
            .borderRadius(Metrics.radiusMd)
            .padding({ left: Metrics.s3, right: Metrics.s3 })
            .enabled(!this.busy)
            .onChange((value: string) => {
              this.code = value.replace(/\D/g, '').slice(0, 6);
            })
            .onSubmit(() => {
              this.submit();
            })
          Text(Copy.codeWhere)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .width('100%')
            .textAlign(TextAlign.Start)
        }
        .width('100%')

        Button(this.label())
          .width('100%')
          .height(TOUCH)
          .fontSize(Metrics.fontSizeBase)
          .fontWeight(Metrics.weightSemibold)
          .borderRadius(Metrics.radiusMd)
          .backgroundColor(this.ready() || this.busy ? paletteOf(this.dark).accent : paletteOf(this.dark).bgMuted)
          .fontColor(this.ready() || this.busy ? paletteOf(this.dark).accentFg : paletteOf(this.dark).textTertiary)
          .enabled(this.ready())
          .onClick(() => {
            this.submit();
          })

        if (this.problem !== '') {
          PanelEmpty({
            dark: this.dark,
            text: this.problemText(),
            hint: this.problemHint(),
            tone: 'danger',
            icon: this.problemIcon(),
            exitLabel: this.problem === 'offline' ? Copy.retry : '',
            onExit: () => {
              this.submit();
            },
          })
        }

        // 页脚的演示行（不是设计稿的一部分：真配对接上以后删掉）
        Row({ space: Metrics.s2 }) {
          Text('演示失败态：')
            .fontSize(Metrics.fontSizeXs)
            .fontColor(paletteOf(this.dark).textTertiary)
          Text(this.problemName())
            .fontSize(Metrics.fontSizeXs)
            .fontColor(paletteOf(this.dark).textSecondary)
            .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textSecondary })
            .onClick(() => {
              this.cycleProblem();
            })
        }
        .width('100%')
        .justifyContent(FlexAlign.Start)
        .padding({ top: Metrics.s6 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({
        left: Metrics.s6,
        right: Metrics.s6,
        top: Metrics.s8 * 2,
        bottom: Metrics.s6,
      })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
    .scrollBar(BarState.Off)
  }
}
