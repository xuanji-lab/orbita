/**
 * 「布局」页签的三行：每个取值一张卡，卡里是那个取值下真实界面的缩小版（带真字）。
 * 缩小版写成数据（ThumbSpec），LayoutThumb 照着画——画法与「哪个取值长什么样」分开，测试能直接比结构与字。
 * 表都用 Record 按取值键控：给 ProcessView / SidebarInterconnectLayout 加一个值而不补卡，typecheck 就过不去。
 */
import { sidebarInterconnectOf, type AppSettings, type ProcessView, type SidebarInterconnectLayout } from "../../../../shared/settings.ts";
import type { Messages } from "../../messages-en.ts";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";

/** 状态卡的两档（存的是 localStorage 的布尔，见 chat-status-flag.ts） */
export type ChatStatusChoice = "hidden" | "shown";

/** 缩小版里用到的图标，与真界面同一枚（ChatView 的 stepIcon / 侧栏 / 状态卡） */
export type ThumbIcon = "message-square" | "file-text" | "search" | "pencil-line" | "terminal" | "layers" | "folder" | "users" | typeof FEATURE_ICON.holdReports;

/** 过程框里的一行：按块 = 一段话 + 下面这段用到的工具小标签；铺开 = 一步一行 */
export type ThumbBoxRow =
  | { kind: "chapter"; text: string; tail: string; chips: readonly string[] }
  | { kind: "step"; icon: ThumbIcon; text: string; arg: string | null };

export type ThumbPart =
  /** 用户那条消息：靠右的一枚气泡 */
  | { kind: "bubble"; text: string }
  /** 一轮的抬头（「工作了 19.0 秒 · 写了 1 个文件」）；folded = 收着，后面是向右的 chevron */
  | { kind: "head"; text: string; folded: boolean }
  /** 带框的过程 */
  | { kind: "box"; rows: readonly ThumbBoxRow[] }
  /** 正文（智能体说的话 / 回答）；lines = 最多几行 */
  | { kind: "text"; text: string; lines: number }
  /** 逐步铺开里每段话下面那行淡色的计数 */
  | { kind: "meta"; text: string }
  /** 底部的输入框，里面是占位字 */
  | { kind: "composer"; text: string };

/** 侧栏里的一行 */
export interface ThumbSideRow {
  icon: ThumbIcon | "dot" | null;
  text: string;
  tail: string | null;
  strong: boolean;
  selected: boolean;
}

export type ThumbSidePart =
  /** 侧栏顶上的两段切换，左段选中 */
  | { kind: "segments"; items: readonly [string, string] }
  /** 分组标题（「互联」「任务」），后面一枚向下的 chevron */
  | { kind: "label"; text: string }
  /** 互联的团队卡：一个框里的几行 */
  | { kind: "team"; rows: readonly ThumbSideRow[] }
  | { kind: "row"; row: ThumbSideRow };

/** 对话区右上角的状态卡：几行带开关的设置，下面是「进度」一节 */
export interface ThumbStatusCard {
  toggles: readonly { icon: ThumbIcon; text: string; on: boolean }[];
  progress: { label: string; count: string; steps: readonly string[] };
}

export interface ThumbSpec {
  /** 左边的侧栏；null = 只画对话区 */
  side: readonly ThumbSidePart[] | null;
  main: readonly ThumbPart[];
  /** 对话那一列：铺满 / 居中收窄 / 靠左收窄（右边让给状态卡） */
  column: "full" | "center" | "start";
  statusCard: ThumbStatusCard | null;
}

export interface LayoutChoice<V extends string> {
  value: V;
  name: (t: Messages) => string;
  thumb: (t: Messages) => ThumbSpec;
}

/** 卡的顺序 = 表里写的顺序 */
function choices<V extends string>(table: Record<V, Omit<LayoutChoice<V>, "value">>): readonly LayoutChoice<V>[] {
  return (Object.keys(table) as V[]).map((value) => ({ value, ...table[value] }));
}

