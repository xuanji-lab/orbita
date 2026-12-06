/**
 * 外接键盘的按键判据（纯函数，只回答「这个事件是不是某某键」）。
 *
 * 为什么单独一个文件：清单与对话两屏都要认 Esc，对话还要认 Ctrl / ⌘ + Enter，
 * 判据写两份就会分家（一处认 meta、一处不认）。这里只做判定，动作留给各自屏幕。
 *
 * 只认 `KeyType.Down`：按下与松开各来一次，松开时不动作，否则一次敲键会触发两遍。
 * 触控不受影响——这些判据只在 `onKeyEvent` / `onKeyPreIme` 的回调里被调用。
 */
import { KeyCode } from '@kit.InputKit';

/** 是不是「按下」（松开也来一次，所有动作只认按下） */
export function isKeyDown(event: KeyEvent): boolean {
  return event.type === KeyType.Down;
}

/**
 * 修饰键按住了没有：Ctrl 或 ⌘（metaKey = 1）。
 *
 * `getModifierKeyState` 官方只支持 Ctrl / Alt / Shift，⌘ 没有对应名字，只能看 `metaKey`
 * （文档：元键，即紧挨 Ctrl / Alt、带窗口 logo 的那颗，1 = 按住）；拿不到就按「没按」处理，
 * 宁可不发也不要误吞一次回车换行。
 *
 * 修饰键名字大小写在两处文档里不一致（官方文档写 'Ctrl'，SDK 注释写 'ctrl'），
 * 先试大写、不认再试小写，两步都在 try 里（传错名字会抛 401）。
 */
export function hasCommand(event: KeyEvent): boolean {
  if (event.metaKey === 1) {
    return true;
  }
  try {
    if (event.getModifierKeyState?.(['Ctrl']) === true) {
      return true;
    }
    return event.getModifierKeyState?.(['ctrl']) === true;
  } catch (e) {
    return false;
  }
}

/** Ctrl / ⌘ + Enter：发送（输入框为空时不发，由调用方判） */
export function isSendCombo(event: KeyEvent): boolean {
  return isKeyDown(event) && event.keyCode === KeyCode.KEYCODE_ENTER && hasCommand(event);
}

/** Esc：返回 / 清除搜索 */
export function isEscape(event: KeyEvent): boolean {
  return isKeyDown(event) && event.keyCode === KeyCode.KEYCODE_ESCAPE;
}

/** ↑ */
export function isUp(event: KeyEvent): boolean {
  return isKeyDown(event) && event.keyCode === KeyCode.KEYCODE_DPAD_UP;
}

/** ↓ */
export function isDown(event: KeyEvent): boolean {
  return isKeyDown(event) && event.keyCode === KeyCode.KEYCODE_DPAD_DOWN;
}

/** 回车 / 小键盘回车 */
export function isEnter(event: KeyEvent): boolean {
  return isKeyDown(event) &&
    (event.keyCode === KeyCode.KEYCODE_ENTER || event.keyCode === KeyCode.KEYCODE_NUMPAD_ENTER);
}

/**
 * 键盘移动选中行后的落点：没有选中时 ↓ 落到第一行、↑ 落到最后一行，到头就停住（不绕回）。
 * `current` 是旧下标（-1 = 没选），`count` 是当前可移动的行数。
 */
export function nextIndex(current: number, count: number, delta: number): number {
  if (count <= 0) {
    return -1;
  }
  if (current < 0) {
    return delta > 0 ? 0 : count - 1;
  }
  const target: number = current + delta;
  if (target < 0) {
    return 0;
  }
  if (target > count - 1) {
    return count - 1;
  }
  return target;
}
