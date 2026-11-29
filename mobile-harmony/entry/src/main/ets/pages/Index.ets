/**
 * 根页面：Navigation + NavPathStack 路由，三处内容——配对准星（未配对）/ 清单（已配对）/ 对话 / 探针。
 *
 * 为什么用 Navigation 而不是 router：下一步平板要做「清单 + 对话」双栏，Navigation 的
 * `NavigationMode` 与 NavPathStack 是唯一的升级路径；router.pushUrl 只能在页面间换，立不起双栏，
 * 两套路由并存还会争系统返回。这一版固定 `NavigationMode.Stack`（单栏），双栏等平板阶段再开。
 *
 * 多端：窗口内容尺寸（vp）由 `shell/Breakpoint.ets` 的 `WindowSizeWatcher` 盯住——
 * 2in1 自由窗口与平板分屏下不能拿整屏高度当窗口高度。宽窗口（lg/xl）里把单栏内容限到 720vp 并居中，
 * 手机与平板竖屏不受影响。
 *
 * 这一版没有协议层，四屏看的是假数据（model/Fixture.ets）：
 * - 配对页按「配对」走一遍进度就进清单；七种失败文案在配对页页脚的演示行里循环；
 * - 清单底部「开发」抽屉里能换数据集、链接状态、主题，并进协议探针页。
 * 接上真协议后：`phase` 换成真的配对状态，这几颗演示键删掉。
 */
import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { Fixture } from '../model/Fixture';
import {
  BreakpointName,
  breakpointOf,
  SMALL_HEIGHT,
  WindowSizeWatcher,
  WindowViewport,
} from '../shell/Breakpoint';
import { paletteOf } from '../theme/Tokens';
import { ChatScreen } from '../ui/ChatScreen';
import { ListScreen } from '../ui/ListScreen';
import { PairScreen } from '../ui/PairScreen';
import { Probe } from './Probe';

/** 宽窗口里单栏内容的最大宽度（vp）：再宽也不拉满，读起来不散 */
const CONTENT_MAX_WIDTH: number = 720;

@Entry
@Component
struct Index {
  /** pair | list（Navigation 首页的两态；chat / probe 走 NavPathStack） */
  @State phase: string = 'pair';
  /** 深色 = 玄 */
  @State dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected */
  @State linkKind: string = 'open';
  /** typical | dense | empty | loading | failed */
  @State scene: string = 'typical';
  /** 打开着的会话 id（'' = 没开） */
  @State openId: string = '';
  /** 断线时「最后同步」的时刻；0 = 这一轮还没断过 */
  @State lastSyncAt: number = 0;
  /** 窗口内容尺寸（vp）；拿不到窗口时按大屏兜底（900 高 = 不收紧组上限） */
  @State windowWidth: number = 360;
  @State windowHeight: number = 900;
  private stack: NavPathStack = new NavPathStack();
  private watcher: WindowSizeWatcher = new WindowSizeWatcher();

