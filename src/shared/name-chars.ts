/**
 * 名字里不收的字：控制字符（C0、DEL、C1）、行 / 段分隔符（U+2028 / U+2029）、改写文字方向的控制符
 * （LRE…RLO、LRI…PDI）、落单的代理项。新起的人名、团队名、电脑名、工作区名含这些就拒，
 * 与互联电脑上助手的 name_refused 同一张表。早先已经存下的名字照常读、照常显示；拼进给模型看的字之前过 oneLineName，
 * 一个名字在模型那里只占一行、不带看不见的控制符。
 */
/** 改写文字方向的控制符：LRE…RLO、LRI…PDI */
const DIRECTION_CONTROLS = "\u202a-\u202e\u2066-\u2069";
/** 方向记号 ALM、LRM、RLM：名字里照收（同名册的老规矩当格式字符），进模型的字里照样换掉 */
const DIRECTION_MARKS = "\u061c\u200e\u200f";
const CONTROLS_AND_BREAKS = "\u0000-\u001f\u007f-\u009f\u2028\u2029";

const REFUSED = new RegExp(`[${CONTROLS_AND_BREAKS}${DIRECTION_CONTROLS}]|\\p{Cs}`, "u");
/** 给模型看的字里不留的字，只有这一张：上面那些，加上方向记号 */
const MODEL_UNSAFE = new RegExp(`[${CONTROLS_AND_BREAKS}${DIRECTION_CONTROLS}${DIRECTION_MARKS}]|\\p{Cs}`, "gu");

/** 把那张表里的每个字换成 by(它)：oneLineName、oneLinePath 与 model-quote.ts 的 quoted 都经这里 */
export function replaceModelUnsafe(value: string, by: (char: string) => string): string {
  return value.replace(MODEL_UNSAFE, by);
}

export function hasRefusedNameChar(value: string): boolean {
  return REFUSED.test(value);
}

export function oneLineName(value: string): string {
  return replaceModelUnsafe(value, () => " ").replace(/\s+/g, " ").trim();
}

/**
 * 路径（工作区、附加文件夹、家目录、cwd、程序位置）拼进给模型的字之前：同一张表里的字换成 U+FFFD，空格原样留着
 * （路径里的两个空格是真的两个空格）。一条路径在模型那里只占一行；换掉的地方看得出来，不会被当成另一条路径用
 */
export function oneLinePath(value: string): string {
  return replaceModelUnsafe(value, () => "�");
}

/**
 * 别处来的一段字（另一个进程的报错、子会话的回答、ssh 的原话）放进给模型的列表里当一行：收成一行再截到 max 个字。
 * 列表里的每一行都从这里出，一段字不能在列表里另起一行冒充一条
 */
export function oneRow(value: string, max: number): string {
  return Array.from(oneLineName(value)).slice(0, max).join("");
}
