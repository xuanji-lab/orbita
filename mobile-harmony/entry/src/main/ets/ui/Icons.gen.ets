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

const ARROW_DOWN: string = 'M 12 5 v 14 M 19 12 l -7 7 l -7 -7';

const ARROW_UP: string = 'M 5 12 l 7 -7 l 7 7 M 12 19 V 5';

const BELL_OFF: string = 'M 10.268 21 a 2 2 0 0 0 3.464 0 M 17 17 H 4 a 1 1 0 0 1 -.74 -1.673 C 4.59 13.956 6 12.499 6 8 a 6 6 0 0 1 .258 -1.742 M 2 2 l 20 20 M 8.668 3.01 A 6 6 0 0 1 18 8 c 0 2.687 .77 4.653 1.707 6.05';

const BOT: string = 'M 12 8 V 4 H 8 M 2 14 h 2 M 20 14 h 2 M 15 13 v 2 M 9 13 v 2';

const CHEVRON_DOWN: string = 'M 6 9 l 6 6 l 6 -6';

const CHEVRON_LEFT: string = 'M 15 18 l -6 -6 l 6 -6';

const CHEVRON_RIGHT: string = 'M 9 18 l 6 -6 l -6 -6';

const CHEVRON_UP: string = 'M 18 15 l -6 -6 l -6 6';

const CHECK: string = 'M 20 6 L 9 17 l -5 -5';

const CIRCLE_STOP: string = 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0';

const CLOCK: string = 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0 M 12 6 v 6 l 4 2';

const FOLDER: string = 'M 20 20 a 2 2 0 0 0 2 -2 V 8 a 2 2 0 0 0 -2 -2 h -7.9 a 2 2 0 0 1 -1.69 -.9 L 9.6 3.9 A 2 2 0 0 0 7.93 3 H 4 a 2 2 0 0 0 -2 2 v 13 a 2 2 0 0 0 2 2 Z';

const FOLDER_OPEN: string = 'M 6 14 l 1.5 -2.9 A 2 2 0 0 1 9.24 10 H 20 a 2 2 0 0 1 1.94 2.5 l -1.54 6 a 2 2 0 0 1 -1.95 1.5 H 4 a 2 2 0 0 1 -2 -2 V 5 a 2 2 0 0 1 2 -2 h 3.9 a 2 2 0 0 1 1.69 .9 l .81 1.2 a 2 2 0 0 0 1.67 .9 H 18 a 2 2 0 0 1 2 2 v 2';

const LAPTOP: string = 'M 18 5 a 2 2 0 0 1 2 2 v 8.526 a 2 2 0 0 0 .212 .897 l 1.068 2.127 a 1 1 0 0 1 -.9 1.45 H 3.62 a 1 1 0 0 1 -.9 -1.45 l 1.068 -2.127 A 2 2 0 0 0 4 15.526 V 7 a 2 2 0 0 1 2 -2 z M 20.054 15.987 H 3.946';

const LIST: string = 'M 3 5 h .01 M 3 12 h .01 M 3 19 h .01 M 8 5 h 13 M 8 12 h 13 M 8 19 h 13';

const SEARCH: string = 'M 21 21 l -4.34 -4.34 M 3 11 a 8 8 0 1 0 16 0 a 8 8 0 1 0 -16 0';

const SETTINGS: string = 'M 9.671 4.136 a 2.34 2.34 0 0 1 4.659 0 a 2.34 2.34 0 0 0 3.319 1.915 a 2.34 2.34 0 0 1 2.33 4.033 a 2.34 2.34 0 0 0 0 3.831 a 2.34 2.34 0 0 1 -2.33 4.033 a 2.34 2.34 0 0 0 -3.319 1.915 a 2.34 2.34 0 0 1 -4.659 0 a 2.34 2.34 0 0 0 -3.32 -1.915 a 2.34 2.34 0 0 1 -2.33 -4.033 a 2.34 2.34 0 0 0 0 -3.831 A 2.34 2.34 0 0 1 6.35 6.051 a 2.34 2.34 0 0 0 3.319 -1.915 M 9 12 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0';

const TRIANGLE_ALERT: string = 'M 21.73 18 l -8 -14 a 2 2 0 0 0 -3.48 0 l -8 14 A 2 2 0 0 0 4 21 h 16 a 2 2 0 0 0 1.73 -3 M 12 9 v 4 M 12 17 h .01';

const UNDO_2: string = 'M 9 14 L 4 9 l 5 -5 M 4 9 h 10.5 a 5.5 5.5 0 0 1 5.5 5.5 a 5.5 5.5 0 0 1 -5.5 5.5 H 11';

const WIFI_OFF: string = 'M 12 20 h .01 M 8.5 16.429 a 5 5 0 0 1 7 0 M 5 12.859 a 10 10 0 0 1 5.17 -2.69 M 19 12.859 a 10 10 0 0 0 -2.007 -1.523 M 2 8.82 a 15 15 0 0 1 4.177 -2.643 M 22 8.82 a 15 15 0 0 0 -11.288 -3.764 M 2 2 l 20 20';

const X: string = 'M 18 6 L 6 18 M 6 6 l 12 12';

/** 按名字取合并后的 path；名字不认识就回空串（画出来是空的，不会崩） */
export function iconPath(name: string): string {
  if (name === 'arrow-down') {
    return ARROW_DOWN;
  }
  if (name === 'arrow-up') {
    return ARROW_UP;
  }
  if (name === 'bell-off') {
    return BELL_OFF;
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
  if (name === 'check') {
    return CHECK;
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
  if (name === 'settings') {
    return SETTINGS;
  }
  if (name === 'triangle-alert') {
    return TRIANGLE_ALERT;
  }
  if (name === 'undo-2') {
    return UNDO_2;
  }
  if (name === 'wifi-off') {
    return WIFI_OFF;
  }
  if (name === 'x') {
    return X;
  }
  return '';
}