  aboutToAppear(): void {
    // 一上来跟随系统深浅色；底部「开发」抽屉里的主题键可以手动覆盖它
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.dark = ctx.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    } catch (e) {
      this.dark = false;
    }
    // 窗口内容尺寸（不是整屏）：断点与小屏判断都跟着它走
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.watcher.start(ctx, (viewport: WindowViewport) => {
        this.windowWidth = viewport.width;
        this.windowHeight = viewport.height;
      });
    } catch (e) {
      // 拿不到窗口就按大屏处理：宁可不收紧，也不要在能放下的屏幕上少露两行
      this.windowWidth = 360;
      this.windowHeight = 900;
    }
  }

  aboutToDisappear(): void {
    this.watcher.stop();
  }

  private breakpoint(): string {
    return breakpointOf(this.windowWidth);
  }

  /** lg / xl：宽窗口（平板横屏、2in1 拉大），单栏内容限宽居中 */
  private wide(): boolean {
    const bp: string = this.breakpoint();
    return bp === BreakpointName.Lg || bp === BreakpointName.Xl;
  }

  /** 演示：数据集循环 */
  private cycleScene(): void {
    if (this.scene === 'typical') {
      this.scene = 'dense';
    } else if (this.scene === 'dense') {
      this.scene = 'empty';
    } else if (this.scene === 'empty') {
      this.scene = 'loading';
    } else if (this.scene === 'loading') {
      this.scene = 'failed';
    } else {
      this.scene = 'typical';
    }
  }

  /** 演示：链接状态循环（离开 open 时记下最后同步时刻） */
  private cycleLink(): void {
    if (this.linkKind === 'open') {
      this.linkKind = 'connecting';
    } else if (this.linkKind === 'connecting') {
      this.linkKind = 'waiting';
    } else if (this.linkKind === 'waiting') {
      this.linkKind = 'stopped';
    } else if (this.linkKind === 'stopped') {
      this.linkKind = 'rejected';
    } else {
      this.linkKind = 'open';
      this.lastSyncAt = 0;
      return;
    }
    if (this.lastSyncAt === 0) {
      this.lastSyncAt = Date.now() - 2 * 60 * 1000;
    }
  }

  /** 演示：断了以后点主机条 / 重试 */
  private retry(): void {
    this.linkKind = 'connecting';
    if (this.lastSyncAt === 0) {
      this.lastSyncAt = Date.now() - 2 * 60 * 1000;
    }
    setTimeout(() => {
      this.linkKind = 'open';
    }, 800);
  }

  /** NavPathStack 的目的地：对话与协议探针（名字不带参数，会话 id 从 openId 取） */
  @Builder
  destination(name: string) {
    if (name === 'chat') {
      NavDestination() {
        ChatScreen({
          dark: this.dark,
          linkKind: this.linkKind,
          sessionId: this.openId,
          scene: this.scene,
          onBack: () => {
            this.stack.pop();
          },
          onRetry: () => {
            this.retry();
          },
          onToggleDark: () => {
            this.dark = !this.dark;
          },
        })
      }
      .hideTitleBar(true)
    } else if (name === 'probe') {
      NavDestination() {
        Probe({
          dark: this.dark,
          onBack: () => {
            this.stack.pop();
          },
        })
      }
      .hideTitleBar(true)
    }
  }

  build() {
    Stack() {
      Column() {
        Navigation(this.stack) {
          if (this.phase === 'pair') {
            PairScreen({
              dark: this.dark,
              onPaired: () => {
                this.phase = 'list';
                this.linkKind = 'open';
                this.lastSyncAt = 0;
              },
            })
          } else {
            ListScreen({
              dark: this.dark,
              linkKind: this.linkKind,
              scene: this.scene,
              small: this.windowHeight < SMALL_HEIGHT,
              hostName: Fixture.hostName,
              address: Fixture.address,
              lastSyncAt: this.lastSyncAt,
              onOpenSession: (id: string) => {
                this.openId = id;
                this.stack.pushPath({ name: 'chat' });
              },
              onRetry: () => {
                this.retry();
              },
              onToggleDark: () => {
                this.dark = !this.dark;
              },
              onCycleScene: () => {
                this.cycleScene();
              },
              onCycleLink: () => {
                this.cycleLink();
              },
              onProbe: () => {
                this.stack.pushPath({ name: 'probe' });
              },
            })
          }
        }
        .navDestination(this.destination)
        .mode(NavigationMode.Stack)
        .hideTitleBar(true)
        .hideToolBar(true)
        .width('100%')
        .height('100%')
      }
      .width('100%')
      .height('100%')
      // 宽窗口（lg/xl）限到 720vp 并居中；窄窗口里 maxWidth 等于窗宽，等于不限
      .constraintSize({ maxWidth: this.wide() ? CONTENT_MAX_WIDTH : this.windowWidth })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
