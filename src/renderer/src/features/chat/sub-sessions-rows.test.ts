import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { describe, it } from "node:test";
import type { ChannelMessage } from "@shared/channel";
import {
  childActivityOf,
  elapsedText,
  groupPanelRows,
  handoffRowState,
  handoffEngineLabel,
  handoffSecondLine,
  nextTickIn,
  panelGroupOf,
  panelRowState,
  panelSecondLine,
  STUCK_MS,
  subSessionRowStatus,
  subSessionStatusOf,
  type SubSessionEngineSlots,
  type SubSessionRowStatus,
} from "./sub-sessions-rows.ts";

describe("subSessionRowStatus", () => {
  it("channelStatus waiting：不管 running 是什么都判 waiting", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "waiting", running: true }), "waiting");
  });

  it("在跑、非 waiting：判 running", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "running", running: true }), "running");
  });

  it("通道 done / failed、不在跑：判对应终态", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "done", running: false }), "done");
    strictEqual(subSessionRowStatus({ channelStatus: "failed", running: false }), "failed");
  });

  it("通道 running（只有 task）、不在跑：判 idle", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "running", running: false }), "idle");
  });

  it("channelStatus 缺席：按 running 走，否则 idle", () => {
    strictEqual(subSessionRowStatus({ channelStatus: undefined, running: false }), "idle");
  });

  it("通道 interrupted、不在跑：判 interrupted", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "interrupted", running: false }), "interrupted");
  });

  it("stopped 压过 running——用户终止了就别再拿在跑引导用户", () => {
    strictEqual(subSessionRowStatus({ channelStatus: "stopped", running: true }), "stopped");
    strictEqual(subSessionRowStatus({ channelStatus: "stopped", running: false }), "stopped");
  });
});

describe("subSessionStatusOf", () => {
  const engine = (running: readonly string[]): SubSessionEngineSlots => ({
    phaseOf: (id: string) => (running.includes(id) ? "turn" : "idle"),
  });

  it("子在跑：通道只有 task（channelStatus running）也判 running", () => {
    strictEqual(subSessionStatusOf("c1", "running", engine(["c1"])), "running");
  });

  it("子不在跑、通道也没报终态：判 idle——通道开着不等于在跑", () => {
    strictEqual(subSessionStatusOf("c1", "running", engine([])), "idle");
  });

  it("waiting 压过 phase；没有摘要也按槽走", () => {
    strictEqual(subSessionStatusOf("c1", "waiting", engine(["c1"])), "waiting");
    strictEqual(subSessionStatusOf("c1", undefined, engine(["c1"])), "running");
  });
});

// ───────────── 列表层重做（2026-11-22）─────────────

const msg = (kind: ChannelMessage["kind"], text: string, createdAt = 1): ChannelMessage => ({
  id: `${kind}-${createdAt}`,
  from: kind === "task" || kind === "reply" || kind === "stop" ? "parent" : "child",
  author: kind === "stop" ? "user" : "model",
  kind,
  text,
  delivery: "steer",
  createdAt,
});
const callLine = (toolName: string, input: unknown): string =>
  `${toolName} · ${String((input as { command?: string } | null)?.command ?? "")}`;

describe("childActivityOf（转录尾巴 → 正在跑的调用）", () => {
  it("最后一条工具记录还在 running：取它与它的开始时刻", () => {
    const activity = childActivityOf([
      { role: "assistant", timestamp: 10, content: [{ type: "toolCall", toolCallId: "a", toolName: "bash", input: { command: "bun run test" } }] },
      { role: "tool", status: "running", toolCallId: "a", toolName: "bash", input: { command: "bun run test" }, timestamp: 12 },
    ]);
    deepStrictEqual(activity, { toolName: "bash", input: { command: "bun run test" }, since: 12 });
  });
  it("发出了调用、结果还没落盘：取 assistant 那条的时刻", () => {
    const activity = childActivityOf([
      { role: "assistant", timestamp: 20, content: [{ type: "toolCall", toolCallId: "b", toolName: "read", input: { path: "a.ts" } }] },
    ]);
    strictEqual(activity?.since, 20);
  });
  it("调用都有结果、或最后是用户消息：不在跑工具", () => {
    strictEqual(
      childActivityOf([
        { role: "assistant", timestamp: 1, content: [{ type: "toolCall", toolCallId: "c", toolName: "bash", input: {} }] },
        { role: "tool", status: "complete", toolCallId: "c", toolName: "bash", input: {}, timestamp: 2 },
        { role: "assistant", timestamp: 3, content: [{ type: "text" }] },
      ]),
      null,
    );
    strictEqual(childActivityOf([{ role: "user", timestamp: 1 }]), null);
  });
});

