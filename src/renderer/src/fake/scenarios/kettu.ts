/**
 * kettu：与 Kettu 对拍用的那套数据（habit-tracker / notes-api 两个工作区、七条会话）。
 * 盘上的样子与在跑会话的流式消息来自真实例录像（recordings/kettu.json）；
 * 下面只手写一段罐头回复：在任意会话里发一句话，agent 先流一段话、读一个文件、
 * 列出计划并停下等你回答两个问题，然后这一轮结束。
 */
import type { JsonValue } from "@earendil-works/pi-protocol";
import { PLAN_TOOL_NAME, type PlanItem } from "@shared/plan";
import { recording } from "../recordings.ts";
import { scenarioFromRecording, type ReplyMessage } from "../scenario.ts";

const QUESTION_SCOPE = "Should the change cover only this project, or the shared helpers too?";
const QUESTION_TESTS = "Do you want tests added in the same change?";
// 每一项按 update_plan 的 PlanItem 检查，整体又是可序列化的 JSON（进事件与转录）
const PLAN: JsonValue[] = [
  { text: "Agree on the scope", status: "waiting", waitingFor: "waiting for your answer" } satisfies PlanItem,
  { text: "Agree on tests", status: "waiting", waitingFor: "waiting for your answer" } satisfies PlanItem,
  { text: "Make the change", status: "pending" } satisfies PlanItem,
  { text: "Run the test suite", status: "pending" } satisfies PlanItem,
];

const reply: ReplyMessage[] = [
  {
    pauseMs: 700,
    think: "The user wants a follow-up on this task. I should check the project layout before proposing anything.",
    say: "Sure, let me look at the project first.",
    tool: {
      name: "read",
      input: { path: "README.md" },
      output: "# habit-tracker\n\nDaily check-ins, streaks and a weekly report.\n",
      runMs: 450,
    },
  },
  {
    pauseMs: 900,
    tool: {
      name: PLAN_TOOL_NAME,
      input: { items: PLAN, confirm: [QUESTION_SCOPE, QUESTION_TESTS] },
      output:
        "Plan updated: 0/4 done. Waiting: Agree on the scope (waiting for your answer); Agree on tests (waiting for your answer). Plan shown to the user. Your turn pauses here.",
      details: { plan: PLAN, awaiting: true },
      runMs: 30,
    },
  },
  {
    pauseMs: 800,
    say: [
      "Before I change anything I need two answers.",
      "",
      `**1. ${QUESTION_SCOPE}**`,
      "",
      "1. **Only this project (Recommended)** — smallest change, easy to review.",
      "2. **Shared helpers too** — fixes every caller at once, touches more files.",
      "",
      `**2. ${QUESTION_TESTS}**`,
      "",
      "1. **Yes** — one test per edge case.",
      "2. **No** — I will list the cases for you to add later.",
    ].join("\n"),
  },
];

export default scenarioFromRecording("kettu", recording("kettu"), recording("common"), { reply });
