/**
 * Ability → 页面的事件通道名（走 `UIAbilityContext.eventHub`）。
 *
 * 为什么不让 `EntryAbility` 直接调 Controller：Ability 拿着页面实例会在页面重建（断点变化、窗口
 * 重建）后指向一个死壳子；而 `Controller` 活在页面里（`pages/Index.ets` 的 `aboutToAppear` 组装）。
 * 所以这里只发一个**事件名**，页面自己按真状态（phase / link）决定要不要恢复，Ability 不碰业务。
 *
 * 只登记真的有人用的事件：多一个没人订阅的名字就是一份会过期的契约。
 */
export class AppEvent {
  /** 回到前台（`EntryAbility.onForeground`）：页面据此调 `Controller.resume()` */
  static readonly Foreground: string = 'orbita.app.foreground';
}