/** 三张过程图共用的那一轮：两段话、四次工具调用、一句回答。文件名与命令不随界面语言变 */
export function sampleTurn(t: Messages) {
  const sample = t.settings.layoutSample;
  const tools = {
    read: { icon: "file-text", verb: t.chat.stepVerb.read, arg: "train.py", rollup: t.chat.rollupTool("read") },
    search: { icon: "search", verb: t.chat.stepVerb.search, arg: "warmup", rollup: "grep" },
    edit: { icon: "pencil-line", verb: t.chat.stepVerb.edit, arg: "train.py", rollup: t.chat.rollupTool("edit") },
    command: { icon: "terminal", verb: t.chat.stepVerb.command, arg: "pytest -q", rollup: "bash" },
  } as const;
  const sections = [
    { say: sample.say1, seconds: "9.0", tools: [tools.read, tools.search] },
    { say: sample.say2, seconds: "10.0", tools: [tools.edit, tools.command] },
  ];
  return {
    prompt: sample.prompt,
    answer: sample.answer,
    head: `${t.chat.processWorked(t.chat.seconds("19.0"))} · ${t.chat.headline.wroteFiles(1)}`,
    sections: sections.map((section) => ({
      say: section.say,
      chips: section.tools.map((tool) => `${tool.verb} ${tool.arg}`),
      steps: section.tools.map((tool) => ({ icon: tool.icon, verb: tool.verb, arg: tool.arg })),
      meta: [
        `${t.chat.worked} ${t.chat.seconds(section.seconds)}`,
        t.chat.tools(section.tools.length),
        ...section.tools.map((tool) => `${tool.rollup} 1`),
      ].join(" · "),
    })),
  };
}

const PROCESS_VIEW_TABLE: Record<ProcessView, Omit<LayoutChoice<ProcessView>, "value">> = {
  chapters: {
    name: (t) => t.settings.processViewChapters,
    thumb: (t) => {
      const turn = sampleTurn(t);
      return {
        side: null,
        column: "full",
        statusCard: null,
        main: [
          { kind: "bubble", text: turn.prompt },
          { kind: "head", text: turn.head, folded: false },
          {
            kind: "box",
            rows: turn.sections.map((section) => ({
              kind: "chapter",
              text: section.say,
              tail: t.chat.processSteps(section.steps.length),
              chips: section.chips,
            })),
          },
          { kind: "text", text: turn.answer, lines: 3 },
        ],
      };
    },
  },
  flat: {
    name: (t) => t.settings.processViewFlat,
    thumb: (t) => {
      const turn = sampleTurn(t);
      return {
        side: null,
        column: "full",
        statusCard: null,
        main: [
          { kind: "bubble", text: turn.prompt },
          { kind: "head", text: turn.head, folded: false },
          {
            kind: "box",
            rows: turn.sections.flatMap((section): ThumbBoxRow[] => [
              { kind: "step", icon: "message-square", text: section.say, arg: null },
              ...section.steps.map((step): ThumbBoxRow => ({ kind: "step", icon: step.icon, text: step.verb, arg: step.arg })),
            ]),
          },
          { kind: "text", text: turn.answer, lines: 2 },
        ],
      };
    },
  },
  steps: {
    name: (t) => t.settings.processViewSteps,
    thumb: (t) => {
      const turn = sampleTurn(t);
      return {
        side: null,
        column: "full",
        statusCard: null,
        main: [
          { kind: "bubble", text: turn.prompt },
          ...turn.sections.flatMap((section): ThumbPart[] => [
            { kind: "text", text: section.say, lines: 2 },
            { kind: "meta", text: section.meta },
          ]),
          { kind: "text", text: turn.answer, lines: 3 },
        ],
      };
    },
  },
};

export const PROCESS_VIEW_CHOICES = choices(PROCESS_VIEW_TABLE);

/** 状态卡与侧栏两行的对话区：同一轮，过程收着（出厂的按块），下面是输入框 */
function conversation(t: Messages): readonly ThumbPart[] {
  const turn = sampleTurn(t);
  return [
    { kind: "bubble", text: turn.prompt },
    { kind: "head", text: turn.head, folded: true },
    { kind: "text", text: turn.answer, lines: 4 },
    { kind: "composer", text: t.chat.placeholderReply },
  ];
}

function localRows(t: Messages, count: number): ThumbSideRow[] {
  const sample = t.settings.layoutSample;
  return [sample.title, sample.localTitle2, sample.localTitle3].slice(0, count).map((text, index) => ({
    icon: null,
    text,
    tail: index === 0 ? null : t.time.ageDays(2),
    strong: false,
    selected: index === 0,
  }));
}

