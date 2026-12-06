/**
 * 会话运行态的状态饼（桌面 StatusPie 的手机版，照安卓端 `ui/StatusPie.tsx`）。
 *
 * 份数与桌面 `status-pie.ts` 同一套：1/3 在跑、2/3 等你、满圆跑完 / 出错。
 * 几何与 `wedgePath` 同一算法（14×14 坐标，从 12 点顺时针，半径 6）。
 *
 * 为什么用 Canvas 而不是 Path：ArkUI 的 `Path` 在 Shape/viewPort 下只出描边，
 * `fill()` 对该路径不生效（2026-11-29 在 Pura 90 模拟器实测，扇形变成月牙）。
 * Canvas 的 arc + fill 是确定的，代价是每个饼一个 2D 上下文——清单一屏最多十几行，可接受。
 *
 * 颜色是第二信号，读屏靠 `label`。`stale` = 断线：颜色退成三级灰——颜色是「此刻」的信号，
 * 断线时它已经不是此刻。
 */
import { Palette, paletteOf } from 'common';

const PIE_SIDE: number = 14;
const PIE_CENTER: number = 7;
const PIE_RADIUS: number = 6;

@Component
export struct StatusPie {
  /** running | waiting | done | failed */
  @Prop state: string = 'running';
  @Prop stale: boolean = false;
  @Prop dark: boolean = false;
  /** 读屏与无障碍用：例如「在跑」 */
  @Prop label: string = '';

  private settings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.settings);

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

  private draw(): void {
    const c: CanvasRenderingContext2D = this.ctx;
    const t: string = this.tone();
    c.clearRect(0, 0, PIE_SIDE, PIE_SIDE);

    if (this.fraction() >= 1) {
      c.beginPath();
      c.arc(PIE_CENTER, PIE_CENTER, PIE_RADIUS, 0, Math.PI * 2);
      c.fillStyle = t;
      c.fill();
      return;
    }

    // 扇形：圆心 → 12 点 → 顺时针到 fraction 的角度
    c.beginPath();
    c.moveTo(PIE_CENTER, PIE_CENTER);
    c.arc(PIE_CENTER, PIE_CENTER, PIE_RADIUS, -Math.PI / 2, -Math.PI / 2 + this.fraction() * Math.PI * 2, false);
    c.closePath();
    c.fillStyle = t;
    c.fill();

    // 外圈保持与安卓端同一观感
    c.beginPath();
    c.arc(PIE_CENTER, PIE_CENTER, PIE_RADIUS, 0, Math.PI * 2);
    c.strokeStyle = t;
    c.lineWidth = 1.5;
    c.stroke();
  }

  build() {
    Canvas(this.ctx)
      .width(PIE_SIDE)
      .height(PIE_SIDE)
      .onReady(() => {
        this.draw();
      })
      .accessibilityText(this.label)
  }
}