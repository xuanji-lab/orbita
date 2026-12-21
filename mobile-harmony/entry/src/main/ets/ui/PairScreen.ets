/**
 * 配对页（照安卓端 `ui/PairScreen.tsx` / 设计稿 android-pair-*）：标题、导语（网络前提）、
 * 地址、配对码、提示、整宽的配对键；出错时键下面一句红字（空态配方），说清楚怎么办。
 * 配对码在电脑上 3 分钟内有效。accent 只给「配对」这一颗主操作键。
 *
 * 这一版**真配对**：按「配对」把地址与 6 位码交给 `store/Boot.ets` 的 `pairWithHost`，
 * 进度与结果都看 `AppState.pairing`（`busy` / `problem`）——配对成功由 Controller 落凭据并进 main，
 * 这一页随之被换掉，不需要自己收尾。
 *
 * 失败分型直接用 `protocol/Pair.ets` 那一套词（过期 / 码错 / 连不上 / 被劫持 / 太频繁 / 对面不像 /
 * 地址错）；认不出的分型一律按「连不上」说，不编新的说法。
 *
 * scrypt 阶段拿不到真实百分比（`pairWithHost` 不回调进度），所以按键下面只写一句
 * 「正在核对配对码…」加转圈——宁可不给数字，也不放一条按时间编出来的假进度。
 *
 * 表单在平板上收窄到舒适阅读宽度，手机上仍铺满可用宽度。
 */
import { Copy, MONO, Metrics, Palette, TOUCH, lineHeight, paletteOf } from 'common';
import { PanelEmpty } from './PanelEmpty';

/** 配对页自己的一句（`Copy` 里的 `deriving` 要一个百分比，这里给不出真数字） */
const DERIVING: string = '正在核对配对码…';

@Component
export struct PairScreen {
  @Prop dark: boolean = false;
  /** 真配对的进行中（`AppState.pairing.busy`） */
  @Prop busy: boolean = false;
  /** 真配对失败的分型（`AppState.pairing.problem`；'' = 没问题） */
  @Prop problem: string = '';
  /** 上次输的地址（重配时预填） */
  @Prop initialAddress: string = '';
  /** 交给 Controller：地址原样（含 `主机:端口` 写法）与 6 位码 */
  onSubmit: (address: string, code: string) => void = () => {
  };

  @State address: string = '';
  @State code: string = '';

  aboutToAppear(): void {
    if (this.initialAddress !== '' && this.address === '') {
      this.address = this.initialAddress;
    }
  }

  private ready(): boolean {
    return this.address.trim() !== '' && this.code.length === 6 && !this.busy;
  }

  private submit(): void {
    if (!this.ready()) {
      return;
    }
    this.onSubmit(this.address.trim(), this.code);
  }

  /** 界面上真正显示的那一条：只认真实配对错误 */
  private shown(): string {
    return this.problem;
  }

  private problemText(): string {
    const shown: string = this.shown();
    if (shown === 'expired') {
      return Copy.expired;
    }
    if (shown === 'wrongCode') {
      return Copy.wrongCode;
    }
    if (shown === 'hijacked') {
      return Copy.hijacked;
    }
    if (shown === 'busy') {
      return Copy.busy;
    }
    if (shown === 'protocol') {
      return Copy.protocol;
    }
    if (shown === 'badAddress') {
      return Copy.badAddress;
    }
    // offline 与认不出的分型都按「连不上」说
    return Copy.offline(this.address.trim());
  }

  private problemHint(): string {
    const shown: string = this.shown();
    if (shown === 'expired') {
      return Copy.expiredHint;
    }
    if (shown === 'wrongCode') {
      return Copy.wrongCodeHint;
    }
    if (shown === 'hijacked') {
      return Copy.hijackedHint;
    }
    if (shown === 'busy') {
      return Copy.busyHint;
    }
    if (shown === 'protocol') {
      return Copy.protocolHint;
    }
    if (shown === 'badAddress') {
      return Copy.badAddressHint;
    }
    return Copy.offlineHint;
  }

  /** 失败那一行的行首图标（lucide 名） */
  private problemIcon(): string {
    const shown: string = this.shown();
    if (shown === 'offline' || showsOffline(shown)) {
      return 'wifi-off';
    }
    if (shown === 'busy') {
      return 'clock';
    }
    return 'triangle-alert';
  }

  /** 「418207」显示成「418 207」：好读好对，存的仍是 6 位数字 */
  private codeDisplay(): string {
    return this.code.length > 3 ? `${this.code.slice(0, 3)} ${this.code.slice(3)}` : this.code;
  }

  private addressBad(): boolean {
    const shown: string = this.shown();
    return shown === 'offline' || shown === 'badAddress' || shown === 'hijacked' || showsOffline(shown);
  }

  private codeBad(): boolean {
    const shown: string = this.shown();
    return shown === 'expired' || shown === 'wrongCode';
  }

  build() {
    Scroll() {
      Row() {
        Blank().layoutWeight(1)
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

        Button(this.busy ? Copy.connecting : Copy.connect)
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

        // 真配对的进度：scrypt 那一段在手机上要跑几秒，没有百分比就给转圈 + 一句
        if (this.busy) {
          Row({ space: Metrics.s2 }) {
            LoadingProgress()
              .width(14)
              .height(14)
              .color(paletteOf(this.dark).textTertiary)
            Text(DERIVING)
              .fontSize(Metrics.fontSizeSm)
              .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
              .fontColor(paletteOf(this.dark).textSecondary)
              .layoutWeight(1)
              .textAlign(TextAlign.Start)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
        }

        if (this.shown() !== '') {
          PanelEmpty({
            dark: this.dark,
            text: this.problemText(),
            hint: this.problemHint(),
            tone: 'danger',
            icon: this.problemIcon(),
            iconSize: Metrics.iconBase,
            exitLabel: this.shown() === 'offline' || showsOffline(this.shown()) ? Copy.retry : '',
            onExit: () => {
              this.submit();
            },
          })
        }

      }
      .width('100%')
      .constraintSize({ maxWidth: 520 })
      .alignItems(HorizontalAlign.Start)
      .padding({
        left: Metrics.s6,
          right: Metrics.s6,
          top: Metrics.s8 * 2,
          bottom: Metrics.s6,
        })
        Blank().layoutWeight(1)
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
    .scrollBar(BarState.Off)
  }
}

/** 认不出的分型（不是七种里的任何一个）按「连不上」处理 */
function showsOffline(shown: string): boolean {
  return shown !== '' && shown !== 'expired' && shown !== 'wrongCode' && shown !== 'hijacked'
    && shown !== 'busy' && shown !== 'protocol' && shown !== 'badAddress';
}