describe("panelRowState（活 phase 决定在跑，尾巴只决定卡住与在跑什么）", () => {
  const activity = (since: number) => ({ toolName: "bash", input: {}, since });
  it("引擎没在跑：即使通道开着、尾巴有未答工具，也只能 idle——重启不能复活死轮", () => {
    strictEqual(
      panelRowState({ channelStatus: "running", enginePhaseRunning: false, activity: activity(0), now: STUCK_MS * 2 }),
      "idle",
    );
  });
  it("同一个调用超过十分钟：stuck；正好十分钟还不算", () => {
    const base = { channelStatus: "running" as const, enginePhaseRunning: true };
    strictEqual(panelRowState({ ...base, activity: activity(0), now: STUCK_MS + 1 }), "stuck");
    strictEqual(panelRowState({ ...base, activity: activity(0), now: STUCK_MS }), "running");
  });
  it("通道已关（done / failed / interrupted / stopped）时尾巴里残留的 running 记录不算在跑", () => {
    strictEqual(
      panelRowState({ channelStatus: "done", enginePhaseRunning: false, activity: activity(0), now: 1 }),
      "done",
    );
    strictEqual(
      panelRowState({ channelStatus: "failed", enginePhaseRunning: false, activity: activity(0), now: STUCK_MS * 2 }),
      "failed",
    );
    strictEqual(
      panelRowState({ channelStatus: "interrupted", enginePhaseRunning: false, activity: activity(0), now: STUCK_MS * 2 }),
      "interrupted",
    );
    strictEqual(
      panelRowState({ channelStatus: "stopped", enginePhaseRunning: false, activity: activity(0), now: STUCK_MS * 2 }),
      "stopped",
    );
  });
  it("没有在跑的调用、引擎也闲着：idle（不是 running）", () => {
    strictEqual(
      panelRowState({ channelStatus: "running", enginePhaseRunning: false, activity: null, now: 1 }),
      "idle",
    );
  });
});

describe("groupPanelRows（要你看 → 在跑 → 已交回 → 已停止）", () => {
  it("组序固定、空组不出现；失败与在问你同组，问你的在前", () => {
    const rows = [
      { id: "d", state: "done" as const, lastAt: 5, since: null },
      { id: "f", state: "failed" as const, lastAt: 9, since: null },
      { id: "w", state: "waiting" as const, lastAt: 1, since: null },
      { id: "s", state: "stopped" as const, lastAt: 3, since: null },
    ];
    deepStrictEqual(
      groupPanelRows(rows).map((group) => [group.group, group.rows.map((row) => row.id)]),
      [
        ["attention", ["w", "f"]],
        ["handed", ["d"]],
        ["stopped", ["s"]],
      ],
    );
  });
  it("在跑组：卡住的在前，其余跑得久的在前", () => {
    const rows = [
      { id: "new", state: "running" as const, lastAt: 0, since: 300 },
      { id: "old", state: "running" as const, lastAt: 0, since: 100 },
      { id: "stuck", state: "stuck" as const, lastAt: 0, since: 200 },
    ];
    deepStrictEqual(groupPanelRows(rows)[0]?.rows.map((row) => row.id), ["stuck", "old", "new"]);
  });
  it("已交回组新的在前；idle 与用户停的同在「已停止」组", () => {
    strictEqual(panelGroupOf("idle"), "stopped");
    const rows = [
      { id: "a", state: "done" as const, lastAt: 1, since: null },
      { id: "b", state: "done" as const, lastAt: 2, since: null },
    ];
    deepStrictEqual(groupPanelRows(rows)[0]?.rows.map((row) => row.id), ["b", "a"]);
  });
});

