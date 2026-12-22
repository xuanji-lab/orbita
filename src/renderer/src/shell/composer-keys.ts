/**
 * 输入卡与表单输入框的按键规则。抽成纯函数只为一件事：**能被测试钉住**。
 *
 * 这条规则踩过坑：中文输入法里 Enter 是「确认候选词」，浏览器照样派发 keydown。
 * 不判组词状态就会把还没上屏的词当成一条消息发出去——用户按的是确认，不是发送。
 */
export interface SubmitKeyEvent {
  key: string;
  shiftKey: boolean;
  /** 输入法组词中。现代浏览器给 `KeyboardEvent.isComposing` */
  isComposing: boolean;
  /** 组词中的历史信号：部分输入法只把 keyCode 置成 229，不置 isComposing */
  keyCode: number;
}

/** 这一下按键属于输入法组词（确认候选词、上屏英文等），不是给应用的快捷键 */
function isComposingKey(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** Enter 发送；Shift+Enter 换行；**组词中的 Enter 一律不是发送**。 */
export function isSubmitKey(event: SubmitKeyEvent): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey) return false;
  if (isComposingKey(event)) return false;
  return true;
}

/**
 * 表单输入框的按键。形状直接对上 React 的 `KeyboardEvent`，调用处把事件原样传进来，
 * 不用每处再拼一遍 `nativeEvent.isComposing`。
 */
export interface FieldKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  keyCode: number;
  nativeEvent: { isComposing: boolean };
}

/**
 * 表单输入框的「提交」键，两种：
 * - `"enter"`：单行框。任何 Enter 都算，Shift+Enter 也算——单行框没有换行可做，
 *   按住 Shift 敲 Enter 的人要的还是提交，这也是加这条规则之前的行为，不动它。
 * - `"mod-enter"`：多行框。只认 Cmd/Ctrl+Enter，裸 Enter 留给换行。
 *
 * 两种都一样：**组词中的 Enter 不是提交**（同 isSubmitKey 的那条事故）。
 */
export function isFieldSubmitKey(event: FieldKeyEvent, kind: "enter" | "mod-enter"): boolean {
  if (event.key !== "Enter") return false;
  if (isComposingKey({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return false;
  if (kind === "mod-enter") return event.metaKey || event.ctrlKey;
  return true;
}
