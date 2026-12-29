/** JSON.stringify 不转义的、模型会当成换行或会倒转显示的几种字：行 / 段分隔符、改写文字方向的控制符 */
const UNSAFE = /[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** 别人写的字符串（标题、电脑名、工作区名、型号）引给模型：JSON 字符串，外加上面那几种写成 \u 转义 */
export function quoted(text: string): string {
  return JSON.stringify(text).replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
