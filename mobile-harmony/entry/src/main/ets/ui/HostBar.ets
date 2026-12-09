/**
 * 清单顶上的主机条（照安卓端 `ui/HostBar.tsx`）：记号 + 电脑名 + 「在线 · 经 Tailscale」；
 * 断线时换成「正在重连… · 最后同步 23:38」，记号退三级灰；宽限窗用完（stopped）时写
 * 「电脑没开，点一下再连」，整条可点，点了重连。断线（含正在重连）时清单与对话都写断线前的旧状态。
 */
import { Copy, Metrics, Palette, TOUCH, clockOf, lineHeight, paletteOf } from 'common';
import { Icon } from './Icon';

/** 走的是哪条路：地址的类别（与电脑设置页的可绑地址同一口径） */
export function netLabel(address: string): string {
  const parts: string[] = address.split('.');
  if (parts.length === 4) {
    const a: number = Number(parts[0]);
    const b: number = Number(parts[1]);
    if (a === 100 && b >= 64 && b <= 127) {
      return Copy.viaTailscale;
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return Copy.viaLan;
    }
    if (a === 127) {
      return Copy.viaLoopback;
    }
  }
  return Copy.viaHostname;
}

/** 断线：链接不是 open（含正在重连、等下一次重试） */
export function isStale(linkKind: string): boolean {
  return linkKind !== 'open';
}

@Component
export struct HostBar {
  @Prop dark: boolean = false;
  @Prop hostName: string = '';
  /** open | connecting | waiting | stopped | rejected */
  @Prop linkKind: string = 'open';
  /** 配对时的地址，用来判「经 Tailscale / 经局域网」 */
  @Prop address: string = '';
  /** 断线时「最后同步」的时刻（Unix 毫秒）；0 = 还没有过 */
  @Prop lastSyncAt: number = 0;
  onRetry: () => void = () => {
  };
  /** 右端齿轮：进设置页（从清单可进入，不占主机条的点击语义） */
  onOpenSettings: () => void = () => {
  };

  private sub(): string {
    if (this.linkKind === 'stopped') {
      return Copy.hostStopped;
    }
    if (isStale(this.linkKind)) {
      return this.lastSyncAt > 0
        ? `${Copy.reconnecting} · ${Copy.lastSync(clockOf(this.lastSyncAt))}`
        : Copy.reconnecting;
    }
    return `${Copy.online} · ${netLabel(this.address)}`;
  }

  build() {
    Row() {
      // 主机区（可点：停止态点一下重连）。齿轮是它的兄弟，不是子节点——
      // 点齿轮不会顺带触发一次重连。
      Row() {
        Row() {
          Icon({
            name: isStale(this.linkKind) ? 'wifi-off' : 'laptop',
            side: Metrics.iconBase,
            color: isStale(this.linkKind) ? paletteOf(this.dark).textTertiary : paletteOf(this.dark).textSecondary,
          })
        }
        .width(Metrics.iconBase)
        .justifyContent(FlexAlign.Start)
        .alignItems(VerticalAlign.Center)

        Column() {
          Text(this.hostName)
            .fontSize(Metrics.fontSizeBase)
            .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
            .fontWeight(Metrics.weightSemibold)
            .fontColor(paletteOf(this.dark).textPrimary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .textAlign(TextAlign.Start)
          Text(this.sub())
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .textAlign(TextAlign.Start)
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
        .justifyContent(FlexAlign.Center)
      }
      .layoutWeight(1)
      .constraintSize({ minHeight: TOUCH + Metrics.s3 })
      .padding({ left: Metrics.s4, right: Metrics.s2 })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        if (this.linkKind === 'stopped') {
          this.onRetry();
        }
      })
      .accessibilityText(`${this.hostName}，${this.sub()}`)

      // 行尾：设置（钉右内缘，44 触控盒，图标 24）
      Row() {
        Icon({ name: 'settings', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
      }
      .width(TOUCH)
      .height(TOUCH)
      .justifyContent(FlexAlign.Center)
      .borderRadius(Metrics.radiusPill)
      .margin({ right: Metrics.s2 })
      .onClick(() => {
        this.onOpenSettings();
      })
      .accessibilityText(Copy.settings)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
