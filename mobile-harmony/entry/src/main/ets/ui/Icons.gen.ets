// 由 mobile-harmony/scripts/gen-icons.mjs 生成，**不要手改**。
// 源：design-system/assets/icons/lucide/（lucide-static@1.33.0）+ mobile-harmony/assets/icons/ 里补的三个。
// 重跑：在 mobile-harmony/ 下 node scripts/gen-icons.mjs

/** 一个 SVG 图元：tag 决定画什么，其余字段是按 viewBox 0 0 24 24 的坐标 */
export interface IconElement {
  tag: string;
  d?: string;
  cx?: number;
  cy?: number;
  r?: number;
  rx?: number;
  ry?: number;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  width?: number;
  height?: number;
  points?: number[][];
  fill?: string;
}

const ARROW_UP: IconElement[] = [
  { tag: 'path', d: 'm 5 12 l 7 -7 l 7 7' },
  { tag: 'path', d: 'M 12 19 V 5' },
];

const BOT: IconElement[] = [
  { tag: 'path', d: 'M 12 8 V 4 H 8' },
  { tag: 'rect', rx: 2, x: 4, y: 8, width: 16, height: 12 },
  { tag: 'path', d: 'M 2 14 h 2' },
  { tag: 'path', d: 'M 20 14 h 2' },
  { tag: 'path', d: 'M 15 13 v 2' },
  { tag: 'path', d: 'M 9 13 v 2' },
];

const CHEVRON_DOWN: IconElement[] = [
  { tag: 'path', d: 'm 6 9 l 6 6 l 6 -6' },
];

const CHEVRON_LEFT: IconElement[] = [
  { tag: 'path', d: 'm 15 18 l -6 -6 l 6 -6' },
];

const CHEVRON_RIGHT: IconElement[] = [
  { tag: 'path', d: 'm 9 18 l 6 -6 l -6 -6' },
];

const CHEVRON_UP: IconElement[] = [
  { tag: 'path', d: 'm 18 15 l -6 -6 l -6 6' },
];

const CIRCLE_STOP: IconElement[] = [
  { tag: 'path', d: 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0' },
  { tag: 'rect', rx: 1, x: 9, y: 9, width: 6, height: 6 },
];

const CLOCK: IconElement[] = [
  { tag: 'path', d: 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0' },
  { tag: 'path', d: 'M 12 6 v 6 l 4 2' },
];

const FOLDER: IconElement[] = [
  { tag: 'path', d: 'M 20 20 a 2 2 0 0 0 2 -2 V 8 a 2 2 0 0 0 -2 -2 h -7.9 a 2 2 0 0 1 -1.69 -.9 L 9.6 3.9 A 2 2 0 0 0 7.93 3 H 4 a 2 2 0 0 0 -2 2 v 13 a 2 2 0 0 0 2 2 Z' },
];

const FOLDER_OPEN: IconElement[] = [
  { tag: 'path', d: 'm 6 14 l 1.5 -2.9 A 2 2 0 0 1 9.24 10 H 20 a 2 2 0 0 1 1.94 2.5 l -1.54 6 a 2 2 0 0 1 -1.95 1.5 H 4 a 2 2 0 0 1 -2 -2 V 5 a 2 2 0 0 1 2 -2 h 3.9 a 2 2 0 0 1 1.69 .9 l .81 1.2 a 2 2 0 0 0 1.67 .9 H 18 a 2 2 0 0 1 2 2 v 2' },
];

const LAPTOP: IconElement[] = [
  { tag: 'path', d: 'M 18 5 a 2 2 0 0 1 2 2 v 8.526 a 2 2 0 0 0 .212 .897 l 1.068 2.127 a 1 1 0 0 1 -.9 1.45 H 3.62 a 1 1 0 0 1 -.9 -1.45 l 1.068 -2.127 A 2 2 0 0 0 4 15.526 V 7 a 2 2 0 0 1 2 -2 z' },
  { tag: 'path', d: 'M 20.054 15.987 H 3.946' },
];

const LIST: IconElement[] = [
  { tag: 'path', d: 'M 3 5 h .01' },
  { tag: 'path', d: 'M 3 12 h .01' },
  { tag: 'path', d: 'M 3 19 h .01' },
  { tag: 'path', d: 'M 8 5 h 13' },
  { tag: 'path', d: 'M 8 12 h 13' },
  { tag: 'path', d: 'M 8 19 h 13' },
];

const SEARCH: IconElement[] = [
  { tag: 'path', d: 'm 21 21 l -4.34 -4.34' },
  { tag: 'path', d: 'M 3 11 a 8 8 0 1 0 16 0 a 8 8 0 1 0 -16 0' },
];

const TRIANGLE_ALERT: IconElement[] = [
  { tag: 'path', d: 'm 21.73 18 l -8 -14 a 2 2 0 0 0 -3.48 0 l -8 14 A 2 2 0 0 0 4 21 h 16 a 2 2 0 0 0 1.73 -3' },
  { tag: 'path', d: 'M 12 9 v 4' },
  { tag: 'path', d: 'M 12 17 h .01' },
];

const WIFI_OFF: IconElement[] = [
  { tag: 'path', d: 'M 12 20 h .01' },
  { tag: 'path', d: 'M 8.5 16.429 a 5 5 0 0 1 7 0' },
  { tag: 'path', d: 'M 5 12.859 a 10 10 0 0 1 5.17 -2.69' },
  { tag: 'path', d: 'M 19 12.859 a 10 10 0 0 0 -2.007 -1.523' },
  { tag: 'path', d: 'M 2 8.82 a 15 15 0 0 1 4.177 -2.643' },
  { tag: 'path', d: 'M 22 8.82 a 15 15 0 0 0 -11.288 -3.764' },
  { tag: 'path', d: 'm 2 2 l 20 20' },
];

const X: IconElement[] = [
  { tag: 'path', d: 'M 18 6 L 6 18' },
  { tag: 'path', d: 'm 6 6 l 12 12' },
];

/** 按名字取图元表；名字不认识就回空表（画出来是空的，不会崩） */
export function iconElements(name: string): IconElement[] {
  if (name === 'arrow-up') {
    return ARROW_UP;
  }
  if (name === 'bot') {
    return BOT;
  }
  if (name === 'chevron-down') {
    return CHEVRON_DOWN;
  }
  if (name === 'chevron-left') {
    return CHEVRON_LEFT;
  }
  if (name === 'chevron-right') {
    return CHEVRON_RIGHT;
  }
  if (name === 'chevron-up') {
    return CHEVRON_UP;
  }
  if (name === 'circle-stop') {
    return CIRCLE_STOP;
  }
  if (name === 'clock') {
    return CLOCK;
  }
  if (name === 'folder') {
    return FOLDER;
  }
  if (name === 'folder-open') {
    return FOLDER_OPEN;
  }
  if (name === 'laptop') {
    return LAPTOP;
  }
  if (name === 'list') {
    return LIST;
  }
  if (name === 'search') {
    return SEARCH;
  }
  if (name === 'triangle-alert') {
    return TRIANGLE_ALERT;
  }
  if (name === 'wifi-off') {
    return WIFI_OFF;
  }
  if (name === 'x') {
    return X;
  }
  return [];
}
