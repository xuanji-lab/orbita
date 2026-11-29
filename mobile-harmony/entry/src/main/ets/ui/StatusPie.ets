/**
 * 会话运行态的状态饼（桌面 StatusPie 的手机版，照安卓端 `ui/StatusPie.tsx`）。
 *
 * 份数与桌面 `status-pie.ts` 同一套：1/3 在跑、2/3 等你、满圆跑完 / 出错。
 * 几何与 `wedgePath` 同一算法（viewBox 0 0 10 10，从 12 点顺时针，半径 4.25）：
 *   a = fraction * 2π；x = 5 + r·sin(a)；y = 5 − r·cos(a)
 *   `M5 5 V(5−r) A r r 0 largeArc 1 x y Z`
 *
 * 颜色是第二信号，读屏靠 `label`。`stale` = 断线：颜色退成三级灰——颜色是「此刻」的信号，
 * 断线时它已经不是此刻。
 */
import { Palette, paletteOf } from '../theme/Tokens';

@Component
export struct StatusPie {
  /** running | waiting | done | failed */
  @Prop state: string = 'running';
  @Prop stale: boolean = false;
  @Prop dark: boolean = false;
  /** 读屏与无障碍用：例如「在跑」 */
  @Prop label: string = '';

  private tone(): string {
    const p: Palette = paletteOf(this.dark);
    if (this.stale) {
      return p.textTertiary;
    }
    if (this.state === 'running') {
      return p.info;
    }
    if (this.state === 'waiting') {
      return p.warning;
    }
    if (this.state === 'done') {
      return p.success;
    }
    return p.danger;
  }

  private fraction(): number {
    if (this.state === 'running') {
      return 1 / 3;
    }
    if (this.state === 'waiting') {
      return 2 / 3;
    }
    return 1;
  }

  /** 扇形路径（满圆不走这里，用整圆画） */
  private wedge(): string {
    const f: number = this.fraction();
    const r: number = 4.25;
    const a: number = f * 2 * Math.PI;
    const x: number = 5 + r * Math.sin(a);
    const y: number = 5 - r * Math.cos(a);
    const largeArc: number = f > 0.5 ? 1 : 0;
    return `M5 5 V${(5 - r).toFixed(2)} A${r} ${r} 0 ${largeArc} 1 ${x.toFixed(2)} ${y.toFixed(2)} Z`;
  }

  build() {
    Stack() {
      if (this.fraction() >= 1) {
        Circle({ width: 8.5, height: 8.5 })
          .fill(this.tone())
      } else {
        Path()
          .width(10)
          .height(10)
          .commands(this.wedge())
          .fill(this.tone())
        Circle({ width: 8.5, height: 8.5 })
          .fill(Color.Transparent)
          .stroke(this.tone())
          .strokeWidth(1.5)
      }
    }
    .width(10)
    .height(10)
    .accessibilityText(this.label)
  }
}
