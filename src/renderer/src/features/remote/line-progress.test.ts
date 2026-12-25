import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { lineVerdict, type LineCheckDone, type LineMeasured } from "../../../../shared/remote-line.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { adviceOf, eventsOfResults, joinStep, lineFactOf, lineFactText, lineKindWordOf, measureStep, NO_JOIN, NO_MEASURE, type MeasureEvent } from "./line-progress.ts";

const rows = zh.cloud.rows;
const m = zh.cloud.line;

function measured(ssh: string, kind: LineMeasured["kind"], times: (number | null)[]): LineMeasured {
  const back = times.filter((time): time is number => time !== null).sort((a, b) => a - b);
  const failed = times.filter((time) => time === null).length;
  const median = back.length === 0 ? null : back.length % 2 === 1 ? (back[(back.length - 1) / 2] ?? null) : ((back[back.length / 2 - 1] ?? 0) + (back[back.length / 2] ?? 0)) / 2;
  return {
    ssh,
    kind,
    measuredAt: 1,
    outcome: "measured",
    readyMs: 300,
    sent: 10,
    failed,
    timesMs: times,
    medianMs: median,
    slowestMs: back.at(-1) ?? null,
    end: "complete",
    tailscale: kind === "tailscale" ? { path: "direct" } : null,
    verdict: lineVerdict({ kind, sent: 10, failed, medianMs: median, slowestMs: back.at(-1) ?? null, tailscale: kind === "tailscale" ? { path: "direct" } : null }),
  };
}

const RELAY = measured("dev@relay.example.net:2223", "relay", [170, 182, 176, 190, 185, 178, 181, 188, 175, 179]);
const TS = measured("dev@labbox.example.ts.net", "tailscale", [22, 25, 24, 21, 26, 23, 25, 24, 22, 27]);
const DEAD: LineCheckDone = { ssh: "dev@labbox", kind: "direct", measuredAt: 1, outcome: "unreachable", reason: "timeout", detail: "ssh: connect to host labbox port 22: Operation timed out" };

describe("量线路的进度一条一条来", () => {
  it("start 一条、来回随到随写（丢了是 null）、done 换成量回来的那十个；end 之后什么都不改", () => {
    const events: MeasureEvent[] = [
      { type: "start", line: 0, lines: 2, ssh: TS.ssh, kind: "tailscale" },
      { type: "echo", line: 0, n: 1, ms: 22 },
      { type: "echo", line: 0, n: 2, ms: null },
    ];
    const mid = events.reduce(measureStep, NO_MEASURE);
    deepStrictEqual(mid.blocks[0]?.cells.slice(0, 3), [22, null, undefined]);
    strictEqual(mid.ended, false);
    const done = [...events, { type: "done", line: 0, result: TS } as const, { type: "end", cancelled: false } as const].reduce(measureStep, NO_MEASURE);
    deepStrictEqual(done.blocks[0]?.cells, TS.timesMs);
    strictEqual(done.ended, true);
    strictEqual(measureStep(done, { type: "start", line: 1, lines: 2, ssh: RELAY.ssh, kind: "relay" }), done);
  });

  it("不认得的线号、倒回去或重复的 start、越界的第几次、量完之后的来回都不算", () => {
    const one = measureStep(NO_MEASURE, { type: "start", line: 1, lines: 3, ssh: TS.ssh, kind: "tailscale" });
    strictEqual(measureStep(one, { type: "echo", line: 3, n: 1, ms: 5 }), one);
    strictEqual(measureStep(one, { type: "start", line: 0, lines: 3, ssh: "x", kind: "direct" }), one);
    strictEqual(measureStep(one, { type: "start", line: 1, lines: 3, ssh: "x", kind: "direct" }), one);
    deepStrictEqual(measureStep(one, { type: "echo", line: 1, n: 11, ms: 5 }).blocks[0]?.cells, one.blocks[0]?.cells);
    const finished = measureStep(one, { type: "done", line: 1, result: TS });
    strictEqual(measureStep(finished, { type: "echo", line: 1, n: 1, ms: 999 }), finished);
  });

  it("线号按邀请里的位置来，跳过的那条不来：照样一条一条接上，来回落到自己那一条", () => {
    const events: MeasureEvent[] = [
      { type: "start", line: 0, lines: 3, ssh: "dev@a", kind: "direct" },
      { type: "done", line: 0, result: DEAD },
      { type: "start", line: 2, lines: 3, ssh: TS.ssh, kind: "tailscale" },
      { type: "echo", line: 2, n: 1, ms: 22 },
    ];
    const run = events.reduce(measureStep, NO_MEASURE);
    deepStrictEqual(run.blocks.map((block) => [block.line, block.ssh, block.cells[0]]), [
      [0, "dev@a", undefined],
      [2, TS.ssh, 22],
    ]);
  });


  it("一次回来的几条按量的先后排成事件：每条 start 加 done，最后 end", () => {
    deepStrictEqual(
      eventsOfResults([RELAY, DEAD]).map((event) => `${event.type}${"line" in event ? event.line : ""}`),
      ["start0", "done0", "start1", "done1", "end"],
    );
    deepStrictEqual(eventsOfResults([{ ssh: "x", kind: "direct", measuredAt: 1, outcome: "cancelled" }]).at(-1), { type: "end", cancelled: true });
  });



});