describe("panelSecondLine（各状态第二行说什么）", () => {
  const base = { activity: null, planStep: null, messages: undefined };
  it("在跑：正在执行的调用 + 走表起点，等宽", () => {
    const line = panelSecondLine(
      { ...base, state: "running", activity: { toolName: "bash", input: { command: "bun run test" }, since: 42 } },
      callLine,
      zh,
    );
    deepStrictEqual(line, { text: "bash · bun run test", lead: null, since: 42, mono: true, tone: "default" });
  });
  it("卡住：句首「卡住了」，黄色", () => {
    const line = panelSecondLine(
      { ...base, state: "stuck", activity: { toolName: "bash", input: { command: "bun run dist:win" }, since: 0 } },
      callLine,
      zh,
    );
    strictEqual(line.lead, "卡住了");
    strictEqual(line.tone, "warning");
  });
  it("在跑但没在跑工具：计划在做的步优先，没有就「在想」", () => {
    strictEqual(panelSecondLine({ ...base, state: "running", planStep: "对照截图逐张核" }, callLine, zh).text, "对照截图逐张核");
    strictEqual(panelSecondLine({ ...base, state: "running" }, callLine, zh).text, "在想");
  });
  it("在问你 / 失败 / 已交回：通道里那条的第一行（不是「完成」两个字）", () => {
    const messages = [msg("task", "任务"), msg("question", "要不要带右栏？\n细节", 2)];
    strictEqual(panelSecondLine({ ...base, state: "waiting", messages }, callLine, zh).text, "要不要带右栏？");
    const failed = [msg("task", "任务"), msg("failed", "\n分支被删了\n第二行", 2)];
    deepStrictEqual(
      panelSecondLine({ ...base, state: "failed", messages: failed }, callLine, zh),
      { text: "分支被删了", lead: null, since: null, mono: false, tone: "danger" },
    );
    const done = [msg("task", "任务"), msg("done", "三张截图都一致\n\n- 详情", 2)];
    strictEqual(panelSecondLine({ ...base, state: "done", messages: done }, callLine, zh).text, "三张截图都一致");
  });
  it("系统收尾显示可读分类；模型自己的 failed / done 仍用正文第一行", () => {
    const quota = [{ ...msg("failed", "429 quota\n第二行", 2), author: "system" as const, endCause: "quota" as const }];
    strictEqual(panelSecondLine({ ...base, state: "failed", messages: quota }, callLine, zh).text, "额度用尽或请求受限");
    const interrupted = [
      { ...msg("interrupted", "app exited", 2), author: "system" as const, endCause: "app-exit" as const },
    ];
    strictEqual(panelSecondLine({ ...base, state: "interrupted", messages: interrupted }, callLine, zh).text, "应用退出时中断");
    strictEqual(panelGroupOf("interrupted"), "attention");
    const explicit = [msg("failed", "分支被删了\n第二行", 2)];
    strictEqual(panelSecondLine({ ...base, state: "failed", messages: explicit }, callLine, zh).text, "分支被删了");
  });
  it("通道正文拉不到：退到状态词，不写「读取失败」", () => {
    strictEqual(panelSecondLine({ ...base, state: "done" }, callLine, zh).text, zh.subSessions.rowStatus.done);
  });
  it("用户终止的：「你停止了它」，不再是「还没说话」", () => {
    const stopped = [msg("task", "任务"), msg("stop", "", 2)];
    strictEqual(panelSecondLine({ ...base, state: "stopped", messages: stopped }, callLine, zh).text, "你停止了它");
    strictEqual(panelSecondLine({ ...base, state: "stopped" }, callLine, en).text, "You stopped it");
  });
});

describe("走表与时长", () => {
  it("没有在跑项不走表；不到一分钟每秒跳；都过一分钟对齐到最早的下一分钟", () => {
    strictEqual(nextTickIn([], 0), null);
    strictEqual(nextTickIn([0], 12_300), 700);
    strictEqual(nextTickIn([0, 30_000], 130_000), 20_000);
  });
  it("时长：秒 / 分钟 / 小时 + 分", () => {
    strictEqual(elapsedText(45_000, zh), "45 秒");
    strictEqual(elapsedText(192_000, zh), "3 分钟");
    strictEqual(elapsedText(3_900_000, zh), "1 小时 5 分");
  });
});