const SIDEBAR_TABLE: Record<SidebarInterconnectLayout, Omit<LayoutChoice<SidebarInterconnectLayout>, "value">> = {
  together: {
    name: (t) => t.settings.sidebarInterconnectTogether,
    thumb: (t) => {
      const sample = t.settings.layoutSample;
      return {
        side: [
          { kind: "label", text: t.sidebar.sideLinked },
          {
            kind: "team",
            rows: [
              { icon: "layers", text: sample.team, tail: null, strong: false, selected: false },
              { icon: "folder", text: sample.sharedWorkspace, tail: null, strong: true, selected: false },
              { icon: "dot", text: sample.linkedTitle, tail: t.time.ageDays(2), strong: false, selected: false },
              { icon: "users", text: t.teammates.row(2, 1), tail: null, strong: false, selected: false },
            ],
          },
          { kind: "label", text: t.sidebar.tasks },
          ...localRows(t, 2).map((row): ThumbSidePart => ({ kind: "row", row })),
        ],
        main: conversation(t),
        column: "full",
        statusCard: null,
      };
    },
  },
  apart: {
    name: (t) => t.settings.sidebarInterconnectApart,
    thumb: (t) => ({
      side: [
        { kind: "segments", items: [t.sidebar.sideLocal, t.sidebar.sideLinked] },
        { kind: "label", text: t.sidebar.tasks },
        ...localRows(t, 3).map((row): ThumbSidePart => ({ kind: "row", row })),
      ],
      main: conversation(t),
      column: "full",
      statusCard: null,
    }),
  },
};

export const SIDEBAR_INTERCONNECT_CHOICES = choices(SIDEBAR_TABLE);

function statusCard(t: Messages): ThumbStatusCard {
  const steps = t.settings.layoutSample.plan;
  return {
    toggles: [
      { icon: FEATURE_ICON.holdReports, text: t.channelHold.toggleName, on: true },
      { icon: "message-square", text: t.comments.status.name, on: false },
    ],
    progress: { label: t.chatStatus.progress, count: t.chatStatus.planCount(steps.length, steps.length), steps },
  };
}

const CHAT_STATUS_TABLE: Record<ChatStatusChoice, Omit<LayoutChoice<ChatStatusChoice>, "value">> = {
  hidden: {
    name: (t) => t.chatStatus.toggleHidden,
    thumb: (t) => ({ side: null, main: conversation(t), column: "center", statusCard: null }),
  },
  shown: {
    name: (t) => t.chatStatus.toggleShown,
    thumb: (t) => ({ side: null, main: conversation(t), column: "start", statusCard: statusCard(t) }),
  },
};

export const CHAT_STATUS_CHOICES = choices(CHAT_STATUS_TABLE);

export const chatStatusChoiceOf = (on: boolean): ChatStatusChoice => (on ? "shown" : "hidden");

export type LayoutRow = "processView" | "chatStatus" | "sidebarInterconnect";

export interface LayoutGroup {
  id: "chat" | "sidebar";
  rows: readonly LayoutRow[];
}

/**
 * 页上的分组与行：先改对话的两行，再改侧栏的一行。侧栏那组只在互联开着、且至少在一个团队里时出现——
 * 没有团队侧栏里就没有团队卡片，这一问无从谈起。teamCount 为 null = 团队名单还没读到：先不出，读到再出，不闪进闪出
 */
export function layoutGroups(input: { interconnectOn: boolean; teamCount: number | null }): readonly LayoutGroup[] {
  const chat: LayoutGroup = { id: "chat", rows: ["processView", "chatStatus"] };
  const sidebar = input.interconnectOn && input.teamCount !== null && input.teamCount > 0;
  return sidebar ? [chat, { id: "sidebar", rows: ["sidebarInterconnect"] }] : [chat];
}

/** 设置文件里两项的当前选中值；缺席按各自的出厂默认 */
export function layoutChosen(settings: Pick<AppSettings, "processView" | "sidebarInterconnect">): {
  processView: ProcessView;
  sidebarInterconnect: SidebarInterconnectLayout;
} {
  return { processView: settings.processView ?? "chapters", sidebarInterconnect: sidebarInterconnectOf(settings) };
}