describe("最后一行是固定规则给的建议", () => {
  it("两条以上能用：排第一的，和第二条比快多少毫秒", () => {
    strictEqual(adviceOf([RELAY, TS, DEAD], null, rows, m), "走 Tailscale 直连：24 毫秒，10 次都通，比中转站快 156 毫秒。");
    strictEqual(adviceOf([RELAY, TS], null, en.cloud.rows, en.cloud.line), "Use Tailscale direct: 24 ms, all 10 got through, 156 ms faster than Relay.");
  });

  it("主机已经选好了哪条：说那一条；它不比别的快就不比", () => {
    strictEqual(adviceOf([RELAY, TS], RELAY.ssh, rows, m), "走中转站：180 毫秒，10 次都通。");
  });

  it("只有一条能用：说它自己；慢的再接一句规则给的办法", () => {
    strictEqual(adviceOf([TS, DEAD], null, rows, m), "走 Tailscale 直连：24 毫秒，10 次都通。");
    const slow = measured("dev@far", "direct", [260, 270, 280, 265, 275, 268, 272, 266, 271, 269]);
    strictEqual(adviceOf([slow], null, rows, m), `走直连：270 毫秒，10 次都通。${m.remedy.slow}`);
  });

  it("一条都不能用、什么都没量：没量成 / 不说", () => {
    strictEqual(adviceOf([DEAD], null, rows, m), rows.advice.none);
    strictEqual(adviceOf([], null, rows, m), null);
  });
});

describe("第一条连不上，从邀请的另一条加入", () => {
  const dead = { line: 0, ssh: "dev@teamhost", kind: "direct" as const, outcome: "unreachable" as const, reason: "timeout" as const, fingerprint: null, detail: "ssh: connect to host teamhost port 22: Operation timed out" };
  const foreign = { line: 1, ssh: "dev@teamhost.example.ts.net", kind: "tailscale" as const, outcome: "mismatch" as const, reason: null, fingerprint: "SHA256:foreign", detail: "" };
  const good = { line: 2, ssh: "dev@relay.example.net:2223", kind: "relay" as const, outcome: "offered" as const, reason: null, fingerprint: "SHA256:ok", detail: "" };

  it("start 记下在试哪一条，tried 填上试出来的；end 之后算试完", () => {
    const run = [
      { type: "start", line: 0, lines: 3, ssh: dead.ssh, kind: "direct" } as const,
      { type: "tried", line: 0, result: dead } as const,
      { type: "start", line: 2, lines: 3, ssh: good.ssh, kind: "relay" } as const,
    ].reduce(joinStep, NO_JOIN);
    deepStrictEqual(run.tries, [
      { line: 0, ssh: dead.ssh, result: dead },
      { line: 2, ssh: good.ssh, result: null },
    ]);
    strictEqual(run.ended, false);
    strictEqual(joinStep(run, { type: "end", cancelled: false }).ended, true);
  });

  it("不认得的线号、重复的 start 与 tried、end 之后的事件都不算", () => {
    const one = joinStep(NO_JOIN, { type: "start", line: 0, lines: 3, ssh: dead.ssh, kind: "direct" });
    strictEqual(joinStep(one, { type: "start", line: 0, lines: 3, ssh: dead.ssh, kind: "direct" }), one);
    strictEqual(joinStep(one, { type: "tried", line: 5, result: dead }), one);
    const tried = joinStep(one, { type: "tried", line: 0, result: dead });
    strictEqual(joinStep(tried, { type: "tried", line: 0, result: good }), tried);
    const ended = joinStep(tried, { type: "end", cancelled: false });
    strictEqual(joinStep(ended, { type: "start", line: 1, lines: 3, ssh: foreign.ssh, kind: "tailscale" }), ended);
  });
});

