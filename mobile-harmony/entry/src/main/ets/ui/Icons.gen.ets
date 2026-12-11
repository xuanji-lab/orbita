// 由 mobile-harmony/scripts/gen-icons.mjs 生成，**不要手改**。
// 源：design-system/assets/icons/lucide/（lucide-static） + mobile-harmony/assets/icons/ 里补的几个。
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

const BOOKMARK: string = 'M 17 3 a 2 2 0 0 1 2 2 v 15 a 1 1 0 0 1 -1.496 .868 l -4.512 -2.578 a 2 2 0 0 0 -1.984 0 l -4.512 2.578 A 1 1 0 0 1 5 20 V 5 a 2 2 0 0 1 2 -2 z';

const BOT: string = 'M 12 8 V 4 H 8 M 6 8 H 18 A 2 2 0 0 1 20 10 V 18 A 2 2 0 0 1 18 20 H 6 A 2 2 0 0 1 4 18 V 10 A 2 2 0 0 1 6 8 Z M 2 14 h 2 M 20 14 h 2 M 15 13 v 2 M 9 13 v 2';

const CHEVRON_DOWN: string = 'M 6 9 l 6 6 l 6 -6';

const CHEVRON_LEFT: string = 'M 15 18 l -6 -6 l 6 -6';

const CHEVRON_RIGHT: string = 'M 9 18 l 6 -6 l -6 -6';

const CHEVRON_UP: string = 'M 18 15 l -6 -6 l -6 6';

const CHECK: string = 'M 20 6 L 9 17 l -5 -5';

const CIRCLE_STOP: string = 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0 M 10 9 H 14 A 1 1 0 0 1 15 10 V 14 A 1 1 0 0 1 14 15 H 10 A 1 1 0 0 1 9 14 V 10 A 1 1 0 0 1 10 9 Z';

const CLOCK: string = 'M 2 12 a 10 10 0 1 0 20 0 a 10 10 0 1 0 -20 0 M 12 6 v 6 l 4 2';

const COPY: string = 'M 10 8 H 20 A 2 2 0 0 1 22 10 V 20 A 2 2 0 0 1 20 22 H 10 A 2 2 0 0 1 8 20 V 10 A 2 2 0 0 1 10 8 Z M 4 16 c -1.1 0 -2 -.9 -2 -2 V 4 c 0 -1.1 .9 -2 2 -2 h 10 c 1.1 0 2 .9 2 2';

const FOLDER: string = 'M 20 20 a 2 2 0 0 0 2 -2 V 8 a 2 2 0 0 0 -2 -2 h -7.9 a 2 2 0 0 1 -1.69 -.9 L 9.6 3.9 A 2 2 0 0 0 7.93 3 H 4 a 2 2 0 0 0 -2 2 v 13 a 2 2 0 0 0 2 2 Z';

const FILE: string = 'M 6 22 a 2 2 0 0 1 -2 -2 V 4 a 2 2 0 0 1 2 -2 h 8 a 2.4 2.4 0 0 1 1.704 .706 l 3.588 3.588 A 2.4 2.4 0 0 1 20 8 v 12 a 2 2 0 0 1 -2 2 z M 14 2 v 5 a 1 1 0 0 0 1 1 h 5';

const FOLDER_OPEN: string = 'M 6 14 l 1.5 -2.9 A 2 2 0 0 1 9.24 10 H 20 a 2 2 0 0 1 1.94 2.5 l -1.54 6 a 2 2 0 0 1 -1.95 1.5 H 4 a 2 2 0 0 1 -2 -2 V 5 a 2 2 0 0 1 2 -2 h 3.9 a 2 2 0 0 1 1.69 .9 l .81 1.2 a 2 2 0 0 0 1.67 .9 H 18 a 2 2 0 0 1 2 2 v 2';

const IMAGE: string = 'M 5 3 H 19 A 2 2 0 0 1 21 5 V 19 A 2 2 0 0 1 19 21 H 5 A 2 2 0 0 1 3 19 V 5 A 2 2 0 0 1 5 3 Z M 7 9 a 2 2 0 1 0 4 0 a 2 2 0 1 0 -4 0 M 21 15 l -3.086 -3.086 a 2 2 0 0 0 -2.828 0 L 6 21';

