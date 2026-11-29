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
  { tag: 'path', d: 'm5 12 7-7 7 7' },
  { tag: 'path', d: 'M12 19V5' },
];

const BOT: IconElement[] = [
  { tag: 'path', d: 'M12 8V4H8' },
  { tag: 'rect', rx: 2, x: 4, y: 8, width: 16, height: 12 },
  { tag: 'path', d: 'M2 14h2' },
  { tag: 'path', d: 'M20 14h2' },
  { tag: 'path', d: 'M15 13v2' },
  { tag: 'path', d: 'M9 13v2' },
];

const CHEVRON_DOWN: IconElement[] = [
  { tag: 'path', d: 'm6 9 6 6 6-6' },
];

const CHEVRON_LEFT: IconElement[] = [
  { tag: 'path', d: 'm15 18-6-6 6-6' },
];

const CHEVRON_RIGHT: IconElement[] = [
  { tag: 'path', d: 'm9 18 6-6-6-6' },
];

const CHEVRON_UP: IconElement[] = [
  { tag: 'path', d: 'm18 15-6-6-6 6' },
];

const CIRCLE_STOP: IconElement[] = [
  { tag: 'circle', cx: 12, cy: 12, r: 10 },
  { tag: 'rect', rx: 1, x: 9, y: 9, width: 6, height: 6 },
];

const CLOCK: IconElement[] = [
  { tag: 'circle', cx: 12, cy: 12, r: 10 },
  { tag: 'path', d: 'M12 6v6l4 2' },
];

const FOLDER: IconElement[] = [
  { tag: 'path', d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' },
];

const FOLDER_OPEN: IconElement[] = [
  { tag: 'path', d: 'm6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2' },
];

const LAPTOP: IconElement[] = [
  { tag: 'path', d: 'M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z' },
  { tag: 'path', d: 'M20.054 15.987H3.946' },
];

const LIST: IconElement[] = [
  { tag: 'path', d: 'M3 5h.01' },
  { tag: 'path', d: 'M3 12h.01' },
  { tag: 'path', d: 'M3 19h.01' },
  { tag: 'path', d: 'M8 5h13' },
  { tag: 'path', d: 'M8 12h13' },
  { tag: 'path', d: 'M8 19h13' },
];

const SEARCH: IconElement[] = [
  { tag: 'path', d: 'm21 21-4.34-4.34' },
  { tag: 'circle', cx: 11, cy: 11, r: 8 },
];

const TRIANGLE_ALERT: IconElement[] = [
  { tag: 'path', d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' },
  { tag: 'path', d: 'M12 9v4' },
  { tag: 'path', d: 'M12 17h.01' },
];

const WIFI_OFF: IconElement[] = [
  { tag: 'path', d: 'M12 20h.01' },
  { tag: 'path', d: 'M8.5 16.429a5 5 0 0 1 7 0' },
  { tag: 'path', d: 'M5 12.859a10 10 0 0 1 5.17-2.69' },
  { tag: 'path', d: 'M19 12.859a10 10 0 0 0-2.007-1.523' },
  { tag: 'path', d: 'M2 8.82a15 15 0 0 1 4.177-2.643' },
  { tag: 'path', d: 'M22 8.82a15 15 0 0 0-11.288-3.764' },
  { tag: 'path', d: 'm2 2 20 20' },
];

const X: IconElement[] = [
  { tag: 'path', d: 'M18 6 6 18' },
  { tag: 'path', d: 'm6 6 12 12' },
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
