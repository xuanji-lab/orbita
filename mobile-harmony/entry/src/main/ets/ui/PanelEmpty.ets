/**
 * 空态、加载、出错的一句话（桌面 `PanelEmpty` 的手机版，照安卓端 `ui/PanelEmpty.tsx`）：
 * 行首一枚记号（空态 iconXl / 错误条 iconBase / 行内提示 iconSm）、一句说现在是什么（sm 次级墨）、
 * 可选的提示（三级墨）、至多一个出口（主墨、半粗、下划线）。
 * 靠左，不居中、不放大图标；加载时换成转圈，出错时整行变红。
 */
import { Metrics, Palette, lineHeight, paletteOf } from 'common';
import { Icon } from './Icon';

@Component
export struct PanelEmpty {
  @Prop dark: boolean = false;
  /** 说现在是什么 */
  @Prop text: string = '';
  /** 提示（可空） */
  @Prop hint: string = '';
  /** normal | danger */
  @Prop tone: string = 'normal';
  /** 行首图标名（见 Icons.gen.ets）；空串 = 不画 */
  @Prop icon: string = '';
  /** 行首记号的边长（vp）：空态默认 iconXl，错误条传 iconBase、行内提示传 iconSm */
  @Prop iconSize: number = Metrics.iconXl;
  /** 加载中：记号换成转圈 */
  @Prop busy: boolean = false;
  /** 出口的文字（空串 = 没有出口） */
  @Prop exitLabel: string = '';
  onExit: () => void = () => {
  };

  build() {
    Row() {
      Row() {
        if (this.busy) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(paletteOf(this.dark).textTertiary)
        } else if (this.icon !== '') {
          Icon({
            name: this.icon,
            side: this.iconSize,
            color: this.tone === 'danger' ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary,
          })
        }
      }
      .width(this.icon !== '' && !this.busy ? this.iconSize : Metrics.s5)
      .height(this.icon !== '' && !this.busy ? this.iconSize : lineHeight(Metrics.fontSizeSm, 'ui'))
      .justifyContent(FlexAlign.Start)
      .alignItems(VerticalAlign.Center)

      Column() {
        Text() {
          Span(this.text)
            .fontColor(this.tone === 'danger' ? paletteOf(this.dark).danger : paletteOf(this.dark).textSecondary)
          if (this.hint !== '') {
            Span(` ${this.hint}`)
              .fontColor(this.tone === 'danger' ? paletteOf(this.dark).danger : paletteOf(this.dark).textTertiary)
          }
        }
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .width('100%')
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      .justifyContent(FlexAlign.Start)

      if (this.exitLabel !== '') {
        Text(this.exitLabel)
          .fontSize(Metrics.fontSizeSm)
          .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textPrimary)
          .decoration({ type: TextDecorationType.Underline, color: paletteOf(this.dark).textPrimary })
          .height(44)
          .padding({ left: Metrics.s1_5, right: Metrics.s1 })
          .textAlign(TextAlign.Center)
          .onClick(() => {
            this.onExit();
          })
      }
    }
    .width('100%')
    .alignItems(VerticalAlign.Top)
    .constraintSize({ minHeight: 24 })
    .accessibilityText(this.tone === 'danger' ? `错误：${this.text} ${this.hint}` : this.text)
  }
}