const LAPTOP: string = 'M 18 5 a 2 2 0 0 1 2 2 v 8.526 a 2 2 0 0 0 .212 .897 l 1.068 2.127 a 1 1 0 0 1 -.9 1.45 H 3.62 a 1 1 0 0 1 -.9 -1.45 l 1.068 -2.127 A 2 2 0 0 0 4 15.526 V 7 a 2 2 0 0 1 2 -2 z M 20.054 15.987 H 3.946';

const LIST: string = 'M 3 5 h .01 M 3 12 h .01 M 3 19 h .01 M 8 5 h 13 M 8 12 h 13 M 8 19 h 13';

const PAPERCLIP: string = 'M 16 6 l -8.414 8.586 a 2 2 0 0 0 2.829 2.829 l 8.414 -8.586 a 4 4 0 1 0 -5.657 -5.657 l -8.379 8.551 a 6 6 0 1 0 8.485 8.485 l 8.379 -8.551';

const PLUS: string = 'M 5 12 h 14 M 12 5 v 14';

const QUOTE: string = 'M 16 3 a 2 2 0 0 0 -2 2 v 6 a 2 2 0 0 0 2 2 a 1 1 0 0 1 1 1 v 1 a 2 2 0 0 1 -2 2 a 1 1 0 0 0 -1 1 v 2 a 1 1 0 0 0 1 1 a 6 6 0 0 0 6 -6 V 5 a 2 2 0 0 0 -2 -2 z M 5 3 a 2 2 0 0 0 -2 2 v 6 a 2 2 0 0 0 2 2 a 1 1 0 0 1 1 1 v 1 a 2 2 0 0 1 -2 2 a 1 1 0 0 0 -1 1 v 2 a 1 1 0 0 0 1 1 a 6 6 0 0 0 6 -6 V 5 a 2 2 0 0 0 -2 -2 z';

const SEARCH: string = 'M 21 21 l -4.34 -4.34 M 3 11 a 8 8 0 1 0 16 0 a 8 8 0 1 0 -16 0';

const SETTINGS: string = 'M 9.671 4.136 a 2.34 2.34 0 0 1 4.659 0 a 2.34 2.34 0 0 0 3.319 1.915 a 2.34 2.34 0 0 1 2.33 4.033 a 2.34 2.34 0 0 0 0 3.831 a 2.34 2.34 0 0 1 -2.33 4.033 a 2.34 2.34 0 0 0 -3.319 1.915 a 2.34 2.34 0 0 1 -4.659 0 a 2.34 2.34 0 0 0 -3.32 -1.915 a 2.34 2.34 0 0 1 -2.33 -4.033 a 2.34 2.34 0 0 0 0 -3.831 A 2.34 2.34 0 0 1 6.35 6.051 a 2.34 2.34 0 0 0 3.319 -1.915 M 9 12 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0';

const SHARE_2: string = 'M 8.59 13.51 l 6.83 3.98 M 15.41 6.51 l -6.82 3.98 M 15 5 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0 M 3 12 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0 M 15 19 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0';

const TRASH_2: string = 'M 10 11 v 6 M 14 11 v 6 M 19 6 v 14 a 2 2 0 0 1 -2 2 H 7 a 2 2 0 0 1 -2 -2 V 6 M 3 6 h 18 M 8 6 V 4 a 2 2 0 0 1 2 -2 h 4 a 2 2 0 0 1 2 2 v 2';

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
  if (name === 'bookmark') {
    return BOOKMARK;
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
  if (name === 'copy') {
    return COPY;
  }
  if (name === 'folder') {
    return FOLDER;
  }
  if (name === 'file') {
    return FILE;
  }
  if (name === 'folder-open') {
    return FOLDER_OPEN;
  }
  if (name === 'image') {
    return IMAGE;
  }
  if (name === 'laptop') {
    return LAPTOP;
  }
  if (name === 'list') {
    return LIST;
  }
  if (name === 'paperclip') {
    return PAPERCLIP;
  }
  if (name === 'plus') {
    return PLUS;
  }
  if (name === 'quote') {
    return QUOTE;
  }
  if (name === 'search') {
    return SEARCH;
  }
  if (name === 'settings') {
    return SETTINGS;
  }
  if (name === 'share-2') {
    return SHARE_2;
  }
  if (name === 'trash-2') {
    return TRASH_2;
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
