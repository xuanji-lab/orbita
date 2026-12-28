/**
 * 「布局」页签的三行：每个取值一张带缩略图的卡。缩略图写成数据（ThumbSpec），
 * LayoutThumb 照着画——画法与「哪个取值长什么样」分开，测试能直接比结构。
 * 表都用 Record 按取值键控：给 ProcessView / SidebarInterconnectLayout 加一个值而不补卡，typecheck 就过不去。
 */
import { sidebarInterconnectOf, type AppSettings, type ProcessView, type SidebarInterconnectLayout } from "../../../../shared/settings.ts";
import type { Messages } from "../../messages-en.ts";

/** 状态卡的两档（存的是 localStorage 的布尔，见 chat-status-flag.ts） */
export type ChatStatusChoice = "hidden" | "shown";

export type ThumbPart =
  /** 用户那条消息：靠右的一枚气泡 */
  | { kind: "bubble" }
  /** 一行字；meta 是更淡更细的那种（计数、用时） */
  | { kind: "line"; width: number; tone: "text" | "meta" }
  /** 一轮的抬头条（「工作了 N 秒 · …」） */
  | { kind: "head" }
  /** 带框的一组行。chips > 0 = 这一行下面挂几枚小标签（按块的段）；chips = 0 = 前面一枚图标的单行 */
  | { kind: "box"; rows: readonly { width: number; chips: number }[] }
  /** 分组标题的短条（侧栏的「互联」「工作区」） */
  | { kind: "label" }
  /** 侧栏顶上的两段切换，左段选中 */
  | { kind: "segments" }
  /** 底部的输入框 */
  | { kind: "composer" };

export interface ThumbSpec {
  /** 左边的侧栏；null = 只画对话区 */
  side: readonly ThumbPart[] | null;
  main: readonly ThumbPart[];
  /** 对话那一列：铺满 / 居中收窄 / 靠左收窄（右边让给状态卡） */
  column: "full" | "center" | "start";
  /** 对话区右上角的状态卡 */
  statusCard: boolean;
}

export interface LayoutChoice<V extends string> {
  value: V;
  name: (t: Messages) => string;
  thumb: ThumbSpec;
}

/** 卡的顺序 = 表里写的顺序 */
function choices<V extends string>(table: Record<V, Omit<LayoutChoice<V>, "value">>): readonly LayoutChoice<V>[] {
  return (Object.keys(table) as V[]).map((value) => ({ value, ...table[value] }));
}

const ANSWER: readonly ThumbPart[] = [
  { kind: "line", width: 92, tone: "text" },
  { kind: "line", width: 58, tone: "text" },
];

const PROCESS_VIEW_TABLE: Record<ProcessView, Omit<LayoutChoice<ProcessView>, "value">> = {
  chapters: {
    name: (t) => t.settings.processViewChapters,
    thumb: {
      side: null,
      column: "full",
      statusCard: false,
      main: [
        { kind: "bubble" },
        { kind: "head" },
        { kind: "box", rows: [{ width: 62, chips: 2 }, { width: 78, chips: 2 }] },
        ...ANSWER,
      ],
    },
  },
  flat: {
    name: (t) => t.settings.processViewFlat,
    thumb: {
      side: null,
      column: "full",
      statusCard: false,
      main: [
        { kind: "bubble" },
        { kind: "head" },
        {
          kind: "box",
          rows: [
            { width: 56, chips: 0 },
            { width: 34, chips: 0 },
            { width: 70, chips: 0 },
            { width: 64, chips: 0 },
            { width: 38, chips: 0 },
          ],
        },
        ...ANSWER,
      ],
    },
  },
  steps: {
    name: (t) => t.settings.processViewSteps,
    thumb: {
      side: null,
      column: "full",
      statusCard: false,
      main: [
        { kind: "bubble" },
        { kind: "line", width: 18, tone: "meta" },
        { kind: "line", width: 52, tone: "text" },
        { kind: "line", width: 44, tone: "meta" },
        { kind: "line", width: 70, tone: "text" },
        { kind: "line", width: 40, tone: "meta" },
        ...ANSWER,
      ],
    },
  },
};

export const PROCESS_VIEW_CHOICES = choices(PROCESS_VIEW_TABLE);

const CHAT_AREA: readonly ThumbPart[] = [
  { kind: "line", width: 40, tone: "text" },
  { kind: "line", width: 64, tone: "text" },
];

const SIDEBAR_TABLE: Record<SidebarInterconnectLayout, Omit<LayoutChoice<SidebarInterconnectLayout>, "value">> = {
  together: {
    name: (t) => t.settings.sidebarInterconnectTogether,
    thumb: {
      side: [
        { kind: "label" },
        { kind: "box", rows: [{ width: 70, chips: 0 }, { width: 54, chips: 0 }, { width: 62, chips: 0 }] },
        { kind: "label" },
        { kind: "line", width: 72, tone: "text" },
        { kind: "line", width: 56, tone: "text" },
      ],
      main: CHAT_AREA,
      column: "full",
      statusCard: false,
    },
  },
  apart: {
    name: (t) => t.settings.sidebarInterconnectApart,
    thumb: {
      side: [
        { kind: "segments" },
        { kind: "line", width: 72, tone: "text" },
        { kind: "line", width: 56, tone: "text" },
        { kind: "line", width: 66, tone: "text" },
        { kind: "line", width: 48, tone: "text" },
      ],
      main: CHAT_AREA,
      column: "full",
      statusCard: false,
    },
  },
};

export const SIDEBAR_INTERCONNECT_CHOICES = choices(SIDEBAR_TABLE);

const CONVERSATION: readonly ThumbPart[] = [
  { kind: "bubble" },
  { kind: "line", width: 60, tone: "text" },
  { kind: "line", width: 86, tone: "text" },
  { kind: "line", width: 50, tone: "text" },
  { kind: "composer" },
];

const CHAT_STATUS_TABLE: Record<ChatStatusChoice, Omit<LayoutChoice<ChatStatusChoice>, "value">> = {
  hidden: {
    name: (t) => t.chatStatus.toggleHidden,
    thumb: { side: null, main: CONVERSATION, column: "center", statusCard: false },
  },
  shown: {
    name: (t) => t.chatStatus.toggleShown,
    thumb: { side: null, main: CONVERSATION, column: "start", statusCard: true },
  },
};

export const CHAT_STATUS_CHOICES = choices(CHAT_STATUS_TABLE);

export const chatStatusChoiceOf = (on: boolean): ChatStatusChoice => (on ? "shown" : "hidden");

export type LayoutRow = "processView" | "chatStatus" | "sidebarInterconnect";

export interface LayoutGroup {
  id: "chat" | "sidebar";
  rows: readonly LayoutRow[];
}

/** 页上的分组与行：先改对话的两行，再改侧栏的一行；互联关着时侧栏那组不出现 */
export function layoutGroups(interconnectOn: boolean): readonly LayoutGroup[] {
  const chat: LayoutGroup = { id: "chat", rows: ["processView", "chatStatus"] };
  return interconnectOn ? [chat, { id: "sidebar", rows: ["sidebarInterconnect"] }] : [chat];
}

/** 设置文件里两项的当前选中值；缺席按各自的出厂默认 */
export function layoutChosen(settings: Pick<AppSettings, "processView" | "sidebarInterconnect">): {
  processView: ProcessView;
  sidebarInterconnect: SidebarInterconnectLayout;
} {
  return { processView: settings.processView ?? "chapters", sidebarInterconnect: sidebarInterconnectOf(settings) };
}