describe("十个数之外的事件、不能用的线", () => {
  it("编号 0 或 11 的来回什么都不改", () => {
    const started = measureStep(NO_MEASURE, { type: "start", line: 0, lines: 1, ssh: RELAY.ssh, kind: "relay" });
    strictEqual(measureStep(started, { type: "echo", line: 0, n: 0, ms: 12 }), started);
    strictEqual(measureStep(started, { type: "echo", line: 0, n: 11, ms: 12 }), started);
    strictEqual(measureStep(started, { type: "echo", line: 0, n: 1, ms: 12 }).blocks[0]?.cells[0], 12);
  });

  it("量了但一个都没回来的线不给建议：说没量成", () => {
    const lost = measured("dev@lost.example.net", "direct", Array.from({ length: 10 }, () => null));
    strictEqual(adviceOf([lost], null, rows, m), rows.advice.none);
  });
});

describe("「线路」里每条线右边那一句", () => {
  const SLOWLOSS = measured("dev@far", "direct", [86, 90, null, 84, 88, 87, 85, 89, null, 86]);

  it("量完：毫秒 · 档位，丢了才说丢了几次；一个都没回来说都没通", () => {
    strictEqual(lineFactText(lineFactOf(TS.ssh, TS, null), m, zh.cloud.lines), "24 毫秒 · 好");
    strictEqual(lineFactText(lineFactOf(SLOWLOSS.ssh, SLOWLOSS, null), m, zh.cloud.lines), `87 毫秒 · 丢 2 次 · ${m.tone[SLOWLOSS.verdict.band]}`);
    strictEqual(lineFactText(lineFactOf(TS.ssh, TS, null), en.cloud.line, en.cloud.lines), "24 ms · Good");
    const lost = measured("dev@lost", "direct", Array.from({ length: 10 }, () => null));
    strictEqual(lineFactText(lineFactOf(lost.ssh, lost, null), m, zh.cloud.lines).startsWith(m.noneBack(10)), true);
  });

  it("一条接一条量：在量的写第几次，没轮到的写等着，量完的这次为准；没量过写还没量", () => {
    const events: MeasureEvent[] = [
      { type: "start", line: 0, lines: 2, ssh: TS.ssh, kind: "tailscale" },
      { type: "echo", line: 0, n: 1, ms: 22 },
      { type: "echo", line: 0, n: 2, ms: null },
      { type: "echo", line: 0, n: 3, ms: 25 },
      { type: "echo", line: 0, n: 4, ms: 24 },
    ];
    const running = events.reduce(measureStep, NO_MEASURE);
    deepStrictEqual(lineFactOf(TS.ssh, null, running), { kind: "measuring", n: 4 });
    strictEqual(lineFactText(lineFactOf(TS.ssh, null, running), m, zh.cloud.lines), "正在量 4/10");
    deepStrictEqual(lineFactOf(RELAY.ssh, RELAY, running), { kind: "waiting" });
    strictEqual(lineFactText({ kind: "waiting" }, m, zh.cloud.lines), "等着量");
    const done = [...events, { type: "done", line: 0, result: TS } as const].reduce(measureStep, NO_MEASURE);
    deepStrictEqual(lineFactOf(TS.ssh, null, done), { kind: "measured", result: TS });
    const ended = measureStep(done, { type: "end", cancelled: false });
    deepStrictEqual(lineFactOf(RELAY.ssh, RELAY, ended), { kind: "measured", result: RELAY });
    deepStrictEqual(lineFactOf("dev@other", null, ended), { kind: "never" });
    strictEqual(lineFactText({ kind: "never" }, m, zh.cloud.lines), m.never);
  });

  it("没量成：写为什么；地址写法不同（端口 22）也认得是同一条", () => {
    strictEqual(lineFactText(lineFactOf("dev@labbox:22", DEAD, null), m, zh.cloud.lines), m.failed.timeout);
    const run = eventsOfResults([DEAD]).reduce(measureStep, NO_MEASURE);
    deepStrictEqual(lineFactOf("dev@labbox:22", null, run), { kind: "failed", result: DEAD });
  });

  it("Tailscale 量过之后说走的是直连还是中转；别的种类照写", () => {
    strictEqual(lineKindWordOf("tailscale", TS, m), m.kind["tailscale-direct"]);
    strictEqual(lineKindWordOf("tailscale", null, m), m.kind.tailscale);
    strictEqual(lineKindWordOf("relay", RELAY, m), m.kind.relay);
  });
});
