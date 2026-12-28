/**
 * 名字里不收的字：控制字符（C0、DEL、C1）、行 / 段分隔符（U+2028 / U+2029）、改写文字方向的控制符
 * （LRE…RLO、LRI…PDI）、落单的代理项。新起的人名、团队名、电脑名、工作区名含这些就拒，
 * 与互联电脑上助手的 name_refused 同一张表。早先已经存下的名字照常读、照常显示；拼进给模型看的字之前过 oneLineName，
 * 一个名字在模型那里只占一行、不带看不见的控制符。
 */
// eslint-disable-next-line no-control-regex
const REFUSED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;
// eslint-disable-next-line no-control-regex
const REFUSED_ALL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/gu;

export function hasRefusedNameChar(value: string): boolean {
  return REFUSED.test(value);
}

export function oneLineName(value: string): string {
  return value.replace(REFUSED_ALL, " ").replace(/\s+/g, " ").trim();
}
