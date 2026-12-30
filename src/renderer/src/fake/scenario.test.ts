import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { replyTimeline } from "./live.ts";
import { canonical, matchCall, parseFakeParams, pickSessions, scenarioFromRecording, shiftTimes } from "./scenario.ts";

const readJson = (name: string): unknown => JSON.parse(readFileSync(new URL(`./recordings/${name}.json`, import.meta.url), "utf8"));

describe("parseFakeParams", () => {
  it("缺省：kettu、语言主题跟设置、时间平移到现在", () => {
    deepStrictEqual(parseFakeParams(""), { scenario: "kettu", lang: null, theme: null, clock: "now", platform: null, count: null });
  });

  it("认 scenario / lang / theme / clock / platform", () => {
    deepStrictEqual(parseFakeParams("?scenario=shelf&lang=en&theme=black&clock=recorded&platform=win32&count=30"), {
      scenario: "shelf",
      lang: "en",
      theme: "black",
      clock: "recorded",
      platform: "win32",
      count: 30,
    });
  });

  it("dark 是 graphite 的别名；不认识的值当没给", () => {
    deepStrictEqual(parseFakeParams("?theme=dark").theme, "graphite");
    deepStrictEqual(parseFakeParams("?theme=pink&lang=fr&clock=later&count=many"), {
      scenario: "kettu",
      lang: null,
      theme: null,
      clock: "now",
      platform: null,
      count: null,
    });
  });
});

describe("pickSessions", () => {
  const shelf = scenarioFromRecording("shelf", readJson("shelf"), readJson("common"), {
    reply: [],
    subsets: { "2": ["Weekly habit report", "Soft delete for notes"] },
  });

  it("有这一档就按标题挑，保持录像里的顺序", () => {
    deepStrictEqual(
      pickSessions(shelf, 2).map((s) => s.meta.title),
      shelf.sessions.map((s) => s.meta.title).filter((t) => t === "Weekly habit report" || t === "Soft delete for notes"),
    );
  });

  it("没给 count、或没有这一档：全部", () => {
    deepStrictEqual(pickSessions(shelf, null).length, shelf.sessions.length);
    deepStrictEqual(pickSessions(shelf, 7).length, shelf.sessions.length);
  });
});

describe("shiftTimes", () => {
  const recordedAt = Date.parse("2026-12-29T21:00:00");

  it("挪录像窗口里的时间戳，别的数不动，不改原件", () => {
    const input = { at: recordedAt - 60_000, count: 3, size: 1_000_000, nested: [recordedAt] };
    const out = shiftTimes(input, recordedAt, 3_600_000);
    deepStrictEqual(out, { at: recordedAt - 60_000 + 3_600_000, count: 3, size: 1_000_000, nested: [recordedAt + 3_600_000] });
    deepStrictEqual(input.at, recordedAt - 60_000);
  });

  it("日期串按整天挪，其余串不动", () => {
    const out = shiftTimes({ day: "2026-12-28", name: "2026-12-28 notes" }, recordedAt, 2 * 86_400_000);
    deepStrictEqual(out, { day: "2026-12-30", name: "2026-12-28 notes" });
  });

  it("offset 为 0 原样返回", () => {
    const input = { at: recordedAt };
    ok(shiftTimes(input, recordedAt, 0) === input);
  });
});

describe("matchCall", () => {
  const entries = [
    { args: [{ b: 1, a: "x" }], result: "exact" },
    { args: ["boom"], error: "坏了" },
    { args: "*" as const, result: "any" },
  ];

  it("键序无关、undefined 字段丢掉", () => {
    deepStrictEqual(canonical({ b: 1, a: "x", c: undefined }), canonical({ a: "x", b: 1 }));
  });

  it("先精确，再 *，没有条目 = undefined", () => {
    deepStrictEqual(matchCall(entries, [{ a: "x", b: 1 }])?.result, "exact");
    deepStrictEqual(matchCall(entries, ["boom"])?.error, "坏了");
    deepStrictEqual(matchCall(entries, ["other"])?.result, "any");
    deepStrictEqual(matchCall(undefined, []), undefined);
    deepStrictEqual(matchCall(entries.slice(0, 2), ["other"]), undefined);
  });
});

describe("scenarioFromRecording", () => {
  it("kettu 录像能载入：工作区、会话、在跑的那条都在", () => {
    const scenario = scenarioFromRecording("kettu", readJson("kettu"), readJson("common"), { reply: [] });
    ok(scenario.sessions.length >= 5);
    ok(scenario.workspaces.length >= 2);
    ok(scenario.sessions.some((s) => s.phase === "turn" && (s.live?.length ?? 0) > 0), "有一条在跑的会话带着流式事件");
    ok(Object.keys(scenario.calls).length > 0);
  });

  it("结构坏了说清楚哪一块", () => {
    throws(() => scenarioFromRecording("x", { format: 2 }, null, { reply: [] }), /format: 1/);
    throws(() => scenarioFromRecording("x", { format: 1, recordedAt: 1 }, null, { reply: [] }), /缺 scalars/);
    const base = { format: 1, recordedAt: 1, scalars: {}, settings: {}, workspaces: [], providers: [], calls: {} };
    throws(() => scenarioFromRecording("x", { ...base, sessions: [{ meta: {} }] }, null, { reply: [] }), /第 1 条会话/);
  });

  it("共用调用垫在场景调用后面", () => {
    const base = { format: 1, recordedAt: 1, scalars: { platform: "darwin" }, settings: {}, workspaces: [], providers: [], sessions: [] };
    const scenario = scenarioFromRecording(
      "x",
      { ...base, calls: { "a.b": [{ args: "*", result: "mine" }] } },
      { format: 1, calls: { "a.b": [{ args: "*", result: "shared" }], "c.d": [{ args: "*", result: 1 }] } },
      { reply: [] },
    );
    deepStrictEqual(
      scenario.calls["a.b"]?.map((e) => e.result),
      ["mine", "shared"],
    );
    deepStrictEqual(scenario.calls["c.d"]?.[0]?.result, 1);
  });
});

describe("replyTimeline", () => {
  let n = 0;
  const timeline = replyTimeline({
    sessionId: "s1",
    text: "hi",
    model: { provider: "p", id: "m" },
    now: 1_000,
    messages: [{ think: "hmm", say: "hello there", tool: { name: "read", input: { path: "a" }, output: "ok" } }, { say: "done" }],
    newId: () => `id${++n}`,
  });

  it("phase turn 开头、phase idle 收尾，时刻不倒退", () => {
    const phases = timeline.events.filter((e) => e.event.type === "phase").map((e) => (e.event.type === "phase" ? e.event.phase : ""));
    deepStrictEqual(phases, ["turn", "idle"]);
    const ats = timeline.events.map((e) => e.at);
    deepStrictEqual(
      ats,
      [...ats].sort((a, b) => a - b),
    );
    deepStrictEqual(timeline.durationMs, ats.at(-1));
  });

  it("落盘条目：用户、带工具调用的消息、工具结果、最后一条消息", () => {
    deepStrictEqual(
      timeline.items.map((i) => i.role),
      ["user", "assistant", "tool", "assistant"],
    );
  });
});
