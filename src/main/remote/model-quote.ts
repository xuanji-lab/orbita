import { replaceModelUnsafe } from "../../shared/name-chars.ts";

/**
 * 别人写的字符串（标题、电脑名、工作区名、型号）引给模型：JSON 字符串；JSON.stringify 不转义、而 name-chars.ts 那张表里有的字
 * （C1 控制字符、行 / 段分隔符、方向控制符与方向记号）再写成 \u 转义
 */
export function quoted(text: string): string {
  return replaceModelUnsafe(JSON.stringify(text), (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