describe("交给互联电脑的那些（交接）", () => {
  const view = {
    state: "running" as const,
    host: "gpubox",
    checkedAt: 1000,
    unreachableSince: null,
  };
  const when = (at: number): string => `@${at}`;

  it("状态映射：卡住 = 在问你（进「要你看」组）；做完 / 失败 / 停了各归各组", () => {
    deepStrictEqual(
      (["running", "blocked", "done", "failed", "stopped"] as const).map((state) => handoffRowState({ state })),
      ["running", "waiting", "done", "failed", "stopped"],
    );
    strictEqual(panelGroupOf(handoffRowState({ state: "blocked" })), "attention");
  });

  it("第二行：在哪台上跑；连不上写上次查到的时刻（还没查到过另说）；卡住写问题；失败写分类不写原文；停了说谁停的", () => {
    strictEqual(handoffSecondLine(view, zh, when).text, "在 gpubox 上跑");
    const down = handoffSecondLine({ ...view, unreachableSince: 2000 }, zh, when);
    strictEqual(down.text, "连不上 · 上次查到 @1000");
    strictEqual(down.tone, "warning");
    strictEqual(handoffSecondLine({ ...view, unreachableSince: 2000, checkedAt: null }, en, when).text, "can't reach · not checked yet");
    strictEqual(handoffSecondLine({ ...view, state: "blocked", lastLine: "用 v1 还是 v2？" }, zh, when).text, "用 v1 还是 v2？");
    strictEqual(handoffSecondLine({ ...view, state: "failed", failure: { code: "auth", detail: "401 Please run /login" } }, zh, when).text, "gpubox 上的 Claude Code 登录失效了");
    strictEqual(handoffSecondLine({ ...view, state: "failed", failure: { code: "failed", detail: "Traceback ..." } }, zh, when).text, "gpubox 上这一轮失败了");
    strictEqual(handoffSecondLine({ ...view, state: "stopped", stoppedBy: "agent" }, zh, when).text, "智能体停了它");
    strictEqual(handoffSecondLine({ ...view, state: "stopped", stoppedBy: "user" }, zh, when).text, zh.subSessions.stoppedByYou);
    // 交回了的不再说连不上：结果已经在手里
    strictEqual(handoffSecondLine({ ...view, state: "done", lastLine: "做完了", unreachableSince: 2000 }, zh, when).text, "做完了");
  });

  it("我自己的服务跑的：在跑时第二行是「在哪台上跑 · 型号 · 我的服务」；交回了照旧写结果；钥匙类失败不说成 Claude Code 登录失效", () => {
    const own = { ...view, agent: { providerName: "DeepSeek", modelId: "deepseek-chat" } };
    const names = (id: string): string => (id === "deepseek-chat" ? "DeepSeek Chat" : "");
    strictEqual(handoffEngineLabel(own, names, zh), "DeepSeek Chat · 我的服务");
    strictEqual(handoffEngineLabel(own, names, en), "DeepSeek Chat · my service");
    strictEqual(handoffEngineLabel({ agent: { providerName: "X", modelId: "raw-id" } }, names, zh), "raw-id · 我的服务");
    strictEqual(handoffEngineLabel({}, names, zh), "");
    strictEqual(handoffSecondLine(own, zh, when, "DeepSeek Chat · 我的服务").text, "在 gpubox 上跑 · DeepSeek Chat · 我的服务");
    strictEqual(handoffSecondLine(own, en, when, "DeepSeek Chat · my service").text, `${en.subSessions.handoff.runningOn("gpubox")} · DeepSeek Chat · my service`);
    strictEqual(handoffSecondLine(view, zh, when).text, "在 gpubox 上跑");
    strictEqual(handoffSecondLine({ ...own, state: "done", lastLine: "做完了" }, zh, when, "DeepSeek Chat · 我的服务").text, "做完了");
    strictEqual(handoffSecondLine({ ...own, state: "failed", failure: { code: "auth", detail: "401 invalid api key" } }, zh, when).text, "gpubox 上这一轮失败了");
  });

  it("没确认起没起来的那一笔收了尾：没起来、说不准、电脑已移走各说各的，红色；原文不进第二行", () => {
    const failed = (code: "not-started" | "unconfirmed" | "gone") => ({ ...view, state: "failed" as const, failure: { code, detail: "claude not found (tried PATH)" } });
    const lines = (["not-started", "unconfirmed", "gone"] as const).map((code) => [handoffSecondLine(failed(code), zh, when), handoffSecondLine(failed(code), en, when)] as const);
    deepStrictEqual(
      lines.map(([z, e]) => [z.text, e.text]),
      [
        ["gpubox 上没能开始", "Didn't start on gpubox"],
        ["没能确认 gpubox 上开始了；跑了结果也不回到这里，点开看那条会话", "Couldn't confirm it started on gpubox; if it ran, the result won't come back here. Open that session to check"],
        ["这台设备上已经没有 gpubox", "gpubox is no longer set up here"],
      ],
    );
    for (const [z, e] of lines) {
      strictEqual(z.tone, "danger");
      strictEqual(e.tone, "danger");
      strictEqual(z.text.includes("claude not found"), false);
    }
  });
});
