/**
 * 根页面：三屏用一个状态切（pair | list | chat），data / 链接 / 主题都放在这里。
 *
 * 这一版没有协议层，四屏看的是假数据（model/Fixture.ets）：
 * - 配对页按「配对」走一遍进度就进清单；七种失败文案在配对页页脚的演示行里循环；
 * - 清单底部「开发」抽屉里能换数据集（典型 / 满载 / 空 / 加载 / 读失败）、换链接状态
 *   （在线 / 正在重连 / 等重试 / 电脑没开 / 被电脑忘掉）、切主题、进协议探针页。
 * 接上真协议后：`pair` 换成真的配对流程，这几颗演示键删掉。
 */
import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { Fixture } from '../model/Fixture';
import { paletteOf } from '../theme/Tokens';
import { ChatScreen } from '../ui/ChatScreen';
import { ListScreen } from '../ui/ListScreen';
import { PairScreen } from '../ui/PairScreen';

@Entry
@Component
struct Index {
  /** pair | list | chat */
  @State screen: string = 'pair';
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

  aboutToAppear(): void {
    // 一上来跟随系统深浅色；底部「开发」抽屉里的主题键可以手动覆盖它
    try {
      const ctx: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.dark = ctx.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    } catch (e) {
      this.dark = false;
    }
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

  build() {
    Column() {
      if (this.screen === 'pair') {
        PairScreen({
          dark: this.dark,
          onPaired: () => {
            this.screen = 'list';
            this.linkKind = 'open';
            this.lastSyncAt = 0;
          },
        })
      } else if (this.screen === 'list') {
        ListScreen({
          dark: this.dark,
          linkKind: this.linkKind,
          scene: this.scene,
          hostName: Fixture.hostName,
          address: Fixture.address,
          lastSyncAt: this.lastSyncAt,
          onOpenSession: (id: string) => {
            this.openId = id;
            this.screen = 'chat';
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
            this.getUIContext().getRouter().pushUrl({ url: 'pages/Probe' }).catch(() => {
            });
          },
        })
      } else {
        ChatScreen({
          dark: this.dark,
          linkKind: this.linkKind,
          sessionId: this.openId,
          scene: this.scene,
          onBack: () => {
            this.screen = 'list';
          },
          onRetry: () => {
            this.retry();
          },
          onToggleDark: () => {
            this.dark = !this.dark;
          },
        })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
